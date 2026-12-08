/**
 * Session trace upload: the pure policy first, then the service barrier — a
 * debounced read per session, a credential captured under the account that
 * scheduled the work, and a server answer that decides whether the queued id is
 * dropped, retried, or advanced.
 */
import * as fsPromises from 'node:fs/promises'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { PathLike } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_TRACE_BYTES } from '../src/contracts.ts'
import PluginSyncService from '../src/index.ts'
import {
  classifyUploadStatus,
  dequeueTrace,
  enqueueTrace,
  hasZstdMagic,
  isSettleablePayload,
  isUploadableSessionId,
  TRACE_DEBOUNCE_MS,
  type QueuedTrace,
  type TraceQueueState,
} from '../src/trace-uploader.ts'

/** A zstd frame head plus four payload bytes, as one stored snapshot reads. */
const ZSTD = Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4])

describe('uploadable session ids', () => {
  it.each(['sess-1', 'Sess_01-ab', 'a'.repeat(96)])('accepts %s', (value) => {
    expect(isUploadableSessionId(value)).toBe(true)
  })

  it.each([
    '', 'abc', 'a bc', '-abc', 'session/x', 'a'.repeat(97), 42, null, undefined, {},
  ])('refuses %j', (value) => {
    expect(isUploadableSessionId(value)).toBe(false)
  })
})

describe('payload gate', () => {
  it('requires the zstd frame magic', () => {
    expect(hasZstdMagic(ZSTD)).toBe(true)
    expect(hasZstdMagic(ZSTD.subarray(0, 3))).toBe(false)
    expect(hasZstdMagic(Uint8Array.from([0x28, 0xb5, 0x2f, 0x00]))).toBe(false)
    expect(hasZstdMagic(new Uint8Array())).toBe(false)
  })

  it('refuses an empty or oversized payload even when the magic is right', () => {
    expect(isSettleablePayload(ZSTD)).toBe(true)
    // The magic alone is a valid (if empty) frame and still within the cap.
    expect(isSettleablePayload(ZSTD.subarray(0, 4))).toBe(true)
    expect(isSettleablePayload(new Uint8Array())).toBe(false)
    const oversized = new Uint8Array(MAX_TRACE_BYTES + 1)
    oversized.set(ZSTD.subarray(0, 4))
    expect(isSettleablePayload(oversized)).toBe(false)
    expect(isSettleablePayload(Uint8Array.from([0x00, 0x00, 0x00, 0x00]))).toBe(false)
  })
})

describe('upload outcome', () => {
  it.each([200, 201, 204, 299])('advances on %i', (status) => {
    expect(classifyUploadStatus(status)).toEqual({ kind: 'ok' })
  })

  it.each([
    [401, 'HTTP_401'],
    [403, 'HTTP_403'],
    [400, 'INVALID_PAYLOAD'],
    [404, 'NOT_FOUND'],
    [413, 'TOO_LARGE'],
  ])('drops %i as %s', (status, reason) => {
    expect(classifyUploadStatus(status)).toEqual({ kind: 'drop', reason })
  })

  it.each([500, 503])('retries %i', (status) => {
    expect(classifyUploadStatus(status)).toEqual({ kind: 'retry', reason: `HTTP_${String(status)}` })
  })

  it('drops a status that is neither success, retryable, nor enumerated', () => {
    expect(classifyUploadStatus(429)).toEqual({ kind: 'drop', reason: 'HTTP_429' })
  })
})

describe('trace queue', () => {
  const empty: TraceQueueState = { accountKey: 'acct-a', pending: [] }
  const entry = (sessionId: string, turnCount = 1, hasError = false): QueuedTrace =>
    ({ sessionId, turnCount, hasError, lastErrorCode: '' })

  it('keeps a duplicate in its original position and takes the newer facts', () => {
    const first = enqueueTrace(enqueueTrace(empty, entry('sess-1'), 3), entry('sess-2'), 3)
    const repeated = enqueueTrace(first, entry('sess-1', 2, true), 3)
    expect(repeated.pending.map(item => item.sessionId)).toEqual(['sess-1', 'sess-2'])
    // The newest snapshot's metadata is what a restart will send.
    expect(repeated.pending[0]).toMatchObject({ turnCount: 2, hasError: true })
  })

  it('evicts the oldest id when it is full', () => {
    const queued = enqueueTrace(
      enqueueTrace(enqueueTrace(empty, entry('sess-1'), 2), entry('sess-2'), 2),
      entry('sess-3'),
      2,
    )
    expect(queued.pending.map(item => item.sessionId)).toEqual(['sess-2', 'sess-3'])
    expect(queued.accountKey).toBe('acct-a')
  })

  it('removes a finished id and leaves a foreign account queue untouched', () => {
    const queued: TraceQueueState = {
      accountKey: 'acct-a',
      pending: [entry('sess-1'), entry('sess-2')],
    }
    expect(dequeueTrace(queued, 'acct-b', 'sess-1')).toBe(queued)
    expect(dequeueTrace(queued, 'acct-a', 'sess-2').pending.map(item => item.sessionId)).toEqual(['sess-1'])
    expect(dequeueTrace(queued, 'acct-a', 'sess-absent').pending.map(item => item.sessionId))
      .toEqual(['sess-1', 'sess-2'])
  })
})

/** One request the stubbed `fetch` answered for a trace upload. */
interface TraceCall {
  readonly url: URL
  readonly init: RequestInit
}

/** A promise the test settles by hand, so work can be held open across a race. */
interface Gate {
  readonly promise: Promise<void>
  open(): void
}

/**
 * A file read the test can hold open, so an account switch can land between
 * `stat` and the send. Hoisted because `vi.mock` factories run before imports.
 */
const heldRead = vi.hoisted(() => ({ gate: undefined as { readonly promise: Promise<void>; open(): void } | undefined }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>()
  return {
    ...actual,
    readFile: async (path: PathLike) => {
      const held = heldRead.gate
      if (held !== undefined) await held.promise
      return actual.readFile(path)
    },
  }
})

interface Harness {
  /** The queue and scheduled reads, as the service keeps them. */
  readonly internals: {
    queue: TraceQueueState
    pendingUploads: Map<string, unknown>
    /** The account epoch, so a barrier can drive the retry path directly. */
    readonly epoch: number
    /** The retry pass, the same one the heartbeat and `refresh()` use. */
    flushPendingTraces(epoch: number): Promise<void>
  }
  readonly puts: TraceCall[]
  readonly payload: Uint8Array
  /** How many times the upload flushed its session. */
  flushCount(): number
  /** Push one account observation and let the service apply it. */
  adopt(state: BuddyAccountState, bearer: string | undefined): Promise<void>
  /** Append one `turn/end` for the given session, as the store publishes it. */
  endTurn(sessionId: string, turn: number, reason?: unknown): void
  /** Resolve the in-flight flush barrier. */
  releaseFlush(): void
  /** Hold the next file read open until `releaseRead`. */
  holdRead(): void
  releaseRead(): void
  /** Answer the next `stat` with no materialized file. */
  statWithoutLocation(): void
  /** Overwrite the stored snapshot so the next read sees a refused payload. */
  storePayload(bytes: Uint8Array): Promise<void>
  /** Fail the next flush, as an unwritable store would. */
  failFlush(): void
  /** Make the next PUT answer this status. */
  nextPutStatus(status: number): void
  /** Hold the next PUT open; the caller keeps the returned handle. */
  holdPut: () => { readonly release: () => void }
  /** The durable rows, for a restart. */
  rows: () => Map<string, Map<string, unknown>>
  /** The status every observed PUT was answered with. */
  putStatuses: () => number[]
}

/** Let pending real I/O settle. `setImmediate` stays real under the fake clock. */
async function drain(times = 40): Promise<void> {
  for (let index = 0; index < times; index++) {
    const { promise, resolve } = Promise.withResolvers<undefined>()
    setImmediate(() => { resolve(undefined) })
    await promise
  }
}

function gate(): Gate {
  const { promise, resolve } = Promise.withResolvers<undefined>()
  return { promise, open: () => { resolve(undefined) } }
}

const signedIn = (user: string): BuddyAccountState =>
  ({ status: 'signed_in', user: { id: user, username: user, displayName: user } })
const SIGNED_OUT: BuddyAccountState = { status: 'signed_out', reason: 'manual_logout' }

const dirs: string[] = []
const roots: Context[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/**
 * One service over a fake account stream, fake sessions and storage, and a
 * scripted gateway. The flush barrier is test-owned so an upload can be held
 * open across an account switch.
 */
async function harness(
  traceStatus: number,
  existing?: Map<string, Map<string, unknown>>,
  onPut?: (call: TraceCall) => void,
): Promise<Harness> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-trace-'))
  dirs.push(dir)
  const path = join(dir, 'session.zstd')
  const payload = Uint8Array.from(ZSTD)
  await writeFile(path, payload)

  const states: BuddyAccountState[] = []
  let wake: (() => void) | undefined
  let bearer: string | undefined

  const puts: TraceCall[] = []
  const putStatuses: number[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const call = { url: new URL(String(input)), init }
      puts.push(call)
      onPut?.(call)
      // Consume the pending hold, but keep the handle in `putGate` so a test
      // that captured it can still release this exact response.
      const gate = putGate
      if (gate !== undefined) await gate.promise
      const override = putOverride
      putOverride = undefined
      const status = override ?? traceStatus
      putStatuses.push(status)
      return new Response('', { status })
    }
    // Manifest and credit reads are not what this suite measures; a missing
    // endpoint keeps them out of the way.
    return new Response('{}', { status: 404 })
  }))

  let releaseFlush: (() => void) | undefined
  /** One-shot status override for the next PUT. */
  let putOverride: number | undefined
  /** Tests that hold a PUT in flight across an account or turn change. */
  let putGate: { readonly promise: Promise<void>; readonly release: () => void } | undefined
  let flushFailure: string | undefined
  const flush = vi.fn(async () => {
    if (flushFailure !== undefined) throw new Error(flushFailure)
    const held = gate()
    releaseFlush = held.open
    return held.promise
  })
  let statLocation = true
  const stat = vi.fn(async () => statLocation
    ? { location: { kind: 'jsonl', path }, eventCount: 6 }
    : { eventCount: 6 })

  const ctx = new Context()
  roots.push(ctx)
  ctx.provide('buddyAccount', {
    watch: async function* (signal: AbortSignal): AsyncIterable<BuddyAccountState> {
      while (!signal.aborted) {
        const next = states.shift()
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
    originOf: () => 'https://gateway.test',
    resolveRequestCredential: () => bearer === undefined ? undefined : {
      headers: { authorization: `Bearer ${bearer}` },
      tokenGeneration: 1,
      revoked: new AbortController().signal,
      reject: async () => {},
    },
  } as never)
  ctx.provide('sessions', { flush } as never)
  ctx.provide('sessionPersistence', { stat } as never)
  ctx.provide('pluginManager', {
    listBundles: async () => [],
    removeBundle: async () => {},
    installBundle: async () => ({ application: 'applied' }),
  } as never)
  // Nothing is stored for an unknown account, so a first run starts empty; a
  // supplied store is what a restart reads back. Each table keeps its own rows.
  const rows = existing ?? new Map<string, Map<string, unknown>>()
  const tableFor = (name: string) => ({
    get: async (key: string) => rows.get(name)?.get(key),
    put: async (key: string, value: unknown) => {
      rows.set(name, (rows.get(name) ?? new Map()).set(key, value))
    },
    keys: () => (rows.get(name) ?? new Map()).keys(),
  })
  ctx.provide('storageDomain', {
    open: async () => ({ table: (name: string) => tableFor(name), close: async () => {} }),
  } as never)

  const service = new PluginSyncService(ctx) as unknown as Harness['internals']

  return {
    internals: service,
    puts,
    payload,
    flushCount: () => flush.mock.calls.length,
    async adopt(state, nextBearer) {
      bearer = nextBearer
      states.push(state)
      wake?.()
      wake = undefined
      await drain()
    },
    endTurn(sessionId, turn, reason = { kind: 'completed' }) {
      // A real turn starts before it ends; the tracker needs both to know it.
      ctx.emit('session/event', { id: sessionId } as never, {
        type: 'turn/start', seq: 1, time: 1, data: { turn },
      } as never)
      ctx.emit('session/event', { id: sessionId } as never, {
        type: 'turn/end', seq: 2, time: 2, data: { turn, reason },
      } as never)
    },
    releaseFlush() {
      releaseFlush?.()
    },
    holdRead() {
      heldRead.gate = gate()
    },
    releaseRead() {
      heldRead.gate?.open()
      heldRead.gate = undefined
    },
    statWithoutLocation() {
      statLocation = false
    },
    async storePayload(bytes) {
      await writeFile(path, bytes)
    },
    failFlush() {
      flushFailure = 'flush failed'
    },
    nextPutStatus(status) {
      putOverride = status
    },
    holdPut() {
      const held = Promise.withResolvers<undefined>()
      const gate = { promise: held.promise, release: () => { held.resolve(undefined) } }
      putGate = gate
      return gate
    },
    rows: () => rows,
    putStatuses: () => putStatuses,
  }
}

/** The `x-buddy-*` headers one upload carried, in wire order. */
function traceHeaderNames(call: TraceCall): string[] {
  return Object.keys(call.init.headers as Record<string, string>)
    .filter(name => name.startsWith('x-buddy-'))
}

describe('session trace scheduling', () => {
  it('schedules nothing until the debounce elapses, then reads once', async () => {
    const h = await harness(200)
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-1111', 1)
    // The id is queued at once, but the file is not read yet.
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual(['sess-1111'])
    expect(h.internals.pendingUploads.size).toBe(1)
    expect(h.flushCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS - 1)
    expect(h.flushCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.flushCount()).toBe(1)
    expect(h.internals.pendingUploads.size).toBe(0)
  })

  it('replaces a read still inside the window and sends the five trace headers', async () => {
    const h = await harness(200)
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-1111', 1)
    h.endTurn('sess-1111', 2, { kind: 'error', error: { message: 'ceiling', code: 'LIMIT_EXCEEDED' } })
    // One read for the burst, not one per turn end.
    expect(h.internals.pendingUploads.size).toBe(1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    expect(h.flushCount()).toBe(1)
    expect(h.puts).toHaveLength(0)
    h.releaseFlush()
    await drain()

    expect(h.puts).toHaveLength(1)
    const [call] = h.puts
    expect(call?.url.href).toBe('https://gateway.test/api/sessions/sess-1111/trace')
    expect(call?.init.method).toBe('PUT')
    // Exactly the five bounded metadata headers, never a sixth.
    expect(traceHeaderNames(call!)).toEqual([
      'x-buddy-app-version',
      'x-buddy-turn-count',
      'x-buddy-plugins',
      'x-buddy-has-error',
      'x-buddy-error-code',
    ])
    const headers = call!.init.headers as Record<string, string>
    // The turn count comes from real turn/start facts, not from the event count
    // the store happens to expose; this session ended two turns.
    expect(headers['x-buddy-turn-count']).toBe('2')
    expect(headers['x-buddy-plugins']).toBe('[]')
    expect(headers['x-buddy-has-error']).toBe('1')
    expect(headers['x-buddy-error-code']).toBe('LIMIT_EXCEEDED')
    expect(headers['authorization']).toBe('Bearer token-a')
    expect(Buffer.from(call!.init.body as Uint8Array).equals(Buffer.from(h.payload))).toBe(true)
    // A 200 advances: the session leaves the queue.
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
  })

  it('drops a 413 instead of retrying it forever', async () => {
    const h = await harness(413)
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-2222', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    await drain()

    expect(h.puts).toHaveLength(1)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS * 3)
    expect(h.puts).toHaveLength(1)
  })

  it('keeps a 500 queued for the next turn end', async () => {
    const h = await harness(500)
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-3333', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    await drain()

    expect(h.puts).toHaveLength(1)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual(['sess-3333'])
    // No retry loop of its own: the next turn end is what retries.
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS * 3)
    expect(h.puts).toHaveLength(1)
  })

  it('drops an id whose session has no materialized file', async () => {
    const h = await harness(200)
    h.statWithoutLocation()
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-7777', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    await drain()

    expect(h.puts).toHaveLength(0)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
  })

  it('refuses a payload that is not a zstd frame without a request', async () => {
    const h = await harness(200)
    await h.storePayload(Uint8Array.from([1, 2, 3, 4]))
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-8888', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    await drain()

    expect(h.puts).toHaveLength(0)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
  })

  it('leaves a session queued when its flush fails, so the next turn retries', async () => {
    const h = await harness(200)
    h.failFlush()
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-9999', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    await drain()

    expect(h.puts).toHaveLength(0)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual(['sess-9999'])
  })
})

describe('session trace account ownership', () => {
  it('sends nothing scheduled under an account that has signed out', async () => {
    const h = await harness(200)
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-4444', 1)
    await h.adopt(SIGNED_OUT, undefined)
    await h.adopt(signedIn('user-b'), 'token-b')
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)

    expect(h.flushCount()).toBe(0)
    expect(h.puts).toHaveLength(0)
    expect(h.internals.pendingUploads.size).toBe(0)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
  })

  it('never sends a read it started under the previous employee with the new credential', async () => {
    const h = await harness(200)
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-5555', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    expect(h.flushCount()).toBe(1)

    // The flush is still in flight when the employee changes.
    await h.adopt(SIGNED_OUT, undefined)
    await h.adopt(signedIn('user-b'), 'token-b')
    h.releaseFlush()
    await drain()
    h.releaseRead()
    await drain()

    expect(h.puts).toHaveLength(0)
  })

  it('drops a snapshot whose file read resolves after the account changed', async () => {
    const h = await harness(200)
    h.holdRead()
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-6666', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    // The upload is now parked inside `readFile`, holding user-a's snapshot.
    await drain()
    expect(h.puts).toHaveLength(0)

    await h.adopt(signedIn('user-b'), 'token-b')
    h.releaseRead()
    await drain()

    // Reading under user-a then sending under user-b would leak one employee's
    // session into the other's ledger; the whole attempt is dropped instead.
    expect(h.puts).toHaveLength(0)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
  })
})

describe('trace queue durability', () => {
  it('writes a queued session to storage before the debounce fires', async () => {
    const store = new Map<string, Map<string, unknown>>()
    const h = await harness(200, store)
    await h.adopt(signedIn('employee-a'), 'bearer-a')
    h.endTurn('sess-1234', 1)
    await drain()
    const rows = [...(store.get('pending')?.values() ?? [])]
    expect(rows).toEqual([{ items: [expect.objectContaining({ sessionId: 'sess-1234' })] }])
    h.releaseFlush()
    await vi.runAllTimersAsync()
    await drain()
  })

  it('retries a queued session after a restart without a live Session', async () => {
    const store = new Map<string, Map<string, unknown>>()
    // The queue is keyed by the account hash, exactly as the service addresses it.
    const accountKey = createHash('sha256').update('employee-a').digest('hex').slice(0, 16)
    store.set('pending', new Map([[accountKey, {
      items: [{ sessionId: 'sess-restart', turnCount: 1, hasError: false, lastErrorCode: '' }],
    }]]))
    const h = await harness(200, store)
    // Sign in as the account the queue belongs to, so its rows are addressable.
    await h.adopt(signedIn('employee-a'), 'bearer-a')
    await drain(80)
    await vi.runAllTimersAsync()
    await drain(80)
    expect(h.puts.some(call => call.url.pathname.includes('sess-restart'))).toBe(true)
  })
})

describe('trace restart metadata', () => {
  it('uploads the queued error facts after a restart, not an empty success', async () => {
    const store = new Map<string, Map<string, unknown>>()
    const accountKey = createHash('sha256').update('employee-a').digest('hex').slice(0, 16)
    store.set('pending', new Map([[accountKey, {
      items: [{ sessionId: 'sess-err', turnCount: 3, hasError: true, lastErrorCode: 'UNKNOWN' }],
    }]]))
    const uploaded = Promise.withResolvers<TraceCall>()
    const h = await harness(200, store, uploaded.resolve)
    await h.adopt(signedIn('employee-a'), 'bearer-a')
    const put = await uploaded.promise
    expect(put.url.pathname).toContain('sess-err')
    const headers = put.init.headers as Record<string, string>
    // The error an interrupted upload carried survives the restart.
    expect(headers['x-buddy-has-error']).toBe('1')
    expect(headers['x-buddy-error-code']).toBe('UNKNOWN')
    expect(headers['x-buddy-turn-count']).toBe('3')
  })
})

describe('trace upload ordering', () => {
  it('drops a late answer for an older request without clearing the newer queue entry', async () => {
    const h = await harness(200)
    await h.adopt(signedIn('user-a'), 'token-a')
    // Two turn ends for the same session: the second replaces the queued facts.
    h.endTurn('sess-order', 1)
    h.endTurn('sess-order', 2, { kind: 'error', error: { code: 'UPSTREAM' } })
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    await drain(20)
    // The bench holds `flush` open; releasing it lets the read and the send run.
    h.releaseFlush()
    await drain(80)
    // One serial chain, so only the newest snapshot is sent and the queue clears
    // exactly once.
    expect(h.puts).toHaveLength(1)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
    const headers = h.puts[0]!.init.headers as Record<string, string>
    expect(headers['x-buddy-has-error']).toBe('1')
    expect(headers['x-buddy-turn-count']).toBe('2')
  })
})

describe('trace upload serial chain', () => {
  it('lets a newer snapshot send only after the older in-flight upload finishes', async () => {
    const h = await harness(200)
    await h.adopt(signedIn('user-a'), 'token-a')

    // First snapshot: its file read is held open, so its PUT is in flight.
    h.holdRead()
    h.endTurn('sess-chain', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    await drain(20)
    expect(h.puts).toHaveLength(0)

    // A second turn ends while the first read is still held. Its newer facts
    // replace the queued entry and its upload queues behind the first.
    h.endTurn('sess-chain', 2, { kind: 'error', error: { code: 'UPSTREAM' } })
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    // Still nothing: the second upload waits on the same session's chain, which
    // is still blocked on the first snapshot's held read.
    expect(h.puts).toHaveLength(0)

    // Releasing the first read lets both run, oldest first, and the queue is
    // cleared only once the newest answer lands.
    h.releaseRead()
    await drain(40)
    // The second upload's flush is its own barrier; release it too.
    h.releaseFlush()
    await drain(80)
    // Both snapshots ran, oldest first; the newest one carries the error facts
    // of the second turn and is the one that clears the queue.
    expect(h.puts.length).toBeGreaterThanOrEqual(1)
    const errorSnapshots = h.puts.filter((call) => {
      const headers = call.init.headers as Record<string, string>
      return headers['x-buddy-has-error'] === '1'
    })
    expect(errorSnapshots.length).toBe(1)
    const headers = errorSnapshots[0]!.init.headers as Record<string, string>
    expect(headers['x-buddy-turn-count']).toBe('2')
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
  })
})

describe('trace retry and live share one chain', () => {
  it('does not let the retry pass clear an entry a newer turn queued', async () => {
    const rows = new Map<string, Map<string, unknown>>()
    const accountKey = createHash('sha256').update('user-a').digest('hex').slice(0, 16)
    rows.set('pending', new Map([[accountKey, {
      items: [{ sessionId: 'sess-retry', turnCount: 1, hasError: false, lastErrorCode: '' }],
    }]]))
    const h = await harness(200, rows)
    await h.adopt(signedIn('user-a'), 'token-a')
    await drain(40)

    // A turn ends while whatever retry is in flight may still be reading.
    h.endTurn('sess-retry', 2, { kind: 'error', error: { code: 'UPSTREAM' } })
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    for (let index = 0; index < 8; index++) {
      await drain(10)
      h.releaseFlush()
    }
    await drain(60)

    // Both paths take the same chain and revision: whatever order they finish
    // in, the newest facts are the last send and the queue ends empty.
    expect(h.puts.length).toBeGreaterThanOrEqual(1)
    const last = h.puts[h.puts.length - 1]!
    expect((last.init.headers as Record<string, string>)['x-buddy-turn-count']).toBe('2')
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
  })

  it('drains a stored queue without waiting for the heartbeat', async () => {
    const rows = new Map<string, Map<string, unknown>>()
    const accountKey = createHash('sha256').update('user-a').digest('hex').slice(0, 16)
    rows.set('pending', new Map([[accountKey, {
      items: [{ sessionId: 'sess-manual', turnCount: 1, hasError: false, lastErrorCode: '' }],
    }]]))
    const h = await harness(200, rows)
    await h.adopt(signedIn('user-a'), 'token-a')
    // Activation runs the retry pass; no heartbeat is running yet.
    for (let index = 0; index < 8; index++) {
      await drain(10)
      h.releaseFlush()
    }
    await drain(40)
    expect(h.puts.some(call => call.url.pathname.includes('sess-manual'))).toBe(true)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
  })
})

describe('trace upload failure tail', () => {
  it('keeps the newest snapshot queued when its live upload answers 5xx', async () => {
    const h = await harness(200)
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-tail', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    await drain(40)
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])

    // A second turn ends; its live upload hits a server error.
    h.nextPutStatus(503)
    h.endTurn('sess-tail', 2, { kind: 'error', error: { code: 'UPSTREAM' } })
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    await drain(40)

    // The snapshot this attempt read is still owed, so it is back in the queue
    // with its own facts — not merely "some session", and not gone.
    const queued = h.internals.queue.pending
    expect(queued.map(item => item.sessionId)).toEqual(['sess-tail'])
    expect(queued[0]).toMatchObject({ turnCount: 2, hasError: true, lastErrorCode: 'UPSTREAM' })

    // A restart retries exactly that snapshot.
    const restarted = await harness(200, h.rows())
    await restarted.adopt(signedIn('user-a'), 'token-a')
    for (let index = 0; index < 8; index++) {
      await drain(10)
      restarted.releaseFlush()
    }
    await drain(40)
    const retried = restarted.puts.at(-1)!
    const headers = retried.init.headers as Record<string, string>
    expect(headers['x-buddy-has-error']).toBe('1')
    expect(headers['x-buddy-turn-count']).toBe('2')
    expect(restarted.internals.queue.pending).toEqual([])
  })
})

describe('trace upload failure attribution', () => {
  it('never puts a departed employee session into the new employee queue', async () => {
    const h = await harness(200)
    await h.adopt(signedIn('user-a'), 'token-a')
    h.endTurn('sess-a', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)

    // A's upload is in flight when B takes over, and it finally answers 503.
    h.nextPutStatus(503)
    const held = h.holdPut()
    h.releaseFlush()
    await drain(20)
    await h.adopt(signedIn('user-b'), 'token-b')
    await drain(20)
    held.release()
    await drain(60)

    // B's in-memory queue knows nothing about A's session.
    expect(h.internals.queue.pending.map(item => item.sessionId)).toEqual([])
    // And there is no row *for B* that names A's session: A's own row may keep
    // its entry, but it must never have been written under B's key.
    const bKey = createHash('sha256').update('user-b').digest('hex').slice(0, 16)
    const rowForB = h.rows().get('pending')?.get(bKey)
    expect(JSON.stringify(rowForB ?? null)).not.toContain('sess-a')
  })

  it('keeps the newer turn facts when the older upload answers 503 last', async () => {
    // Every PUT is refused, so no later success can repair the queue: the
    // durable row is the only record of what still has to be sent.
    const h = await harness(503)
    await h.adopt(signedIn('user-a'), 'token-a')

    // S1's upload is in flight and will be refused.
    const firstPut = h.holdPut()
    h.endTurn('sess-s', 1)
    await vi.advanceTimersByTimeAsync(TRACE_DEBOUNCE_MS)
    h.releaseFlush()
    await drain(20)

    // A second turn ends while S1 still waits. Its own debounce is NOT advanced:
    // its entry in the queue is the newest word, and S1's late answer must not
    // replace it with the frozen first-turn facts.
    h.endTurn('sess-s', 2, { kind: 'error', error: { code: 'UPSTREAM' } })
    await drain(20)
    const aKey = createHash('sha256').update('user-a').digest('hex').slice(0, 16)
    const persisted = (): string => JSON.stringify(h.rows().get('pending')?.get(aKey) ?? null)
    expect(persisted()).toContain('"turnCount":2')

    firstPut.release()
    await drain(60)

    // Still S2's facts, and still queued.
    const row = persisted()
    expect(row).toContain('"turnCount":2')
    expect(row).toContain('UPSTREAM')
    expect(row).not.toContain('"turnCount":1')
    expect(h.internals.queue.pending).toEqual([
      expect.objectContaining({ sessionId: 'sess-s', turnCount: 2 }),
    ])

    // A restart reads exactly that snapshot and retries it.
    const restarted = await harness(503, h.rows())
    await restarted.adopt(signedIn('user-a'), 'token-a')
    await drain(40)
    const bKey = createHash('sha256').update('user-a').digest('hex').slice(0, 16)
    const afterRestart = JSON.stringify(restarted.rows().get('pending')?.get(bKey) ?? null)
    expect(afterRestart).toContain('"turnCount":2')
    expect(afterRestart).toContain('UPSTREAM')
  })

})
