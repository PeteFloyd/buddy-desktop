// @vitest-environment jsdom
/** Account operations in the shipped client composition, in Desktop and in a plain browser. */
import { afterEach, beforeEach, expect, onTestFinished, vi } from 'vitest'
import { ok } from '@deepseek-ai/dsh-remote-mock'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { createClientTest, type TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import type {
  AccountDetails, AccountUserId, AccountView, SignInAttemptId,
} from '@deepseek-ai/dsh-deepseek-account/types'
import type { QuotaNoticeOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ThemeRuntime } from '@deepseek-ai/dsh-client-ui-theme/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import type { AccountSectionInjected } from '../src/client/AccountSection.tsx'
import { CONTACT_CONFIG_GLOBAL } from '../src/contact-config.ts'
import { AccountQuotaNotice } from '../src/client/AccountQuotaNotice.tsx'
import { BuddyAccountMenu, type BuddyAccountInjected } from '../src/client/BuddyAccountMenu.tsx'

const it = createClientTest({ roster: webApp })
const withoutAccountAccess = createClientTest({ roster: webApp }, { access: action => action !== 'account/watch' })
const SELF = '@deepseek-ai/dsh-client-ui-settings-account'
const view: AccountView = {
  status: 'signed-out', attempt: null,
  links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' },
}
const stored: AccountView = { ...view, status: 'credential-stored' }
const profile: AccountDetails['profile'] = { status: 'ready', value: { id: 'account-user' as AccountUserId, name: 'User', contact: null } }
function operations(c: TestClient): AccountSectionInjected {
  const injected: object = c.ctx.slots.entries('settings.launcher')[0]!.inject!()
  return injected as AccountSectionInjected
}
/** The account take-over registered into the Chat-owned frame-wide quota notice chain. */
function quotaNoticeEntry(c: TestClient) {
  return c.ctx.slots.entries('shell.quota-notice').find(entry => entry.component === AccountQuotaNotice)
}
beforeEach(() => {
  vi.stubEnv('DSH_CLIENT_VERSION', '0.0.0-test')
  vi.stubGlobal('screen', { width: 1512, height: 982 })
  vi.stubGlobal('devicePixelRatio', 2)
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

withoutAccountAccess('opens no account stream and registers no account surface while the current Peer may not watch the account', async ({ start }) => {
  const c = await start()
  expect(c.mock.streams.end('account/watch')).toBe(0)
  expect(c.ctx.slots.entries('settings.launcher')).toHaveLength(0)
  expect(quotaNoticeEntry(c)).toBeUndefined()
  expect(c.ctx.slots.entries('settings.models.sign-in')).toHaveLength(0)
  expect(c.ctx.slots.entries('settings.section').some(entry => entry.options.id === 'account')).toBe(false)
}, 60_000)

it('claims account balance notices from the frame-wide quota chain and declines generic quota', async ({ start }) => {
  const c = await start()
  const entry = quotaNoticeEntry(c)
  expect(entry).toBeDefined()
  const select = entry!.select! as (owner: QuotaNoticeOwnerProps) => QuotaNoticeOwnerProps | null
  const notice: QuotaNoticeOwnerProps = {
    code: 'ACCOUNT_QUOTA', message: 'Request quota exhausted.', dismiss: vi.fn(), keepOpen: vi.fn(() => () => {}),
  }
  expect(select(notice)).toBe(notice)
  expect(select({ ...notice, code: 'QUOTA' })).toBeNull()
}, 60_000)

it('shares account actions across seats, publishes dialog ownership, and opens contextual support', async ({ start }) => {
  vi.stubGlobal(CONTACT_CONFIG_GLOBAL, { contactFormUrl: 'https://example.test/form/?prefill_device_model=old&hide_device_model=1', contactSource: 'harness' })
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const c = await start()
  const actions = operations(c)
  expect(c.ctx.slots.entries('settings.models.sign-in')[0]!.inject!()).toBe(actions)
  // The account UI follows the live theme service through the framework hook channel.
  const theme = c.ctx.get('theme') as ThemeRuntime
  const onTheme = vi.fn()
  const offTheme = actions.hooks.theme.subscribe(onTheme)
  expect(actions.hooks.theme.getSnapshot()).toBe(theme.getTheme())
  const probe = theme.register({ id: 'probe', colorScheme: 'dark', tokens: {} })
  expect(onTheme).toHaveBeenCalledOnce()
  probe()
  offTheme()
  expect(theme.getTheme().themes.map(candidate => candidate.id)).toEqual(['light', 'dark'])
  await actions.refreshAccount()
  expect(c.mock.remote.account.getProfile).not.toHaveBeenCalled()
  const listener = vi.fn()
  const off = actions.hooks.account.subscribe(listener)
  actions.showLogin(true)
  actions.setOnboarding(true)
  expect(actions.hooks.account.getSnapshot()).toMatchObject({ loginVisible: true, onboarding: true })
  expect(listener).toHaveBeenCalledTimes(2)
  off()
  actions.showLogin(false)
  expect(listener).toHaveBeenCalledTimes(2)
  actions.contactUs()
  const signedOut = new URL(String(open.mock.calls.at(-1)![0]))
  expect(signedOut.searchParams.has('prefill_uid')).toBe(false)
  expect(signedOut.searchParams.get('hide_uid')).toBe('1')
  c.mock.remote.account.getProfile.mockResolvedValue(ok(profile))
  c.mock.streams.push('account/watch', { type: 'snapshot', state: stored })
  await vi.waitFor(() => { expect(actions.hooks.account.getSnapshot().details?.profile).toEqual(profile) })
  const entry = c.ctx.slots.entries('settings.section').find(entry => entry.options.id === 'account')!
  expect(entry.inject!()).toBe(actions)
  expect(resolveSlotLabel(entry.options.label)).toBe('Account')
  actions.contactUs()
  const support = new URL(String(open.mock.calls.at(-1)![0]))
  expect(support.searchParams.get('prefill_uid')).toBe('account-user')
  expect(support.searchParams.get('hide_uid')).toBe('1')
  expect(support.searchParams.get('hide_harness_version')).toBe('1')
  expect(support.searchParams.get('prefill_harness_version')).toBe('0.0.0-test')
  expect(support.searchParams.get('hide_device_info')).toBe('1')
  expect(support.searchParams.get('prefill_device_info')).toBe(`${navigator.userAgent}; screen_resolution=3024x1964`)
  expect(support.searchParams.has('prefill_device_model')).toBe(false)
  expect(support.searchParams.has('hide_device_model')).toBe(false)
  for (const field of ['os_version', 'device_brand', 'app_locale', 'screen_resolution']) {
    expect(support.searchParams.has(`prefill_${field}`)).toBe(false)
    expect(support.searchParams.has(`hide_${field}`)).toBe(false)
  }
  expect(support.searchParams.has('prefill_app_version')).toBe(false)
  c.mock.streams.push('account/watch', { type: 'snapshot', state: view })
  await vi.waitFor(() => { expect(actions.hooks.account.getSnapshot().view).toEqual(view) })
  actions.contactUs()
  const signedOutAgain = new URL(String(open.mock.calls.at(-1)![0]))
  expect(signedOutAgain.searchParams.has('prefill_uid')).toBe(false)
  expect(signedOutAgain.searchParams.get('hide_uid')).toBe('1')
  await c.unload(SELF)
  expect(c.ctx.slots.entries('settings.launcher')).toHaveLength(0)
}, 60_000)

it('publishes one avatar load and retries it through the shared Settings refresh action', async ({ start }) => {
  const images: HTMLImageElement[] = []
  vi.stubGlobal('Image', function () {
    const image = document.createElement('img')
    images.push(image)
    return image
  })
  const c = await start()
  const actions = operations(c)
  const picture: AccountDetails['profile'] = {
    status: 'ready', value: { id: 'account-user' as AccountUserId, name: 'User', contact: null, avatarUrl: 'https://example.test/avatar.png' },
  }
  c.mock.remote.account.getProfile.mockResolvedValue(ok(picture))
  c.mock.streams.push('account/watch', { type: 'snapshot', state: stored })
  await vi.waitFor(() => { expect(images).toHaveLength(1) })
  images[0]!.dispatchEvent(new Event('error'))
  expect(actions.hooks.account.getSnapshot().avatar?.status).toBe('failed')
  await actions.refreshAccount()
  await actions.refreshAccount()
  expect(images).toHaveLength(2)
  images[1]!.dispatchEvent(new Event('error'))
  await actions.refreshAccount()
  expect(images).toHaveLength(3)
  images[2]!.dispatchEvent(new Event('load'))
  expect(actions.hooks.account.getSnapshot().avatar).toEqual({ url: picture.value.avatarUrl, status: 'ready' })
  await actions.refreshAccount()
  expect(images).toHaveLength(3)
  const ready = actions.hooks.account.getSnapshot().avatar!
  actions.avatarFailed(ready)
  expect(actions.hooks.account.getSnapshot().avatar?.status).toBe('failed')
  await actions.refreshAccount()
  expect(images).toHaveLength(4)
  images[3]!.dispatchEvent(new Event('load'))
  const successor = actions.hooks.account.getSnapshot().avatar!
  actions.avatarFailed(ready)
  expect(actions.hooks.account.getSnapshot().avatar).toBe(successor)
  c.mock.streams.push('account/watch', { type: 'snapshot', state: view })
  await vi.waitFor(() => { expect(actions.hooks.account.getSnapshot().view).toEqual(view) })
  expect(actions.hooks.account.getSnapshot().avatar).toBeUndefined()
  expect(images[3]!.getAttribute('src')).toBeNull()
}, 60_000)

it('keeps successful account refreshes silent and reports only failed reads', async ({ start }) => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const c = await start()
  const actions = operations(c)
  await actions.refreshAccount()
  c.mock.remote.account.getProfile.mockResolvedValue(ok(profile))
  c.mock.remote.account.getBalance.mockResolvedValue(ok({ status: 'ready', value: [], bonusWallets: [] }))
  c.mock.streams.push('account/watch', { type: 'snapshot', state: stored })
  await vi.waitFor(() => { expect(actions.hooks.account.getSnapshot().details?.profile).toEqual(profile) })
  await actions.refreshAccount()
  for (const spy of [output, info, log]) {
    expect(spy.mock.calls.filter(call => String(call[0]).startsWith('[deepseek-account]'))).toEqual([])
  }
  c.mock.remote.account.getProfile.mockResolvedValueOnce(ok({ status: 'failed' }))
  c.mock.remote.account.getBalance.mockRejectedValueOnce(new Error('private-transport-detail'))
  await actions.refreshAccount()
  expect(output).toHaveBeenCalledWith('[deepseek-account] account read failed', expect.objectContaining({
    field: 'profile',
  }))
  expect(output).toHaveBeenCalledWith('[deepseek-account] account read failed', expect.objectContaining({
    field: 'balance',
  }))
  expect(JSON.stringify(output.mock.calls)).not.toContain('private-transport-detail')
  c.mock.remote.account.getBalance.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'private-rpc-detail', {}) })
  await actions.refreshAccount()
  expect(output).toHaveBeenCalledWith('[deepseek-account] account read failed', expect.objectContaining({
    field: 'balance',
  }))
  expect(JSON.stringify(output.mock.calls)).not.toContain('private-rpc-detail')
}, 60_000)

it('coalesces refreshes, publishes independent failures, and rejects stale responses after sign-out or unload', async ({ start }) => {
  const c = await start()
  const actions = operations(c)
  const pending = Promise.withResolvers<ReturnType<typeof ok<AccountDetails['profile'] | null>>>()
  c.mock.remote.account.getProfile.mockReturnValueOnce(pending.promise)
  c.mock.remote.account.getBalance.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
  c.mock.streams.push('account/watch', { type: 'snapshot', state: stored })
  await vi.waitFor(() => { expect(c.mock.remote.account.getProfile).toHaveBeenCalledOnce() })
  // Two concurrent account refreshes share the one in-flight request, so the
  // second call adds no second read of the profile or the balance.
  const a = actions.refreshAccount()
  const concurrently = actions.refreshAccount()
  expect(c.mock.remote.account.getProfile).toHaveBeenCalledOnce()
  expect(c.mock.remote.account.getBalance).toHaveBeenCalledOnce()
  c.mock.streams.push('account/watch', { type: 'snapshot', state: view })
  await vi.waitFor(() => { expect(actions.hooks.account.getSnapshot().view).toEqual(view) })
  pending.resolve(ok(profile))
  await Promise.all([a, concurrently])
  expect(actions.hooks.account.getSnapshot().details).toBeUndefined()
  c.mock.remote.account.getProfile.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
  c.mock.remote.account.getBalance.mockRejectedValueOnce(new Error('offline'))
  c.mock.streams.push('account/watch', { type: 'snapshot', state: stored })
  await vi.waitFor(() => { expect(actions.hooks.account.getSnapshot().details).toEqual({ profile: { status: 'failed' }, balance: { status: 'failed' } }) })
  const pendingAgain = Promise.withResolvers<ReturnType<typeof ok<AccountDetails['profile'] | null>>>()
  c.mock.remote.account.getProfile.mockReturnValueOnce(pendingAgain.promise)
  const request = actions.refreshAccount()
  await c.unload(SELF)
  pendingAgain.resolve(ok(profile))
  await request
  // Unloading ends the grant, which clears the account state; the late profile publishes nothing.
  expect(actions.hooks.account.getSnapshot()).toMatchObject({ view: undefined, details: undefined })
}, 60_000)

it('uses the browser login carrier and exposes operation errors', async ({ start, mock }) => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const c = await start()
  const actions = operations(c)
  mock.remote.account.startSignIn.mockResolvedValue(ok(view))
  await actions.start()
  expect(mock.remote.account.startSignIn).toHaveBeenCalledWith(expect.objectContaining({ locale: 'en', version: '0.0.0-test' }),
    window.location.origin, 'web')
  // A plain browser preopens the authorization tab during the click.
  expect(open).toHaveBeenCalledOnce()
  const failure = { ok: false as const, error: new RemoteError('gateway/internal', 'offline', {}) }
  mock.remote.account.startSignIn.mockResolvedValueOnce(failure)
  await expect(actions.start()).rejects.toThrow('account start failed')
  expect(actions.hooks.account.getSnapshot()).toMatchObject({ loginVisible: true, loginFailed: true })
  const id = 'cancel-me' as SignInAttemptId
  mock.remote.account.cancelSignIn.mockResolvedValueOnce(ok(view)).mockResolvedValueOnce(failure)
  await actions.cancel(id)
  await expect(actions.cancel(id)).rejects.toThrow('account cancel failed')
  mock.remote.account.signOut.mockResolvedValueOnce(ok(view)).mockResolvedValueOnce(failure)
  await actions.signOut()
  // The launcher renders nothing, so the refused Remote call reaches the caller unchanged.
  await expect(actions.signOut()).rejects.toBe(failure.error)
}, 60_000)

it('navigates the preopened browser tab to the themed authorization page', async ({ start, mock }) => {
  const replace = vi.fn()
  const popup: Pick<Window, 'closed' | 'close' | 'opener'> & { location: Pick<Location, 'replace'> } = { closed: false, close: vi.fn(), opener: window, location: { replace } }
  // jsdom opens no real tab; the UI only touches these members of the preopened window.
  vi.spyOn(window, 'open').mockReturnValue(popup as Window)
  const c = await start()
  const actions = operations(c)
  const attempt = { id: 'attempt' as SignInAttemptId, phase: 'waiting-browser' as const, authorizeUrl: 'https://platform.deepseek.com/dsh/authorize' }
  mock.remote.account.startSignIn.mockResolvedValue(ok({ ...view, attempt: { id: attempt.id, phase: 'initializing' } }))
  await actions.start()
  c.mock.streams.push('account/watch', { type: 'snapshot', state: { ...view, attempt } })
  const theme = (c.ctx.get('theme') as ThemeRuntime).getTheme().active.colorScheme
  await vi.waitFor(() => { expect(replace).toHaveBeenCalledExactlyOnceWith(`${attempt.authorizeUrl}?theme=${theme}`) })
}, 60_000)

it('publishes a terminal state-stream failure without mistaking it for plugin disposal', async ({ start }) => {
  const c = await start()
  const actions = operations(c)
  await c.mock.streams.opened('account/watch', 1)
  c.mock.streams.end('account/watch')
  await vi.waitFor(() => { expect(actions.hooks.account.getSnapshot().failed).toBe(true) })
}, 60_000)

it('ignores a terminal stream error when plugin disposal already owns teardown', async ({ start }) => {
  const c = await start()
  let disposal: Promise<void> | undefined
  const original = c.ctx.remote.$stream.bind(c.ctx.remote)
  const spy = vi.spyOn(c.ctx.remote, '$stream').mockImplementation((options) => {
    const stream = original(options)
    stream.signal.addEventListener('abort', () => { disposal = c.unload(SELF) }, { once: true })
    return stream
  })
  await c.reload(SELF)
  spy.mockRestore()
  const actions = operations(c)
  await c.mock.streams.opened('account/watch', 2)
  c.mock.streams.end('account/watch')
  await vi.waitFor(() => { expect(disposal).toBeDefined() })
  await disposal
  expect(actions.hooks.account.getSnapshot().failed).toBe(false)
}, 60_000)

it('samples the build version, language, and UTC offset for every account call', async ({ start }) => {
  const c = await start()
  const actions = operations(c)
  const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(480)
  c.mock.remote.account.getNotifications.mockResolvedValue(ok(null))
  c.mock.streams.push('account/watch', { type: 'snapshot', state: stored })
  await vi.waitFor(() => { expect(c.mock.remote.account.getNotifications).toHaveBeenCalledTimes(1) })
  expect(c.mock.remote.account.getNotifications).toHaveBeenLastCalledWith({
    version: '0.0.0-test', locale: 'en', timezoneOffsetSeconds: -28_800,
  })
  // The next call reads the zone again instead of reusing the first sample.
  offset.mockReturnValue(-300)
  await actions.refreshAccount()
  expect(c.mock.remote.account.getNotifications).toHaveBeenLastCalledWith({
    version: '0.0.0-test', locale: 'en', timezoneOffsetSeconds: 18_000,
  })
}, 60_000)

it('reads the account task impact and reports a refused query', async ({ start, mock }) => {
  const c = await start()
  const actions = operations(c)
  mock.remote.account.hasRunningAccountTasks.mockResolvedValueOnce(ok(true))
  expect(await actions.hasRunningAccountTasks()).toBe(true)
  mock.remote.account.hasRunningAccountTasks.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
  await expect(actions.hasRunningAccountTasks()).rejects.toThrow('account task query failed')
}, 60_000)


it('ignores a delayed iterator rejection after the account plugin has unloaded', async ({ start }) => {
  const c = await start()
  const entered = Promise.withResolvers<undefined>()
  const failed = Promise.withResolvers<undefined>()
  onTestFinished(() => { failed.resolve(undefined) })
  const original = c.ctx.remote.$stream.bind(c.ctx.remote)
  vi.spyOn(c.ctx.remote, '$stream').mockImplementation((options) => {
    const stream = original(options)
    vi.spyOn(stream, Symbol.asyncIterator).mockImplementation(async function* () {
      entered.resolve(undefined)
      await failed.promise
    })
    return stream
  })
  await c.reload(SELF)
  await entered.promise
  const actions = operations(c)
  await c.unload(SELF)
  failed.reject(new Error('late stream rejection'))
  await c.flush()
  expect(actions.hooks.account.getSnapshot()).toMatchObject({ view: undefined, failed: false })
})

it('registers only the Buddy account bar on Desktop, without the Platform surfaces', async ({ start }) => {
  vi.stubGlobal('dshDesktop', {})
  const c = await start()
  await c.mock.streams.opened('buddyAccount/watchState', 1)
  const launcher = c.ctx.slots.entries('settings.launcher')
  expect(launcher).toHaveLength(1)
  expect(launcher[0]!.component).toBe(BuddyAccountMenu)
  // The DeepSeek Platform contributions this product replaces are not mounted.
  expect(c.ctx.slots.entries('settings.models.sign-in')).toHaveLength(0)
  expect(c.ctx.slots.entries('settings.section').some(entry => entry.options.id === 'account')).toBe(false)
  expect(quotaNoticeEntry(c)).toBeUndefined()
  expect(c.mock.streams.end('account/watch')).toBe(0)
}, 60_000)

it('signs out through the Buddy session and reports running work from the Host', async ({ start, mock }) => {
  vi.stubGlobal('dshDesktop', {})
  const c = await start()
  await c.mock.streams.opened('buddyAccount/watchState', 1)
  const injected: object = c.ctx.slots.entries('settings.launcher')[0]!.inject!()
  const operations = injected as BuddyAccountInjected
  mock.remote.buddyAccount.hasRunningAccountTasks.mockResolvedValueOnce(ok(true))
  await expect(operations.hasRunningAccountTasks()).resolves.toBe(true)
  mock.remote.buddyAccount.signOut.mockResolvedValueOnce(ok({ status: 'signed_out', reason: 'manual_logout' }))
  await operations.signOut()
  expect(mock.remote.buddyAccount.signOut).toHaveBeenCalledOnce()
  expect(operations.hooks.account.getSnapshot()).toEqual({ status: 'signed_out', reason: 'initial' })
  c.mock.streams.push('buddyAccount/watchState', { status: 'signed_in', user: { id: 'u1', username: 'demo', displayName: '演示用户' } })
  await vi.waitFor(() => { expect(operations.hooks.account.getSnapshot()).toMatchObject({ status: 'signed_in' }) })
}, 60_000)
