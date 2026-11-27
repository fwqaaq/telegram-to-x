/**
 * Downloads Telegram message media (photos/videos) to a local temp directory
 * so they can be uploaded to Cloudflare R2 and attached to Buffer posts. Uses mtcute's `downloadToFile`.
 */
import { mkdirSync, existsSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import type { TelegramClient } from '@mtcute/node'
import type { Message } from '@mtcute/node'
import { DATA_DIR } from './config.js'
import type { AlbumItem } from './transform.js'

const MEDIA_DIR = path.join(DATA_DIR, 'media-tmp')

/** Conservative downstream X/Twitter media limits enforced before R2 upload. */
const MAX_PHOTO_BYTES = 5 * 1024 * 1024
const MAX_VIDEO_BYTES = 512 * 1024 * 1024
/** X/Twitter image posts support up to 4 images; videos are handled one at a time. */
export const MAX_IMAGES_PER_POST = 4

export type MediaSkipReason = 'missing' | 'unsupported' | 'too_large' | 'failed'

export type MediaDownloadResult =
  | {
      status: 'downloaded'
      item: AlbumItem
      mediaType: string
      sizeBytes: number
    }
  | {
      status: MediaSkipReason
      mediaType: string
      reason: string
      sizeBytes?: number
      error?: string
    }

function ensureMediaDir(): void {
  if (!existsSync(MEDIA_DIR)) mkdirSync(MEDIA_DIR, { recursive: true })
}

/**
 * Extracts the downloadable media kind + rough byte size from a message,
 * if any. Returns undefined for messages without photo/video media.
 */
export function detectMedia(msg: Message): { kind: 'photo' | 'video'; sizeBytes: number } | undefined {
  const media = msg.media
  if (!media) return undefined

  if (media.type === 'photo') {
    const thumbs = media.thumbnails ?? []
    const largest = thumbs.length > 0 ? thumbs[thumbs.length - 1] : undefined
    const raw = largest?.raw as { size?: number } | undefined
    return { kind: 'photo', sizeBytes: raw?.size ?? 0 }
  }

  if (media.type === 'video') {
    return { kind: 'video', sizeBytes: media.fileSize ?? 0 }
  }

  return undefined
}

function mediaTypeOf(msg: Message): string {
  return msg.media?.type ?? 'none'
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

function mediaCapBytes(kind: AlbumItem['kind']): number {
  return kind === 'photo' ? MAX_PHOTO_BYTES : MAX_VIDEO_BYTES
}

function tooLargeReason(kind: AlbumItem['kind'], sizeBytes: number, cap: number): string {
  return `${kind} is too large: ${sizeBytes} bytes > ${cap} bytes`
}

/**
 * Downloads a single message's publishable media to disk, enforcing
 * conservative per-media limits before R2 upload. Non-photo/video Telegram
 * media is reported with a concrete skip reason so `mediaOnly` callers can
 * skip clearly instead of silently degrading to text-only publishing.
 */
export async function downloadMedia(
  client: TelegramClient,
  msg: Message,
): Promise<MediaDownloadResult> {
  const mediaType = mediaTypeOf(msg)
  if (!msg.media) {
    return { status: 'missing', mediaType, reason: 'message has no media' }
  }

  const info = detectMedia(msg)
  if (!info) {
    return {
      status: 'unsupported',
      mediaType,
      reason: `unsupported Telegram media type: ${mediaType}`,
    }
  }

  const cap = mediaCapBytes(info.kind)
  if (info.kind === 'video' && info.sizeBytes > cap) {
    return {
      status: 'too_large',
      mediaType,
      reason: tooLargeReason(info.kind, info.sizeBytes, cap),
      sizeBytes: info.sizeBytes,
    }
  }

  ensureMediaDir()
  const ext = info.kind === 'photo' ? 'jpg' : 'mp4'
  const filePath = path.join(MEDIA_DIR, `${msg.id}-${Date.now()}.${ext}`)

  try {
    await client.downloadToFile(filePath, msg.media as never)
  } catch (err) {
    rmSync(filePath, { force: true })
    return {
      status: 'failed',
      mediaType,
      reason: `failed to download ${info.kind}`,
      error: describeError(err),
    }
  }

  let actualSizeBytes: number
  try {
    actualSizeBytes = statSync(filePath).size
  } catch (err) {
    rmSync(filePath, { force: true })
    return {
      status: 'failed',
      mediaType,
      reason: `failed to stat downloaded ${info.kind}`,
      error: describeError(err),
    }
  }

  if (actualSizeBytes > cap) {
    rmSync(filePath, { force: true })
    return {
      status: 'too_large',
      mediaType,
      reason: tooLargeReason(info.kind, actualSizeBytes, cap),
      sizeBytes: actualSizeBytes,
    }
  }

  return { status: 'downloaded', item: { mediaPath: filePath, kind: info.kind }, mediaType, sizeBytes: actualSizeBytes }
}

/** Removes a previously downloaded media file. Safe to call if it's already gone. */
export function cleanupMedia(item: AlbumItem): void {
  try {
    rmSync(item.mediaPath, { force: true })
  } catch {
    // best-effort cleanup; ignore errors
  }
}

/** Removes all files in the media temp directory. Useful on startup/shutdown. */
export function cleanupAllMedia(): void {
  if (existsSync(MEDIA_DIR)) {
    rmSync(MEDIA_DIR, { recursive: true, force: true })
  }
}
