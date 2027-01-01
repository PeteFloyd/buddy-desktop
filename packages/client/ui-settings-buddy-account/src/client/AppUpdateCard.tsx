/** Top-right floating card for Desktop application updates, sharing Deployment visual chrome. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './Deployment.module.css'

/** Classified failure codes emitted by the Desktop preload bridge. */
export type DesktopUpdateFailureKind =
  | 'configuration'
  | 'check'
  | 'check-network'
  | 'download'
  | 'download-network'
  | 'download-space'
  | 'download-permission'
  | 'download-busy'
  | 'install'
  | 'install-network'
  | 'stop-failed'
  | 'tasks-unavailable'
  | 'fullscreen-timeout'

/** Public Desktop update status consumed by the floating card. */
export interface DesktopUpdatePresentation {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailureKind
  readonly configurationError?: 'read' | 'format' | 'channel' | 'cleanup'
}

/** Electron preload API for Desktop updates (absent in browser mode). */
export interface DesktopUpdateBridge {
  status(): Promise<DesktopUpdatePresentation>
  open(): Promise<void>
  subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
}

const SILENT_FAILURES: ReadonlySet<DesktopUpdateFailureKind> = new Set([
  'check', 'check-network', 'configuration',
])

const ERROR_KEYS: Readonly<Record<DesktopUpdateFailureKind, Parameters<PropsLocale<'settings.buddyAccount'>['t']>[0]>> = {
  configuration: 'appUpdateErrConfig',
  check: 'appUpdateErrCheck',
  'check-network': 'appUpdateErrCheckNetwork',
  download: 'appUpdateErrDownload',
  'download-network': 'appUpdateErrDownloadNetwork',
  'download-space': 'appUpdateErrDownloadSpace',
  'download-permission': 'appUpdateErrDownloadPermission',
  'download-busy': 'appUpdateErrDownloadBusy',
  install: 'appUpdateErrInstall',
  'install-network': 'appUpdateErrInstallNetwork',
  'stop-failed': 'appUpdateErrStopFailed',
  'tasks-unavailable': 'appUpdateErrTasksUnavailable',
  'fullscreen-timeout': 'appUpdateErrFullscreen',
}

function readDesktopUpdates(): DesktopUpdateBridge | undefined {
  const carrier = (globalThis as typeof globalThis & {
    dshDesktop?: { protocolVersion?: number; updates?: DesktopUpdateBridge }
  }).dshDesktop
  return carrier?.protocolVersion === 1 ? carrier.updates : undefined
}

function formatVersion(version: string | undefined): string | undefined {
  if (!version) return undefined
  const trimmed = version.trim()
  if (!trimmed) return undefined
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`
}

function dismissKey(state: DesktopUpdatePresentation): string {
  return `${state.phase}:${formatVersion(state.version)?.toLowerCase() ?? ''}`
}

function shouldShowError(state: DesktopUpdatePresentation, interacted: boolean): boolean {
  if (interacted) return true
  if (state.failure === undefined) return false
  return !SILENT_FAILURES.has(state.failure)
}

function isRootInert(root: HTMLElement | null): boolean {
  return Boolean(root && (root.inert || root.hasAttribute('inert')))
}

/** Observe whether `#root` is marked `inert` (e.g. a native modal is active). */
export function useRootInert(): boolean {
  const [inert, setInert] = useState(() => isRootInert(document.getElementById('root')))
  useEffect(() => {
    const root = document.getElementById('root')
    if (!root) return
    const update = () => setInert(isRootInert(root))
    update()
    const observer = new MutationObserver(update)
    observer.observe(root, { attributes: true, attributeFilter: ['inert'] })
    return () => observer.disconnect()
  }, [])
  return inert
}

/** Props for the Desktop application update floating card. */
export interface AppUpdateCardProps extends PropsLocale<'settings.buddyAccount'> {
  /** Check whether active conversations or background tasks are running before restart. */
  busy: () => Promise<boolean>
  /** True when another top-right corner card (e.g. plugin deployment) currently owns the corner. */
  yielded?: boolean
}

/**
 * Floating top-right card for Desktop application updates.
 * Renders nothing in browser mode, while `#root` is inert, or when yielded to a plugin update card.
 */
export function AppUpdateCard({ t, busy, yielded = false }: AppUpdateCardProps) {
  const inert = useRootInert()
  const [state, setState] = useState<DesktopUpdatePresentation>()
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set())
  const [interacted, setInteracted] = useState(false)
  const [opening, setOpening] = useState(false)
  const [checkingBusy, setCheckingBusy] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [notice, setNotice] = useState('')
  const mounted = useRef(true)
  const bridgeRef = useRef<DesktopUpdateBridge | undefined>(undefined)

  useEffect(() => {
    mounted.current = true
    const bridge = readDesktopUpdates()
    bridgeRef.current = bridge
    if (!bridge) return
    let active = true
    let received = false
    const unsubscribe = bridge.subscribe((next) => {
      if (!active) return
      received = true
      setState(next)
      if (next.phase === 'downloading' || next.phase === 'verifying' || next.phase === 'installing' || next.phase === 'ready') {
        setOpening(false)
      }
      setNotice('')
    })
    void bridge.status().then(
      (initial) => { if (active && !received) setState(initial) },
      () => { /* Keep hidden on initial status read error; live events may still arrive. */ },
    )
    return () => {
      active = false
      mounted.current = false
      bridgeRef.current = undefined
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    setConfirmRestart(false)
    setNotice('')
  }, [state?.phase, state?.version])

  const openUpdate = useCallback(async (clearErrorKey?: string) => {
    const bridge = bridgeRef.current
    if (!bridge || opening) return
    setInteracted(true)
    setNotice('')
    if (clearErrorKey) {
      setDismissed((prev) => {
        if (!prev.has(clearErrorKey)) return prev
        const next = new Set(prev)
        next.delete(clearErrorKey)
        return next
      })
    }
    setOpening(true)
    try {
      await bridge.open()
    } catch {
      if (mounted.current) setNotice(t('offline'))
    } finally {
      if (mounted.current) setOpening(false)
    }
  }, [opening, t])

  const onDismiss = useCallback(() => {
    if (!state) return
    const key = dismissKey(state)
    setConfirmRestart(false)
    setNotice('')
    setDismissed((prev) => {
      if (prev.has(key)) return prev
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }, [state])

  const onDownload = useCallback(() => { void openUpdate() }, [openUpdate])
  const onRetry = useCallback(() => {
    void openUpdate(state ? dismissKey(state) : undefined)
  }, [openUpdate, state])

  const onRestart = useCallback(async () => {
    if (opening || checkingBusy) return
    if (!confirmRestart) {
      setCheckingBusy(true)
      setNotice('')
      let running = false
      try {
        running = await busy()
      } catch {
        running = true
      } finally {
        if (mounted.current) setCheckingBusy(false)
      }
      if (!mounted.current) return
      if (running) {
        setConfirmRestart(true)
        setNotice(t('appUpdateBusy'))
        return
      }
    }
    setConfirmRestart(false)
    await openUpdate()
  }, [busy, checkingBusy, confirmRestart, openUpdate, opening, t])
  const handleRestart = useCallback(() => { void onRestart() }, [onRestart])

  if (yielded || inert || !state) return null
  if (state.phase === 'idle' || state.phase === 'checking') return null
  const key = dismissKey(state)
  if (dismissed.has(key)) return null
  if (state.phase === 'error' && !shouldShowError(state, interacted)) return null

  const version = formatVersion(state.version)

  if (state.phase === 'available') {
    const title = t('appUpdateAvailable')
    return <aside className={`${css.card} ${css.corner}`} aria-label={title}>
      <header><h2>{title}</h2>{version && <span>{version}</span>}</header>
      <p>{t('appUpdateAvailableBody')}</p>
      {notice && <p role="alert" className={css.error}>{notice}</p>}
      <footer>
        <Button variant="outline" onClick={onDismiss}>{t('appUpdateLater')}</Button>
        <Button variant="primary" disabled={opening} aria-busy={opening || undefined} onClick={onDownload}>{t('appUpdateDownload')}</Button>
      </footer>
    </aside>
  }

  if (state.phase === 'downloading') {
    const title = t('appUpdateDownloading')
    const percent = typeof state.percent === 'number' && Number.isFinite(state.percent)
      ? Math.round(Math.max(0, Math.min(100, state.percent)))
      : undefined
    return <aside className={`${css.card} ${css.corner}`} aria-label={title}>
      <header><h2>{title}</h2>{percent !== undefined && <span>{percent}%</span>}</header>
      <progress aria-label={title} max={100} value={percent ?? 0} />
      <p>{version ? `${version} · ` : ''}{t('appUpdateDownloadingBody')}</p>
      <footer>
        <Button variant="outline" onClick={onDismiss}>{t('appUpdateBackground')}</Button>
      </footer>
    </aside>
  }

  if (state.phase === 'verifying' || state.phase === 'installing') {
    const title = t(state.phase === 'verifying' ? 'appUpdateVerifying' : 'appUpdateInstalling')
    const body = t(state.phase === 'verifying' ? 'appUpdateVerifyingBody' : 'appUpdateInstallingBody')
    return <aside className={`${css.card} ${css.corner}`} aria-label={title}>
      <header><h2>{title}</h2>{version && <span>{version}</span>}</header>
      <progress aria-label={title} />
      <p aria-live="polite">{body}</p>
    </aside>
  }

  if (state.phase === 'ready') {
    const title = t('appUpdateReady')
    return <aside className={`${css.card} ${css.corner}`} aria-label={title}>
      <header><h2>{title}</h2>{version && <span>{version}</span>}</header>
      <p>{t('appUpdateReadyBody')}</p>
      {notice && <p role="alert" className={css.error}>{notice}</p>}
      <footer>
        <Button variant="outline" onClick={onDismiss}>{t('appUpdateLaterRestart')}</Button>
        <Button variant="primary" disabled={opening || checkingBusy} aria-busy={opening || checkingBusy || undefined} onClick={handleRestart}>
          {t('appUpdateRestart')}
        </Button>
      </footer>
    </aside>
  }

  const title = t('appUpdateErrorTitle')
  const errorText = t(ERROR_KEYS[state.failure ?? 'install'])
  return <aside className={`${css.card} ${css.corner}`} aria-label={title}>
    <header><h2>{title}</h2>{version && <span>{version}</span>}</header>
    <div role="alert" className={css.error}><p>{errorText}</p></div>
    {notice && <p role="alert" className={css.error}>{notice}</p>}
    <footer>
      <Button variant="outline" onClick={onDismiss}>{t('appUpdateLater')}</Button>
      <Button variant="primary" disabled={opening} aria-busy={opening || undefined} onClick={onRetry}>{t('retry')}</Button>
    </footer>
  </aside>
}
