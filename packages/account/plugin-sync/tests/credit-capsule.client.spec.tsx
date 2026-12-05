// @vitest-environment jsdom
/**
 * The sidebar credit capsule: one line of balance, the exempt label, the spent
 * state, and the hidden state. The component itself is deliberately dumb, so
 * these cases pin exactly what the user can see, not how the Host computed it.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { CreditCapsule, type CreditCapsuleInjected } from '../src/client/CreditCapsule.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

const t = makeTranslate(zh, en) as never

/** One capsule owner a test scripts directly. */
function owner(label: string | undefined, exhausted = false): CreditCapsuleInjected & { refreshes: number } {
  const state = {
    refreshes: 0,
    label: () => label,
    exhausted: () => exhausted,
    refresh: () => { state.refreshes += 1 },
  }
  return state
}

describe('credit capsule', () => {
  it('renders the balance line and refreshes on click', () => {
    const capsule = owner('积分 480 / 500')
    render(<CreditCapsule t={t} capsule={capsule} />)
    expect(screen.getByText('积分 480 / 500')).toBeTruthy()
    fireEvent.click(screen.getByRole('button'))
    expect(capsule.refreshes).toBe(1)
  })

  it('renders nothing while signed out', () => {
    const { container } = render(<CreditCapsule t={t} capsule={owner(undefined)} />)
    expect(container.textContent).toBe('')
  })

  it('marks a spent balance so the row can be dimmed', () => {
    render(<CreditCapsule t={t} capsule={owner('积分 0 / 500', true)} />)
    expect(screen.getByRole('button').className).toContain('plugin-sync-capsule--spent')
  })

  it('shows the exempt label for an administrator', () => {
    render(<CreditCapsule t={t} capsule={owner('管理账号 · 不扣积分')} />)
    expect(screen.getByText('管理账号 · 不扣积分')).toBeTruthy()
  })
})
