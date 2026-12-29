/** Desktop workspace account bar over the Buddy session; owns its launcher and sign-out confirmation. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Menu, Modal, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CreditBalance } from '@deepseek-ai/dsh-plugin-sync/types'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { LogoutIcon } from './LogoutIcon.tsx'
import css from './AccountMenu.module.css'

/** Operations the Buddy launcher needs from the client plugin. */
export interface BuddyAccountInjected {
  /** Latest account state, delivered to the component as the `useAccount` selector hook. */
  hooks: { readonly account: HostObservable<BuddyAccountState>; readonly credits: HostObservable<CreditBalance | null> }
  /** @returns whether a running task currently uses the account. */
  hasRunningAccountTasks: () => Promise<boolean>
  /** @returns after the local session is removed and the sign-in window reopens. */
  signOut: () => Promise<void>
}

/** Composed Buddy launcher props. */
export type BuddyAccountMenuProps =
  PropsRuntime<'settings.launcher'> & PropsLocale<'settings.buddyAccount'> & InjectFace<BuddyAccountInjected>

/**
 * Render the signed-in display name with a sign-out item, asking first when
 * work would be interrupted.
 * @param props - sidebar geometry, account operations, and localized copy.
 * @returns the launcher and its confirmation dialog.
 */
export function BuddyAccountMenu({
  wide, openSettings, ...props
}: BuddyAccountMenuProps) {
  return <AccountActions {...props} launcher={{ wide, openSettings }} />
}

type AccountProps = PropsLocale<'settings.buddyAccount'> & InjectFace<BuddyAccountInjected>

/** Show the identity and let the employee return to native login to switch accounts. */
export function BuddyAccountSection(props: AccountProps) {
  return <AccountActions {...props} />
}

function AccountActions({ useAccount, useCredits, hasRunningAccountTasks, signOut, t, launcher }: AccountProps & {
  launcher?: Pick<BuddyAccountMenuProps, 'wide' | 'openSettings'>
}) {
  const wide = launcher?.wide
  const state = useAccount(value => value)
  const balance = useCredits(value => value)
  const signedIn = state.status === 'signed_in'
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [impact, setImpact] = useState<boolean | 'unknown'>()
  const [failed, setFailed] = useState(false)
  const displayName = state.status === 'signed_in' ? state.user.displayName.trim() || state.user.username : t('nav')

  useEffect(() => { if (!signedIn) { setOpen(false); setImpact(undefined) } }, [signedIn])

  const closeMenu = useCallback(() => { setOpen(false) }, [])
  const startSignOut = useCallback(async () => {
    setBusy(true)
    try { setImpact(await hasRunningAccountTasks()) }
    catch { setImpact('unknown') }
    finally { setBusy(false); closeMenu() }
  }, [hasRunningAccountTasks, closeMenu])
  const finishSignOut = useCallback(async () => {
    setBusy(true)
    setFailed(false)
    try { await signOut(); setImpact(undefined) }
    catch { setFailed(true) }
    finally { setBusy(false) }
  }, [signOut])
  const openSettings = launcher?.openSettings
  const choose = useCallback((id: string) => {
    if (id === 'settings') {
      closeMenu()
      openSettings?.('account')
    } else void startSignOut()
  }, [closeMenu, openSettings, startSignOut])
  const dismiss = useCallback(() => { if (!busy) { setImpact(undefined); setFailed(false) } }, [busy])

  return <div className={css.root} data-inset={signedIn && wide}>
    {launcher === undefined ? <section className={css.section}>
      <h2>{displayName}</h2>
      {state.status === 'signed_in' && displayName !== state.user.username && <p>{state.user.username}</p>}
      <Button variant="outline" disabled={!signedIn || busy} onClick={startSignOut}>{t('switch')}</Button>
    </section> : <Menu open={open} side="top" portal autoFocus className={css.anchor} listClassName={signedIn ? undefined : css.signedOutMenu}
      anchor={<button type="button" className={css.trigger} data-collapsed={!wide} data-signed-out={!signedIn}
        aria-label={t('menu')} aria-haspopup="menu" aria-expanded={open}
        onClick={() => { setOpen(value => !value) }}>
        <span className={css.avatar} data-avatar-status="ready" aria-hidden="true">{displayName.slice(0, 1)}</span>
        {wide && <span className={css.label}>{displayName}</span>}
        {wide && signedIn && balance?.enabled && <CreditCapsule balance={balance} label={t('credits')} exempt={t('exempt')} />}
      </button>}
      items={[{ id: 'settings', label: t('settings') }, { id: 'signout', label: t('signOut'), icon: <LogoutIcon />, disabled: busy || !signedIn }]}
      onClose={closeMenu}
      onSelect={choose} />}

    {impact !== undefined && <Modal open headless title={t('signOut')} onClose={dismiss}>
      <div className={css.dialog}>
        <h2>{t('buddySignOutTitle')}</h2>
        <p>{t(impact === 'unknown' ? 'signOutUnknownDescription' : impact ? 'buddySignOutRunning' : 'signOutDescription')}</p>
        {failed && <p role="alert">{t('failed')}</p>}
        <div className={css.actions}>
          <Button variant="outline" disabled={busy} onClick={dismiss}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy}
            onClick={finishSignOut}>{impact === true || impact === 'unknown' ? t('buddySignOutConfirm') : t('signOut')}</Button>
        </div>
      </div>
    </Modal>}
    {launcher && <SessionExpiredNotice state={state} text={t('sessionExpired')} />}
  </div>
}

/** Show the expiry banner once when the session was rejected rather than signed out by hand. */
function SessionExpiredNotice({ state, text }: { state: BuddyAccountState; text: string }) {
  const [visible, setVisible] = useState(false)
  const shown = useRef(false)
  useEffect(() => {
    if (state.status === 'signed_in') { shown.current = false; setVisible(false); return }
    if (state.status !== 'signed_out' || state.reason !== 'session_expired' || shown.current) return
    shown.current = true
    setVisible(true)
  }, [state])
  const dismiss = useCallback(() => { setVisible(false) }, [])
  if (!visible) return null
  return <Toast text={text} onDone={dismiss} />
}

/** Balance follows the Host stream across billing and account changes. */
function CreditCapsule({ balance, label, exempt }: { balance: CreditBalance; label: string; exempt: string }) {
  return <span className={css.credits} data-credits={balance.remaining}>
    {balance.exempt ? exempt : `${label} ${balance.remaining}`}
  </span>
}
