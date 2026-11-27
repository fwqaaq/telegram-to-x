/**
 * Sends short Buffer post(s) to verify configured route permissions. Use
 * addToQueue first to avoid immediate X posting.
 *
 * Usage:
 *   pnpm buffer:test-post -- --route channel_a
 *   pnpm buffer:test-post -- --all
 */
import 'dotenv/config'
import { BufferClient } from '../src/buffer-client.js'
import { loadAppConfig, type RouteConfig } from '../src/config.js'

function readRouteArg(argv: string[]): string | undefined {
  const inline = argv.find((arg) => arg.startsWith('--route='))
  if (inline) return inline.slice('--route='.length)
  const index = argv.indexOf('--route')
  if (index >= 0) return argv[index + 1]
  return undefined
}

function selectRoutes(routes: RouteConfig[]): RouteConfig[] {
  const argv = process.argv.slice(2)
  const routeId = readRouteArg(argv)
  const all = argv.includes('--all')

  if (routeId && all) throw new Error('Use either --route <id> or --all, not both')
  if (routeId) {
    const route = routes.find((candidate) => candidate.id === routeId)
    if (!route) throw new Error(`Unknown route id: ${routeId}. Available routes: ${routes.map((r) => r.id).join(', ')}`)
    return [route]
  }
  if (all) return routes
  if (routes.length === 1) return routes
  throw new Error(
    `Multiple routes configured. Use --route <id> or --all. Available routes: ${routes.map((route) => route.id).join(', ')}`,
  )
}

async function testRoute(route: RouteConfig): Promise<void> {
  const client = new BufferClient(route.bufferApiKey)
  const text = `telegram-to-x Buffer permission test route=${route.id} ${new Date().toISOString()}`

  console.log(
    `[buffer-test-post] Creating short test post: routeId=${route.id} bufferApiKeyEnv=${route.bufferApiKeyEnv} channelId=${route.bufferChannelId} mode=${route.bufferPostMode} textLength=${text.length}`,
  )
  const post = await client.createPost({
    channelId: route.bufferChannelId,
    text,
    schedulingType: 'automatic',
    mode: route.bufferPostMode,
    assets: [],
  })
  console.log(
    `[buffer-test-post] Success: routeId=${route.id} postId=${post.id} status=${post.status ?? 'unknown'} dueAt=${post.dueAt ?? 'none'}`,
  )
}

async function main(): Promise<void> {
  const app = loadAppConfig()
  const routes = selectRoutes(app.routes)
  for (const route of routes) {
    await testRoute(route)
  }
}

main().catch((err) => {
  console.error(`[buffer-test-post] ${(err as Error).message}`)
  process.exit(1)
})
