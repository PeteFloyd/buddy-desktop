// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Welcome } from '../src/client/WelcomePage.tsx'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import type { WelcomeNotice, WelcomeSignInResult, WelcomeSsoResult, WelcomeSsoStartResult } from '../src/welcome-api.ts'

const html = readFileSync(join(import.meta.dirname, '../renderer/welcome.html'), 'utf8')
afterEach(cleanup)

function mount(language = 'zh-CN', takeNotice = vi.fn<() => Promise<WelcomeNotice | undefined>>().mockResolvedValue(undefined)) {
  cleanup()
  const stopAccount = vi.fn()
  const stopSso = vi.fn()
  const ssoResult = vi.fn<(listener: (result: WelcomeSsoResult) => void) => () => void>(() => stopSso)
  const api = {
    takeNotice,
    analytics: vi.fn(async (_event: string, _attributes: object) => {}),
    analyticsEnabled: async () => true,
    onAccountState: vi.fn((_listener: (state: BuddyAccountState) => void) => stopAccount),
    onSsoResult: ssoResult,
    startSso: vi.fn<() => Promise<WelcomeSsoStartResult>>().mockResolvedValue({
      ok: true, attempt: { attemptId: 'attempt-1', authorizeUrl: 'https://tyrz.example.test/authorize', expiresAt: Date.now() + 600_000 },
    }),
    cancelSso: vi.fn(async (_attemptId: string) => {}),
    signIn: vi.fn<(username: string, password: string) => Promise<WelcomeSignInResult>>()
      .mockResolvedValue({ ok: false, errorCode: 'INVALID_CREDENTIALS' }),
    ...resolveDesktopLocale(language),
  }
  const mounted = render(<Welcome api={api} />)
  /**
   * Only the selected method exists in the tree, so its fields are queried at
   * the moment they are used rather than captured before the switch.
   */
  const account = () => document.querySelector<HTMLInputElement>('#account-input')!
  const password = () => document.querySelector<HTMLInputElement>('#password-input')!
  const button = (id: string) => document.querySelector<HTMLButtonElement>(id)!
  const submit = () => fireEvent.submit(document.querySelector('#password-form')!)
  /** The renderer keeps only the visible method in the tree, so a snapshot is one form. */
  const copy = () => {
    const form = document.getElementById('sso-form') ?? document.getElementById('password-form')
    return [
      document.title,
      document.querySelector('.brand-name')!.textContent,
      (document.getElementById('auth-method-switch') as HTMLButtonElement).textContent,
      document.getElementById('welcome-heading')!.textContent,
      document.querySelector('.brand-statement p')!.textContent,
      document.querySelector('.auth-foot')!.textContent,
      ...(form?.id === 'password-form'
        ? [`${account().placeholder} [text]`, `${password().placeholder} [password]`]
        : []),
      ...[...(form?.querySelectorAll('button') ?? [])]
        .filter(item => item.closest('[hidden]') === null)
        .map(item => `${item.textContent || item.getAttribute('aria-label')}${item.disabled ? ' [disabled]' : ''}`),
      '',
    ].join('\n')
  }
  /** Switch to the method under test; single sign-on is the screen the employee meets first. */
  const usePassword = () => {
    fireEvent.click(document.getElementById('auth-method-switch')!)
  }
  return {
    document, api, account, password, button, submit, copy, usePassword,
    ssoResult: (result: WelcomeSsoResult) => { (ssoResult.mock.calls[0]![0] as (value: WelcomeSsoResult) => void)(result) },
    unmount: mounted.unmount, stopAccount, stopSso,
  }
}

describe('desktop welcome presentation', () => {
  it.each(['zh-CN', 'en'])('opens on single sign-on and offers the password form from the top-right switch: %s', async (language) => {
    const view = mount(language)
    expect(view.document.documentElement.lang).toBe(language)
    expect(view.document.activeElement).toBe(view.button('#sso-login-button'))
    expect(view.document.getElementById('password-form')).toBeNull()
    await expect(view.copy()).toMatchFileSnapshot(`./expected/welcome/${language}-sso.expected.txt`)

    view.usePassword()
    expect(view.document.getElementById('sso-form')).toBeNull()
    expect(view.document.activeElement).toBe(view.account())
    expect(view.account().type).toBe('text')
    expect(view.password().type).toBe('password')
    expect(view.api.messages.welcomeHeading).toBe(language === 'zh-CN' ? '欢迎回来' : 'Welcome back')
    await expect(view.copy()).toMatchFileSnapshot(`./expected/welcome/${language}.expected.txt`)
  })

  it('submits one trimmed account and clears the password before awaiting', async () => {
    const view = mount()
    view.usePassword()
    const pending = Promise.withResolvers<WelcomeSignInResult>()
    view.api.signIn.mockReturnValueOnce(pending.promise)
    fireEvent.change(view.account(), { target: { value: '  demo@example.test  ' } })
    fireEvent.change(view.password(), { target: { value: 'secret' } })
    view.submit()
    view.submit()
    expect(view.api.signIn).toHaveBeenCalledExactlyOnceWith('demo@example.test', 'secret')
    // The password leaves renderer state at submit.
    expect(view.password().value).toBe('')
    expect(view.button('#login-button').disabled).toBe(true)
    expect(view.document.body.textContent).not.toContain('secret')
    pending.resolve({ ok: true, state: { status: 'signed_in', user: { id: 'u1', username: 'demo', displayName: '演示用户' } } })
    await vi.waitFor(() => { expect(view.button('#login-button').disabled).toBe(false) })
  })

  it.each(['zh-CN', 'en'] as const)('renders each %s failure with its own message', async (language) => {
    const view = mount(language)
    view.usePassword()
    const feedback = () => view.document.getElementById('form-feedback')!
    fireEvent.change(view.account(), { target: { value: 'demo' } })
    fireEvent.change(view.password(), { target: { value: 'wrong' } })
    view.api.signIn.mockResolvedValueOnce({ ok: false, errorCode: 'INVALID_CREDENTIALS' })
    view.submit()
    await vi.waitFor(() => { expect(feedback().textContent).toBe(view.api.messages.welcomeErrorCredentials) })
    await expect(`${feedback().textContent}\n`).toMatchFileSnapshot(`./expected/welcome/${language}-credentials.expected.txt`)

    fireEvent.change(view.password(), { target: { value: 'wrong' } })
    view.api.signIn.mockResolvedValueOnce({ ok: false, errorCode: 'ACCOUNT_DISABLED' })
    view.submit()
    await vi.waitFor(() => { expect(feedback().textContent).toBe(view.api.messages.welcomeErrorDisabled) })
    await expect(`${feedback().textContent}\n`).toMatchFileSnapshot(`./expected/welcome/${language}-disabled.expected.txt`)

    fireEvent.change(view.password(), { target: { value: 'wrong' } })
    view.api.signIn.mockResolvedValueOnce({ ok: false, errorCode: 'NETWORK_ERROR' })
    view.submit()
    await vi.waitFor(() => { expect(feedback().textContent).toBe(view.api.messages.welcomeErrorNetwork) })
    await expect(`${feedback().textContent}\n`).toMatchFileSnapshot(`./expected/welcome/${language}-network.expected.txt`)
    expect(view.document.activeElement).toBe(view.password())
  })

  it('refuses a blank field without contacting the Host', () => {
    const view = mount()
    view.usePassword()
    view.submit()
    expect(view.api.signIn).not.toHaveBeenCalled()
    expect(view.document.getElementById('form-feedback')!.hidden).toBe(false)
    expect(view.document.activeElement).toBe(view.account())
  })

  it('keeps visible copy in the shell dictionaries and denies network access', () => {
    expect([...html.matchAll(/>([^<]*\p{L}[^<]*)</gu)]).toEqual([])
    expect(html).toContain("default-src 'none'")
    expect(html).toContain("form-action 'none'")
  })
})

describe('desktop welcome notifications', () => {
  it.each(['zh-CN', 'en'])('keeps the expiry notice visible until it is dismissed: %s', async (language) => {
    vi.useFakeTimers()
    try {
      const takeNotice = vi.fn<() => Promise<WelcomeNotice | undefined>>().mockResolvedValue(undefined).mockResolvedValueOnce('session-expired')
      const view = mount(language, takeNotice)
      view.usePassword()
      await act(async () => {})
      const publish = view.api.onAccountState.mock.calls[0]![0]
      await act(async () => { publish({ status: 'signed_out', reason: 'session_expired' }) })
      const notice = screen.getByRole('alert')
      expect(notice.textContent).toBe(view.api.messages.welcomeSessionExpired)
      await expect(`${notice.textContent}\n`).toMatchFileSnapshot(`./expected/welcome/${language}-expired.expected.txt`)
      expect(view.button('#login-button').closest('[hidden]')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
      expect(screen.queryByRole('alert')).toBeNull()
      await act(async () => { publish({ status: 'signed_out', reason: 'session_expired' }) })
      expect(screen.queryByRole('alert')).toBeNull()
    } finally { cleanup(); vi.useRealTimers() }
  })

  it.each(['zh-CN', 'en'])('asks for sign-in after a credential reset: %s', async (language) => {
    mount(language, vi.fn<() => Promise<WelcomeNotice | undefined>>().mockResolvedValueOnce('credentials-reset'))
    const notice = await screen.findByRole('alert')
    await expect(`${notice.textContent}\n`).toMatchFileSnapshot(`./expected/welcome/${language}-credentials-reset.expected.txt`)
  })

  it('does not infer a notification from a live account state', async () => {
    const view = mount()
    await act(async () => { view.api.onAccountState.mock.calls[0]![0]({ status: 'signed_out', reason: 'manual_logout' }) })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the form usable when notification IPC fails', async () => {
    const view = mount('en', vi.fn<() => Promise<WelcomeNotice | undefined>>().mockRejectedValue(new Error('closed')))
    view.usePassword()
    await act(async () => {})
    expect(screen.queryByRole('alert')).toBeNull()
    expect(view.button('#login-button').closest('[hidden]')).toBeNull()
  })

  it('ignores a notification received after its renderer unmounts, and releases the subscription', async () => {
    const pending = Promise.withResolvers<WelcomeNotice | undefined>()
    const view = mount('en', vi.fn<() => Promise<WelcomeNotice | undefined>>().mockReturnValue(pending.promise))
    view.unmount()
    expect(view.stopAccount).toHaveBeenCalledOnce()
    mount('en')
    await act(async () => { pending.resolve('session-expired') })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('welcome single sign-on', () => {
  it('shows cancellation and permits retry and password switching', async () => {
    const view = mount()
    fireEvent.submit(view.document.getElementById('sso-form')!)
    await vi.waitFor(() => expect(view.button('#sso-cancel')).not.toBeNull())
    fireEvent.click(view.button('#sso-cancel'))
    expect(view.api.cancelSso).toHaveBeenCalledWith('attempt-1')
    await act(async () => { view.ssoResult({ ok: false, errorCode: 'SSO_CANCELLED' }) })
    expect(view.document.getElementById('sso-feedback')!.textContent).toBe('已取消单点登录，请重试。')
    expect(view.button('#sso-login-button').disabled).toBe(false)
    view.usePassword()
    expect(view.password()).not.toBeNull()
    view.usePassword()
    fireEvent.submit(view.document.getElementById('sso-form')!)
    expect(view.api.startSso).toHaveBeenCalledTimes(2)
    await act(async () => {})
  })

  it('does not resurrect the cancel button when a result precedes the start reply', async () => {
    const view = mount()
    const starting = Promise.withResolvers<WelcomeSsoStartResult>()
    view.api.startSso.mockReturnValueOnce(starting.promise)
    fireEvent.submit(view.document.getElementById('sso-form')!)
    await act(async () => { view.ssoResult({ ok: false, errorCode: 'SSO_ATTEMPT_EXPIRED' }) })
    await act(async () => { starting.resolve({ ok: true, attempt: { attemptId: 'old', authorizeUrl: 'https://example.test', expiresAt: 1 } }) })
    expect(view.button('#sso-cancel')).toBeNull()
    expect(view.button('#sso-login-button').disabled).toBe(false)
  })

  it('allows retry after rejected start IPC and ignores its reply after unmount', async () => {
    const view = mount()
    view.api.startSso.mockRejectedValueOnce(new Error('closed IPC'))
    fireEvent.submit(view.document.getElementById('sso-form')!)
    await vi.waitFor(() => expect(view.button('#sso-login-button').disabled).toBe(false))
    expect(view.document.getElementById('sso-feedback')!.hidden).toBe(false)
    const starting = Promise.withResolvers<WelcomeSsoStartResult>()
    view.api.startSso.mockReturnValueOnce(starting.promise)
    fireEvent.submit(view.document.getElementById('sso-form')!)
    view.unmount()
    expect(view.stopSso).toHaveBeenCalledOnce()
    const next = mount()
    await act(async () => { starting.resolve({ ok: false, errorCode: 'SSO_FAILED' }) })
    expect(next.document.getElementById('sso-feedback')!.hidden).toBe(true)
  })
})
