import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type { AlbumItem } from './transform.js'

export interface R2Config {
  accountId: string
  bucketName: string
  accessKeyId: string
  secretAccessKey: string
  publicBaseUrl: string
  endpoint?: string
  keyPrefix: string
}

export interface R2UploadedMedia {
  key: string
  url: string
  contentType: string
  sizeBytes: number
  kind: AlbumItem['kind']
}

const NON_RETRYABLE_R2_CODES = new Set([
  'NotEntitled',
  'AccessDenied',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'NoSuchBucket',
  'AccountProblem',
])

export class R2Error extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly statusCode?: number,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'R2Error'
  }
}

function extractR2ErrorCode(body: string): string | undefined {
  const match = body.match(/<Code>([^<]+)<\/Code>/)
  return match?.[1]?.trim()
}

function classifyR2Retryable(statusCode: number, code?: string): boolean {
  if (code && NON_RETRYABLE_R2_CODES.has(code)) return false
  if (statusCode === 401 || statusCode === 403 || statusCode === 404) return false
  if (statusCode === 429 || statusCode >= 500) return true
  return true
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

function hmacHex(key: Buffer | string, data: string): string {
  return createHmac('sha256', key).update(data).digest('hex')
}

function awsDate(date = new Date()): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  }
}

function encodeKeyForPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function normalizePrefix(prefix: string): string {
  return prefix
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^a-zA-Z0-9/_=-]/g, '-')
}

function contentTypeFor(kind: AlbumItem['kind'], filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (kind === 'video') return ext === '.mov' ? 'video/quicktime' : 'video/mp4'
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  return 'image/jpeg'
}

function publicUrl(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/+$/g, '')}/${encodeKeyForPath(key)}`
}

export class R2Client {
  private readonly endpoint: URL

  constructor(private readonly config: R2Config) {
    const endpoint = config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`
    this.endpoint = new URL(endpoint)
  }

  async uploadMediaFile(
    mediaPath: string,
    kind: AlbumItem['kind'],
    keyPrefixOverride?: string,
  ): Promise<R2UploadedMedia> {
    const body = readFileSync(mediaPath)
    const sizeBytes = statSync(mediaPath).size
    const contentType = contentTypeFor(kind, mediaPath)
    const key = this.createObjectKey(mediaPath, kind, keyPrefixOverride)

    await this.putObject(key, body, contentType)

    return {
      key,
      url: publicUrl(this.config.publicBaseUrl, key),
      contentType,
      sizeBytes,
      kind,
    }
  }

  private createObjectKey(mediaPath: string, kind: AlbumItem['kind'], keyPrefixOverride?: string): string {
    const prefix = normalizePrefix(keyPrefixOverride ?? this.config.keyPrefix) || 'telegram-to-x'
    const now = new Date()
    const yyyy = now.getUTCFullYear()
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0')
    const dd = String(now.getUTCDate()).padStart(2, '0')
    const ext = path.extname(mediaPath).toLowerCase() || (kind === 'video' ? '.mp4' : '.jpg')
    return `${prefix}/${yyyy}/${mm}/${dd}/${randomUUID()}${ext}`
  }

  /** Verifies bucket entitlement and credentials using a signed ListObjectsV2 query. */
  async verifyAccess(): Promise<void> {
    const canonicalUri = `/${encodeURIComponent(this.config.bucketName)}`
    const response = await this.signedFetch('GET', canonicalUri, 'list-type=2&max-keys=1', Buffer.alloc(0))
    if (!response.ok) {
      throw await this.buildR2Error(`R2 access check failed for bucket ${this.config.bucketName}`, response)
    }
  }

  /** Deletes an uploaded object from R2. Treats HTTP 404 as already cleaned up. */
  async deleteObject(key: string): Promise<void> {
    const canonicalUri = `/${encodeURIComponent(this.config.bucketName)}/${encodeKeyForPath(key)}`
    const response = await this.signedFetch('DELETE', canonicalUri, '', Buffer.alloc(0))
    if (response.status === 404) return
    if (!response.ok) {
      throw await this.buildR2Error(`R2 delete failed for ${key}`, response)
    }
  }

  private async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    const canonicalUri = `/${encodeURIComponent(this.config.bucketName)}/${encodeKeyForPath(key)}`
    const response = await this.signedFetch('PUT', canonicalUri, '', body, {
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Content-Type': contentType,
    })

    if (!response.ok) {
      throw await this.buildR2Error(`R2 upload failed for ${key}`, response)
    }
  }

  private async buildR2Error(prefix: string, response: Response): Promise<R2Error> {
    const text = await response.text().catch(() => '')
    const code = extractR2ErrorCode(text)
    return new R2Error(
      `${prefix} (HTTP ${response.status} ${response.statusText}): ${text}`,
      classifyR2Retryable(response.status, code),
      response.status,
      code,
    )
  }

  private async signedFetch(
    method: 'GET' | 'PUT' | 'DELETE',
    canonicalUri: string,
    queryString: string,
    body: Buffer,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const { amzDate, dateStamp } = awsDate()
    const payloadHash = sha256Hex(body)
    const host = this.endpoint.host
    const url = new URL(queryString ? `${canonicalUri}?${queryString}` : canonicalUri, this.endpoint)

    const allHeaders: Record<string, string> = {
      ...extraHeaders,
      Host: host,
      'X-Amz-Content-Sha256': payloadHash,
      'X-Amz-Date': amzDate,
    }
    const headerEntries = Object.entries(allHeaders)
      .map(([name, value]) => [name.toLowerCase(), value.trim()] as const)
      .sort(([a], [b]) => a.localeCompare(b))

    const canonicalHeaders = headerEntries.map(([name, value]) => `${name}:${value}\n`).join('')
    const signedHeaders = headerEntries.map(([name]) => name).join(';')
    const canonicalRequest = [
      method,
      canonicalUri,
      queryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n')

    const credentialScope = `${dateStamp}/auto/s3/aws4_request`
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n')

    const dateKey = hmac(`AWS4${this.config.secretAccessKey}`, dateStamp)
    const regionKey = hmac(dateKey, 'auto')
    const serviceKey = hmac(regionKey, 's3')
    const signingKey = hmac(serviceKey, 'aws4_request')
    const signature = hmacHex(signingKey, stringToSign)

    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`

    try {
      return await fetch(url, {
        method,
        headers: {
          ...allHeaders,
          Authorization: authorization,
        },
        body: method === 'GET' || method === 'DELETE' ? undefined : new Uint8Array(body),
      })
    } catch (err) {
      throw new R2Error(
        `R2 network error for ${canonicalUri}: ${err instanceof Error ? err.message : String(err)}`,
        true,
      )
    }
  }
}
