/**
 * Lists Buffer organizations and channels for every configured route so you can
 * verify each route's Buffer API key can access its Buffer channel id.
 *
 * Usage:
 *   pnpm buffer:channels
 *   BUFFER_ORGANIZATION_ID=... pnpm buffer:channels
 */
import 'dotenv/config'
import { BufferClient } from '../src/buffer-client.js'
import { loadAppConfig, type RouteConfig } from '../src/config.js'

function routesForApiEnv(
  routes: RouteConfig[],
  envName: string,
): RouteConfig[] {
  return routes.filter((route) => route.bufferApiKeyEnv === envName)
}

async function main(): Promise<void> {
  const app = loadAppConfig()
  const routesByApiEnv = new Map<string, RouteConfig[]>()
  for (const route of app.routes) {
    const list = routesByApiEnv.get(route.bufferApiKeyEnv) ?? []
    list.push(route)
    routesByApiEnv.set(route.bufferApiKeyEnv, list)
  }

  for (const [apiEnv, routes] of routesByApiEnv) {
    const apiKey = process.env[apiEnv]
    if (!apiKey) throw new Error(`Missing ${apiEnv}`)

    console.log(`\nBuffer API key env: ${apiEnv}`)
    console.log(
      `Routes: ${routes.map((route) => `${route.id}->${route.bufferChannelId}`).join(', ')}`,
    )

    const client = new BufferClient(apiKey)
    const organizations = process.env.BUFFER_ORGANIZATION_ID
      ? [{ id: process.env.BUFFER_ORGANIZATION_ID }]
      : await client.listOrganizations()

    if (organizations.length === 0) {
      console.log('  No Buffer organizations found for this API key.')
      continue
    }

    const accessibleIds = new Set<string>()
    for (const org of organizations) {
      console.log(`  Organization: ${org.id}`)
      const channels = await client.listChannels(org.id)
      for (const channel of channels) {
        accessibleIds.add(channel.id)
        const routeMatches = routesForApiEnv(app.routes, apiEnv).filter(
          (route) => route.bufferChannelId === channel.id,
        )
        const xMarker =
          channel.service === 'twitter' || channel.service === 'x'
            ? '  <-- X/Twitter'
            : ''
        const routeMarker =
          routeMatches.length > 0
            ? `  <-- route ${routeMatches.map((route) => route.id).join(',')}`
            : ''
        const channelName = channel.displayName ?? channel.name ?? '(unnamed)'
        const flags = [
          `queuePaused=${channel.isQueuePaused}`,
          `disconnected=${channel.isDisconnected ?? false}`,
          `locked=${channel.isLocked ?? false}`,
        ].join(' ')
        console.log(
          `    ${channel.id} | ${channel.service} | ${channelName} | ${flags}${xMarker}${routeMarker}`,
        )
      }
    }

    for (const route of routes) {
      const ok = accessibleIds.has(route.bufferChannelId)
      console.log(
        `  Route check: ${route.id} channel=${route.bufferChannelId} accessible=${ok}`,
      )
    }
  }
}

main().catch((err) => {
  console.error(`[buffer-list-channels] ${(err as Error).message}`)
  process.exit(1)
})
