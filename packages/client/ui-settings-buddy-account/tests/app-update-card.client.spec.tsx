// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PluginSyncSnapshot } from '@deepseek-ai/dsh-plugin-sync/types'
import { AppUpdateCard, type DesktopUpdateBridge, type DesktopUpdatePresentation } from '../src/client/AppUpdateCard.tsx'
import { DeploymentOverlay } from '../src/client/Deployment.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  delete (globalThis as { dshDesktop?: unknown }).dshDesktop
  const root = document.getElementById('root')
  if (root) root.remove()
})

const t = (key: string) => zh[key as keyof typeof zh]
const tEn = (key: string) => en[key as keyof typeof en]

function stubUpdates(initial: DesktopUpdatePresentation = { phase: 'idle' }) {
  const listeners = new Set<(state: DesktopUpdatePresentation) => void>()
  const status = vi.fn(async () => initial)
  const open = vi.fn(async () => {})
  const unsubscribe = vi.fn()
  const bridge: DesktopUpdateBridge = {
    status,
    open,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        unsubscribe()
      }
    },
  }
  ;(globalThis as { dshDesktop?: unknown }).dshDesktop = { protocolVersion: 1, updates: bridge }
  const emit = async (state: DesktopUpdatePresentation) => {
    await act(async () => {
      for (const listener of listeners) listener(state)
    })
  }
  return { status, open, unsubscribe, emit, listenerCount: () => listeners.size }
}

const plugin = { packageName: '@shanqiao/example', displayName: '司办知识库', hasClientUi: true, version: '1.0.1' }
const pluginSnapshot: PluginSyncSnapshot = {
  userId: 'owner', sequence: 2, epoch: 1, generation: 4, operationId: 'update', phase: 'updates-available', canEnterApp: true,
  error: '', dismissed: false, cancelled: false, updated: 0, restartReason: '', restartRequired: false,
  pendingUpdates: [{ ...plugin, from: '1.0.0', releaseNote: '检索结果新增来源页码。' }],
  capabilities: [{ ...plugin, required: true, status: 'applied', detail: '' }],
  progress: { ready: 1, required: 1, stage: 'settled', packageName: '', received: 0, total: 0 },
  credits: null, receipts: [], awaitingClient: null,
}

it('renders nothing and throws no errors in browser mode without dshDesktop.updates', () => {
  const view = render(<AppUpdateCard t={t} busy={async () => false} />)
  expect(view.container.innerHTML).toBe('')
})

it('shows available card with formatted version and calls updates.open() on download', async () => {
  const u = stubUpdates({ phase: 'available', version: '0.4.1' })
  const view = render(<AppUpdateCard t={t} busy={async () => false} />)
  await screen.findByText(zh.appUpdateAvailable)
  expect(view.container.textContent).toContain('v0.4.1')
  expect(view.container.textContent).toContain(zh.appUpdateAvailableBody)

  fireEvent.click(screen.getByRole('button', { name: zh.appUpdateDownload }))
  await waitFor(() => expect(u.open).toHaveBeenCalledOnce())

  // Version already prefixed with 'v' must not render 'vv'.
  await u.emit({ phase: 'available', version: 'v0.4.2' })
  expect(view.container.textContent).toContain('v0.4.2')
  expect(view.container.textContent).not.toContain('vv0.4.2')

  view.unmount()
  expect(u.unsubscribe).toHaveBeenCalledOnce()
})

it('renders downloading progress bar and hides on background download without suppressing ready', async () => {
  const u = stubUpdates()
  const view = render(<AppUpdateCard t={t} busy={async () => false} />)
  await u.emit({ phase: 'downloading', version: '0.4.1', percent: 42 })
  expect(screen.getByText(zh.appUpdateDownloading)).toBeTruthy()
  expect(screen.getByText('42%')).toBeTruthy()
  const bar = screen.getByRole('progressbar') as HTMLProgressElement
  expect(bar.max).toBe(100)
  expect(bar.value).toBe(42)

  fireEvent.click(screen.getByRole('button', { name: zh.appUpdateBackground }))
  expect(screen.queryByRole('complementary')).toBeNull()

  await u.emit({ phase: 'downloading', version: '0.4.1', percent: 85 })
  expect(screen.queryByRole('complementary')).toBeNull()

  await u.emit({ phase: 'verifying', version: '0.4.1' })
  expect(screen.getByText(zh.appUpdateVerifying)).toBeTruthy()
  expect(screen.getByRole('progressbar').hasAttribute('value')).toBe(false)

  await u.emit({ phase: 'installing', version: '0.4.1' })
  expect(screen.getByText(zh.appUpdateInstalling)).toBeTruthy()
  expect(screen.getByRole('progressbar').hasAttribute('value')).toBe(false)

  await u.emit({ phase: 'ready', version: '0.4.1' })
  expect(screen.getByText(zh.appUpdateReady)).toBeTruthy()
  view.unmount()
})

it('handles ready restart with busy task warning and second-click confirmation', async () => {
  const u = stubUpdates({ phase: 'ready', version: '0.4.1' })
  const busy = vi.fn(async () => true)
  render(<AppUpdateCard t={t} busy={busy} />)
  await screen.findByText(zh.appUpdateReady)
  expect(screen.getByText('v0.4.1')).toBeTruthy()
  expect(screen.getByText(zh.appUpdateReadyBody)).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: zh.appUpdateRestart }))
  await screen.findByText(zh.appUpdateBusy)
  expect(busy).toHaveBeenCalledOnce()
  expect(u.open).not.toHaveBeenCalled()

  // Second click confirms restart even while tasks were reported running.
  fireEvent.click(screen.getByRole('button', { name: zh.appUpdateRestart }))
  await waitFor(() => expect(u.open).toHaveBeenCalledOnce())
})

it('dismisses per phase:version so later ready and newer available versions still appear', async () => {
  const u = stubUpdates({ phase: 'available', version: '0.4.1' })
  render(<AppUpdateCard t={t} busy={async () => false} />)
  await screen.findByText(zh.appUpdateAvailable)

  fireEvent.click(screen.getByRole('button', { name: zh.appUpdateLater }))
  expect(screen.queryByRole('complementary')).toBeNull()

  // Same phase + version stays hidden.
  await u.emit({ phase: 'available', version: '0.4.1' })
  expect(screen.queryByRole('complementary')).toBeNull()

  // Ready for the same version re-opens.
  await u.emit({ phase: 'ready', version: '0.4.1' })
  expect(screen.getByText(zh.appUpdateReady)).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: zh.appUpdateLaterRestart }))
  expect(screen.queryByRole('complementary')).toBeNull()

  // Newer version re-opens available prompt.
  await u.emit({ phase: 'available', version: '0.4.2' })
  expect(screen.getByText(zh.appUpdateAvailable)).toBeTruthy()
  expect(screen.getByText('v0.4.2')).toBeTruthy()
})

it('yields when plugin DeploymentOverlay card is visible or when root is inert', async () => {
  const root = document.createElement('div')
  root.id = 'root'
  document.body.appendChild(root)

  const u = stubUpdates({ phase: 'available', version: '0.4.1' })
  const idlePlugin: PluginSyncSnapshot = { ...pluginSnapshot, phase: 'ready', pendingUpdates: [] }
  const renderOverlay = (state: PluginSyncSnapshot | undefined) => (
    <DeploymentOverlay {...({} as GlobalStandardProps)} t={t}
      useDeployment={select => select(state)} useVisibility={select => select('auto')}
      show={vi.fn()} request={vi.fn(async () => {})} busy={async () => false} />
  )

  const view = render(renderOverlay(pluginSnapshot), { container: root })
  await act(async () => {})
  // Plugin update card owns the corner; app update card must yield.
  expect(screen.getByText(zh.offer)).toBeTruthy()
  expect(screen.queryByText(zh.appUpdateAvailable)).toBeNull()

  // Once plugin card clears, app update card appears without losing state.
  view.rerender(renderOverlay(idlePlugin))
  await screen.findByText(zh.appUpdateAvailable)

  // Setting #root inert hides the card (use content attribute since jsdom does not reflect .inert).
  await act(async () => { root.setAttribute('inert', '') })
  await waitFor(() => expect(screen.queryByText(zh.appUpdateAvailable)).toBeNull())

  // Clearing inert restores it.
  await act(async () => { root.removeAttribute('inert') })
  await screen.findByText(zh.appUpdateAvailable)

  // Dismissed state survives plugin card yielding cycle.
  fireEvent.click(screen.getByRole('button', { name: zh.appUpdateLater }))
  expect(screen.queryByText(zh.appUpdateAvailable)).toBeNull()
  view.rerender(renderOverlay(pluginSnapshot))
  view.rerender(renderOverlay(idlePlugin))
  expect(screen.queryByText(zh.appUpdateAvailable)).toBeNull()
  expect(u.listenerCount()).toBe(1)

  // Works even when plugin deployment snapshot is undefined.
  await u.emit({ phase: 'available', version: '0.4.3' })
  view.rerender(renderOverlay(undefined))
  await screen.findByText(zh.appUpdateAvailable)
  expect(view.container.textContent).toContain('v0.4.3')
})

it('suppresses silent check errors while showing download/install and user-triggered errors', async () => {
  const u = stubUpdates({ phase: 'error', failure: 'check-network' })
  render(<AppUpdateCard t={t} busy={async () => false} />)
  await act(async () => {})
  expect(screen.queryByRole('complementary')).toBeNull()

  await u.emit({ phase: 'error', failure: 'check' })
  expect(screen.queryByRole('complementary')).toBeNull()

  await u.emit({ phase: 'error', failure: 'download-network', version: '0.4.1' })
  expect(screen.getByRole('alert').textContent).toBe(zh.appUpdateErrDownloadNetwork)
  fireEvent.click(screen.getByRole('button', { name: zh.retry }))
  await waitFor(() => expect(u.open).toHaveBeenCalledOnce())

  // After user interacted with the card, even a check error is surfaced with retry.
  await u.emit({ phase: 'error', failure: 'check-network', version: '0.4.1' })
  expect(screen.getByRole('alert').textContent).toBe(zh.appUpdateErrCheckNetwork)
})

it('handles rejected status and open calls gracefully and supports English locale', async () => {
  const u = stubUpdates({ phase: 'available', version: '0.4.1' })
  u.status.mockRejectedValueOnce(new Error('IPC down'))
  u.open.mockRejectedValueOnce(new Error('Open failed'))
  render(<AppUpdateCard t={tEn} busy={async () => false} />)
  await act(async () => {})
  expect(screen.queryByRole('complementary')).toBeNull()

  await u.emit({ phase: 'available', version: '0.4.1' })
  expect(screen.getByText(en.appUpdateAvailable)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.appUpdateDownload }))
  await screen.findByText(en.offline)
  expect(u.open).toHaveBeenCalledOnce()
})
