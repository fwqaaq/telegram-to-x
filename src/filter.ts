import type { FilterConfig } from './config.js'

/** Minimal shape of the info we need from an mtcute Message to run filters. */
export interface FilterableMessage {
  text: string
  senderId: number | undefined
  senderUsername: string | undefined
  isForwarded: boolean
  hasMedia: boolean
  isSticker: boolean
  isVoice: boolean
  isRoundVideo: boolean
  isPoll: boolean
}

export type FilterDecision =
  | { forward: true }
  | { forward: false; reason: string }

/**
 * Runs the filter chain described in the design doc:
 * 1. Skip stickers / voice / round video / polls outright.
 * 2. Skip forwarded messages if forwardedMessages === false.
 * 3. Sender allow-list (if configured).
 * 4. Keyword filter (if configured).
 * 5. mediaOnly: drop text-only messages when enabled.
 */
export function shouldForward(msg: FilterableMessage, filters: FilterConfig): FilterDecision {
  if (msg.isSticker) return { forward: false, reason: 'sticker' }
  if (msg.isVoice) return { forward: false, reason: 'voice message' }
  if (msg.isRoundVideo) return { forward: false, reason: 'round video' }
  if (msg.isPoll) return { forward: false, reason: 'poll' }

  if (msg.isForwarded && filters.forwardedMessages === false) {
    return { forward: false, reason: 'forwarded messages disabled' }
  }

  if (filters.allowedSenders.length > 0) {
    const allowed = filters.allowedSenders.some((s) => {
      if (typeof s === 'number') return s === msg.senderId
      const name = s.startsWith('@') ? s.slice(1) : s
      return name.toLowerCase() === (msg.senderUsername ?? '').toLowerCase()
    })
    if (!allowed) return { forward: false, reason: 'sender not in allow-list' }
  }

  if (filters.keywords.length > 0) {
    const haystack = msg.text.toLowerCase()
    const matched = filters.keywords.some((kw) => haystack.includes(kw.toLowerCase()))
    if (!matched) return { forward: false, reason: 'no keyword match' }
  }

  if (filters.mediaOnly && !msg.hasMedia) {
    return { forward: false, reason: 'mediaOnly: text-only message' }
  }

  return { forward: true }
}
