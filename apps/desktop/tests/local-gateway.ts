import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'

// The local integration suite uses the sibling gateway with a fresh in-memory database.
export const gatewayPath = new URL('../../../../buddy-auth-server-0.4/src/server.ts', import.meta.url)
/** Start a real standalone gateway with an unbound employee and no external services. */
export async function localGateway() {
  const { AuthStore, createServer } = await import(/* @vite-ignore */ gatewayPath.href) as {
    AuthStore: new (path: string) => { createUser(input: { username: string; password: string }): void; close(): void }
    createServer(store: object, options: { env: Record<string, string> }): Server
  }
  const store = new AuthStore(':memory:')
  const password = randomUUID()
  store.createUser({ username: 'local', password })
  const server = createServer(store, { env: {
    POLICY_HQ_BASE_URL: 'http://127.0.0.1:1',
    UPSTREAM_BASE_URL: 'http://127.0.0.1:1/v1', UPSTREAM_API_KEY: randomUUID(),
    BUDDY_MODELS_JSON: JSON.stringify(['deepseek-v41-flash-1017', { id: 'local-catalog-model', context_window: 131072 }]),
  } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing gateway listener')
  return { origin: `http://127.0.0.1:${address.port}`, password, close() { server.close(); store.close() } }
}
