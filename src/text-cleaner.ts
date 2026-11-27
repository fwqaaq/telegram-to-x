/** Removes URLs from Telegram message text before filtering and posting. */
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|co|ai|app|dev|me|xyz|info|biz|cc|tv|gg|id|cn|uk|jp|kr|sg|de|fr|ru|us|top|site|online|store|link|news|blog|finance|today)(?:\/\S*)?/giu

export interface StripLinksResult {
  text: string
  linksRemoved: boolean
  originalLength: number
  cleanedLength: number
}

function normalizeWhitespaceAfterLinkRemoval(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function stripLinks(text: string): StripLinksResult {
  const originalLength = text.length
  const withoutLinks = text.replace(URL_PATTERN, '')
  const cleaned = normalizeWhitespaceAfterLinkRemoval(withoutLinks)
  return {
    text: cleaned,
    linksRemoved: cleaned !== text.trim(),
    originalLength,
    cleanedLength: cleaned.length,
  }
}
