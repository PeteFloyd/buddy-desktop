import { once } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { WebSocketServer } from 'ws'
import { expect, it, onTestFinished, vi } from 'vitest'
import { accountState, desktopAccountBackend } from '../src/account-backend.ts'

const SIGNED_IN = { status: 'signed_in', user: { id: 'u1', username: 'demo', displayName: '演示用户' } } as const

it('projects account states and refuses payloads it cannot render', () => {
  expect(accountState({ status: 'signed_out', reason: 'session_expired' }))
    .toEqual({ status: 'signed_out', reason: 'session_expired' })
  expect(accountState(SIGNED_IN)).toEqual(SIGNED_IN)
  expect(accountState({ status: 'sign_in_failed', username: 'demo', errorCode: 'ACCOUNT_DISABLED' }))
    .toEqual({ status: 'sign_in_failed', username: 'demo', errorCode: 'ACCOUNT_DISABLED' })
  // Credentials never survive the projection, whatever a server sends alongside.
  expect(accountState({ ...SIGNED_IN, token: 'not-for-the-renderer', password: 'private' })).toEqual(SIGNED_IN)

  for (const invalid of [
    null,
    {},
    { status: 'unknown' },
    { status: 'signed_out', reason: 'raw-server-reason' },
    { status: 'sign_in_failed', username: 'demo', errorCode: 'raw-server-message' },
    { status: 'signed_in', user: { id: 'u1', username: '' , displayName: 'D' } },
    { status: 'signed_in', user: { id: 'u1', displayName: 'D' } },
  ]) {
    expect(() => accountState(invalid)).toThrow()
  }
})

it('reads state and sign-out through the account Remote namespace', async () => {
  const requests: unknown[] = []
  const backend = desktopAccountBackend('http://127.0.0.1:1234', (request) => {
    requests.push(request)
    return Promise.resolve(SIGNED_IN)
  }, '')
  expect(await backend.state()).toEqual(SIGNED_IN)
  expect(requests).toEqual([{ namespace: 'buddyAccount', method: 'getState', args: {} }])
})

it('receives live account states and reports an expired session once per event', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  onTestFinished(async () => {
    for (const client of server.clients) client.terminate()
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve() }) })
  })
  const address = server.address()
  if (typeof address === 'string' || address === null) throw new Error('missing server address')
  const connected = once(server, 'connection')
  const expired = vi.fn()
  const onAnalyticsEnabledChanged = vi.fn()
  const received = Promise.withResolvers<undefined>()
  const states: unknown[] = []
  const backend = desktopAccountBackend(`http://127.0.0.1:${address.port}`,
    () => Promise.resolve(SIGNED_IN), 'dsh-auth-fixture=signed')
  const failed = vi.fn()
  const stop = backend.watch(
    (value) => { states.push(value); received.resolve(undefined) }, failed, expired, onAnalyticsEnabledChanged,
  )
  onTestFinished(stop)
  const [, upgrade] = await connected as [unknown, IncomingMessage]
  expect(upgrade.headers.cookie).toBe('dsh-auth-fixture=signed')

  const streams = new Map<string, string>()
  const opened = Promise.withResolvers<undefined>()
  const socket = [...server.clients][0]!
  socket.on('message', (data) => {
    if (!Buffer.isBuffer(data)) throw new Error('expected a Buffer WebSocket frame')
    const frame = JSON.parse(data.toString('utf8')) as { endpoint: string; streamId: string }
    const key = frame.endpoint === 'buddyAccount/watchState'
      ? (streams.has('buddyAccount/watchState') ? 'buddyAccount/watchState-expiry' : 'buddyAccount/watchState')
      : frame.endpoint
    streams.set(key, frame.streamId)
    if (streams.size === 2) opened.resolve(undefined)
  })
  await opened.promise
  expect([...streams.keys()].sort()).toEqual([
    'buddyAccount/watchState', 'productAnalytics/watchPolicy',
  ])

  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('buddyAccount/watchState'), value: SIGNED_IN }))
  await received.promise
  expect(states).toEqual([SIGNED_IN])
  expect(expired).not.toHaveBeenCalled()

  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('productAnalytics/watchPolicy'), value: true }))
  await vi.waitFor(() => { expect(onAnalyticsEnabledChanged).toHaveBeenLastCalledWith(true) })
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('productAnalytics/watchPolicy'), value: 'invalid policy' }))
  await vi.waitFor(() => { expect(onAnalyticsEnabledChanged).toHaveBeenLastCalledWith(false) })

  // A rejected session is the only state that raises the expiry notification.
  socket.send(JSON.stringify({
    type: 'item', streamId: streams.get('buddyAccount/watchState'), value: { status: 'signed_out', reason: 'session_expired' },
  }))
  await vi.waitFor(() => { expect(expired).toHaveBeenCalledOnce() })
  expect(streams.size).toBe(2)
  const push = (value: unknown) => socket.send(JSON.stringify({ type: 'item', streamId: streams.get('buddyAccount/watchState'), value }))
  push(states.at(-1))
  push(SIGNED_IN)
  push(states.at(-1))
  await vi.waitFor(() => { expect(expired).toHaveBeenCalledTimes(2) })
  expect(states.at(-1)).toEqual({ status: 'signed_out', reason: 'session_expired' })
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('buddyAccount/watchState'), value: { status: 'malformed' } }))
  await vi.waitFor(() => { expect(failed).toHaveBeenCalledOnce() })
  stop()
})
