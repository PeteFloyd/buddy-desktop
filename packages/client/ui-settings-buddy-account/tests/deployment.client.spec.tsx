// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PluginSyncSnapshot } from '@deepseek-ai/dsh-plugin-sync/types'
import { DeploymentOverlay } from '../src/client/Deployment.tsx'
import { zh } from '../src/client/locales.ts'
import type {} from '../src/client/index.ts'

afterEach(cleanup)

const plugin = { packageName: '@shanqiao/example', displayName: '司办知识库', hasClientUi: true, version: '1.0.1' }
const snapshot: PluginSyncSnapshot = {
  userId: 'owner', sequence: 2, epoch: 1, generation: 4, operationId: 'update', phase: 'updates-available', canEnterApp: true,
  error: '', dismissed: false, cancelled: false, updated: 0, restartReason: '', restartRequired: false,
  pendingUpdates: [{ ...plugin, from: '1.0.0', releaseNote: '检索结果新增来源页码。' }],
  capabilities: [{ ...plugin, required: true, status: 'applied', detail: '' }],
  progress: { ready: 1, required: 1, stage: 'settled', packageName: '', received: 0, total: 0 },
  credits: null, receipts: [], awaitingClient: null,
}
function view(state: PluginSyncSnapshot, running = false) {
  const request = vi.fn(async () => {})
  const result = render(<DeploymentOverlay {...({} as GlobalStandardProps)} t={key => zh[key as keyof typeof zh]}
    useDeployment={select => select(state)} useVisibility={select => select('auto')} show={vi.fn()}
    request={request} busy={async () => running} />)
  return { ...result, request }
}

it('uses release names and asks the owner before replacing a client plugin', async () => {
  const card = view(snapshot)
  expect(card.container.textContent).toContain(plugin.displayName)
  expect(card.container.textContent).not.toContain(plugin.packageName)
  expect(card.container.textContent).toContain(zh.refresh)
  fireEvent.click(card.getByText(zh.apply))
  await waitFor(() => expect(card.request).toHaveBeenCalledWith('apply', 'update'))
})

it('keeps the offer while active work blocks replacement', async () => {
  const card = view(snapshot, true)
  fireEvent.click(card.getByText(zh.apply))
  await card.findByText(zh.busy)
  expect(card.request).not.toHaveBeenCalled()
})

it('reports a confirmed restoration without leaking the internal diagnostic', () => {
  const card = view({ ...snapshot, phase: 'error', capabilities: [{ ...plugin, required: true, status: 'failed',
    detail: '激活插件失败（enable）：@shanqiao/example', restoredVersion: '1.0.0' }] })
  expect(card.getByRole('alert').textContent).toContain('已自动恢复至 v1.0.0')
  expect(card.container.textContent).not.toContain(plugin.packageName)
  expect(card.getByText(zh.retry)).toBeTruthy()
})

it('offers retry after an optional rollback without gating the conversation', async () => {
  const card = view({ ...snapshot, capabilities: [{ ...plugin, required: false, status: 'failed',
    detail: '激活插件失败', restoredVersion: '1.0.0' }] })
  expect(card.queryByRole('dialog')).toBeNull()
  expect(card.getByRole('alert').textContent).toContain('已自动恢复至 v1.0.0')
  fireEvent.click(card.getByText(zh.retry))
  await waitFor(() => expect(card.request).toHaveBeenCalledWith('retry', 'update'))
})
