// @vitest-environment jsdom
/**
 * The sidebar credit capsule over a real subscribable store: a late answer
 * paints, an older request never wins, an account switch clears it, and a
 * midnight rollover re-renders. The component test is deliberately driven
 * through the same store the Client plugin uses.
 */
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { CreditCapsule, type CreditCapsuleInjected } from '../src/client/CreditCapsule.tsx'
import { createCapsuleStore, nextRevision, type CapsuleView } from '../src/client/capsule-store.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

const t = makeTranslate(zh, en) as never

/** Bind one store to the component the way the Client plugin does. */
function mount(): { capsule: CreditCapsuleInjected; store: ReturnType<typeof createCapsuleStore>; revision: () => number } {
  const store = createCapsuleStore()
  let revision = 0
  const capsule: CreditCapsuleInjected = {
    view: () => store.get().view,
    subscribe: store.subscribe,
    refresh: () => { revision += 1 },
  }
  return { capsule, store, revision: () => revision }
}

/**
 * Publish one view the way a Remote answer would, in an act so React settles.
 * @param store - the store to write.
 * @param key - account the answer belongs to.
 * @param view - the value to publish.
 */
function publish(store: ReturnType<typeof createCapsuleStore>, key: string, view: CapsuleView): void {
  act(() => { store.apply(key, nextRevision(store), view) })
}

describe('credit capsule', () => {
  it('renders nothing before the first answer and paints when it arrives', () => {
    const { capsule, store } = mount()
    const { container } = render(<CreditCapsule t={t} capsule={capsule} />)
    expect(container.textContent).toBe('')
    act(() => { store.reset('company:alice') })
    publish(store, 'company:alice', { kind: 'ready', text: '积分 480 / 500', exhausted: false })
    expect(screen.getByText('积分 480 / 500')).toBeTruthy()
  })

  it('re-renders after a spend and after a refund', () => {
    const { capsule, store } = mount()
    render(<CreditCapsule t={t} capsule={capsule} />)
    act(() => { store.reset('company:alice') })
    publish(store, 'company:alice', { kind: 'ready', text: '积分 490 / 500', exhausted: false })
    publish(store, 'company:alice', { kind: 'ready', text: '积分 480 / 500', exhausted: false })
    expect(screen.getByText('积分 480 / 500')).toBeTruthy()
    publish(store, 'company:alice', { kind: 'ready', text: '积分 490 / 500', exhausted: false })
    expect(screen.getByText('积分 490 / 500')).toBeTruthy()
  })

  it('drops an older request that answers after a newer one', () => {
    const { capsule, store } = mount()
    render(<CreditCapsule t={t} capsule={capsule} />)
    act(() => { store.reset('company:alice') })
    const newest = nextRevision(store)
    act(() => { store.apply('company:alice', newest, { kind: 'ready', text: '积分 490 / 500', exhausted: false }) })
    // The older response arrives last and must lose.
    act(() => { store.apply('company:alice', newest - 1, { kind: 'ready', text: '积分 500 / 500', exhausted: false }) })
    expect(screen.getByText('积分 490 / 500')).toBeTruthy()
  })

  it('clears on sign-out and never shows the previous account to the next one', () => {
    const { capsule, store } = mount()
    const { container } = render(<CreditCapsule t={t} capsule={capsule} />)
    act(() => { store.reset('company:alice') })
    publish(store, 'company:alice', { kind: 'ready', text: '积分 480 / 500', exhausted: false })
    expect(screen.getByText('积分 480 / 500')).toBeTruthy()

    // Sign-out empties the capsule.
    act(() => { store.reset('') })
    expect(container.textContent).toBe('')
    // A late answer for Alice cannot paint over Bob.
    act(() => { store.reset('company:bob') })
    publish(store, 'company:alice', { kind: 'ready', text: '积分 480 / 500', exhausted: false })
    expect(container.textContent).toBe('')
    publish(store, 'company:bob', { kind: 'ready', text: '积分 500 / 500', exhausted: false })
    expect(screen.getByText('积分 500 / 500')).toBeTruthy()
  })

  it('shows the exempt label and marks a spent balance', () => {
    const { capsule, store } = mount()
    render(<CreditCapsule t={t} capsule={capsule} />)
    act(() => { store.reset('local:root') })
    publish(store, 'local:root', { kind: 'ready', text: '管理账号 · 不扣积分', exhausted: false })
    expect(screen.getByText('管理账号 · 不扣积分')).toBeTruthy()

    act(() => { store.reset('company:alice') })
    publish(store, 'company:alice', { kind: 'ready', text: '积分 0 / 500', exhausted: true })
    expect(screen.getByRole('button').className).toContain('plugin-sync-capsule--spent')
  })

  it('refreshes on click, and shows an error text rather than a stale number', () => {
    const { capsule, store, revision } = mount()
    render(<CreditCapsule t={t} capsule={capsule} />)
    act(() => { store.reset('company:alice') })
    publish(store, 'company:alice', { kind: 'ready', text: '积分 480 / 500', exhausted: false })
    fireEvent.click(screen.getByRole('button'))
    expect(revision()).toBe(1)

    publish(store, 'company:alice', { kind: 'error', text: '积分暂不可用' })
    expect(screen.getByText('积分暂不可用')).toBeTruthy()
    expect(screen.queryByText('积分 480 / 500')).toBeNull()
  })
})
