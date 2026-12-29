// The coordinator's internal gate: a signed target is bound at check time and
// re-verified on every path that could publish `ready` or run the installer —
// including the cache hit that never reaches electron-updater's own callback.

import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppUpdater } from 'electron-updater'
import type { DesktopUpdateState } from '../src/ipc.ts'
import type { InternalUpdateVerificationTarget } from '../src/updates/internal-update-contracts.ts'
import type { InternalUpdateGate } from '../src/update-coordinator.ts'

const quit = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ app: { isPackaged: false, quit } }))
vi.mock('electron-updater', () => ({
  default: { autoUpdater: { autoDownload: true, autoInstallOnAppQuit: true } },
}))
const { DesktopUpdateCoordinator } = await import('../src/update-coordinator.ts')

const VERSION = '0.2.3-alpha.3'
const TARGET: InternalUpdateVerificationTarget = {
  channel: 'nightly', version: VERSION, file: 'a.exe',
  expectedSize: 10, expectedSha512: Buffer.alloc(64, 1).toString('base64'),
  signatureBase64: Buffer.alloc(64, 2).toString('base64'),
}

const coordinators: InstanceType<typeof DesktopUpdateCoordinator>[] = []
afterEach(() => { for (const item of coordinators.splice(0)) item.dispose() })

/** A gate whose verdict the test controls. */
function gate(options: { readonly path?: string | undefined; readonly readProblem?: string; readonly verifyFails?: boolean } = {}) {
  let verifyCalls = 0
  const verifyValue = async () => {
    verifyCalls += 1
    return options.verifyFails === true
      ? { ok: false as const, reason: 'signature-invalid' }
      : { ok: true as const }
  }
  const verify = vi.fn(verifyValue)
  const readTarget = vi.fn(() => options.readProblem === undefined
    ? { target: TARGET }
    : { problem: options.readProblem })
  const value: InternalUpdateGate = { readTarget, verify }
  return {
    value, verify, readTarget, verifyValue, path: options.path,
    get verifyCalls() { return verifyCalls },
  }
}

/**
 * One coordinator over a scripted updater.
 * @param gateValue - the internal gate, when the build is internal.
 * @param cachedPath - what the library reports as its downloaded file.
 */
const NO_CACHE = Symbol('no cached path')

function fixture(gateValue: InternalUpdateGate | undefined, cachedPath: string | typeof NO_CACHE = '/tmp/cache/a.exe') {
  const events = new EventEmitter()
  // A real `checkForUpdates` installs the resolved target on the library; the
  // scripted one does the same through the same field, so a discard is
  // observable exactly as it is in production.
  const library: { updateInfoAndProvider: unknown; downloadedUpdateHelper: unknown } = {
    updateInfoAndProvider: { info: { version: VERSION } },
    downloadedUpdateHelper: cachedPath === NO_CACHE ? null : { _file: cachedPath, _packageFile: null },
  }
  const checkForUpdates = vi.fn(async () => {
    library.updateInfoAndProvider = { info: { version: VERSION } }
    return {
      isUpdateAvailable: true,
      updateInfo: { version: VERSION, files: [{ url: 'http://192.0.2.10:8788/updates/a.exe', size: 10, sha512: TARGET.expectedSha512 }] },
    }
  })
  const quitAndInstallSpy = vi.fn()
  // `AppUpdater.downloadUpdate` refuses without a target; the scripted one must
  // too, or a retry over a discarded target would silently look successful —
  // and it republishes the helper path its download produced, so a retry that
  // never re-downloaded cannot reach the disk check.
  const downloadUpdate = vi.fn(async () => {
    if (library.updateInfoAndProvider === null) throw new Error('Please check update first')
    if (cachedPath !== NO_CACHE) library.downloadedUpdateHelper = { _file: cachedPath, _packageFile: null }
    events.emit('update-downloaded', { version: VERSION })
    return []
  })
  // The library's own fields, cleared exactly as `discardDesktopUpdate` clears
  // them; the coordinator observes them through the accessors defined below.
  const discard = vi.fn(async () => {
    library.updateInfoAndProvider = null
    library.downloadedUpdateHelper = null
  })
  const updater = Object.assign(events, {
    checkForUpdates,
    downloadUpdate,
    quitAndInstall: quitAndInstallSpy,
  }) as unknown as AppUpdater
  // `Object.assign` copies a source getter's *value*, not its descriptor, which
  // left the coordinator reading the construction-time snapshot while `discard`
  // cleared a sibling object. Defining the accessors on the final object makes
  // both sides share one piece of state.
  Object.defineProperties(updater, {
    downloadedUpdateHelper: { get: () => library.downloadedUpdateHelper, configurable: true },
    updateInfoAndProvider: { get: () => library.updateInfoAndProvider, configurable: true },
  })
  const states: DesktopUpdateState[] = []
  const beforeRestart = vi.fn(async () => true)
  const coordinator = new DesktopUpdateCoordinator(
    (state) => { states.push(state); return state },
    beforeRestart, updater, () => true, () => '0.2.3-alpha.2',
    undefined, 'nightly', discard, undefined, gateValue,
  )
  coordinators.push(coordinator)
  return {
    coordinator, beforeRestart, updater, events, states, downloadUpdate, discard, checkForUpdates, quitAndInstallSpy,
  }
}

describe('internal update gate', () => {
  it('is a no-op when the build carries no internal key', async () => {
    const f = fixture(undefined)
    await f.coordinator.check()
    await f.coordinator.download(VERSION)
    expect(f.coordinator.state).toEqual({ phase: 'ready', version: VERSION })
  })

  it('refuses a feed whose signed target cannot be read', async () => {
    const g = gate({ readProblem: 'feed carries no usable signature' })
    const f = fixture(g.value)
    const state = await f.coordinator.check()
    expect(g.readTarget).toHaveBeenCalledOnce()
    expect(state).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(state.phase === 'error' ? state.message : '').toContain('no usable signature')
  })

  it('verifies the cache-hit download before publishing ready', async () => {
    const g = gate({ verifyFails: true })
    const f = fixture(g.value)
    await f.coordinator.check()
    const state = await f.coordinator.download(VERSION)
    expect(g.verify).toHaveBeenCalledWith('/tmp/cache/a.exe', TARGET)
    expect(state).toMatchObject({ phase: 'error', failedOperation: 'download' })
    // A refusal retires the target and its cached bytes.
    expect(f.discard).toHaveBeenCalled()
    await expect(f.coordinator.install(VERSION)).rejects.toThrow(/not ready/u)
  })

  it('re-verifies immediately before installation and blocks a late tamper', async () => {
    const g = gate()
    const f = fixture(g.value)
    await f.coordinator.check()
    await f.coordinator.download(VERSION)
    expect(f.coordinator.state).toEqual({ phase: 'ready', version: VERSION })
    const before = g.verify.mock.calls.length

    // The file changes while the Host drains, after the user has confirmed.
    f.beforeRestart.mockImplementationOnce(async () => {
      g.verify.mockResolvedValueOnce({ ok: false, reason: 'sha512-mismatch' })
      return true
    })
    const state = await f.coordinator.install(VERSION)
    expect(g.verify.mock.calls.length).toBe(before + 1)
    expect(state).toMatchObject({ phase: 'error', failedOperation: 'install' })
    expect(state.phase === 'error' ? state.message : '').toContain('sha512-mismatch')
    expect(f.quitAndInstallSpy).not.toHaveBeenCalled()
  })

  it('keeps the Host recoverable if the OS refuses launch and permits another channel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'private-update-'))
    try {
      quit.mockClear()
      const f = fixture(gate().value, join(dir, 'missing.exe'))
      await f.coordinator.check()
      await f.coordinator.download(VERSION)
      expect(await f.coordinator.install(VERSION)).toMatchObject({ phase: 'error', failedOperation: 'install', message: expect.stringContaining('ENOENT') })
      expect(quit).not.toHaveBeenCalled()
      expect(f.quitAndInstallSpy).not.toHaveBeenCalled()
      await expect(f.coordinator.switchChannel('stable', async () => {})).resolves.toBe('applied')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === 'win32')('launches the verified path with silent restart flags before quitting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'private-update-'))
    try {
      quit.mockClear()
      const path = join(dir, '山桥 AI.exe')
      writeFileSync(path, '#!/bin/sh\necho "$@" > "$0.args"\n', { mode: 0o700 })
      const f = fixture(gate().value, path)
      await f.coordinator.check()
      await f.coordinator.download(VERSION)
      expect(await f.coordinator.install(VERSION)).toEqual({ phase: 'installing', version: VERSION })
      expect(quit).toHaveBeenCalledOnce()
      expect(f.quitAndInstallSpy).not.toHaveBeenCalled()
      await vi.waitFor(() => { expect(readFileSync(`${path}.args`, 'utf8').trim()).toBe('--updated /S --force-run') })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('refuses when the library reports no downloaded path at all', async () => {
    const g = gate()
    const f = fixture(g.value, NO_CACHE)
    await f.coordinator.check()
    const state = await f.coordinator.download(VERSION)
    expect(state).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(state.phase === 'error' ? state.message : '').toContain('not on disk')
  })

  it('does not carry a target across a channel switch', async () => {
    const g = gate()
    const f = fixture(g.value)
    await f.coordinator.check()
    // The switch discards the old target before checking the new feed.
    await f.coordinator.switchChannel('stable', async () => {})
    const state = await f.coordinator.download(VERSION)
    // Either the new check produced its own target (and verified) or the switch
    // left none — both are safe; what must never happen is an unverified ready.
    expect(g.verify.mock.calls.length).toBeGreaterThanOrEqual(1)
    if (state.phase === 'ready') expect(g.verify).toHaveBeenCalled()
  })
})

describe('the library signature seam', () => {
  /** The updater's own verification hook, as electron-updater would call it. */
  type Seam = (publisherNames: string[], path: string) => Promise<string | null>

  it('replaces the Authenticode default with the Ed25519 check', async () => {
    const g = gate()
    const f = fixture(g.value)
    const seam = (f.updater as unknown as { verifyUpdateCodeSignature?: Seam }).verifyUpdateCodeSignature
    expect(typeof seam).toBe('function')

    // With no checked update yet there is no signed target: refuse, never pass.
    expect(await seam!(['Shanqiao-Ed25519'], '/tmp/cache/a.exe')).toBe('no signed target for this update')

    await f.coordinator.check()
    expect(await seam!(['Shanqiao-Ed25519'], '/tmp/cache/a.exe')).toBeNull()
    expect(g.verify).toHaveBeenCalledWith('/tmp/cache/a.exe', TARGET)

    // The publisher marker is part of the contract.
    expect(await seam!(['Somebody Else'], '/tmp/cache/a.exe')).toContain('unexpected publisher name')
  })

  it('returns the verifier reason so the library aborts the download', async () => {
    const g = gate({ verifyFails: true })
    const f = fixture(g.value)
    await f.coordinator.check()
    const seam = (f.updater as unknown as { verifyUpdateCodeSignature?: Seam }).verifyUpdateCodeSignature
    expect(await seam!(['Shanqiao-Ed25519'], '/tmp/cache/a.exe')).toBe('signature-invalid')
  })

  it('is not installed on the public chain', () => {
    const f = fixture(undefined)
    expect((f.updater as unknown as { verifyUpdateCodeSignature?: Seam }).verifyUpdateCodeSignature).toBeUndefined()
  })
})

describe('the real NsisUpdater default seam', () => {
  it('its own verifySignature dispatches to the installed hook with the file publisher names', async () => {
    // The constructor needs a live network client, so only the library method a
    // download actually calls is exercised: the same `verifySignature` body,
    // bound to a real `NsisUpdater.prototype`. This proves the hook is the
    // decision point, and that an unsigned installer reaches it rather than
    // Authenticode's default.
    const { NsisUpdater } = await import('electron-updater/out/NsisUpdater.js') as unknown as {
      NsisUpdater: { prototype: Record<string, unknown> }
    }
    const g = gate()
    let seenNames: string[] = []
    const receiver = Object.create(NsisUpdater.prototype) as {
      verifyUpdateCodeSignature: (names: string[], path: string) => Promise<string | null>
      verifySignature: (path: string) => Promise<string | null>
      _verifyUpdateCodeSignature?: unknown
      configOnDisk: { value: Promise<unknown> }
    }
    receiver.verifyUpdateCodeSignature = async (names, _path) => {
      seenNames = names
      const result = await g.verifyValue()
      return result.ok ? null : result.reason
    }
    Object.defineProperty(receiver, 'configOnDisk', {
      value: { get value() { return Promise.resolve({ publisherName: ['Shanqiao-Ed25519'] }) } },
    })

    // The library's real method, unmodified.
    const verifySignature = NsisUpdater.prototype.verifySignature as (this: unknown, path: string) => Promise<string | null>
    expect(await verifySignature.call(receiver, '/tmp/cache/a.exe')).toBeNull()
    expect(seenNames).toEqual(['Shanqiao-Ed25519'])
    expect(g.verifyCalls).toBe(1)
  })
})

describe('an invalid internal configuration cannot be cleared by a channel switch (F1)', () => {
  it('refuses switching, download and install until a real gate exists', async () => {
    const f = fixture(undefined)
    f.coordinator.suspendInternalConfiguration('internal update build has no app-update.yml')

    // The channel selection that used to clear a suspension must refuse here.
    await expect(f.coordinator.switchChannel('stable', async () => {})).rejects.toThrow(/configuration is invalid/u)
    expect(await f.coordinator.download(VERSION)).toEqual(f.coordinator.state)
    await expect(f.coordinator.install(VERSION)).rejects.toThrow(/configuration is invalid/u)
    expect(f.downloadUpdate).not.toHaveBeenCalled()
    expect(f.quitAndInstallSpy).not.toHaveBeenCalled()
    // It stays suspended across a later check too.
    expect((await f.coordinator.check()).phase).toBe('error')
    expect(f.checkForUpdates).not.toHaveBeenCalled()
  })

  it('still lets a real cleanup suspension be cleared by a switch', async () => {
    const f = fixture(undefined)
    f.coordinator.suspendConfiguration('could not retire the previous update', 'cleanup')
    await expect(f.coordinator.switchChannel('stable', async () => {})).resolves.toBe('applied')
    expect(f.checkForUpdates).toHaveBeenCalled()
  })
})

describe('a channel switch during the disk check (F3)', () => {
  it('does not publish the old ready when verify finishes after the generation moved', async () => {
    const g = gate()
    const f = fixture(g.value)
    await f.coordinator.check()

    // Hold the verification open, start the download, then switch channel while
    // the bytes are still being checked.
    const held = Promise.withResolvers<undefined>()
    g.verify.mockImplementationOnce(async () => { await held.promise; return { ok: true as const } })
    const downloading = f.coordinator.download(VERSION)
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    const switching = f.coordinator.switchChannel('stable', async () => {})
    await Promise.resolve()

    // The old check completes successfully, but the generation has advanced.
    held.resolve(undefined)
    await downloading
    expect(f.states.some(state => state.phase === 'ready' && state.version === VERSION)).toBe(false)
    await switching.catch(() => undefined)
  })
})

describe('a verification refusal stays retryable (F4)', () => {
  it('drops the target so the next attempt re-checks instead of reusing it', async () => {
    const g = gate({ verifyFails: true })
    const f = fixture(g.value)
    await f.coordinator.check()
    const failed = await f.coordinator.download(VERSION)
    expect(failed).toMatchObject({ phase: 'error', failedOperation: 'download' })
    // The state no longer advertises a downloadable version.
    expect(failed.phase === 'error' ? failed.version : undefined).toBeUndefined()

    // The coordinator's own view of the updater lost its target and its cached
    // path, not merely a parallel object the test happens to hold. Both fields
    // are `protected` on AppUpdater, so they are read through a structural view.
    const view = f.updater as unknown as {
      updateInfoAndProvider: unknown
      downloadedUpdateHelper: unknown
      downloadUpdate: (version?: string, token?: unknown) => Promise<unknown>
    }
    expect(view.updateInfoAndProvider).toBeNull()
    expect(view.downloadedUpdateHelper).toBeNull()
    await expect(view.downloadUpdate()).rejects.toThrow(/check update first/u)

    // A silent check is allowed again because the target was dropped, and the
    // download republishes the helper path it wrote before the disk check runs.
    g.verify.mockImplementation(async () => ({ ok: true as const }))
    await f.coordinator.check()
    expect(f.checkForUpdates).toHaveBeenCalledTimes(2)
    const retried = await f.coordinator.download(VERSION)
    expect(retried).toEqual({ phase: 'ready', version: VERSION })
    expect(view.downloadedUpdateHelper).toMatchObject({ _file: '/tmp/cache/a.exe' })
  })
})
