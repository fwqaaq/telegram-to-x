/**
 * Long-text thread splitting using Twitter's official weighted-length algorithm
 * (CJK counts as 2, URLs are normalized to 23 chars), plus album aggregation.
 */
import twitterText from 'twitter-text'
const { parseTweet } = twitterText

export const TWEET_MAX_WEIGHT = 280
/** Reserve room for the " n/m" suffix we append to every thread part. */
const SUFFIX_RESERVE = 12

export interface AlbumItem {
  /** Local file path or buffer reference to the downloaded media. */
  mediaPath: string
  kind: 'photo' | 'video'
}

export interface RawMessage {
  /** Telegram source chat id string, used to isolate albums and state per source. */
  sourceKey: string
  messageId: number
  groupedId: string | undefined
  text: string
  media: AlbumItem[]
}

export interface AggregatedMessage {
  /** Telegram source chat id string for last_processed/retry/logging. */
  sourceKey: string
  /** Representative message id (first message of the album, or the message itself). */
  messageId: number
  text: string
  media: AlbumItem[]
}

/**
 * Groups consecutive raw messages from the same source that share the same
 * `groupedId` (Telegram album/media-group) into a single logical message.
 * Non-grouped messages pass through unchanged. Text is taken from whichever
 * item in the group has it (Telegram only attaches the caption to one item in
 * an album).
 */
export function aggregateAlbums(messages: RawMessage[]): AggregatedMessage[] {
  const byGroup = new Map<string, RawMessage[]>()
  const order: (RawMessage | string)[] = []

  // Drop exact duplicate copies of the same Telegram message (same source +
  // message id). The live listener and the reconcile poll can both deliver
  // the same message, and mtcute can deliver one update twice; without this,
  // a duplicate either posts twice or lands in an album with its media twice.
  const seenMessageIds = new Set<string>()
  const uniqueMessages = messages.filter((msg) => {
    const dedupeKey = `${msg.sourceKey}:${msg.messageId}`
    if (seenMessageIds.has(dedupeKey)) return false
    seenMessageIds.add(dedupeKey)
    return true
  })

  for (const msg of uniqueMessages) {
    if (msg.groupedId) {
      const groupKey = `${msg.sourceKey}:${msg.groupedId}`
      if (!byGroup.has(groupKey)) {
        byGroup.set(groupKey, [])
        order.push(groupKey)
      }
      byGroup.get(groupKey)!.push(msg)
    } else {
      order.push(msg)
    }
  }

  const result: AggregatedMessage[] = []
  for (const entry of order) {
    if (typeof entry === 'string') {
      const group = byGroup.get(entry)!
      const text = group.map((m) => m.text).find((t) => t.trim().length > 0) ?? ''
      const media = group.flatMap((m) => m.media)
      result.push({ sourceKey: group[0].sourceKey, messageId: group[0].messageId, text, media })
    } else {
      result.push({ sourceKey: entry.sourceKey, messageId: entry.messageId, text: entry.text, media: entry.media })
    }
  }
  return result
}

export function weightedLength(text: string): number {
  return parseTweet(text).weightedLength
}

export function fitsInSingleTweet(text: string): boolean {
  return weightedLength(text) <= TWEET_MAX_WEIGHT
}

/**
 * Splits `text` into an ordered array of thread parts, each within the
 * per-tweet weight budget (minus room for the " n/m" suffix). Breaks are
 * chosen at paragraph, then sentence, then word boundaries — never mid-word.
 * The numbering suffix is appended after the final part count is known.
 */
export function splitIntoThread(text: string): string[] {
  const trimmed = text.trim()
  if (trimmed.length === 0) return []
  if (fitsInSingleTweet(trimmed)) return [trimmed]

  const budget = TWEET_MAX_WEIGHT - SUFFIX_RESERVE
  const parts: string[] = []
  let remaining = trimmed

  while (remaining.length > 0) {
    if (weightedLength(remaining) <= budget) {
      parts.push(remaining.trim())
      break
    }
    const chunk = takeChunkWithinBudget(remaining, budget)
    parts.push(chunk.trim())
    remaining = remaining.slice(chunk.length).trim()
  }

  const total = parts.length
  return parts.map((p, i) => `${p} ${i + 1}/${total}`)
}

/** Finds the longest prefix of `text` that fits in `budget` weight, breaking
 *  at a paragraph, sentence, or word boundary (in that preference order). */
function takeChunkWithinBudget(text: string, budget: number): string {
  // Binary search the max prefix length whose weighted length <= budget.
  let lo = 1
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (weightedLength(text.slice(0, mid)) <= budget) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  const maxLen = lo
  if (maxLen >= text.length) return text

  const slice = text.slice(0, maxLen)

  const paragraphBreak = slice.lastIndexOf('\n\n')
  if (paragraphBreak > 0) return text.slice(0, paragraphBreak)

  const sentenceMatch = [...slice.matchAll(/[.!?。！？](\s|$)/g)]
  if (sentenceMatch.length > 0) {
    const last = sentenceMatch[sentenceMatch.length - 1]
    const end = (last.index ?? 0) + last[0].length
    if (end > 0) return text.slice(0, end)
  }

  const wordBreak = slice.lastIndexOf(' ')
  if (wordBreak > 0) return text.slice(0, wordBreak)

  // No good boundary found (e.g. one giant CJK block) — hard cut.
  return slice
}
