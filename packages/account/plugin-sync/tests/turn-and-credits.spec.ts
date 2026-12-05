/**
 * Turn identity and credit presentation, without a Context: one turn keeps one
 * id across its steps and retries, the next turn and every parallel session get
 * their own, and the capsule never shows a balance that is not current.
 */
import { describe, expect, it } from 'vitest'
import { capsuleFor, creditsStillOwned, isCreditSnapshot, quotaExhaustedMessage } from '../src/credits.ts'
import { TurnTracker, turnIdOf } from '../src/turn-tracker.ts'
import type { CreditStatusSnapshot } from '../src/contracts.ts'

/** A usable credit snapshot with the given balance facts overridden. */
function snapshot(overrides: Partial<CreditStatusSnapshot> = {}): CreditStatusSnapshot {
  return {
    enabled: true,
    dailyLimit: 500,
    requestCost: 10,
    timezone: 'Asia/Shanghai',
    principalKey: 'zhangzishen',
    usageDate: '2026-12-05',
    resetAt: '2026-12-06T00:00:00.000+08:00',
    exempt: false,
    simulatingNonAdmin: false,
    consumed: 0,
    adjustment: 0,
    remaining: 500,
    remainingRequests: 50,
    canRequest: true,
    ...overrides,
  }
}

describe('TurnTracker', () => {
  it('reuses one id for every step and re-observation of the same turn', () => {
    const turns = new TurnTracker()
    turns.observe({ sessionId: 'sess-1', turn: 3, kind: 'start' })
    const first = turns.resolve('sess-1')
    expect(first).toBe(turnIdOf('sess-1', 3))
    // A retry or a repeated start within the turn must not mint a new id.
    turns.observe({ sessionId: 'sess-1', turn: 3, kind: 'start' })
    expect(turns.resolve('sess-1')).toBe(first)
    expect(turns.isOpen('sess-1')).toBe(true)
  })

  it('gives the next turn its own id and nothing between turns', () => {
    const turns = new TurnTracker()
    turns.observe({ sessionId: 'sess-1', turn: 3, kind: 'start' })
    turns.observe({ sessionId: 'sess-1', turn: 3, kind: 'end' })
    expect(turns.resolve('sess-1')).toBeUndefined()
    turns.observe({ sessionId: 'sess-1', turn: 4, kind: 'start' })
    expect(turns.resolve('sess-1')).toBe(turnIdOf('sess-1', 4))
    expect(turns.resolve('sess-1')).not.toBe(turnIdOf('sess-1', 3))
  })

  it('keeps parallel sessions independent', () => {
    const turns = new TurnTracker()
    turns.observe({ sessionId: 'sess-1', turn: 3, kind: 'start' })
    turns.observe({ sessionId: 'sess-2', turn: 1, kind: 'start' })
    expect(turns.resolve('sess-1')).toBe(turnIdOf('sess-1', 3))
    expect(turns.resolve('sess-2')).toBe(turnIdOf('sess-2', 1))
    // Closing one session's turn leaves the other open.
    turns.observe({ sessionId: 'sess-1', turn: 3, kind: 'end' })
    expect(turns.resolve('sess-1')).toBeUndefined()
    expect(turns.resolve('sess-2')).toBe(turnIdOf('sess-2', 1))
  })

  it('never resolves an id it did not see start', () => {
    const turns = new TurnTracker()
    expect(turns.resolve('sess-unknown')).toBeUndefined()
    expect(turns.resolve(undefined)).toBeUndefined()
    // A late end for an older turn must not clear the newer one.
    turns.observe({ sessionId: 'sess-1', turn: 4, kind: 'start' })
    turns.observe({ sessionId: 'sess-1', turn: 3, kind: 'end' })
    expect(turns.resolve('sess-1')).toBe(turnIdOf('sess-1', 4))
  })

  it('rebuilds the same semantics from committed events, which is what HMR and a recovery need', () => {
    const live = new TurnTracker()
    live.observe({ sessionId: 'sess-1', turn: 3, kind: 'start' })
    live.observe({ sessionId: 'sess-1', turn: 3, kind: 'end' })
    live.observe({ sessionId: 'sess-1', turn: 4, kind: 'start' })

    const rebuilt = new TurnTracker()
    rebuilt.replay('sess-1', [
      { type: 'message/user', data: {} },
      { type: 'turn/start', data: { turn: 3 } },
      { type: 'turn/end', data: { turn: 3 } },
      { type: 'turn/start', data: { turn: 4 } },
      // A malformed boundary carries no turn and must be skipped, not guessed.
      { type: 'turn/end', data: {} },
    ])
    expect(rebuilt.resolve('sess-1')).toBe(live.resolve('sess-1'))
    expect(rebuilt.resolve('sess-1')).toBe(turnIdOf('sess-1', 4))
  })

  it('drops a disposed session and keeps the others', () => {
    const turns = new TurnTracker()
    turns.observe({ sessionId: 'sess-1', turn: 3, kind: 'start' })
    turns.observe({ sessionId: 'sess-2', turn: 1, kind: 'start' })
    turns.forget('sess-1')
    expect(turns.resolve('sess-1')).toBeUndefined()
    expect(turns.isOpen('sess-1')).toBe(false)
    expect(turns.resolve('sess-2')).toBe(turnIdOf('sess-2', 1))
  })
})

describe('credit capsule', () => {
  it('only accepts a body whose whole shape is usable', () => {
    expect(isCreditSnapshot(snapshot())).toBe(true)
    // A guessed balance is worse than none: a partial body is not a snapshot.
    expect(isCreditSnapshot({ ...snapshot(), remaining: '480' })).toBe(false)
    expect(isCreditSnapshot({ ...snapshot(), enabled: undefined })).toBe(false)
    expect(isCreditSnapshot(null)).toBe(false)
    expect(isCreditSnapshot('500')).toBe(false)
  })

  it('shows the balance against the daily limit', () => {
    expect(capsuleFor({ kind: 'ready', credits: snapshot({ remaining: 480 }) }))
      .toEqual({ kind: 'ready', text: '积分 480 / 500', exhausted: false })
  })

  it('marks a balance that cannot cover one request as exhausted', () => {
    expect(capsuleFor({ kind: 'ready', credits: snapshot({ remaining: 5 }) }))
      .toEqual({ kind: 'ready', text: '积分 5 / 500', exhausted: true })
    expect(capsuleFor({ kind: 'ready', credits: snapshot({ remaining: 10 }) }).exhausted).toBe(false)
  })

  it('labels an exempt administrator instead of a number', () => {
    expect(capsuleFor({ kind: 'ready', credits: snapshot({ exempt: true, remaining: 0 }) }))
      .toEqual({ kind: 'ready', text: '管理账号 · 不扣积分', exhausted: false })
  })

  it('hides a disabled credit system and says why an unreadable one is missing', () => {
    expect(capsuleFor({ kind: 'ready', credits: snapshot({ enabled: false }) })).toEqual({ kind: 'hidden' })
    // A signed-out account has nothing to report yet, so the capsule is absent.
    expect(capsuleFor({ kind: 'unavailable', message: '' })).toEqual({ kind: 'hidden' })
    expect(capsuleFor({ kind: 'unavailable', message: 'NETWORK' })).toEqual({ kind: 'error', text: 'NETWORK' })
  })

  it('names the reset instant in the 402 copy', () => {
    const message = quotaExhaustedMessage({
      code: 'CREDITS_EXHAUSTED', resetAt: '2026-12-06T00:00:00.000+08:00', remaining: 0,
    })
    expect(message).toContain('今日积分已用完')
    expect(message).toContain('额度将于 2026-12-06T00:00:00.000+08:00 重置')
    expect(message).toContain('剩余积分 0')
    // An unreadable body still yields the stable sentence, never a blank error.
    expect(quotaExhaustedMessage(undefined)).toBe('今日积分已用完，请明日再试或联系管理员调整额度。')
  })

  it('rejects a balance that belongs to the account in force before the switch', () => {
    expect(creditsStillOwned('acct-a', 'acct-a')).toBe(true)
    expect(creditsStillOwned('acct-a', 'acct-b')).toBe(false)
    expect(creditsStillOwned('acct-a', null)).toBe(false)
    expect(creditsStillOwned(null, 'acct-a')).toBe(false)
  })
})

describe('turn replay', () => {
  it('rebuilds the in-flight turn from committed events', () => {
    const tracker = new TurnTracker()
    // A reload of the plugin alone: no live events, only committed history.
    tracker.replay('sess-1', [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { text: 'hi' } },
    ])
    // The second turn is still open, so its id is what the next step carries.
    expect(tracker.resolve('sess-1')).toBe('sess-1:2')
    expect(tracker.turnCount('sess-1')).toBe(2)
    tracker.observe({ sessionId: 'sess-1', turn: 2, kind: 'end' })
    expect(tracker.resolve('sess-1')).toBeUndefined()
  })
})


describe('turn replay readiness (R8)', () => {
  /**
   * A context whose committed log is readable only while a gate is open, so a
   * reload can be observed before, during and after replay.
   * @param events - the committed events for the live session.
   */
  async function reloadBench(events: readonly unknown[]) {
    const { Context } = await import('@deepseek-ai/cordis')
    const ctx = new Context()
    const gate = Promise.withResolvers<undefined>()
    const opened: string[] = []
    ctx.provide('sessions', { list: () => [{ id: 'sess-live' }] } as never)
    ctx.provide('sessionPersistence', {
      open: async () => {
        opened.push('open')
        await gate.promise
        return { read: async () => ({ events }), close: async () => {} }
      },
    } as never)
    ctx.provide('buddyAccount', {
      watch: async function* () { await new Promise(() => {}) },
      originOf: () => 'https://gateway.test',
      resolveRequestCredential: () => undefined,
    } as never)
    ctx.provide('pluginManager', {
      listBundles: async () => [],
      installBundle: async () => ({ application: 'applied' }),
      removeBundle: async () => ({ application: 'applied' }),
    } as never)
    const table = { get: async () => undefined, put: async () => {}, keys: () => [][Symbol.iterator]() }
    ctx.provide('storageDomain', { open: async () => ({ table: () => table, close: async () => {} }) } as never)
    const PluginSyncService = (await import('../src/index.ts')).default
    await ctx.plugin(PluginSyncService)
    const service = ctx.get('pluginSync') as {
      resolveTurnId(id: string): string | undefined
      whenTurnTrackingReady(): Promise<void>
    }
    return { ctx, service, release: () => { gate.resolve(undefined) }, opened }
  }

  it('holds a lookup until committed history is replayed', async () => {
    const bench = await reloadBench([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
    ])
    // Readiness is the barrier the gateway waits on; the lookup after it is the
    // one the request carries.
    const pending = bench.service.whenTurnTrackingReady()
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(settled).toBe(false)

    bench.release()
    await pending
    expect(bench.service.resolveTurnId('sess-live')).toBe('sess-live:2')
    await bench.ctx.fiber.dispose()
  })

  it('does not let stale history clear a turn live already advanced', async () => {
    // The persisted log stops at turn 2, but live already reached turn 3.
    const bench = await reloadBench([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'turn/end', data: { turn: 2 } },
    ])
    const { Context } = await import('@deepseek-ai/cordis')
    void Context
    // A live turn 3 starts while the replay is still blocked on its read.
    bench.ctx.emit('session/event', { id: 'sess-live' } as never, {
      type: 'turn/start', data: { turn: 3 },
    } as never)
    bench.release()
    await bench.service.whenTurnTrackingReady()
    // The buffered live event is applied after replay, so the newer turn wins.
    expect(bench.service.resolveTurnId('sess-live')).toBe('sess-live:3')
    await bench.ctx.fiber.dispose()
  })
})
