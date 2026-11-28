/** Desktop workspace account bar over the Buddy session; owns its launcher and sign-out confirmation. */
import { useEffect, useRef, useState } from 'react'
import { Button, Menu, Modal, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import type {} from './account-ui.ts'
import { LogoutIcon } from './LogoutIcon.tsx'
import css from './AccountMenu.module.css'

/** Operations the Buddy launcher needs from the client plugin. */
export interface BuddyAccountInjected {
  /** Latest account state, delivered to the component as the `useAccount` selector hook. */
  hooks: { readonly account: HostObservable<BuddyAccountState> }
  /** @returns whether a running task currently uses the account. */
  hasRunningAccountTasks: () => Promise<boolean>
  /** @returns after the local session is removed and the sign-in window reopens. */
  signOut: () => Promise<void>
  /** Ask the shell to reopen the sign-in window. */
  showSignIn: () => void
}

/** Peer name of the Buddy launcher contribution. */
export const BUDDY_LAUNCHER_PEER = 'buddy-account-launcher'

/** Composed Buddy launcher props. */
export type BuddyAccountMenuProps =
  PropsRuntime<'settings.launcher'> & PropsLocale<'settings.account'> & InjectFace<BuddyAccountInjected>

/**
 * Render the signed-in display name with a sign-out item, asking first when
 * work would be interrupted.
 * @param props - sidebar geometry, account operations, and localized copy.
 * @returns the launcher and its confirmation dialog.
 */
export function BuddyAccountMenu({
  wide, useAccount, hasRunningAccountTasks, signOut, t,
}: BuddyAccountMenuProps) {
  const state = useAccount(value => value)
  const signedIn = state.status === 'signed_in'
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState(false)
  const [impact, setImpact] = useState<boolean | 'unknown'>()
  const [failed, setFailed] = useState(false)
  const displayName = state.status === 'signed_in' ? state.user.displayName : ''

  useEffect(() => { if (!signedIn) { setOpen(false); setImpact(undefined) } }, [signedIn])

  const requestSignOut = async (): Promise<void> => {
    setBusy(true)
    try { setImpact(await hasRunningAccountTasks()); setOpen(false) }
    catch { setImpact('unknown'); setOpen(false) }
    finally { setBusy(false) }
  }
  const confirm = async (): Promise<void> => {
    setBusy(true)
    setFailed(false)
    try { await signOut(); setImpact(undefined) }
    catch { setFailed(true) }
    finally { setBusy(false) }
  }

  return <div className={css.root} data-inset={signedIn && wide}>
    <Menu open={open} side="top" portal autoFocus className={css.anchor} listClassName={signedIn ? undefined : css.signedOutMenu}
      anchor={<button ref={trigger} type="button" className={css.trigger} data-collapsed={!wide} data-signed-out={!signedIn}
        aria-label={t('menu')} aria-haspopup="menu" aria-expanded={open}
        onClick={() => { setOpen(value => !value) }}>
        <span className={css.avatar} data-avatar-status="ready" aria-hidden="true">{displayName.slice(0, 1)}</span>
        {wide && <span className={css.label}>{displayName}</span>}
      </button>}
      items={[{ id: 'signout', label: t('signOut'), icon: <LogoutIcon />, disabled: busy }]}
      onClose={() => { setOpen(false) }}
      onSelect={(id) => { if (id === 'signout') void requestSignOut() }} />

    {impact !== undefined && <Modal open headless title={t('signOut')} onClose={() => { if (!busy) setImpact(undefined) }}>
      <div style={{ padding: 16 }}>
        <h2>{t('buddySignOutTitle')}</h2>
        <p>{t(impact === 'unknown' ? 'signOutUnknownDescription' : impact ? 'buddySignOutRunning' : 'signOutDescription')}</p>
        {failed && <p role="alert">{t('failed')}</p>}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <Button variant="outline" disabled={busy} onClick={() => { setImpact(undefined) }}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy}
            onClick={() => { void confirm() }}>{impact === true || impact === 'unknown' ? t('buddySignOutConfirm') : t('signOut')}</Button>
        </div>
      </div>
    </Modal>}
    <SessionExpiredNotice state={state} text={t('sessionExpired')} />
  </div>
}

/** Show the expiry banner once when the session was rejected rather than signed out by hand. */
function SessionExpiredNotice({ state, text }: { state: BuddyAccountState; text: string }) {
  const [visible, setVisible] = useState(false)
  const shown = useRef(false)
  useEffect(() => {
    if (state.status !== 'signed_out' || state.reason !== 'session_expired' || shown.current) return
    shown.current = true
    setVisible(true)
  }, [state])
  if (!visible) return null
  return <Toast text={text} onDone={() => { setVisible(false) }} />
}
