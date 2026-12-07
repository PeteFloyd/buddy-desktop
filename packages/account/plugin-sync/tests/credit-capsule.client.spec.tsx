// @vitest-environment jsdom
/**
 * The sidebar credit capsule through the real Client composition: the plugin's
 * own `apply`, the account Remote stream, the `pluginSync` Remote face and the
 * production Slot registry all run here.
 *
 * Each case drives the Host answers the Client would receive, so it pins what the
 * employee actually sees after an async first read, a spend, a refund, the
 * Shanghai midnight rollover, a sign-out, a late answer for an employee who left,
 * and a slot remount — not a component rendered with a fixed label.
 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent } from '@testing-library/react'
import { SlotTestRuntime, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import type { CreditStatusSnapshot, PluginSyncSnapshot } from '../src/contracts.ts'
import { apply, inject } from '../src/client/index.ts'
import {
  CAPSULE_POLL_MS, CAPSULE_ROLLOVER_GRACE_MS,
} from '../src/client/credit-capsule-source.ts'

usePinnedBrowserLanguages('zh-CN')

const ALICE = { id: 'user-1', username: 'alice', displayName: 'Alice' } as const
const BOB = { id: 'user-2', username: 'bob', displayName: 'Bob' } as const

const disposers: Array<() => Promise<void>> = []

afterEach(async () => {
  cleanup()
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  vi.useRealTimers()
})

beforeEach(() => {
  // Only the capsule's own timers: promises, React's scheduler and `Date` stay
  // real, so the poll and the reset instant behave as they do in production.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
})

/** One Host round trip the spec settles by hand. */
interface Deferred {
  readonly promise: Promise<{ readonly ok: true; readonly value: PluginSyncSnapshot }>
  resolve(value: PluginSyncSnapshot): void
  fail(): void
}

/**
 * A promise the spec settles by hand, standing in for a slow Host answer.
 * @returns the pending call and its two settlers.
 */
function deferred(): Deferred {
  const { promise, resolve, reject } = Promise.withResolvers<{ readonly ok: true; readonly value: PluginSyncSnapshot }>()
  return {
    promise,
    resolve: (value) => { resolve({ ok: true, value }) },
    fail: () => { reject(new Error('transport failed')) },
  }
}

/** One credit body the Host's credit route would answer with. */
function creditsOf(principalKey: string, remaining: number, overrides: Partial<CreditStatusSnapshot> = {}): CreditStatusSnapshot {
  return {
    enabled: true,
    dailyLimit: 500,
    requestCost: 10,
    timezone: 'Asia/Shanghai',
    principalKey,
    usageDate: '2026-12-05',
    resetAt: new Date(Date.now() + 3_600_000).toISOString(),
    exempt: false,
    simulatingNonAdmin: false,
    consumed: 500 - remaining,
    adjustment: 0,
    remaining,
    remainingRequests: Math.floor(remaining / 10),
    canRequest: remaining >= 10,
    ...overrides,
  }
}

/** One snapshot for a signed-in employee whose manifest already names them. */
function snapshotOf(
  principalKey: string,
  credits: CreditStatusSnapshot | null,
  creditsError: string | null = null,
): PluginSyncSnapshot {
  return {
    signedIn: true,
    principalKey,
    syncState: 'ok',
    lastSyncAt: '2026-12-05T00:00:00.000Z',
    lastSyncError: null,
    restartRequired: false,
    managedPlugins: [],
    credits,
    creditsError,
  }
}

/**
 * The Buddy account stream as the Host publishes it: every opening generation
 * repeats the state in force, then reports each later transition.
 */
function accountChannel() {
  let current: BuddyAccountState | undefined
  const pending: BuddyAccountState[] = []
  let wake = (): void => {}
  return {
    /**
     * Publish one transition.
     * @param state - the state the Host now reports.
     */
    push(state: BuddyAccountState): void {
      current = state
      pending.push(state)
      wake()
    },
    /**
     * One physical generation of the account stream.
     * @param signal - the generation's cancellation lifetime.
     */
    open: async function* (signal: AbortSignal): AsyncGenerator<BuddyAccountState> {
      if (current !== undefined) yield current
      while (!signal.aborted) {
        const next = pending.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    },
  }
}

/**
 * Assemble the real Client plugin over a Host whose answers the spec settles.
 * @returns the runtime, the scripted account channel, and the capsule seat.
 */
async function bench() {
  const runtime = await SlotTestRuntime.create()
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  const accounts = accountChannel()
  /** Every read the Client has issued, oldest first. */
  const reads: Deferred[] = []
  const counts = { getSnapshot: 0, refresh: 0 }
  const collect = (): Promise<{ readonly ok: true; readonly value: PluginSyncSnapshot }> => {
    const next = deferred()
    reads.push(next)
    return next.promise
  }
  runtime.remote.provideNamespaces({
    buddyAccount: { watchState: (signal: AbortSignal) => accounts.open(signal) },
    pluginSync: {
      getSnapshot: () => { counts.getSnapshot += 1; return collect() },
      refresh: () => { counts.refresh += 1; return collect() },
    },
  })
  await runtime.declare({ 'sidebar.footer.action': { kind: 'list', scope: 'root' } })
  const mount = async () => {
    const mounted = await runtime.mount({ inject: [...inject], apply })
    disposers.push(async () => { await mounted.dispose() })
    return mounted
  }
  const handle = await mount()
  const seat = (wide = true) => {
    const container = runtime.renderSlot('sidebar.footer.action', { wide }).container
    return {
      text: () => container.textContent ?? '',
      button: () => container.querySelector('button'),
    }
  }
  return { runtime, accounts, reads, counts, handle, mount, seat }
}

/** Let React and the Remote stream settle after a scripted change. */
async function settle(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}

/** Sign one employee in and let the stream deliver the frame. */
async function signIn(accounts: ReturnType<typeof accountChannel>, user: typeof ALICE | typeof BOB): Promise<void> {
  accounts.push({ status: 'signed_in', user })
  await settle()
}

describe('credit capsule in the Client composition', () => {
  it('renders the scheme A credit card with an accessible progress track', async () => {
    const { accounts, reads, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    const button = seat().button()!
    expect(button.dataset.state).toBe('normal')
    expect(button.textContent).toContain('积分余额')
    expect(button.textContent).toContain('480 / 500')
    const progress = button.querySelector('[role="progressbar"]')!
    expect(progress.getAttribute('aria-valuenow')).toBe('480')
    expect(progress.getAttribute('aria-valuemax')).toBe('500')
    expect(button.getAttribute('aria-label')).toContain('刷新积分')
  })

  it('warns at the low-water mark and follows a changed request cost without a spend', async () => {
    const { accounts, reads, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 300)))
    await settle()
    const view = seat()
    expect(view.button()?.dataset.state).toBe('normal')
    await act(async () => { vi.advanceTimersByTime(CAPSULE_POLL_MS) })
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 300, { requestCost: 100 })))
    await settle()
    expect(view.button()?.dataset.state).toBe('low')
    expect(view.text()).toContain('余额偏低')
  })

  it('fits the collapsed rail with a numeric ring and click-to-refresh feedback', async () => {
    const { accounts, reads, counts, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    const button = seat(false).button()!
    const progress = button.querySelector('svg[role="progressbar"]')!
    expect(progress).not.toBeNull()
    expect(progress.getAttribute('aria-valuenow')).toBe('480')
    expect(Number(progress.querySelector('[stroke-dashoffset]')!.getAttribute('stroke-dashoffset'))).toBeCloseTo(4)
    expect(button.textContent).toBe('480')
    const refreshes = counts.refresh
    fireEvent.click(button)
    expect(counts.refresh).toBe(refreshes + 1)
    expect(button.dataset.refreshing).toBe('true')
    const icon = button.querySelector('[data-refresh-icon]')!
    // React selects the prefixed event because jsdom has no AnimationEvent constructor.
    fireEvent(icon, new Event('webkitAnimationEnd', { bubbles: true }))
    await settle()
    expect(button.dataset.refreshing).toBe('false')
  })

  it.each([
    { state: 'normal', remaining: 480, exempt: false, badge: null },
    { state: 'low', remaining: 100, exempt: false, badge: '余额偏低' },
    { state: 'exhausted', remaining: 5, exempt: false, badge: '今日积分已用完' },
    { state: 'exempt', remaining: 500, exempt: true, badge: '免扣积分' },
    { state: 'unavailable', remaining: null, exempt: false, badge: '暂不可用' },
  ])('renders $state in both sidebar widths without losing refresh access', async ({ state, remaining, exempt, badge }) => {
    const { accounts, reads, counts, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', remaining === null ? null : creditsOf('company:alice', remaining, { exempt }), remaining === null ? 'network error' : null))
    await settle()
    for (const wide of [true, false]) {
      const button = seat(wide).button()!
      expect(button.dataset.state).toBe(state)
      expect(button.disabled).toBe(false)
      expect(button.getAttribute('aria-label')).toContain('刷新积分')
      if (wide && badge !== null) expect(button.textContent).toContain(badge)
      if (!wide) {
        expect(button.querySelector('svg[role="progressbar"]')).not.toBeNull()
        expect(button.textContent).toBe(remaining === null ? '—' : exempt ? '∞' : String(remaining))
      }
      const before = counts.refresh
      fireEvent.click(button)
      expect(counts.refresh).toBe(before + 1)
    }
  })

  it('replaces a cached balance with unavailable after a failed read and recovers on refresh', async () => {
    const { accounts, reads, seat } = await bench()
    await signIn(accounts, ALICE)
    const credits = creditsOf('company:alice', 480)
    reads.at(-1)!.resolve(snapshotOf('company:alice', credits))
    await settle()
    const view = seat()
    fireEvent.click(view.button()!)
    reads.at(-1)!.resolve(snapshotOf('company:alice', credits, 'HTTP_502'))
    await settle()
    expect(view.button()?.dataset.state).toBe('unavailable')
    expect(view.text()).toContain('暂不可用')
    expect(view.text()).not.toContain('480')
    fireEvent.click(view.button()!)
    reads.at(-1)!.resolve(snapshotOf('company:alice', credits))
    await settle()
    expect(view.button()?.dataset.state).toBe('normal')
    expect(view.text()).toContain('480 / 500')
  })

  it('paints the balance the Host answers with after mount, keyed by its principal', async () => {
    const { accounts, reads, counts, seat } = await bench()
    const view = seat()
    // Nobody is signed in yet: the slot renders its anchor and no row.
    expect(view.text()).toBe('')

    await signIn(accounts, ALICE)
    // The first read is still in flight, so the capsule stays hidden rather than
    // inventing a balance.
    expect(view.text()).toBe('')
    expect(counts.refresh).toBe(1)

    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    // `company:alice` is a principal key, not the employee id: it still paints.
    expect(view.text()).toContain('480 / 500')
    expect(view.button()?.dataset.state).not.toBe('exhausted')
  })

  it('follows the balance down on a spend and back up on a refund', async () => {
    const { accounts, reads, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    expect(seat().text()).toContain('480 / 500')

    // One turn spends twice the request cost and the poll follows it.
    await act(async () => { vi.advanceTimersByTime(CAPSULE_POLL_MS) })
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 460)))
    await settle()
    expect(seat().text()).toContain('460 / 500')

    // An administrator adjustment refunds it.
    await act(async () => { vi.advanceTimersByTime(CAPSULE_POLL_MS) })
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 500)))
    await settle()
    expect(seat().text()).toContain('500 / 500')
    expect(seat().button()?.dataset.state).not.toBe('exhausted')
  })

  it('keeps the newest balance when an older read answers last', async () => {
    const { accounts, reads, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 500)))
    await settle()

    // R1 is issued from the capsule's own control while the Host was at 500 and
    // its answer is slow.
    fireEvent.click(seat().button()!)
    const slow = reads.at(-1)!
    // R2 is the post-turn read and answers first with the new balance.
    await act(async () => { vi.advanceTimersByTime(CAPSULE_POLL_MS) })
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 490)))
    await settle()
    expect(seat().text()).toContain('490 / 500')

    // R1 finally answers with the pre-turn 500 and must lose.
    slow.resolve(snapshotOf('company:alice', creditsOf('company:alice', 500)))
    await settle()
    expect(seat().text()).toContain('490 / 500')
  })

  it('shows the new day after the Shanghai midnight rollover while idle', async () => {
    const { accounts, reads, counts, seat } = await bench()
    const resetAt = new Date(Date.now() + CAPSULE_POLL_MS).toISOString()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 0, { resetAt })))
    await settle()
    expect(seat().text()).toContain('0 / 500')
    expect(seat().button()?.dataset.state).toBe('exhausted')

    // Idle across midnight, the capsule asks again instead of keeping yesterday.
    // `getSnapshot` would only repeat the Host's cache, which still holds
    // yesterday's 0: the rollover has to make the Host reconcile.
    const snapshotsBefore = counts.getSnapshot
    const refreshesBefore = counts.refresh
    await act(async () => { vi.advanceTimersByTime(CAPSULE_POLL_MS + CAPSULE_ROLLOVER_GRACE_MS) })
    expect(counts.refresh).toBeGreaterThan(refreshesBefore)
    expect(counts.refresh).toBeGreaterThan(counts.getSnapshot - snapshotsBefore)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 500, {
      usageDate: '2026-12-06',
      resetAt: new Date(Date.now() + 86_400_000).toISOString(),
    })))
    await settle()
    expect(seat().text()).toContain('500 / 500')
    expect(seat().button()?.dataset.state).not.toBe('exhausted')
  })

  it('clears on sign-out and shows the next employee their own balance', async () => {
    const { accounts, reads, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    expect(seat().text()).toContain('480 / 500')

    // Signing out clears the row at once, with no answer needed.
    accounts.push({ status: 'signed_out', reason: 'manual_logout' })
    await settle()
    expect(seat().text()).toBe('')

    await signIn(accounts, BOB)
    expect(seat().text()).toBe('')
    reads.at(-1)!.resolve(snapshotOf('company:bob', creditsOf('company:bob', 300)))
    await settle()
    expect(seat().text()).toContain('300 / 500')
  })

  it('drops a late answer issued for the employee who already left', async () => {
    const { accounts, reads, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    expect(seat().text()).toContain('480 / 500')

    // Alice's own read is still in flight when Bob takes over.
    fireEvent.click(seat().button()!)
    const aliceSlow = reads.at(-1)!
    await signIn(accounts, BOB)
    await act(async () => { vi.advanceTimersByTime(CAPSULE_POLL_MS) })
    reads.at(-1)!.resolve(snapshotOf('company:bob', creditsOf('company:bob', 300)))
    await settle()
    expect(seat().text()).toContain('300 / 500')

    // Alice's answer lands last: it belongs to nobody on screen.
    aliceSlow.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    expect(seat().text()).toContain('300 / 500')
  })

  it('turns an invalid answer for the previous employee into no error for the new one', async () => {
    const { accounts, reads, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()

    fireEvent.click(seat().button()!)
    const aliceSlow = reads.at(-1)!
    await signIn(accounts, BOB)
    aliceSlow.fail()
    await settle()
    // Alice's transport failure must not paint an error over Bob's capsule.
    expect(seat().text()).toBe('')

    reads.at(-1)!.resolve(snapshotOf('company:bob', creditsOf('company:bob', 300)))
    await settle()
    expect(seat().text()).toContain('300 / 500')
  })

  it('paints again after the slot entry was torn down and remounted', async () => {
    const { accounts, reads, handle, mount, seat } = await bench()
    await signIn(accounts, ALICE)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    expect(seat().text()).toContain('480 / 500')

    // Unloading the plugin retires the entry, its account stream, its timers and
    // the row it painted.
    const before = reads.length
    await handle.dispose()
    expect(seat().text()).toBe('')
    // Nothing keeps reading: the poll and the midnight timer died with the entry.
    await act(async () => { vi.advanceTimersByTime(CAPSULE_POLL_MS * 2) })
    expect(reads.length).toBe(before)

    // Remounting registers the entry again; the reopened stream repeats the
    // employee in force, so the capsule asks again rather than staying blank.
    await mount()
    await settle()
    expect(reads.length).toBeGreaterThan(before)
    reads.at(-1)!.resolve(snapshotOf('company:alice', creditsOf('company:alice', 480)))
    await settle()
    expect(seat().text()).toContain('480 / 500')
  })
})
