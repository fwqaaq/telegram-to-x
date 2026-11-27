/**
 * OpenAI-compatible image comment generation using Chat Completions.
 * This intentionally uses native fetch to match the rest of the project and
 * to support local OpenAI-compatible proxies such as sub2api.
 */
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'

export interface ImageCommentClientConfig {
  apiKey: string
  model: string
  baseUrl: string
}

export interface GenerateImageCommentOptions extends ImageCommentClientConfig {
  prompt: string
  imagePaths: string[]
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>
    }
  }>
  error?: {
    message?: string
  }
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>
    }
  }>
  error?: {
    message?: string
  }
}

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

function mimeTypeForPath(imagePath: string): string {
  return MIME_BY_EXT[path.extname(imagePath).toLowerCase()] ?? 'image/jpeg'
}

/**
 * Appended to every prompt so models that draft multiple candidates
 * internally (e.g. "generate 10, then output only the best one") are
 * structurally forced to emit a single field instead of leaking the
 * whole draft list/reasoning into the visible output.
 */
const JSON_OUTPUT_INSTRUCTION =
  'Respond with a single JSON object only, no markdown code fences and no text before or after it: {"comment": "<the one final comment text>"}.'

function buildPrompt(prompt: string): string {
  return `${prompt}\n\n${JSON_OUTPUT_INSTRUCTION}`
}

/** Extracts the `comment` field from a JSON-instructed model reply, tolerating
 *  code fences or stray prose around the JSON; falls back to the raw text if
 *  the model didn't comply. */
function parseStructuredComment(raw: string): string {
  const candidates = [raw]
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) candidates.unshift(fenced[1])
  const braced = raw.match(/\{[\s\S]*\}/)
  if (braced) candidates.push(braced[0])

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate.trim()) as { comment?: unknown }
      if (typeof parsed.comment === 'string' && parsed.comment.trim().length > 0) {
        return parsed.comment.trim()
      }
    } catch {
      continue
    }
  }
  return raw.trim()
}

function imageContentPart(imagePath: string): { type: 'image_url'; image_url: { url: string } } {
  const base64 = readFileSync(imagePath).toString('base64')
  return {
    type: 'image_url',
    image_url: {
      url: `data:${mimeTypeForPath(imagePath)};base64,${base64}`,
    },
  }
}

function extractContent(body: ChatCompletionResponse): string {
  const content = body.choices?.[0]?.message?.content
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map((part) => part.text ?? '')
      .join('')
      .trim()
  }
  return ''
}

function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/g, '')
  return /\/chat\/completions$/i.test(trimmed) ? trimmed : `${trimmed}/chat/completions`
}

function isOpenAICompatibleUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.replace(/\/+$/g, '')
  return /\/v1(?:\/chat\/completions)?$/i.test(trimmed)
}

function geminiNativeUrl(baseUrl: string, model: string): string {
  const trimmed = baseUrl.replace(/\/+$/g, '').replace(/\/v1beta$/i, '')
  return `${trimmed}/v1beta/models/${model}:generateContent`
}

async function generateChatCompletionsImageComment(
  opts: GenerateImageCommentOptions,
  providerLabel: string,
): Promise<string> {
  const imagePaths = opts.imagePaths.filter((imagePath) => statSync(imagePath).isFile())
  if (imagePaths.length === 0) throw new Error(`No image files provided for ${providerLabel} image comment`)

  let response: Response
  try {
    response = await fetch(chatCompletionsUrl(opts.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify({
        model: opts.model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: buildPrompt(opts.prompt) },
              ...imagePaths.map(imageContentPart),
            ],
          },
        ],
        max_tokens: 220,
      }),
    })
  } catch (err) {
    throw new Error(`${providerLabel} image comment network error: ${describeError(err)}`)
  }

  const responseText = await response.text()
  let body: ChatCompletionResponse
  try {
    body = JSON.parse(responseText) as ChatCompletionResponse
  } catch {
    throw new Error(
      `${providerLabel} image comment returned non-JSON response: HTTP ${response.status} ${response.statusText}: ${responseText.slice(0, 500)}`,
    )
  }

  if (!response.ok) {
    throw new Error(
      `${providerLabel} image comment failed: ${body.error?.message ?? `HTTP ${response.status} ${response.statusText}`}`,
    )
  }

  const comment = parseStructuredComment(extractContent(body))
  if (comment.length === 0) throw new Error(`${providerLabel} image comment returned empty content`)
  return comment
}

export async function generateImageComment(opts: GenerateImageCommentOptions): Promise<string> {
  return generateChatCompletionsImageComment(opts, 'OpenAI')
}

function extractGeminiContent(body: GeminiGenerateContentResponse): string {
  const parts = body.candidates?.[0]?.content?.parts
  if (!Array.isArray(parts)) return ''
  return parts
    .map((part) => part.text ?? '')
    .join('')
    .trim()
}

export async function generateImageCommentGemini(opts: GenerateImageCommentOptions): Promise<string> {
  if (isOpenAICompatibleUrl(opts.baseUrl)) {
    return generateChatCompletionsImageComment(opts, 'Gemini')
  }

  const imagePaths = opts.imagePaths.filter((imagePath) => statSync(imagePath).isFile())
  if (imagePaths.length === 0) throw new Error('No image files provided for Gemini image comment')

  let response: Response
  try {
    response = await fetch(geminiNativeUrl(opts.baseUrl, opts.model), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': opts.apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: buildPrompt(opts.prompt) },
              ...imagePaths.map((imagePath) => ({
                inline_data: {
                  mime_type: mimeTypeForPath(imagePath),
                  data: readFileSync(imagePath).toString('base64'),
                },
              })),
            ],
          },
        ],
      }),
    })
  } catch (err) {
    throw new Error(`Gemini image comment network error: ${describeError(err)}`)
  }

  const responseText = await response.text()
  let body: GeminiGenerateContentResponse
  try {
    body = JSON.parse(responseText) as GeminiGenerateContentResponse
  } catch {
    throw new Error(`Gemini image comment returned non-JSON response: HTTP ${response.status} ${response.statusText}: ${responseText.slice(0, 500)}`)
  }

  if (!response.ok) {
    throw new Error(`Gemini image comment failed: ${body.error?.message ?? `HTTP ${response.status} ${response.statusText}`}`)
  }

  const comment = parseStructuredComment(extractGeminiContent(body))
  if (comment.length === 0) throw new Error('Gemini image comment returned empty content')
  return comment
}
