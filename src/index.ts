/**
 * Entry point: logs into Telegram via mtcute (interactive on first run,
 * session persisted afterwards), listens for new messages in the configured
 * channels/routes, runs them through filter -> aggregate -> transform -> media
 * download -> post, and periodically drains the retry queue.
 */
import { TelegramClient } from '@mtcute/node'
import type { Message } from '@mtcute/node'
import { loadConfig, DATA_DIR, type EnvConfig, type RouteConfig } from './config.js'
import { shouldForward, type FilterableMessage } from './filter.js'
import { aggregateAlbums, fitsInSingleTweet, type AggregatedMessage, type RawMessage } from './transform.js'
import { downloadMedia, cleanupAllMedia, cleanupMedia, MAX_IMAGES_PER_POST } from './media.js'
import { StateStore } from './state.js'
import { Poster, PosterError, routeToTarget } from './poster.js'
import { stripLinks, type StripLinksResult } from './text-cleaner.js'
import { generateImageComment, generateImageCommentGemini } from './image-comment.js'

const RETRY_POLL_INTERVAL_MS = 60_000
/** Small window to let Telegram deliver all items of an album before we aggregate. */
const ALBUM_FLUSH_DELAY_MS = 1_500
/**
 * mtcute's real-time update stream can silently desync for a single channel
 * (its local pts checkpoint gets stuck, often after a session conflict) while
 * every other channel keeps working. When that happens `onNewMessage` never
 * fires again for that channel, with no error. This poll is a safety net: it
 * periodically pulls each route's recent history directly and feeds anything
 * newer than last_processed into the normal pipeline, so a stuck listener
 * can't cause permanent silent message loss.
 */
const RECONCILE_POLL_INTERVAL_MS = 3 * 60_000
const RECONCILE_FETCH_LIMIT = 50

interface QueuedMessage {
  msg: Message
  key: string
  cleaned: StripLinksResult
  cleanedText: string
}

interface RouteRuntime {
  route: RouteConfig
  pending: QueuedMessage[]
  flushTimer?: ReturnType<typeof setTimeout>
  /** Serializes download/post work within one route while other routes run independently. */
  chain: Promise<void>
}

function toFilterableMessage(msg: Message, text: string): FilterableMessage {
  return {
    text,
    senderId: msg.sender?.id,
    senderUsername: 'username' in (msg.sender ?? {}) ? (msg.sender as { username?: string }).username : undefined,
    isForwarded: Boolean(msg.forward),
    hasMedia: Boolean(msg.media),
    isSticker: msg.media?.type === 'sticker',
    isVoice: msg.media?.type === 'voice',
    isRoundVideo: msg.media?.type === 'video' && Boolean((msg.media as { isRound?: boolean }).isRound),
    isPoll: msg.media?.type === 'poll',
  }
}

function channelKey(chatId: number): string {
  return String(chatId)
}

function messageLogContext(msg: Message): string {
  return `forward=${Boolean(msg.forward)} mediaType=${msg.media?.type ?? 'none'}`
}

function linkLogContext(cleaned: StripLinksResult): string {
  return `linksRemoved=${cleaned.linksRemoved} originalLength=${cleaned.originalLength} cleanedLength=${cleaned.cleanedLength}`
}

function routeLogContext(route: RouteConfig): string {
  const telegram = Array.isArray(route.telegram) ? route.telegram.join(',') : route.telegram
  return `routeId=${route.id} telegram=${telegram} bufferApiKeyEnv=${route.bufferApiKeyEnv} bufferChannelId=${route.bufferChannelId}${route.r2KeyPrefix ? ` r2KeyPrefix=${route.r2KeyPrefix}` : ''}`
}

function shouldPublishCleanedTextThread(cleanedText: string): boolean {
  return cleanedText.trim().length > 0 && !fitsInSingleTweet(cleanedText)
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

async function applyImageComment(
  route: RouteConfig,
  env: EnvConfig,
  msg: AggregatedMessage,
): Promise<AggregatedMessage | undefined> {
  if (!route.imageComment.enabled) return msg
  if (msg.media.some((item) => item.kind === 'video')) return msg

  const imagePaths = msg.media
    .filter((item) => item.kind === 'photo')
    .slice(0, MAX_IMAGES_PER_POST)
    .map((item) => item.mediaPath)

  if (imagePaths.length === 0) return msg

  const failures: string[] = []

  if (env.openaiApiKey) {
    try {
      const comment = await generateImageComment({
        apiKey: env.openaiApiKey,
        model: env.openaiModel,
        baseUrl: env.openaiBaseUrl,
        prompt: route.imageComment.prompt,
        imagePaths,
      })
      console.log(
        `[index] Generated AI image comment (OpenAI) for message ${msg.messageId} in ${msg.sourceKey}: imageCount=${imagePaths.length} commentLength=${comment.length}; ${routeLogContext(route)}`,
      )
      return { ...msg, text: comment }
    } catch (err) {
      failures.push(`OpenAI: ${describeError(err)}`)
    }
  } else {
    failures.push('OpenAI: OPENAI_API_KEY is not set')
  }

  if (env.geminiApiKey) {
    try {
      const comment = await generateImageCommentGemini({
        apiKey: env.geminiApiKey,
        model: env.geminiModel,
        baseUrl: env.geminiBaseUrl,
        prompt: route.imageComment.prompt,
        imagePaths,
      })
      console.log(
        `[index] Generated AI image comment (Gemini fallback) for message ${msg.messageId} in ${msg.sourceKey}: imageCount=${imagePaths.length} commentLength=${comment.length}; ${routeLogContext(route)}; previousFailures=${failures.join(' | ')}`,
      )
      return { ...msg, text: comment }
    } catch (err) {
      failures.push(`Gemini: ${describeError(err)}`)
    }
  } else {
    failures.push('Gemini: GEMINI_API_KEY is not set')
  }

  console.warn(
    `[index] AI image comment failed for message ${msg.messageId} in ${msg.sourceKey}: ${failures.join(' | ')}; falling back to original text; ${routeLogContext(route)}`,
  )
  return msg
}

function routeMatchesMessage(route: RouteConfig, msg: Message): boolean {
  const sources = Array.isArray(route.telegram) ? route.telegram : [route.telegram]
  return sources.some((source) => telegramSourceMatchesMessage(source, msg))
}

function telegramSourceMatchesMessage(source: string | number, msg: Message): boolean {
  if (typeof source === 'number') return source === msg.chat.id

  const raw = source.trim()
  if (/^-?\d+$/.test(raw) && Number(raw) === msg.chat.id) return true

  const username = msg.chat.username?.toLowerCase()
  if (!username) return false
  const name = raw.startsWith('@') ? raw.slice(1) : raw
  return name.toLowerCase() === username
}

async function main(): Promise<void> {
  const { app, env } = loadConfig()

  const client = new TelegramClient({
    apiId: env.tgApiId,
    apiHash: env.tgApiHash,
    storage: `${DATA_DIR}/session`,
  })

  const state = new StateStore()
  const poster = new Poster(env, state, app.monthlyPostBudget)
  await poster.verifyBufferRoutesAccess(app.routes)
  await poster.verifyR2Access()

  const runtimes = new Map<string, RouteRuntime>()
  for (const route of app.routes) {
    runtimes.set(route.id, { route, pending: [], chain: Promise.resolve() })
  }

  function findRuntime(msg: Message): RouteRuntime | undefined {
    for (const runtime of runtimes.values()) {
      if (routeMatchesMessage(runtime.route, msg)) return runtime
    }
    return undefined
  }

  async function buildRawMessage(runtime: RouteRuntime, queued: QueuedMessage): Promise<RawMessage | undefined> {
    const { route } = runtime
    const { msg, key, cleaned, cleanedText } = queued

    const lastProcessed = state.getLastProcessed(key)
    if (lastProcessed !== undefined && msg.id <= lastProcessed) return undefined

    const filters = route.filters
    const decision = shouldForward(toFilterableMessage(msg, cleanedText), filters)
    if (!decision.forward) {
      console.log(
        `[index] Skipping message ${msg.id} in ${key}: ${decision.reason}; ${routeLogContext(route)}; ${messageLogContext(msg)}; ${linkLogContext(cleaned)}`,
      )
      state.setLastProcessed(key, msg.id)
      return undefined
    }

    let media: RawMessage['media'] = []
    if (msg.media) {
      const result = await downloadMedia(client, msg)
      if (result.status === 'downloaded') {
        media = [result.item]
        console.log(
          `[index] Downloaded media for message ${msg.id} in ${key}: kind=${result.item.kind} mediaType=${result.mediaType} path=${result.item.mediaPath}; ${routeLogContext(route)}; ${messageLogContext(msg)}; ${linkLogContext(cleaned)}`,
        )
      } else {
        const detail = result.error ? `${result.reason}: ${result.error}` : result.reason
        if (filters.mediaOnly) {
          if (shouldPublishCleanedTextThread(cleanedText)) {
            console.log(
              `[index] Ignoring unsupported media for long-text thread ${msg.id} in ${key}: reason=${result.status}; detail=${detail}; ${routeLogContext(route)}; ${messageLogContext(msg)}; ${linkLogContext(cleaned)}`,
            )
          } else {
            console.log(
              `[index] Skipping message ${msg.id} in ${key}: mediaOnly requires downloadable photo/video or long text after link removal; reason=${result.status}; detail=${detail}; ${routeLogContext(route)}; ${messageLogContext(msg)}; ${linkLogContext(cleaned)}`,
            )
            state.setLastProcessed(key, msg.id)
            return undefined
          }
        } else {
          console.log(
            `[index] Message ${msg.id} in ${key}: media not attached; reason=${result.status}; detail=${detail}; ${routeLogContext(route)}; ${messageLogContext(msg)}; ${linkLogContext(cleaned)}`,
          )
        }
      }
    }

    if (filters.mediaOnly && media.length === 0 && !shouldPublishCleanedTextThread(cleanedText)) {
      console.log(
        `[index] Skipping message ${msg.id} in ${key}: mediaOnly requires downloadable photo/video or long text after link removal; ${routeLogContext(route)}; ${messageLogContext(msg)}; ${linkLogContext(cleaned)}`,
      )
      state.setLastProcessed(key, msg.id)
      return undefined
    }

    if (cleanedText.length === 0 && media.length === 0) {
      console.log(
        `[index] Skipping message ${msg.id} in ${key}: empty after link removal; ${routeLogContext(route)}; ${messageLogContext(msg)}; ${linkLogContext(cleaned)}`,
      )
      state.setLastProcessed(key, msg.id)
      return undefined
    }

    return {
      sourceKey: key,
      messageId: msg.id,
      groupedId: msg.groupedId !== undefined && msg.groupedId !== null ? String(msg.groupedId) : undefined,
      text: cleanedText,
      media,
    }
  }

  async function processPending(runtime: RouteRuntime, pending: QueuedMessage[]): Promise<void> {
    if (pending.length === 0) return
    const route = runtime.route
    const target = routeToTarget(route, env.r2KeyPrefix)
    const rawMessages: RawMessage[] = []

    // Defense in depth: never build the same Telegram message twice in one
    // batch, even if a duplicate slipped past the enqueue-time dedupe.
    const seenInBatch = new Set<string>()
    const uniquePending = pending.filter((queued) => {
      const dedupeKey = `${queued.key}:${queued.msg.id}`
      if (seenInBatch.has(dedupeKey)) {
        console.warn(
          `[index] Dropping duplicate queued message ${queued.msg.id} in ${queued.key} within one batch; ${routeLogContext(route)}`,
        )
        return false
      }
      seenInBatch.add(dedupeKey)
      return true
    })

    for (const queued of uniquePending) {
      const raw = await buildRawMessage(runtime, queued)
      if (raw) rawMessages.push(raw)
    }

    const aggregated = aggregateAlbums(rawMessages)
    console.log(
      `[index] Flushed route batch: ${routeLogContext(route)} pendingCount=${pending.length} rawCount=${rawMessages.length} aggregatedCount=${aggregated.length}`,
    )
    const seenAggregated = new Set<string>()
    for (const agg of aggregated) {
      const key = agg.sourceKey
      // Never post the same representative message id twice in one batch.
      // last_processed is only updated after a post, so without this check
      // duplicate copies in the same batch would both publish.
      const aggKey = `${key}:${agg.messageId}`
      if (seenAggregated.has(aggKey)) {
        console.warn(
          `[index] Skipping duplicate aggregated message ${agg.messageId} in ${key}: already handled in this batch; ${routeLogContext(route)}`,
        )
        for (const item of agg.media) cleanupMedia(item)
        continue
      }
      seenAggregated.add(aggKey)
      let publishMessage: AggregatedMessage | undefined
      try {
        if (poster.isBudgetExceeded()) {
          console.warn(`[index] Monthly post budget exceeded; skipping message ${agg.messageId} in ${key}; ${routeLogContext(route)}`)
          for (const item of agg.media) cleanupMedia(item)
          state.setLastProcessed(key, agg.messageId)
          continue
        }
        publishMessage = await applyImageComment(route, env, agg)
        if (!publishMessage) {
          state.setLastProcessed(key, agg.messageId)
          continue
        }

        const result = await poster.postMessage(publishMessage, target)
        if (result) {
          console.log(
            `[index] Published message ${agg.messageId} in ${key}: postId=${result.post.id} status=${result.post.status ?? 'unknown'} parts=${result.partsCount} media=${result.mediaCount}; ${routeLogContext(route)}`,
          )
        } else {
          console.log(`[index] Nothing to publish for message ${agg.messageId} in ${key}; ${routeLogContext(route)}`)
        }
        state.setLastProcessed(key, agg.messageId)
      } catch (err) {
        console.error(`[index] Failed to post message ${agg.messageId} in ${key}: ${(err as Error).message}; ${routeLogContext(route)}`)
        if (err instanceof PosterError && !err.retryable) {
          console.error(`[index] Not retrying message ${agg.messageId} in ${key}: non-retryable poster error; ${routeLogContext(route)}`)
          for (const item of agg.media) cleanupMedia(item)
        } else {
          poster.enqueueForRetry(key, agg.messageId, publishMessage ?? agg, target)
          console.warn(`[index] Message ${agg.messageId} in ${key} was queued for retry; ${routeLogContext(route)}`)
        }
        state.setLastProcessed(key, agg.messageId)
      }
    }
  }

  function flushRuntime(runtime: RouteRuntime): void {
    const pending = runtime.pending
    runtime.pending = []
    runtime.flushTimer = undefined
    if (pending.length === 0) return

    runtime.chain = runtime.chain
      .catch((err) => console.error(`[index] Previous route queue error: ${(err as Error).message}; ${routeLogContext(runtime.route)}`))
      .then(() => processPending(runtime, pending))
      .catch((err) => console.error(`[index] Route queue error: ${(err as Error).message}; ${routeLogContext(runtime.route)}`))
  }

  function scheduleFlush(runtime: RouteRuntime): void {
    if (runtime.flushTimer) clearTimeout(runtime.flushTimer)
    runtime.flushTimer = setTimeout(() => flushRuntime(runtime), ALBUM_FLUSH_DELAY_MS)
  }

  /**
   * Single entry point into a route's pending queue. Both the live listener
   * and the reconcile poll feed this queue, and either can deliver a message
   * the other already queued (the reconcile poll regularly "finds" a message
   * seconds before the live listener delivers it, and mtcute can deliver one
   * update twice). Without dedupe here, the same Telegram message was posted
   * to X two or more times. Returns false when the message is a duplicate.
   */
  function enqueueMessage(runtime: RouteRuntime, queued: QueuedMessage): boolean {
    if (runtime.pending.some((item) => item.key === queued.key && item.msg.id === queued.msg.id)) {
      console.warn(
        `[index] Dropping duplicate delivery of message ${queued.msg.id} in ${queued.key}: already queued; ${routeLogContext(runtime.route)}`,
      )
      return false
    }
    runtime.pending.push(queued)
    return true
  }

  const reconcilingRoutes = new Set<string>()

  async function reconcileRuntime(runtime: RouteRuntime): Promise<void> {
    const sources = Array.isArray(runtime.route.telegram) ? runtime.route.telegram : [runtime.route.telegram]

    for (const source of sources) {
      const raw = typeof source === 'number' ? String(source) : source.trim()
      if (!/^-?\d+$/.test(raw)) continue // username sources aren't reconciled: no numeric key to look up last_processed against
      const chatId = Number(raw)
      const key = channelKey(chatId)

      const lastProcessed = state.getLastProcessed(key)
      if (lastProcessed === undefined) continue // never processed anything yet; live listener owns the first message

      let missed: Message[]
      try {
        const page = await client.getHistory(chatId, { minId: lastProcessed, limit: RECONCILE_FETCH_LIMIT })
        missed = [...page].reverse()
      } catch (err) {
        // The cached access_hash for this peer can go stale server-side, which otherwise
        // causes persistent CHANNEL_INVALID until the process restarts. Force a fresh peer
        // resolution and retry once before giving up.
        try {
          await client.resolvePeer(chatId, true)
          const page = await client.getHistory(chatId, { minId: lastProcessed, limit: RECONCILE_FETCH_LIMIT })
          missed = [...page].reverse()
        } catch (retryErr) {
          console.error(`[index] Reconcile poll failed to fetch history for ${key}: ${describeError(retryErr)}; ${routeLogContext(runtime.route)}`)
          continue
        }
      }

      if (missed.length === 0) continue

      console.warn(
        `[index] Reconcile poll found ${missed.length} message(s) the live listener missed in ${key} (lastProcessed=${lastProcessed}); ${routeLogContext(runtime.route)}`,
      )

      for (const msg of missed) {
        const cleaned = stripLinks(msg.text ?? '')
        enqueueMessage(runtime, { msg, key, cleaned, cleanedText: cleaned.text })
      }
      scheduleFlush(runtime)
    }
  }

  function runReconcilePass(): void {
    for (const runtime of runtimes.values()) {
      if (reconcilingRoutes.has(runtime.route.id)) continue
      reconcilingRoutes.add(runtime.route.id)
      reconcileRuntime(runtime)
        .catch((err) => console.error(`[index] Reconcile poll error: ${(err as Error).message}; ${routeLogContext(runtime.route)}`))
        .finally(() => reconcilingRoutes.delete(runtime.route.id))
    }
  }

  client.onNewMessage.add(async (msg) => {
    const runtime = findRuntime(msg)
    if (!runtime) return

    const key = channelKey(msg.chat.id)
    const lastProcessed = state.getLastProcessed(key)
    if (lastProcessed !== undefined && msg.id <= lastProcessed) return

    const cleaned = stripLinks(msg.text ?? '')
    const cleanedText = cleaned.text

    console.log(
      `[index] Received message ${msg.id} in ${key}; ${routeLogContext(runtime.route)}; ${messageLogContext(msg)}; ${linkLogContext(cleaned)}`,
    )

    if (enqueueMessage(runtime, { msg, key, cleaned, cleanedText })) {
      scheduleFlush(runtime)
    }
  })

  await client.start({
    phone: async () => {
      const { createInterface } = await import('node:readline/promises')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const phone = await rl.question('Enter your phone number: ')
      rl.close()
      return phone
    },
    code: async () => {
      const { createInterface } = await import('node:readline/promises')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const code = await rl.question('Enter the code you received: ')
      rl.close()
      return code
    },
    password: async () => {
      const { createInterface } = await import('node:readline/promises')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const pw = await rl.question('Enter your 2FA password: ')
      rl.close()
      return pw
    },
  })

  console.log(`[index] Telegram client started, listening for messages on ${app.routes.length} route(s)...`)

  poster.runDueR2Cleanups(app.routes).catch((err) => console.error(`[index] runDueR2Cleanups error: ${(err as Error).message}`))

  setInterval(() => {
    poster.runDueRetries(app.routes).catch((err) => console.error(`[index] runDueRetries error: ${(err as Error).message}`))
    poster.runDueR2Cleanups(app.routes).catch((err) => console.error(`[index] runDueR2Cleanups error: ${(err as Error).message}`))
  }, RETRY_POLL_INTERVAL_MS)

  runReconcilePass()
  setInterval(runReconcilePass, RECONCILE_POLL_INTERVAL_MS)

  process.on('SIGINT', () => {
    console.log('\n[index] Shutting down...')
    state.close()
    process.exit(0)
  })
}

cleanupAllMedia()
main().catch((err) => {
  console.error('[index] Fatal error:', err)
  process.exit(1)
})
