export type BufferPostMode = 'addToQueue' | 'shareNow' | 'shareNext'

export type BufferAssetInput =
  | { image: { url: string } }
  | { video: { url: string } }

export interface BufferThreadItemInput {
  text: string
  assets: BufferAssetInput[]
}

export interface BufferCreatePostInput {
  channelId: string
  text: string
  schedulingType: 'automatic'
  mode: BufferPostMode
  assets: BufferAssetInput[]
  metadata?: {
    twitter?: {
      thread: BufferThreadItemInput[]
    }
  }
}

export interface BufferPostResult {
  id: string
  text?: string | null
  status?: string | null
  dueAt?: string | null
  error?: {
    message?: string | null
  } | null
}

export interface BufferOrganization {
  id: string
}

export interface BufferChannel {
  id: string
  name: string | null
  displayName: string | null
  service: string
  isQueuePaused: boolean
  isDisconnected?: boolean
  isLocked?: boolean
}

interface GraphQLErrorShape {
  message?: string
  extensions?: {
    code?: string
    [key: string]: unknown
  }
}

interface GraphQLResponse<T> {
  data?: T
  errors?: GraphQLErrorShape[]
}

export class BufferApiError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'BufferApiError'
  }
}

function isUnauthorizedCode(code: string | undefined): boolean {
  return code === 'UNAUTHORIZED' || code === 'UnauthorizedError' || code === 'FORBIDDEN'
}

function classifyRetryable(code: string | undefined, httpStatus?: number): boolean {
  if (httpStatus === 429 || code === 'RATE_LIMIT_EXCEEDED') return true
  if (httpStatus !== undefined && httpStatus >= 500) return true
  if (code === 'UNEXPECTED') return true
  if (isUnauthorizedCode(code) || code === 'NOT_FOUND') return false
  return true
}

export function summarizeCreatePostInput(input: BufferCreatePostInput): string {
  return [
    `channelId=${input.channelId}`,
    `mode=${input.mode}`,
    `textLength=${input.text.length}`,
    `threadCount=${input.metadata?.twitter?.thread.length ?? 1}`,
    `assetCount=${input.assets.length}`,
  ].join(' ')
}

export function bufferAuthorizationHint(): string {
  return [
    'Check that BUFFER_API_KEY belongs to the Buffer account that owns this channel.',
    'Check that BUFFER_CHANNEL_ID is listed by `pnpm buffer:channels`.',
    'Check that the Buffer user/API key has permission to create posts for this channel.',
    'Check that the X/Twitter channel is still connected in Buffer.',
  ].join(' ')
}

export class BufferClient {
  constructor(private readonly apiKey: string) {}

  async request<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let response: Response
    try {
      response = await fetch('https://api.buffer.com', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({ query, variables }),
      })
    } catch (err) {
      throw new BufferApiError(`Buffer API network error: ${(err as Error).message}`, true)
    }

    let result: GraphQLResponse<T>
    try {
      result = (await response.json()) as GraphQLResponse<T>
    } catch (err) {
      const body = await response.text().catch(() => '')
      throw new BufferApiError(
        `Buffer API returned non-JSON response (HTTP ${response.status}): ${body || (err as Error).message}`,
        classifyRetryable(undefined, response.status),
      )
    }

    if (!response.ok || result.errors?.length) {
      const first = result.errors?.[0]
      const code = first?.extensions?.code
      const message = first?.message ?? `HTTP ${response.status}`
      throw new BufferApiError(
        `Buffer API error${code ? ` (${code})` : ''}: ${message}${isUnauthorizedCode(code) ? `. ${bufferAuthorizationHint()}` : ''}`,
        classifyRetryable(code, response.status),
        code,
      )
    }

    if (!result.data) {
      throw new BufferApiError('Buffer API response did not contain data', true)
    }

    return result.data
  }

  async createPost(input: BufferCreatePostInput): Promise<BufferPostResult> {
    const data = await this.request<{
      createPost:
        | { __typename: 'PostActionSuccess'; post: BufferPostResult }
        | { __typename: string; message: string }
    }>(
      `mutation CreatePost($input: CreatePostInput!) {
        createPost(input: $input) {
          __typename
          ... on PostActionSuccess {
            post {
              id
              text
              status
              dueAt
              error {
                message
              }
            }
          }
          ... on MutationError {
            message
          }
        }
      }`,
      { input },
    )

    if ('post' in data.createPost) return data.createPost.post

    const code = data.createPost.__typename
    throw new BufferApiError(
      `Buffer createPost failed (${code}): ${data.createPost.message}. Input summary: ${summarizeCreatePostInput(input)}${isUnauthorizedCode(code) ? `. ${bufferAuthorizationHint()}` : ''}`,
      classifyRetryable(code),
      code,
    )
  }

  async getPost(postId: string): Promise<BufferPostResult | null> {
    try {
      const data = await this.request<{ post: BufferPostResult | null }>(
        `query GetPost($id: PostId!) {
          post(input: { id: $id }) {
            id
            text
            status
            dueAt
            error {
              message
            }
          }
        }`,
        { id: postId },
      )
      return data.post ?? null
    } catch (err) {
      if (err instanceof BufferApiError && err.code === 'NOT_FOUND') {
        return null
      }
      throw err
    }
  }

  async listOrganizations(): Promise<BufferOrganization[]> {
    const data = await this.request<{ account: { organizations: BufferOrganization[] } }>(
      `query GetOrganizations {
        account {
          organizations {
            id
          }
        }
      }`,
    )
    return data.account.organizations
  }

  async listChannels(organizationId: string): Promise<BufferChannel[]> {
    const data = await this.request<{ channels: BufferChannel[] }>(
      `query GetChannels($organizationId: OrganizationId!) {
        channels(input: { organizationId: $organizationId }) {
          id
          name
          displayName
          service
          isQueuePaused
          isDisconnected
          isLocked
        }
      }`,
      { organizationId },
    )
    return data.channels
  }
}
