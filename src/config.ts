import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import 'dotenv/config'
import type { BufferPostMode } from './buffer-client.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

export interface FilterConfig {
  keywords: string[]
  allowedSenders: (string | number)[]
  mediaOnly: boolean
  forwardedMessages: boolean
}

export interface ImageCommentConfig {
  enabled: boolean
  prompt: string
}

export interface RouteConfig {
  id: string
  telegram: string | number | (string | number)[]
  bufferApiKeyEnv: string
  bufferApiKey: string
  bufferChannelId: string
  bufferPostMode: BufferPostMode
  r2KeyPrefix?: string
  filters: FilterConfig
  imageComment: ImageCommentConfig
}

export interface AppConfig {
  routes: RouteConfig[]
  /** Legacy compatibility: Telegram sources derived from routes. */
  channels: (string | number)[]
  filters: FilterConfig
  imageComment: ImageCommentConfig
  monthlyPostBudget: number
}

export interface EnvConfig {
  tgApiId: number
  tgApiHash: string
  r2AccountId: string
  r2BucketName: string
  r2AccessKeyId: string
  r2SecretAccessKey: string
  r2PublicBaseUrl: string
  r2Endpoint?: string
  r2KeyPrefix: string
  openaiApiKey?: string
  openaiModel: string
  openaiBaseUrl: string
  geminiApiKey?: string
  geminiModel: string
  geminiBaseUrl: string
}

function parseBufferPostMode(value: string | undefined, label = 'BUFFER_POST_MODE'): BufferPostMode {
  const mode = value || 'addToQueue'
  if (mode === 'addToQueue' || mode === 'shareNow' || mode === 'shareNext') {
    return mode
  }
  throw new Error(`${label} must be one of: addToQueue, shareNow, shareNext`)
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
  return value.trim()
}

function requireTelegram(value: unknown, label: string): string | number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  throw new Error(`${label} must be a Telegram @username or numeric chat id`)
}

function requireTelegramSources(value: unknown, label: string): string | number | (string | number)[] {
  if (Array.isArray(value)) {
    if (value.length === 0) throw new Error(`${label} must not be an empty array`)
    return value.map((item, index) => requireTelegram(item, `${label}[${index}]`))
  }
  return requireTelegram(value, label)
}

function normalizeLegacyRouteId(source: string | number, index: number): string {
  const base = String(source)
    .replace(/^@/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '')
  return `legacy_${base || index + 1}`
}

function parseFilters(rawFilters: any, defaults?: FilterConfig): FilterConfig {
  return {
    keywords: Array.isArray(rawFilters?.keywords) ? rawFilters.keywords : (defaults?.keywords ?? []),
    allowedSenders: Array.isArray(rawFilters?.allowedSenders)
      ? rawFilters.allowedSenders
      : (defaults?.allowedSenders ?? []),
    mediaOnly: rawFilters?.mediaOnly !== undefined ? Boolean(rawFilters.mediaOnly) : (defaults?.mediaOnly ?? false),
    forwardedMessages: rawFilters?.forwardedMessages !== undefined
      ? Boolean(rawFilters.forwardedMessages)
      : (defaults?.forwardedMessages ?? true),
  }
}

function parseImageComment(rawImageComment: any, defaults?: ImageCommentConfig): ImageCommentConfig {
  return {
    enabled: rawImageComment?.enabled !== undefined
      ? Boolean(rawImageComment.enabled)
      : (defaults?.enabled ?? false),
    prompt: rawImageComment?.prompt !== undefined
      ? requireString(rawImageComment.prompt, 'imageComment.prompt')
      : (defaults?.prompt ?? 'Write one short, punchy comment about this image.'),
  }
}

function parseOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined
  return requireString(value, label)
}

function parseMonthlyPostBudget(value: unknown): number {
  if (value === null) return Number.POSITIVE_INFINITY
  return Number.isFinite(value) ? value as number : 500
}

function parseRoutes(raw: any, defaultFilters: FilterConfig, defaultImageComment: ImageCommentConfig): RouteConfig[] {
  if (Array.isArray(raw.routes) && raw.routes.length > 0) {
    const seen = new Set<string>()
    return raw.routes.map((route: any, index: number) => {
      const label = `config.json routes[${index}]`
      const id = requireString(route?.id, `${label}.id`)
      if (seen.has(id)) throw new Error(`config.json: duplicate route id "${id}"`)
      seen.add(id)

      const telegram = requireTelegramSources(route?.telegram, `${label}.telegram`)
      const bufferApiKeyEnv = requireString(route?.bufferApiKeyEnv, `${label}.bufferApiKeyEnv`)
      const bufferChannelId = requireString(route?.bufferChannelId, `${label}.bufferChannelId`)
      const bufferPostMode = parseBufferPostMode(route?.bufferPostMode, `${label}.bufferPostMode`)
      const bufferApiKey = requireEnv(bufferApiKeyEnv)
      const r2KeyPrefix = parseOptionalString(route?.r2KeyPrefix, `${label}.r2KeyPrefix`)
      const filters = parseFilters(route?.filters, defaultFilters)
      const imageComment = parseImageComment(route?.imageComment, defaultImageComment)

      return {
        id,
        telegram,
        bufferApiKeyEnv,
        bufferApiKey,
        bufferChannelId,
        bufferPostMode,
        r2KeyPrefix,
        filters,
        imageComment,
      }
    })
  }

  if (!Array.isArray(raw.channels) || raw.channels.length === 0) {
    throw new Error('config.json: either "routes" or legacy "channels" must be a non-empty array')
  }

  const bufferApiKey = requireEnv('BUFFER_API_KEY')
  const bufferChannelId = requireEnv('BUFFER_CHANNEL_ID')
  const bufferPostMode = parseBufferPostMode(process.env.BUFFER_POST_MODE)
  const seen = new Set<string>()

  return raw.channels.map((source: unknown, index: number) => {
    const telegram = requireTelegram(source, `config.json channels[${index}]`)
    let id = normalizeLegacyRouteId(telegram, index)
    while (seen.has(id)) id = `${id}_${index + 1}`
    seen.add(id)
    return {
      id,
      telegram,
      bufferApiKeyEnv: 'BUFFER_API_KEY',
      bufferApiKey,
      bufferChannelId,
      bufferPostMode,
      filters: defaultFilters,
      imageComment: defaultImageComment,
    }
  })
}

export function loadAppConfig(): AppConfig {
  const configPath = path.join(ROOT, 'config.json')
  if (!existsSync(configPath)) {
    throw new Error(
      `Missing config.json at ${configPath}. Copy config.example.json to config.json and edit it.`,
    )
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf-8'))

  const filters = parseFilters(raw.filters)
  const imageComment = parseImageComment(raw.imageComment)

  const routes = parseRoutes(raw, filters, imageComment)
  const monthlyPostBudget = parseMonthlyPostBudget(raw.monthlyPostBudget)

  return {
    routes,
    channels: routes.flatMap((route) => Array.isArray(route.telegram) ? route.telegram : [route.telegram]),
    filters,
    imageComment,
    monthlyPostBudget,
  }
}

function requireHttpsUrl(name: string, value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} must be a valid URL`)
  }
  if (url.protocol !== 'https:') throw new Error(`${name} must use https://`)
  return value.replace(/\/+$/g, '')
}

function loadEnvConfig(): EnvConfig {
  const {
    TG_API_ID,
    TG_API_HASH,
    R2_ACCOUNT_ID,
    R2_BUCKET_NAME,
    R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY,
    R2_PUBLIC_BASE_URL,
    R2_ENDPOINT,
    R2_KEY_PREFIX,
    OPENAI_API_KEY,
    OPENAI_MODEL,
    OPENAI_BASE_URL,
    GEMINI_API_KEY,
    GEMINI_MODEL,
    GOOGLE_GEMINI_BASE_URL,
  } = process.env

  const missing: string[] = []
  if (!TG_API_ID) missing.push('TG_API_ID')
  if (!TG_API_HASH) missing.push('TG_API_HASH')
  if (!R2_ACCOUNT_ID) missing.push('R2_ACCOUNT_ID')
  if (!R2_BUCKET_NAME) missing.push('R2_BUCKET_NAME')
  if (!R2_ACCESS_KEY_ID) missing.push('R2_ACCESS_KEY_ID')
  if (!R2_SECRET_ACCESS_KEY) missing.push('R2_SECRET_ACCESS_KEY')
  if (!R2_PUBLIC_BASE_URL) missing.push('R2_PUBLIC_BASE_URL')

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill it in.`,
    )
  }

  const tgApiId = Number(TG_API_ID)
  if (!Number.isFinite(tgApiId)) {
    throw new Error('TG_API_ID must be a number')
  }

  return {
    tgApiId,
    tgApiHash: TG_API_HASH!,
    r2AccountId: R2_ACCOUNT_ID!,
    r2BucketName: R2_BUCKET_NAME!,
    r2AccessKeyId: R2_ACCESS_KEY_ID!,
    r2SecretAccessKey: R2_SECRET_ACCESS_KEY!,
    r2PublicBaseUrl: requireHttpsUrl('R2_PUBLIC_BASE_URL', R2_PUBLIC_BASE_URL!),
    r2Endpoint: R2_ENDPOINT ? requireHttpsUrl('R2_ENDPOINT', R2_ENDPOINT) : undefined,
    r2KeyPrefix: R2_KEY_PREFIX || 'telegram-to-x',
    openaiApiKey: OPENAI_API_KEY,
    openaiModel: OPENAI_MODEL || 'gpt-4o-mini',
    openaiBaseUrl: (OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/g, ''),
    geminiApiKey: GEMINI_API_KEY,
    geminiModel: GEMINI_MODEL || 'gemini-3.1-pro',
    geminiBaseUrl: (GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/g, ''),
  }
}

export const ROOT_DIR = ROOT
export const DATA_DIR = path.join(ROOT, 'data')

let cachedApp: AppConfig | undefined
let cachedEnv: EnvConfig | undefined

export function loadConfig(): { app: AppConfig; env: EnvConfig } {
  if (!cachedApp) cachedApp = loadAppConfig()
  if (!cachedEnv) cachedEnv = loadEnvConfig()
  if (
    cachedApp.routes.some((route) => route.imageComment.enabled) &&
    !cachedEnv.openaiApiKey &&
    !cachedEnv.geminiApiKey
  ) {
    throw new Error('OPENAI_API_KEY or GEMINI_API_KEY is required when any route imageComment.enabled is true')
  }
  return { app: cachedApp, env: cachedEnv }
}
