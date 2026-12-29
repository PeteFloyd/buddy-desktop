/** Native welcome reuses authenticated Web RPC and never reads credential values. */
import { describe, expect, it, vi } from 'vitest'
import { connectDesktopWelcome } from '../src/welcome-backend.ts'

const SIGNED_IN = { status: 'signed_in', user: { id: 'u1', username: 'demo', displayName: '演示用户' } }

function transport(preference?: string, accountState: unknown = { status: 'signed_out', reason: 'initial' }) {
  const namespaces = [
    { ns: 'locale', value: preference === undefined ? {} : { preference } },
  ]
  const signIns: Array<{ username: string; password: string }> = []
  let state = accountState
  const send = vi.fn<NonNullable<Parameters<typeof connectDesktopWelcome>[2]>>(async (_input, init) => {
    const { rpcId, method, payload } = JSON.parse(init!.body as string) as {
      rpcId: string
      method: string
      payload: { args: { username: string; password: string } }
    }
    let value: unknown
    if (method === 'buddyAccount/getState') value = state
    else if (method === 'buddyAccount/signIn') {
      signIns.push({ username: payload.args.username, password: payload.args.password })
      value = state = payload.args.password === 'secret'
        ? SIGNED_IN
        : { status: 'sign_in_failed', username: payload.args.username, errorCode: 'INVALID_CREDENTIALS' }
    } else if (method === 'settings/describe') value = { namespaces }
    else if (method === 'productAnalytics/enabled') value = true
    else if (method === 'productAnalytics/report') value = undefined
    else throw new Error(`unexpected RPC ${method}`)
    return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
  })
  return { send, namespaces, signIns, setState: (next: unknown) => { state = next } }
}

const url = 'http://127.0.0.1:19387/'
const cookie = 'dsh-auth-fixture=signed'

describe('desktop welcome Web operations', () => {
  it.each(['light', 'dark', 'system'] as const)('reads the live %s theme in the existing settings request', async (preference) => {
    const host = transport()
    host.namespaces.push({ ns: 'ui-theme', value: { preference } })
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.read()).toMatchObject({ themePreference: preference })
    expect(host.send.mock.calls.filter(([input]) => input.endsWith('/api/settings/describe'))).toHaveLength(1)
  })

  it('falls back for an invalid optional theme without blocking startup metadata', async () => {
    const host = transport()
    host.namespaces.push({ ns: 'ui-theme', value: { preference: 'invalid' } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await connectDesktopWelcome(url, cookie, host.send).read()).toMatchObject({ themePreference: 'system' })
      expect(warn).toHaveBeenCalledOnce()
    } finally { warn.mockRestore() }
  })

  it('reports signed-in presence from the account service alone', async () => {
    const signedIn = transport(undefined, SIGNED_IN)
    expect(await connectDesktopWelcome(url, cookie, signedIn.send).read())
      .toEqual({ loggedIn: true, writable: true, localePreference: null, themePreference: 'system' })
    const signedOut = transport(undefined, { status: 'signed_out', reason: 'session_expired' })
    expect(await connectDesktopWelcome(url, cookie, signedOut.send).read()).toMatchObject({ loggedIn: false })
  })

  it('authenticates with the explicit Host cookie and sends no credential to the wire', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.analyticsEnabled()).toBe(true)
    await backend.read()
    for (const [input, init] of host.send.mock.calls) {
      expect(input).toMatch(/^http:\/\/127\.0\.0\.1:19387\/api\//u)
      expect(init).toMatchObject({ redirect: 'error', headers: { cookie } })
      expect(init).not.toHaveProperty('credentials')
      expect(init?.body).not.toContain('credentials/')
    }
  })

  it('submits one password sign-in and reports only its outcome', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    expect(await backend.signIn('  demo  ', 'wrong'))
      .toEqual({ ok: false, errorCode: 'INVALID_CREDENTIALS' })
    expect(await backend.signIn('demo', 'secret')).toEqual({ ok: true, state: SIGNED_IN })
    expect(host.signIns).toEqual([{ username: '  demo  ', password: 'wrong' }, { username: 'demo', password: 'secret' }])
    // The password reaches the Host only; no response or state carries it back.
    expect(JSON.stringify(await backend.read())).not.toContain('secret')
  })

  it('reports a transport failure as a connection problem rather than leaking diagnostics', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockRejectedValueOnce(new Error('private credential must-not-leak'))
    expect(await backend.signIn('demo', 'secret')).toEqual({ ok: false, errorCode: 'NETWORK_ERROR' })
  })

  it('reads language without querying account or model providers', async () => {
    const host = transport('zh')
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockClear()
    expect(await backend.readLocalePreference()).toBe('zh')
    expect(host.send).toHaveBeenCalledOnce()
    expect(host.send.mock.calls[0]![0]).toContain('/api/settings/describe')
  })

  it('rejects unmatched RPC envelopes instead of reporting a stale value', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    host.send.mockResolvedValueOnce(Response.json({ type: 'server-response', rpcId: 'other', result: { ok: true } }))
    await expect(backend.read()).rejects.toThrow('Web RPC failed')
  })

  it('submits native analytics through authenticated RPC with a bounded request', async () => {
    const host = transport()
    const backend = connectDesktopWelcome(url, cookie, host.send)
    const event = { eventName: 'desktop_app_launch' as const, timestamp: 100, attributes: {} }
    await backend.report(event)
    const [input, init] = host.send.mock.calls.at(-1)!
    expect(input).toBe('http://127.0.0.1:19387/api/productAnalytics/report')
    expect(init?.headers).toMatchObject({ cookie })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(init!.body as string)).toMatchObject({ payload: { args: { event } } })
  })
})

it('carries SSO proof only over authenticated Host RPC and decodes safe results', async () => {
  const attempt = { attemptId: 'a1', proof: 'private-proof', authorizeUrl: 'https://tyrz.crec.cn/idp/oauth2/authorize?state=random-state', expiresAt: Date.now() + 60_000 }
  const calls: Array<{ method: string; args: unknown }> = []
  const backend = connectDesktopWelcome(url, cookie, async (_url, init) => {
    expect(init?.headers).toMatchObject({ cookie })
    const { rpcId, method, payload } = JSON.parse(init!.body as string)
    calls.push({ method, args: payload.args })
    const value = method.endsWith('/startSso') ? { ok: true, attempt }
      : method.endsWith('/completeSso') ? { ok: true, state: { ...SIGNED_IN, token: 'must-not-leak' } } : undefined
    return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
  })
  expect(await backend.startSso()).toEqual({ ok: true, attempt })
  const input = { attemptId: 'a1', proof: 'private-proof', state: 'random-state', code: 'company-code' }
  expect(await backend.completeSso(input)).toEqual({ ok: true, state: SIGNED_IN })
  await backend.cancelSso('a1', 'private-proof')
  expect(calls).toEqual([
    { method: 'buddyAccount/startSso', args: {} },
    // The named parameter the generated descriptor requires, not a flat envelope.
    { method: 'buddyAccount/completeSso', args: { input } },
    { method: 'buddyAccount/cancelSso', args: { attemptId: 'a1', proof: 'private-proof' } },
  ])
})

it('does not report a failed Host cancellation as success', async () => {
  const backend = connectDesktopWelcome(url, cookie, async () => { throw new Error('disconnected') })
  await expect(backend.cancelSso('a1', 'proof')).rejects.toThrow('disconnected')
})


it('uses named direct Remote inputs without exposing any company credential', async () => {
  const calls: Array<{ method: string; args: unknown }> = []
  const attempt = { attemptId: 'direct', proof: 'proof', authorizeUrl: 'https://id.example/authorize?state=state', expiresAt: Date.now() + 60_000 }
  const backend = connectDesktopWelcome(url, cookie, async (_url, init) => {
    const { rpcId, method, payload } = JSON.parse(init!.body as string)
    calls.push({ method, args: payload.args })
    const value = method.endsWith('/startDesktopSso') ? { ok: true, attempt } : { ok: true, state: SIGNED_IN }
    return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
  })
  expect(await backend.startDesktopSso({ authorizeUrl: attempt.authorizeUrl, expiresAt: attempt.expiresAt })).toEqual({ ok: true, attempt })
  const input = { attemptId: 'direct', proof: 'proof', state: 'state', identity: { uid: 'uid', loginname: 'employee', displayName: '员工' } }
  expect(await backend.completeDesktopSso(input)).toEqual({ ok: true, state: SIGNED_IN })
  expect(calls).toEqual([
    { method: 'buddyAccount/startDesktopSso', args: { input: { authorizeUrl: attempt.authorizeUrl, expiresAt: attempt.expiresAt } } },
    { method: 'buddyAccount/completeDesktopSso', args: { input } },
  ])
})
