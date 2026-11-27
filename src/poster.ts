/**
 * Buffer publisher: posts text, X/Twitter threads, and media-backed posts
 * through Buffer's GraphQL API. Telegram media is first uploaded to a public
 * Cloudflare R2 bucket, then passed to Buffer as stable HTTPS asset URLs.
 */
import { accessSync, constants, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  BufferApiError,
  BufferClient,
  type BufferAssetInput,
  type BufferChannel,
  type BufferCreatePostInput,
  type BufferPostMode,
  type BufferPostResult,
} from './buffer-client.js'
import { DATA_DIR, type EnvConfig, type RouteConfig } from './config.js'
import { R2Client, R2Error } from './r2-client.js'
import type { StateStore } from './state.js'
import { splitIntoThread, type AggregatedMessage, type AlbumItem } from './transform.js'
import { cleanupMedia, MAX_IMAGES_PER_POST } from './media.js'

/** Base retry delays (ms) for exponential backoff; index = attempt number. */
const RETRY_DELAYS_MS = [30_000, 60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000]
const MAX_RETRY_ATTEMPTS = RETRY_DELAYS_MS.length
const R2_ORPHAN_LEASE_MS = 24 * 60 * 60_000
const R2_QUEUED_POLL_DELAY_MS = 5 * 60_000
const R2_CLEANUP_MAX_AGE_MS = 7 * 24 * 60 * 60_000
const R2_CLEANUP_MAX_ATTEMPTS = 10
const RETRY_MEDIA_DIR = path.join(DATA_DIR, 'retry-media')
const RETRY_MEDIA_FALLBACK_DIR = path.join(DATA_DIR, 'retry-media-local')

interface RetryMediaItem {
  mediaPath: string
  kind: AlbumItem['kind']
  publicUrl?: string
  r2Key?: string
}

export interface BufferRouteTarget {
  routeId: string
  bufferApiKeyEnv: string
  bufferApiKey: string
  bufferChannelId: string
  bufferPostMode: BufferPostMode
  r2KeyPrefix: string
}

export interface RetryPayload {
  channelId: string
  messageId: number
  parts: string[]
  /** Route target captured at enqueue time; never stores the actual API key. */
  routeId?: string
  bufferApiKeyEnv?: string
  bufferChannelId?: string
  bufferPostMode?: BufferPostMode
  r2KeyPrefix?: string
  /** Media file paths kept on disk for retry; only attached to the first thread item. */
  media: RetryMediaItem[]
  /** Legacy fields kept only so old retry rows can be normalized after upgrade. */
  mediaPaths?: string[]
  mediaKinds?: AlbumItem['kind'][]
}

export interface PublishResult {
  post: BufferPostResult
  partsCount: number
  mediaCount: number
}

export class PosterError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'PosterError'
  }
}

export function routeToTarget(route: RouteConfig, defaultR2KeyPrefix = 'telegram-to-x'): BufferRouteTarget {
  return {
    routeId: route.id,
    bufferApiKeyEnv: route.bufferApiKeyEnv,
    bufferApiKey: route.bufferApiKey,
    bufferChannelId: route.bufferChannelId,
    bufferPostMode: route.bufferPostMode,
    r2KeyPrefix: route.r2KeyPrefix ?? defaultR2KeyPrefix,
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    const extra = 'code' in err ? ` (${String((err as { code?: unknown }).code)})` : ''
    return `${err.message}${extra}`
  }
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

function cleanupRetryMedia(mediaPath: string): void {
  cleanupMedia({ mediaPath, kind: 'photo' } as AlbumItem)
}

let retryMediaFallbackWarned = false

function ensureRetryMediaDir(): string {
  try {
    if (!existsSync(RETRY_MEDIA_DIR)) mkdirSync(RETRY_MEDIA_DIR, { recursive: true })
    accessSync(RETRY_MEDIA_DIR, constants.W_OK)
    return RETRY_MEDIA_DIR
  } catch (err) {
    if (!retryMediaFallbackWarned) {
      console.warn(
        `[poster] Retry media directory is not writable: ${RETRY_MEDIA_DIR}; using ${RETRY_MEDIA_FALLBACK_DIR}. Error: ${describeError(err)}`,
      )
      retryMediaFallbackWarned = true
    }
  }

  if (!existsSync(RETRY_MEDIA_FALLBACK_DIR)) mkdirSync(RETRY_MEDIA_FALLBACK_DIR, { recursive: true })
  accessSync(RETRY_MEDIA_FALLBACK_DIR, constants.W_OK)
  return RETRY_MEDIA_FALLBACK_DIR
}

function copyMediaForRetry(mediaPath: string, channelId: string, messageId: number, index: number): string {
  const retryMediaDir = ensureRetryMediaDir()
  const safeChannelId = channelId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const targetPath = path.join(
    retryMediaDir,
    `${safeChannelId}-${messageId}-${index}-${Date.now()}-${path.basename(mediaPath)}`,
  )
  copyFileSync(mediaPath, targetPath)
  return targetPath
}

function selectMediaForX(media: AlbumItem[]): AlbumItem[] {
  const firstVideo = media.find((item) => item.kind === 'video')
  if (firstVideo) return [firstVideo]
  return media.filter((item) => item.kind === 'photo').slice(0, MAX_IMAGES_PER_POST)
}

function assetFromPublicUrl(item: Pick<RetryMediaItem, 'kind' | 'publicUrl'>): BufferAssetInput {
  if (!item.publicUrl) throw new Error('Missing public URL for media asset')
  return item.kind === 'video'
    ? { video: { url: item.publicUrl } }
    : { image: { url: item.publicUrl } }
}

function normalizeRetryPayload(payload: RetryPayload): RetryPayload {
  const normalizedMedia = Array.isArray(payload.media)
    ? payload.media
    : (payload.mediaPaths ?? []).map((mediaPath, i) => ({
        mediaPath,
        kind: payload.mediaKinds?.[i] ?? 'photo',
      }))

  return {
    ...payload,
    parts: payload.parts,
    media: normalizedMedia,
  }
}

function targetSummary(target: BufferRouteTarget): string {
  return `routeId=${target.routeId} bufferApiKeyEnv=${target.bufferApiKeyEnv} bufferChannelId=${target.bufferChannelId} mode=${target.bufferPostMode} r2KeyPrefix=${target.r2KeyPrefix}`
}

export class Poster {
  private readonly bufferClients = new Map<string, BufferClient>()
  private readonly r2: R2Client
  private readonly defaultR2KeyPrefix: string

  constructor(
    env: EnvConfig,
    private readonly state: StateStore,
    private readonly monthlyBudget: number,
  ) {
    this.r2 = new R2Client({
      accountId: env.r2AccountId,
      bucketName: env.r2BucketName,
      accessKeyId: env.r2AccessKeyId,
      secretAccessKey: env.r2SecretAccessKey,
      publicBaseUrl: env.r2PublicBaseUrl,
      endpoint: env.r2Endpoint,
      keyPrefix: env.r2KeyPrefix,
    })
    this.defaultR2KeyPrefix = env.r2KeyPrefix
  }

  private getBufferClient(target: BufferRouteTarget): BufferClient {
    const existing = this.bufferClients.get(target.bufferApiKeyEnv)
    if (existing) return existing
    const client = new BufferClient(target.bufferApiKey)
    this.bufferClients.set(target.bufferApiKeyEnv, client)
    return client
  }

  private getBufferClientByEnv(envName: string | null, routes: RouteConfig[]): BufferClient | undefined {
    if (!envName) return undefined
    const existing = this.bufferClients.get(envName)
    if (existing) return existing
    const route = routes.find((candidate) => candidate.bufferApiKeyEnv === envName)
    const apiKey = route?.bufferApiKey ?? process.env[envName]
    if (!apiKey) return undefined
    const client = new BufferClient(apiKey)
    this.bufferClients.set(envName, client)
    return client
  }

  private targetFromRetryPayload(payload: RetryPayload, routes: RouteConfig[]): BufferRouteTarget {
    const normalized = normalizeRetryPayload(payload)
    if (normalized.routeId) {
      const route = routes.find((candidate) => candidate.id === normalized.routeId)
      if (!route) throw new PosterError(`Retry route not found: routeId=${normalized.routeId}`, false)
      const target = routeToTarget(route, this.defaultR2KeyPrefix)
      return normalized.r2KeyPrefix ? { ...target, r2KeyPrefix: normalized.r2KeyPrefix } : target
    }

    if (
      normalized.bufferApiKeyEnv &&
      normalized.bufferChannelId &&
      normalized.bufferPostMode &&
      process.env[normalized.bufferApiKeyEnv]
    ) {
      return {
        routeId: normalized.routeId ?? 'legacy_retry',
        bufferApiKeyEnv: normalized.bufferApiKeyEnv,
        bufferApiKey: process.env[normalized.bufferApiKeyEnv]!,
        bufferChannelId: normalized.bufferChannelId,
        bufferPostMode: normalized.bufferPostMode,
        r2KeyPrefix: normalized.r2KeyPrefix ?? this.defaultR2KeyPrefix,
      }
    }

    if (routes.length === 1) return routeToTarget(routes[0], normalized.r2KeyPrefix ?? this.defaultR2KeyPrefix)
    throw new PosterError(
      `Legacy retry payload for channel ${normalized.channelId} has no routeId; cannot choose a Buffer target when multiple routes are configured`,
      false,
    )
  }

  async verifyBufferRoutesAccess(routes: RouteConfig[]): Promise<void> {
    for (const route of routes) {
      const target = routeToTarget(route, this.defaultR2KeyPrefix)
      const client = this.getBufferClient(target)
      try {
        const organizations = await client.listOrganizations()
        if (organizations.length === 0) {
          console.error(
            `[poster] Route ${route.id}: ${route.bufferApiKeyEnv} did not return any Buffer organizations. Check the API key.`,
          )
          continue
        }

        const allChannels: Array<{ organizationId: string; channel: BufferChannel }> = []
        for (const org of organizations) {
          const channels = await client.listChannels(org.id)
          for (const channel of channels) {
            allChannels.push({ organizationId: org.id, channel })
          }
        }

        const match = allChannels.find(({ channel }) => channel.id === route.bufferChannelId)
        if (!match) {
          const visible = allChannels
            .map(({ organizationId, channel }) => `${channel.id} (${channel.service}, ${channel.displayName ?? channel.name ?? 'unnamed'}, org=${organizationId})`)
            .join('; ')
          console.error(
            `[poster] Route ${route.id}: bufferChannelId not accessible by ${route.bufferApiKeyEnv}: ${route.bufferChannelId}. ` +
              'Run `pnpm buffer:channels` with the same config and copy the X/Twitter channel id. ' +
              `Visible channels: ${visible || 'none'}`,
          )
          continue
        }

        const { channel, organizationId } = match
        const twitterLike = channel.service === 'twitter' || channel.service === 'x'
        const channelName = channel.displayName ?? channel.name ?? 'unnamed'
        const disconnected = Boolean(channel.isDisconnected)
        const locked = Boolean(channel.isLocked)
        const level = disconnected || locked ? 'error' : twitterLike ? 'log' : 'warn'
        console[level](
          `[poster] Buffer channel access verified: routeId=${route.id} telegram=${route.telegram} bufferApiKeyEnv=${route.bufferApiKeyEnv} channelId=${channel.id} service=${channel.service} name=${channelName} organization=${organizationId} queuePaused=${channel.isQueuePaused} disconnected=${disconnected} locked=${locked} r2KeyPrefix=${target.r2KeyPrefix}`,
        )
        if (disconnected || locked) {
          console.error(
            `[poster] Buffer channel for route ${route.id} (${channelName}) is ${disconnected ? 'disconnected' : 'locked'}. ` +
              'Reconnect/refresh this channel in Buffer; posts on this route will fail until resolved while healthy routes keep running.',
          )
        }
      } catch (err) {
        console.error(
          `[poster] Buffer route startup check failed for routeId=${route.id}: ${describeError(err)}. Keeping other routes running.`,
        )
      }
    }
  }

  async verifyR2Access(): Promise<void> {
    try {
      await this.r2.verifyAccess()
      console.log('[poster] R2 bucket access verified')
    } catch (err) {
      console.error(
        `[poster] R2 bucket access check failed (media uploads will fail until resolved): ${describeError(err)}`,
      )
    }
  }

  /** True if publishing one more Buffer/X post would exceed the configured monthly budget. */
  isBudgetExceeded(): boolean {
    return this.state.getMonthlyUsed() >= this.monthlyBudget
  }

  private wouldExceedMonthlyBudget(postsToPublish: number): boolean {
    return this.state.getMonthlyUsed() + postsToPublish > this.monthlyBudget
  }

  private async uploadMediaToR2(mediaItems: AlbumItem[], target: BufferRouteTarget): Promise<RetryMediaItem[]> {
    const uploaded: RetryMediaItem[] = []
    try {
      for (const item of mediaItems) {
        const result = await this.r2.uploadMediaFile(item.mediaPath, item.kind, target.r2KeyPrefix)
        this.state.upsertR2Cleanup(result.key, { deleteAfter: Date.now() + R2_ORPHAN_LEASE_MS })
        console.log(
          `[poster] Uploaded ${item.kind} to R2: ${targetSummary(target)} key=${result.key} size=${result.sizeBytes} url=${result.url}`,
        )
        uploaded.push({
          mediaPath: item.mediaPath,
          kind: item.kind,
          publicUrl: result.url,
          r2Key: result.key,
        })
      }
      return uploaded
    } catch (err) {
      await this.cleanupUploadedR2Media(uploaded)
      throw err
    }
  }

  private async ensureRetryMediaUploaded(id: number, payload: RetryPayload, target: BufferRouteTarget): Promise<RetryPayload> {
    let changed = false
    const media: RetryMediaItem[] = []

    for (const item of payload.media) {
      if (item.publicUrl) {
        media.push(item)
        continue
      }
      const uploaded = await this.r2.uploadMediaFile(item.mediaPath, item.kind, target.r2KeyPrefix)
      this.state.upsertR2Cleanup(uploaded.key, { deleteAfter: Date.now() + R2_ORPHAN_LEASE_MS })
      console.log(
        `[poster] Uploaded retry ${item.kind} to R2: retryItem=${id} ${targetSummary(target)} key=${uploaded.key} size=${uploaded.sizeBytes} url=${uploaded.url}`,
      )
      media.push({ ...item, publicUrl: uploaded.url, r2Key: uploaded.key })
      changed = true
    }

    const updated = { ...payload, media }
    if (changed) this.state.updateRetryPayload(id, updated)
    return updated
  }

  private async cleanupUploadedR2Media(
    media: RetryMediaItem[],
    post?: BufferPostResult,
    target?: BufferRouteTarget,
  ): Promise<void> {
    const keys = media.map((item) => item.r2Key).filter((key): key is string => Boolean(key))
    if (keys.length === 0) return

    const keepUntilBufferSent = Boolean(post && post.status !== 'sent' && post.status !== 'error')
    if (keepUntilBufferSent && post) {
      for (const key of keys) {
        this.state.upsertR2Cleanup(key, {
          bufferPostId: post.id,
          bufferApiKeyEnv: target?.bufferApiKeyEnv,
          deleteAfter: Date.now() + 60_000,
        })
      }
      return
    }

    for (const key of keys) {
      try {
        await this.r2.deleteObject(key)
        this.state.removeR2CleanupByKey(key)
        console.log(`[poster] Deleted R2 object: key=${key}`)
      } catch (err) {
        this.state.upsertR2Cleanup(key, { deleteAfter: Date.now() + 60_000 })
        console.warn(`[poster] Failed to delete R2 object ${key}, scheduled cleanup retry: ${describeError(err)}`)
      }
    }
  }

  private buildPostInput(parts: string[], assets: BufferAssetInput[], target: BufferRouteTarget): BufferCreatePostInput {
    const firstText = parts[0] ?? ''
    const base: BufferCreatePostInput = {
      text: firstText,
      channelId: target.bufferChannelId,
      schedulingType: 'automatic',
      mode: target.bufferPostMode,
      assets,
    }

    if (parts.length <= 1) return base

    return {
      ...base,
      metadata: {
        twitter: {
          thread: parts.map((text, index) => ({
            text,
            assets: index === 0 ? assets : [],
          })),
        },
      },
    }
  }

  private async publishParts(parts: string[], media: RetryMediaItem[], target: BufferRouteTarget): Promise<BufferPostResult> {
    const assets = media.map(assetFromPublicUrl)
    const input = this.buildPostInput(parts, assets, target)
    const post = await this.getBufferClient(target).createPost(input)
    if (post.status === 'error') {
      const reason = post.error?.message?.trim() || 'Buffer returned post status=error'
      throw new PosterError(
        `Buffer post ${post.id} failed to publish (${reason}) [${targetSummary(target)}]`,
        false,
      )
    }
    this.state.incrementMonthlyUsed(parts.length)
    console.log(
      `[poster] Buffer createPost succeeded: postId=${post.id} status=${post.status ?? 'unknown'} dueAt=${post.dueAt ?? 'none'} parts=${parts.length} media=${media.length} ${targetSummary(target)}`,
    )
    return post
  }

  /**
   * Posts a full logical message: splits long text into a Buffer-managed X
   * thread, uploads media to public R2 URLs, and attaches media to the first
   * post/thread item. Throws `PosterError`; `retryable` tells the caller
   * whether preserving the message for retry makes sense.
   */
  async postMessage(msg: AggregatedMessage, target: BufferRouteTarget): Promise<PublishResult | undefined> {
    if (this.isBudgetExceeded()) {
      throw new PosterError('Monthly post budget exceeded', false)
    }

    const parts = splitIntoThread(msg.text)
    const mediaItems = selectMediaForX(msg.media)

    if (parts.length === 0 && mediaItems.length === 0) {
      return undefined
    }

    const effectiveParts = parts.length > 0 ? parts : ['']
    if (this.wouldExceedMonthlyBudget(effectiveParts.length)) {
      throw new PosterError(
        `Monthly post budget exceeded: ${effectiveParts.length} posts would exceed remaining budget`,
        false,
      )
    }

    let uploadedMedia: RetryMediaItem[]
    try {
      uploadedMedia = await this.uploadMediaToR2(mediaItems, target)
    } catch (err) {
      const retryable = err instanceof R2Error ? err.retryable : true
      throw new PosterError(`R2 media upload failed: ${describeError(err)}`, retryable)
    }

    try {
      const post = await this.publishParts(effectiveParts, uploadedMedia, target)
      for (const item of mediaItems) cleanupMedia(item)
      await this.cleanupUploadedR2Media(uploadedMedia, post, target)
      return {
        post,
        partsCount: effectiveParts.length,
        mediaCount: uploadedMedia.length,
      }
    } catch (err) {
      await this.cleanupUploadedR2Media(uploadedMedia)
      if (err instanceof BufferApiError) {
        throw new PosterError(`Buffer post failed: ${err.message}`, err.retryable)
      }
      if (err instanceof PosterError) throw err
      throw new PosterError(`Buffer post failed: ${describeError(err)}`, true)
    }
  }

  /**
   * Attempts to post an already-queued retry item. On success, removes it
   * from the queue. On failure, reschedules with exponential backoff, or
   * drops it once `MAX_RETRY_ATTEMPTS` is exceeded.
   */
  async processRetryItem(id: number, attempts: number, payload: RetryPayload, routes: RouteConfig[]): Promise<void> {
    const normalized = normalizeRetryPayload(payload)
    const target = this.targetFromRetryPayload(normalized, routes)
    let uploadedPayload = normalized
    try {
      uploadedPayload = await this.ensureRetryMediaUploaded(id, normalized, target)
      const post = await this.publishParts(uploadedPayload.parts, uploadedPayload.media, target)

      this.state.removeRetry(id)
      for (const item of uploadedPayload.media) cleanupRetryMedia(item.mediaPath)
      await this.cleanupUploadedR2Media(uploadedPayload.media, post, target)
      console.log(
        `[poster] Retry item #${id} succeeded: postId=${post.id} channel=${normalized.channelId} message=${normalized.messageId} parts=${uploadedPayload.parts.length} media=${uploadedPayload.media.length} ${targetSummary(target)}`,
      )
    } catch (err) {
      const message = describeError(err)
      const retryable =
        err instanceof BufferApiError || err instanceof R2Error || err instanceof PosterError
          ? err.retryable
          : true
      if (!retryable || attempts + 1 >= MAX_RETRY_ATTEMPTS) {
        console.error(
          `[poster] Giving up on retry item #${id} (channel ${normalized.channelId}, message ${normalized.messageId}) after ${attempts + 1} attempts: ${message}`,
        )
        this.state.removeRetry(id)
        for (const item of uploadedPayload.media) cleanupRetryMedia(item.mediaPath)
        await this.cleanupUploadedR2Media(uploadedPayload.media)
        return
      }
      const delay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length - 1)]
      console.warn(
        `[poster] Retry item #${id} failed (attempt ${attempts + 1}), rescheduling in ${delay}ms: ${message}`,
      )
      this.state.rescheduleRetry(id, delay, message)
    }
  }

  /** Enqueues a failed post for later retry. */
  enqueueForRetry(channelId: string, messageId: number, msg: AggregatedMessage, target: BufferRouteTarget): boolean {
    const parts = splitIntoThread(msg.text)
    const effectiveParts = parts.length > 0 ? parts : ['']
    const mediaItems = selectMediaForX(msg.media)
    const retryMedia: RetryMediaItem[] = []

    for (let i = 0; i < mediaItems.length; i++) {
      const item = mediaItems[i]
      try {
        retryMedia.push({
          mediaPath: copyMediaForRetry(item.mediaPath, channelId, messageId, i),
          kind: item.kind,
        })
      } catch (err) {
        console.error(
          `[poster] Failed to preserve media for retry (channel ${channelId}, message ${messageId}, path ${item.mediaPath}, ${targetSummary(target)}): ${describeError(err)}`,
        )
      }
    }

    if (retryMedia.length !== mediaItems.length) {
      console.error(
        `[poster] Not enqueueing retry for message ${messageId} in ${channelId}: preserved ${retryMedia.length}/${mediaItems.length} media files. ${targetSummary(target)}`,
      )
      for (const item of retryMedia) cleanupRetryMedia(item.mediaPath)
      return false
    }

    if (effectiveParts.length === 1 && effectiveParts[0] === '' && retryMedia.length === 0) {
      console.error(
        `[poster] Not enqueueing retry for media-only message ${messageId} in ${channelId}: no retry media could be preserved. ${targetSummary(target)}`,
      )
      return false
    }

    const payload: RetryPayload = {
      channelId,
      messageId,
      routeId: target.routeId,
      bufferApiKeyEnv: target.bufferApiKeyEnv,
      bufferChannelId: target.bufferChannelId,
      bufferPostMode: target.bufferPostMode,
      r2KeyPrefix: target.r2KeyPrefix,
      parts: effectiveParts,
      media: retryMedia,
    }
    try {
      this.state.enqueueRetry(channelId, messageId, payload)
    } catch (err) {
      console.error(
        `[poster] Failed to enqueue retry: channel=${channelId} message=${messageId} parts=${effectiveParts.length} media=${retryMedia.length} ${targetSummary(target)} error=${describeError(err)}`,
      )
      for (const item of retryMedia) cleanupRetryMedia(item.mediaPath)
      return false
    }

    for (const item of mediaItems) cleanupMedia(item)
    console.warn(
      `[poster] Enqueued retry: channel=${channelId} message=${messageId} parts=${effectiveParts.length} media=${retryMedia.length} ${targetSummary(target)}`,
    )
    return true
  }

  /** Processes all retry-queue items whose backoff has elapsed. */
  async runDueRetries(routes: RouteConfig[]): Promise<void> {
    const due = this.state.getDueRetries()
    for (const item of due) {
      const payload = JSON.parse(item.payload) as RetryPayload
      await this.processRetryItem(item.id, item.attempts, payload, routes)
    }
  }

  /** Deletes due R2 objects once their Buffer posts finish publishing or expire. */
  async runDueR2Cleanups(routes: RouteConfig[]): Promise<void> {
    const now = Date.now()
    const due = this.state.getDueR2Cleanups(now)
    for (const item of due) {
      const expired = now - item.createdAt >= R2_CLEANUP_MAX_AGE_MS
      try {
        if (!expired && item.bufferPostId) {
          const client = this.getBufferClientByEnv(item.bufferApiKeyEnv, routes)
          if (client) {
            const post = await client.getPost(item.bufferPostId)
            if (post && post.status !== 'sent' && post.status !== 'error') {
              this.state.deferR2Cleanup(item.id, R2_QUEUED_POLL_DELAY_MS)
              continue
            }
          }
        }
        await this.r2.deleteObject(item.r2Key)
        this.state.removeR2CleanupById(item.id)
        console.log(`[poster] Cleaned up R2 object: key=${item.r2Key}`)
      } catch (err) {
        const message = describeError(err)
        const retryable =
          err instanceof BufferApiError || err instanceof R2Error ? err.retryable : true
        if (!retryable || item.attempts + 1 >= R2_CLEANUP_MAX_ATTEMPTS) {
          console.error(`[poster] Giving up on R2 cleanup for ${item.r2Key}: ${message}`)
          this.state.removeR2CleanupById(item.id)
          continue
        }
        const delay = RETRY_DELAYS_MS[Math.min(item.attempts, RETRY_DELAYS_MS.length - 1)]
        this.state.rescheduleR2Cleanup(item.id, delay, message)
      }
    }
  }
}
