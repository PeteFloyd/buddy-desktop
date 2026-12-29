// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { desktopRoster, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { BuddyAccountMenu } from '../src/client/BuddyAccountMenu.tsx'
import { zh } from '../src/client/locales.ts'
import type {} from '../src/client/index.ts'

afterEach(cleanup)

it('keeps the original web roster and selects one desktop account and brand', () => {
  const desktop = desktopRoster().rows.map(row => row.name)
  const web = webApp.rows.map(row => row.name)
  for (const name of ['client-ui-settings-buddy-account', 'knowledge-policy', 'client-ui-brand-shanqiao']) {
    expect(desktop.filter(row => row === `@deepseek-ai/dsh-${name}`)).toHaveLength(1)
    expect(web).not.toContain(`@deepseek-ai/dsh-${name}`)
  }
  for (const name of ['client-ui-settings-account', 'client-ui-account-notifications', 'client-ui-brand-official']) {
    expect(desktop).not.toContain(`@deepseek-ai/dsh-${name}`)
    expect(web).toContain(`@deepseek-ai/dsh-${name}`)
  }
})

it('shows a usable avatar, opens settings and reports expiry again after signing in', () => {
  const openSettings = vi.fn()
  const menu = (state: BuddyAccountState) => <BuddyAccountMenu {...({} as GlobalStandardProps)} wide settingsOpen={false}
    useCredits={select => select({ principalKey: 'local:alice', remaining: 325, remainingRequests: 32, dailyLimit: 500, enabled: true, canRequest: true, resetAt: '', exempt: false })} useAccount={select => select(state)} t={key => zh[key as keyof typeof zh]} openSettings={openSettings}
    openOnboarding={() => {}} signOut={async () => {}} hasRunningAccountTasks={async () => false} />
  const signedIn = menu({ status: 'signed_in', user: { id: 'u', username: 'alice', displayName: '' } })
  const view = render(signedIn)
  expect(view.container.querySelector('[data-credits="325"]')?.textContent).toContain('325')
  expect(view.getByText('a')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: zh.menu }))
  fireEvent.click(view.getByRole('menuitem', { name: zh.settings }))
  expect(openSettings).toHaveBeenCalledWith('account')
  for (let index = 0; index < 2; index++) {
    view.rerender(menu({ status: 'signed_out', reason: 'session_expired' }))
    expect(view.container.querySelector('[data-credits]')).toBeNull()
    expect(view.getByText(zh.sessionExpired)).toBeTruthy()
    view.rerender(signedIn)
    expect(view.queryByText(zh.sessionExpired)).toBeNull()
  }
})
