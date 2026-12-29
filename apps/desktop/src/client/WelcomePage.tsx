/** Desktop welcome presentation; account operations stay in the preload. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/client/StateDot.tsx'
import type { BuddyAccountState, BuddySignInErrorCode, BuddySsoErrorCode } from '@deepseek-ai/dsh-buddy-account/types'
import type { WelcomeApi, WelcomeNotice, WelcomeSsoAttempt } from '../welcome-api.ts'

/** One of the two sign-in methods; single sign-on is the first screen. */
type Method = 'sso' | 'password'

/**
 * Turn an SSO failure into the copy that tells the employee what to do next.
 * Cancellation and expiry both invite an immediate retry; the rest do not.
 */
function ssoFeedback(error: BuddySsoErrorCode, copy: WelcomeApi['messages']): { text: string; retry: boolean } {
  switch (error) {
    case 'SSO_CANCELLED': return { text: copy.welcomeSsoCancelled, retry: true }
    case 'SSO_ATTEMPT_EXPIRED': return { text: copy.welcomeSsoExpired, retry: true }
    case 'SSO_IDENTITY_UNBOUND': return { text: copy.welcomeSsoUnbound, retry: false }
    case 'SSO_ACCOUNT_DISABLED': return { text: copy.welcomeSsoDisabled, retry: false }
    case 'SSO_UNAVAILABLE': return { text: copy.welcomeSsoUnavailable, retry: true }
    case 'SSO_CALLBACK_UNAVAILABLE': return { text: copy.welcomeSsoCallbackUnavailable, retry: true }
    case 'SSO_FAILED': return { text: copy.welcomeSsoFailed, retry: true }
  }
}

/**
 * Render the standalone welcome flow: single sign-on by default with the other
 * method one click away, the expired-session banner, and the three
 * distinguishable password failures.
 * @param props.api - isolated preload API; no session token reaches the renderer.
 * @returns the sign-in page with fixed bottom actions.
 */
export function Welcome({ api }: { api: WelcomeApi }) {
  const { messages: m } = api
  const [method, setMethod] = useState<Method>('sso')
  const [notice, setNotice] = useState<WelcomeNotice>()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<BuddySignInErrorCode | 'blank' | ''>('')
  const [ssoAttempt, setSsoAttempt] = useState<WelcomeSsoAttempt | undefined>(undefined)
  const [ssoError, setSsoError] = useState<{ text: string; retry: boolean } | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const mounted = useRef(true)
  const usernameInput = useRef<HTMLInputElement>(null)
  const passwordInput = useRef<HTMLInputElement>(null)
  const ssoButton = useRef<HTMLButtonElement>(null)
  /** Identity of the renderer request, including before the Host returns its id. */
  const startedAttempt = useRef<{ attemptId?: string } | undefined>(undefined)
  /** Set when a failed attempt should return focus to the password field once it is enabled. */
  const refocusPassword = useRef(false)

  useEffect(() => {
    mounted.current = true
    document.documentElement.lang = api.id
    document.title = m.welcomeTitle
    const takeNotice = (): void => {
      void api.takeNotice().then((notice) => {
        if (mounted.current && notice !== undefined) setNotice(notice)
      }).catch((_closedChannel: unknown) => {
        // A closed Welcome IPC channel must not interrupt the sign-in page.
      })
    }
    takeNotice()
    const stop = api.onAccountState((state: BuddyAccountState) => {
      takeNotice()
      // Failure is reported by the submit result; a live state only ends this page.
      if (state.status === 'signing_in') setBusy(true)
    })
    return () => { mounted.current = false; stop() }
  }, [api, m.welcomeTitle])

  useEffect(() => {
    const stopSso = api.onSsoResult((result) => {
      if (!mounted.current) return
      // A result for an attempt this window never started must not change its screen.
      if (startedAttempt.current === undefined) return
      startedAttempt.current = undefined
      busyRef.current = false
      setBusy(false)
      setSsoAttempt(undefined)
      if (result.ok) return
      setSsoError(ssoFeedback(result.errorCode, m))
    })
    return () => { stopSso() }
  }, [api, m])

  useEffect(() => {
    if (method === 'password') usernameInput.current?.focus()
    else ssoButton.current?.focus()
  }, [method])

  useEffect(() => {
    if (busy || !refocusPassword.current) return
    refocusPassword.current = false
    passwordInput.current?.focus()
  }, [busy])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busyRef.current) return
    const account = username.trim()
    if (account === '' || password === '') {
      setError('blank')
      ;(account === '' ? usernameInput : passwordInput).current?.focus()
      return
    }
    void api.analytics?.('auth_page_click', { button_name: 'sign_in' })
    busyRef.current = true
    setBusy(true)
    setError('')
    // Clear the password immediately; it is never kept in renderer state longer than the submit.
    setPassword('')
    try {
      const result = await api.signIn(account, password)
      if (mounted.current && !result.ok) {
        setError(result.errorCode)
        refocusPassword.current = true
      }
    } catch {
      if (mounted.current) {
        setError('NETWORK_ERROR')
        refocusPassword.current = true
      }
    } finally {
      busyRef.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function startSso(): Promise<void> {
    if (busyRef.current) return
    void api.analytics?.('auth_page_click', { button_name: 'sign_in' })
    busyRef.current = true
    setBusy(true)
    setSsoError(undefined)
    const request: { attemptId?: string } = {}
    startedAttempt.current = request
    try {
      const result = await api.startSso()
      if (!mounted.current || startedAttempt.current !== request) return
      if (!result.ok) {
        startedAttempt.current = undefined
        setSsoError(ssoFeedback(result.errorCode, m))
        return
      }
      request.attemptId = result.attempt.attemptId
      setSsoAttempt(result.attempt)
    } catch {
      if (mounted.current && startedAttempt.current === request) {
        startedAttempt.current = undefined
        setSsoError(ssoFeedback('SSO_UNAVAILABLE', m))
      }
    } finally {
      if (mounted.current && startedAttempt.current === undefined) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }

  async function cancelSso(): Promise<void> {
    const attempt = ssoAttempt
    if (attempt === undefined) return
    setSsoError(undefined)
    try {
      await api.cancelSso(attempt.attemptId)
    } catch {
      if (mounted.current) setSsoError(ssoFeedback('SSO_UNAVAILABLE', m))
    }
  }

  const errorText = error === '' ? ''
    : error === 'blank' ? m.welcomeErrorCredentials
      : error === 'INVALID_CREDENTIALS' ? m.welcomeErrorCredentials
        : error === 'ACCOUNT_DISABLED' ? m.welcomeErrorDisabled
          : m.welcomeErrorNetwork

  const switchMethod = (): void => {
    setMethod(method === 'sso' ? 'password' : 'sso')
    setError('')
    setSsoError(undefined)
  }

  const dismissNotice = useCallback(() => { setNotice(undefined) }, [])
  return <>
    {notice && <Toast text={notice === 'credentials-reset' ? m.welcomeCredentialsReset : m.welcomeSessionExpired} onDone={dismissNotice} />}
    <div className="titlebar" data-platform={navigator.platform.toLowerCase().includes('mac') ? 'darwin' : 'other'}>
      <span className="titlebar-brand">{m.welcomeBrand}</span>
      <span className="titlebar-note">{m.welcomeSecureLogin}</span>
    </div>
    <main className="welcome" aria-labelledby="welcome-heading">
      <aside className="brand-panel">
        <img className="bridge-art" src="assets/welcome-brand.svg" alt="" aria-hidden="true" />
        <span className="brand-name">{m.welcomeBrand}</span>
        <div className="brand-statement">
          <p>{m.welcomeBrandStatement}</p>
          <small>{m.welcomeBrandSubtitle}</small>
        </div>
        <span className="brand-foot">{m.welcomeInternalUse}</span>
      </aside>
      <section className="auth-panel" data-method={method}>
        <button id="auth-method-switch" className="method-switch" type="button" disabled={busy} onClick={switchMethod}>
          {method === 'sso' ? m.welcomeSwitchToPassword : m.welcomeSwitchToSso}
        </button>
        <div className="auth-frame">
          <div className="auth-heading">
            <h1 id="welcome-heading">{method === 'sso' ? m.welcomeSsoHeading : m.welcomePasswordHeading}</h1>
          </div>
          {method === 'sso'
            ? <form id="sso-form" className="auth-form" aria-busy={busy} onSubmit={(event) => { event.preventDefault(); void startSso() }}>
              <p id="sso-feedback" className="form-feedback" role="alert" hidden={ssoError === undefined}>{ssoError?.text ?? ''}</p>
              <button id="sso-login-button" ref={ssoButton} className="primary" type="submit" disabled={busy}>
                {busy ? <StateDot state="ongoing" size={16} className="welcome-loading" /> : null}
                <span>{busy ? m.welcomeSsoBusy : m.welcomeSsoButton}</span>
              </button>
              {ssoAttempt !== undefined && <p className="auth-progress" role="status">{m.welcomeSsoProgress}</p>}
              {ssoAttempt !== undefined
                ? <button id="sso-cancel" className="secondary" type="button" onClick={() => { void cancelSso() }}>
                  {m.cancel}
                </button>
                : null}
            </form>
            : <form id="password-form" className="auth-form" noValidate onSubmit={(event) => { void submit(event) }} aria-busy={busy}>
              <div className="form-field">
                <label htmlFor="account-input">{m.welcomeAccountLabel}</label>
                <input ref={usernameInput} id="account-input" name="account" type="text" autoComplete="username"
                  autoCapitalize="off" spellCheck={false} required disabled={busy}
                  placeholder={m.welcomeAccountPlaceholder} value={username} onChange={(event) => {
                    setUsername(event.target.value)
                    setError('')
                  }} />
              </div>
              <div className="form-field">
                <label htmlFor="password-input">{m.welcomePasswordLabel}</label>
                <input ref={passwordInput} id="password-input" name="password" type="password" autoComplete="current-password"
                  required disabled={busy} aria-describedby="form-feedback" aria-invalid={error !== ''}
                  placeholder={m.welcomePasswordPlaceholder} value={password} onChange={(event) => {
                    setPassword(event.target.value)
                    setError('')
                  }} />
              </div>
              <p id="form-feedback" className="form-feedback" role="alert" hidden={errorText === ''}>{errorText}</p>
              <button id="login-button" className="primary" type="submit" disabled={busy}>
                {busy ? <StateDot state="ongoing" size={16} className="welcome-loading" /> : null}
                <span>{busy ? m.welcomeSigningIn : m.welcomeSignIn}</span>
              </button>
            </form>}
        </div>
        <p className="auth-foot">{m.welcomeInternalAccounts}</p>
      </section>
    </main>
  </>
}
