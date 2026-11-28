/** Desktop welcome presentation; account operations stay in the preload. */
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/Toast.tsx'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/src/StateDot.tsx'
import type { BuddyAccountState, BuddySignInErrorCode } from '@deepseek-ai/dsh-buddy-account/types'
import type { WelcomeApi } from '../welcome-api.ts'

/**
 * Render the standalone welcome flow: one account/password form, the expired
 * session banner, and the three distinguishable sign-in failures.
 * @param props.api - isolated preload API; no session token reaches the renderer.
 * @returns the sign-in page with fixed bottom actions.
 */
export function Welcome({ api }: { api: WelcomeApi }) {
  const { messages: m } = api
  const [expiryNotice, setExpiryNotice] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<BuddySignInErrorCode | 'blank' | ''>('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const mounted = useRef(true)
  const usernameInput = useRef<HTMLInputElement>(null)
  const passwordInput = useRef<HTMLInputElement>(null)
  /** Set when a failed attempt should return focus to the password field once it is enabled. */
  const refocusPassword = useRef(false)

  useEffect(() => {
    mounted.current = true
    document.documentElement.lang = api.id
    document.title = m.welcomeTitle
    const takeNotice = (): void => {
      void api.takeNotice().then((notice) => {
        if (mounted.current && notice === 'session-expired') setExpiryNotice(true)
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
    usernameInput.current?.focus()
  }, [])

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

  const errorText = error === '' ? ''
    : error === 'blank' ? m.welcomeErrorCredentials
      : error === 'INVALID_CREDENTIALS' ? m.welcomeErrorCredentials
        : error === 'ACCOUNT_DISABLED' ? m.welcomeErrorDisabled
          : m.welcomeErrorNetwork

  return <>
    {expiryNotice && <Toast text={m.welcomeSessionExpired} onDone={() => { setExpiryNotice(false) }} />}
    <div className="titlebar" aria-hidden="true" />
    <main className="welcome" aria-labelledby="welcome-heading">
      <span className="brand-name">{m.welcomeBrand}</span>
      <div className="auth-heading">
        <h1 id="welcome-heading">{m.welcomeHeading}</h1>
        <p>{m.welcomeDescription}</p>
      </div>
      <form className="auth-form" noValidate onSubmit={(event) => { void submit(event) }} aria-busy={busy}>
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
      </form>
    </main>
  </>
}
