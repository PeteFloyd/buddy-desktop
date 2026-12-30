/** Window-local visibility over the account's complete deployment stream. */
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { Capability, PluginSyncSnapshot } from '@deepseek-ai/dsh-plugin-sync/types'
import { Button, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './Deployment.module.css'

type Visibility = 'auto' | 'open' | 'hidden'
type Action = 'logout' | 'apply' | 'later' | 'cancel' | 'retry'
/** The sidebar and overlay share one stream and one window-local visibility preference. */
export interface DeploymentFace {
  hooks: { deployment: HostObservable<PluginSyncSnapshot | undefined>; visibility: HostObservable<Visibility> }
  show: (mode: Visibility) => void
  busy: () => Promise<boolean>
  request: (action: Action, operationId: string) => Promise<void>
}
type Props = InjectFace<DeploymentFace> & PropsLocale<'settings.buddyAccount'>
function active(s: PluginSyncSnapshot) {
  return !s.canEnterApp || s.restartRequired || s.phase === 'updates-available' || s.phase === 'updating' || s.phase === 'error' || s.capabilities.some(c => !c.required && ['failed', 'unavailable'].includes(c.status))
}
function label(status: Capability['status']) {
  if (status === 'failed') return 'error'
  if (status === 'restart-required') return 'restartTitle'
  return status
}
function reason(message: string, t: Props['t']) {
  if (/EBUSY|EPERM|EACCES|file-lock/i.test(message)) return t('locked')
  if (/正在运行/.test(message)) return t('busy')
  const first = message.replace(/^Error: /, '').split(/[（\n]/)[0] ?? ''
  return /^[\u4e00-\u9fff，。 ]{2,48}$/.test(first) ? first : t('problem')
}

/** @param props Sidebar geometry and account subscription.
 * @returns A compact entry that reopens the current operation.
 */
export function DeploymentBadge({ useDeployment, t, show, wide }: Props & PropsRuntime<'sidebar.footer.action'>) {
  const s = useDeployment(value => value)
  if (!s || !active(s)) return null
  const title = t(s.restartRequired ? 'restartTitle' : !s.canEnterApp ? 'background' : s.phase === 'updating' ? 'updating' : 'badge')
  return <button type="button" className={css.badge} aria-label={title} title={title} onClick={() => show('open')}>
    <span className={css.dot} />{wide && title}
  </button>
}

/** @param props Account operations and localized copy.
 * @returns A first-install gate or the non-blocking status of this window.
 */
export function DeploymentOverlay(props: Props & PropsRuntime<'shell.overlay'>) {
  const s = props.useDeployment(value => value)
  const visibility = props.useVisibility(value => value)
  const [gateEpoch, setGateEpoch] = useState<number>()
  const [inert, setInert] = useState(() => document.getElementById('root')?.inert ?? false)
  const gated = s && !s.canEnterApp && visibility !== 'hidden'
  useEffect(() => {
    if (gated) { setGateEpoch(s.epoch); return }
    const timer = setTimeout(() => setGateEpoch(undefined), 180)
    return () => clearTimeout(timer)
  }, [gated, s?.epoch])
  const [seen, setSeen] = useState('')
  useEffect(() => {
    const root = document.getElementById('root')
    if (!root) return
    const update = () => setInert(root.inert)
    update()
    const observer = new MutationObserver(update)
    observer.observe(root, { attributes: true, attributeFilter: ['inert'] })
    return () => observer.disconnect()
  }, [])
  const dismiss = useCallback(() => setSeen(s?.operationId ?? ''), [s?.operationId])
  if (!s || (inert && s.canEnterApp)) return null
  if (s.canEnterApp && gateEpoch === s.epoch && visibility !== 'hidden') {
    return <Card {...props} key={s.epoch} state={s} finishing />
  }
  if (s.phase === 'ready' && !s.restartRequired && s.updated && seen !== s.operationId) {
    return <Toast text={props.t('updated')} tone="success" onDone={dismiss} />
  }
  if (!active(s) || visibility === 'hidden' || (visibility === 'auto' && s.dismissed && s.phase === 'updates-available')) return null
  return <Card {...props} key={s.epoch} state={s} />
}

function Card({ state: s, t, show, request, busy, finishing = false }: Props & { state: PluginSyncSnapshot; finishing?: boolean }) {
  const gate = finishing || !s.canEnterApp
  const dialog = useRef<HTMLDialogElement>(null)
  const [late, setLate] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [notice, setNotice] = useState('')
  const [leaving, setLeaving] = useState(false)
  const [sending, setSending] = useState(false)
  const updating = s.phase === 'updating'
  const failed = s.phase === 'error'
  const offers = s.pendingUpdates
  const current = s.capabilities.find(item => item.packageName === s.progress.packageName)
  const restart = (window as Window & { dshDesktop?: { restart?: () => Promise<void> } }).dshDesktop?.restart
  useEffect(() => {
    if (!gate) return
    const element = dialog.current
    if (!element) return
    element.showModal()
    const timer = setTimeout(() => setLate(true), 25_000)
    return () => { clearTimeout(timer); element.close() }
  }, [gate])
  const send = useCallback(async (action: Action) => {
    setNotice('')
    try {
      if (action === 'logout' && !leaving) { setLeaving(true); return }
      if (action === 'apply' && await busy()) { setNotice(t('busy')); return }
      if (action === 'later') show('hidden')
      if (action === 'apply' || action === 'retry') { show('auto'); setSending(true) }
      await request(action, s.operationId)
    } catch { setNotice(t('offline')); show('open') }
    finally { setSending(false) }
  }, [busy, leaving, request, s.operationId, show, t])
  const logout = useCallback(() => send('logout'), [send])
  const stay = useCallback(() => setLeaving(false), [])
  const hide = useCallback(() => show('hidden'), [show])
  const later = useCallback(() => s.phase === 'updates-available' ? send('later') : hide(), [hide, send, s.phase])
  const cancel = useCallback(() => send('cancel'), [send])
  const retry = useCallback(() => send('retry'), [send])
  const apply = useCallback(() => send('apply'), [send])
  const relaunch = useCallback(() => restart?.().catch(() => setNotice(t('offline'))), [restart, t])
  const { ready, required, received, total } = s.progress
  const fraction = total ? received / total : 0
  const progress = updating ? s.updated / Math.max(1, offers.length + s.updated) : ready / Math.max(1, required)
  const title = t(s.restartRequired ? 'restartTitle' : failed ? 'incomplete' : gate ? 'preparing' : updating ? 'updating' : s.cancelled ? 'cancelled' : 'offer')
  const problems = s.capabilities.filter(c => ['failed', 'conflict', 'unavailable'].includes(c.status))
  const sharedFailure = gate && problems.length > 1 && problems.every(c => c.detail === problems[0]?.detail)
  const canApply = s.phase === 'updates-available' || (failed && offers.length > 0 && !problems.some(p => p.status === 'failed'))
  const content = <>
    <header><h2>{title}</h2>{gate && <span>{t('readyCount')} {ready} / {required}</span>}</header>
    {(gate || updating) && <>
      <progress aria-label={title} max={1} value={progress + (1 - progress) * fraction * 0.42} />
      {current && <p aria-live="polite">{current.displayName} · {t(label(current.status))}</p>}
      {gate && <details><summary>{t('details')}</summary>
        {s.capabilities.map(item => <div key={item.packageName} className={css.row}>
          <span>{item.displayName}</span><span>{t(label(item.status))}</span>
        </div>)}
      </details>}
    </>}
    {!gate && !updating && !s.restartRequired && <>
      {s.capabilities.filter(c => !c.required && ['failed', 'unavailable'].includes(c.status)).map(item => <p key={item.packageName} role="status">{item.displayName} · {reason(item.detail, t)}</p>)}
      {offers.slice(0, expanded ? undefined : 2).map(item => <section key={item.packageName}>
        <div className={css.row}><strong>{item.displayName}</strong><span>v{item.from} → v{item.version}</span></div>
        <p>{item.releaseNote.replace(/@shanqiao\/[\w.-]+/g, item.displayName)}</p>
      </section>)}
      {offers.length > 2 && <button className={css.link} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{t(expanded ? 'less' : 'more')}</button>}
      {offers.some(item => item.hasClientUi) && <p className={css.hint}>{t('refresh')}</p>}
    </>}
    {s.restartRequired && <p>{t(s.restartReason === 'client-timeout' ? 'timeout' : /lock|EBUSY|EPERM/i.test(s.restartReason) ? 'locked' : 'noReload')} {t('restartHelp')}</p>}
    {failed && <div role="alert" className={css.error}>
      {sharedFailure && <p>{reason(problems[0]?.detail ?? '', t)}。{t('batchFailed')}</p>}
      {!sharedFailure && problems.map(c => <p key={c.packageName}>{c.displayName} · {reason(c.detail, t)}{c.restoredVersion && <>，{t('restored')} v{c.restoredVersion}</>}</p>)}
      {!problems.length && <p>{reason(s.error, t)}</p>}
    </div>}
    {notice && <p role="alert" className={css.error}>{notice}</p>}
    {leaving && <p>{t('buddySignOutTitle')} {t('buddySignOutRunning')}</p>}
    <footer>
      {gate && !leaving && <button className={css.link} title={t('returning')} onClick={logout}>{t('switch')} / {t('signOut')}</button>}
      {leaving ? <><Button variant="outline" onClick={stay}>{t('cancel')}</Button>
        <Button variant="primary" onClick={logout}>{t('signOut')}</Button></> : <>
        {!gate && <Button variant="outline" onClick={later}>{t('later')}</Button>}
        {gate && (failed || late || s.restartRequired) && <Button variant="outline" onClick={hide}>{t('enter')}</Button>}
        {updating && offers.length > 0 && <Button variant="outline" disabled={s.cancelled} onClick={cancel}>{t(s.cancelled ? 'stopping' : 'stop')}</Button>}
        {s.restartRequired && restart && <Button variant="primary" onClick={relaunch}>{t('restart')}</Button>}
        {(failed || (gate && late)) && <Button variant="primary" disabled={sending} onClick={retry}>{t('retry')}</Button>}
        {canApply && !s.restartRequired && <Button variant="primary" disabled={sending} onClick={apply}>{t('apply')}</Button>}
      </>}
    </footer>
  </>
  return gate
    ? <dialog ref={dialog} data-finishing={finishing} aria-label={title} className={css.card}
      onCancel={event => event.preventDefault()}>{content}</dialog>
    : <aside className={`${css.card} ${css.corner}`} aria-label={title}>{content}</aside>
}
