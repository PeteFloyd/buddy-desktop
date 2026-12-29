// Packaging matrix for the internal update channel: an ordinary unsigned build
// stays exactly as it was, an internal one writes its own feed config, and an
// inconsistent request fails at `--check` before any work begins.

import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'

const ORIGIN = 'http://192.0.2.10:8788'
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** A fresh 44-byte Ed25519 SPKI as base64. */
function publicKey(): string {
  const { publicKey: key } = generateKeyPairSync('ed25519')
  return key.export({ format: 'der', type: 'spki' }).toString('base64')
}

const CONFIG_URL = new URL('../scripts/electron-builder-config.mjs', import.meta.url).href
const ENV_URL = new URL('../scripts/desktop-package-environment.mjs', import.meta.url).href
const INTERNAL_URL = new URL('../scripts/internal-app-update-config.mjs', import.meta.url).href

/** A typed view of the internal packaging script. */
interface InternalModule {
  readonly resolveInternalUpdateRequest: (
    env: Record<string, string | undefined>,
    target: { readonly platform: string },
  ) => { readonly kind: 'absent' }
    | { readonly kind: 'invalid'; readonly reason: string }
    | { readonly kind: 'internal'; readonly publicKey: string; readonly origin: string; readonly channel: string }
  readonly writeInternalAppUpdateConfig: (
    dir: string,
    request: { readonly origin: string; readonly channel: string; readonly publicKey: string },
    cacheName: string,
  ) => Promise<void>
}

/** A typed view of the builder config and the env validator. */
interface BuilderConfig {
  readonly extraMetadata: Record<string, unknown>
  readonly afterPack?: unknown
  readonly publish?: unknown
}

interface BuilderModule {
  readonly createElectronBuilderConfig: (
    env: Record<string, string | undefined>, platform: string, arch: string,
  ) => BuilderConfig
}

interface EnvModule {
  readonly validateDesktopPackageEnvironment: (
    env: Record<string, string | undefined>,
    target: { platform: string; arch: string },
    options: Record<string, unknown>,
  ) => void
}

describe('resolveInternalUpdateRequest', () => {
  it('is absent for an ordinary build that names neither a key nor an origin', async () => {
    const { resolveInternalUpdateRequest } = await import(INTERNAL_URL) as unknown as InternalModule
    expect(resolveInternalUpdateRequest({}, { platform: 'win32' })).toEqual({ kind: 'absent' })
    expect(resolveInternalUpdateRequest({ DSH_DESKTOP_UNSIGNED: '1' }, { platform: 'win32' }))
      .toEqual({ kind: 'absent' })
  })

  it('accepts an unsigned Windows build with a key and a bare origin', async () => {
    const { resolveInternalUpdateRequest } = await import(INTERNAL_URL) as unknown as InternalModule
    const key = publicKey()
    expect(resolveInternalUpdateRequest(
      { DSH_DESKTOP_UNSIGNED: '1', BUDDY_UPDATE_PUBLIC_KEY: key, BUDDY_AUTH_ORIGIN: `${ORIGIN}/` },
      { platform: 'win32' },
    )).toEqual({ kind: 'internal', publicKey: key, origin: ORIGIN, channel: 'nightly' })
  })

  it('rejects a key on a signed, non-Windows or origin-less build', async () => {
    const { resolveInternalUpdateRequest } = await import(INTERNAL_URL) as unknown as InternalModule
    const key = publicKey()
    for (const [env, target] of [
      [{ BUDDY_UPDATE_PUBLIC_KEY: key, BUDDY_AUTH_ORIGIN: ORIGIN }, { platform: 'win32' }],
      [{ DSH_DESKTOP_UNSIGNED: '1', BUDDY_UPDATE_PUBLIC_KEY: key, BUDDY_AUTH_ORIGIN: ORIGIN }, { platform: 'darwin' }],
      [{ DSH_DESKTOP_UNSIGNED: '1', BUDDY_UPDATE_PUBLIC_KEY: key }, { platform: 'win32' }],
      [{ DSH_DESKTOP_UNSIGNED: '1', BUDDY_UPDATE_PUBLIC_KEY: key, BUDDY_AUTH_ORIGIN: 'not a url' }, { platform: 'win32' }],
      [{ DSH_DESKTOP_UNSIGNED: '1', BUDDY_UPDATE_PUBLIC_KEY: key, BUDDY_AUTH_ORIGIN: `${ORIGIN}/nested` }, { platform: 'win32' }],
    ] as const) {
      const result = resolveInternalUpdateRequest(env, target)
      expect(result.kind).toBe('invalid')
      if (result.kind === 'invalid') expect(result.reason.length).toBeGreaterThan(0)
    }
  })

  it('rejects a key that is not a 44-byte Ed25519 SPKI', async () => {
    const { resolveInternalUpdateRequest } = await import(INTERNAL_URL) as unknown as InternalModule
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const rsaSpki = rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    for (const key of ['garbage', Buffer.alloc(32).toString('base64'), rsaSpki]) {
      expect(resolveInternalUpdateRequest(
        { DSH_DESKTOP_UNSIGNED: '1', BUDDY_UPDATE_PUBLIC_KEY: key, BUDDY_AUTH_ORIGIN: ORIGIN },
        { platform: 'win32' },
      )).toMatchObject({ kind: 'invalid' })
    }
  })
})

describe('writeInternalAppUpdateConfig', () => {
  it('writes the generic feed with the publisher marker and builder cache name', async () => {
    const { writeInternalAppUpdateConfig } = await import(INTERNAL_URL) as unknown as InternalModule
    const dir = mkdtempSync(join(tmpdir(), 'internal-update-config-'))
    dirs.push(dir)
    const request = { origin: ORIGIN, channel: 'nightly', publicKey: publicKey() }
    await writeInternalAppUpdateConfig(dir, request, 'shanqiao-ai-platform-updater')
    const text = readFileSync(join(dir, 'app-update.yml'), 'utf8')
    expect(text).toContain('provider: generic')
    expect(text).toContain(`url: ${ORIGIN}/updates`)
    expect(text).toContain('channel: nightly')
    expect(text).toContain('  - Shanqiao-Ed25519')
    expect(text).toContain('updaterCacheDirName: shanqiao-ai-platform-updater')
  })

  it('creates a missing resources directory', async () => {
    const { writeInternalAppUpdateConfig } = await import(INTERNAL_URL) as unknown as InternalModule
    const root = mkdtempSync(join(tmpdir(), 'internal-update-nested-'))
    dirs.push(root)
    const resources = join(root, 'a', 'b', 'resources')
    await writeInternalAppUpdateConfig(resources, { origin: ORIGIN, channel: 'nightly', publicKey: publicKey() }, 'cache')
    expect(existsSync(join(resources, 'app-update.yml'))).toBe(true)
  })
})

describe('builder config matrix', () => {
  const base = {
    DSH_DESKTOP_APP_ID: 'com.example.internal',
    DSH_DESKTOP_TARGET_PLATFORM: 'win32',
    DSH_DESKTOP_TARGET_ARCH: 'x64',
    DSH_DESKTOP_UNSIGNED: '1',
  }

  it('keeps an ordinary unsigned Windows build publish-free and key-free', async () => {
    const { createElectronBuilderConfig } = await import(CONFIG_URL) as unknown as BuilderModule
    const config = createElectronBuilderConfig({ ...base }, 'win32', 'x64')
    expect(config.publish).toBeNull()
    expect(config.extraMetadata).not.toHaveProperty('dshBuddyUpdatePublicKey')
  })

  it('adds the key metadata and an afterPack writer for an internal build', async () => {
    const { createElectronBuilderConfig } = await import(CONFIG_URL) as unknown as BuilderModule
    const key = publicKey()
    const config = createElectronBuilderConfig({
      ...base, BUDDY_UPDATE_PUBLIC_KEY: key, BUDDY_AUTH_ORIGIN: ORIGIN,
    }, 'win32', 'x64')
    expect(config.publish).toBeNull()
    expect(config.extraMetadata.dshBuddyUpdatePublicKey).toBe(key)
    expect(typeof config.afterPack).toBe('function')
  })

  it('fails the whole packaging run when the internal request is inconsistent', async () => {
    const { createElectronBuilderConfig } = await import(CONFIG_URL) as unknown as BuilderModule
    expect(() => createElectronBuilderConfig({
      ...base, BUDDY_UPDATE_PUBLIC_KEY: publicKey(),
    }, 'win32', 'x64')).toThrow(/BUDDY_AUTH_ORIGIN/u)
    expect(() => createElectronBuilderConfig({
      ...base, BUDDY_UPDATE_PUBLIC_KEY: 'garbage', BUDDY_AUTH_ORIGIN: ORIGIN,
    }, 'win32', 'x64')).toThrow(/Ed25519/u)
  })
})

describe('--check validation', () => {
  it('uses the CLI signing mode before builder variables exist', async () => {
    const { parseDesktopPackageInvocation } = await import('../scripts/package-target.ts')
    const { validateDesktopPackageEnvironment } = await import('../scripts/desktop-package-environment.mjs')
    const request = parseDesktopPackageInvocation(['win-x64', '--check', '--unsigned'], 'win32', 'x64')
    const env = { BUDDY_AUTH_ORIGIN: ORIGIN, BUDDY_UPDATE_PUBLIC_KEY: publicKey() }
    validateDesktopPackageEnvironment(env, request.target, request)
    expect(() => validateDesktopPackageEnvironment({ BUDDY_AUTH_ORIGIN: ORIGIN }, request.target, request)).toThrow(/PUBLIC_KEY/u)
    const signed = parseDesktopPackageInvocation(['win-x64', '--check'], 'win32', 'x64')
    expect(() => validateDesktopPackageEnvironment({ ...env, DSH_DESKTOP_UNSIGNED: '1' }, signed.target, signed)).toThrow(/unsigned/u)
  })

  it('rejects an inconsistent internal request before preparing anything', async () => {
    const { validateDesktopPackageEnvironment } = await import(ENV_URL) as unknown as EnvModule
    const key = publicKey()
    // Missing origin.
    expect(() => { validateDesktopPackageEnvironment(
      { DSH_DESKTOP_APP_ID: 'com.example.internal', DSH_DESKTOP_UNSIGNED: '1', BUDDY_UPDATE_PUBLIC_KEY: key },
      { platform: 'win32', arch: 'x64' },
      { unsigned: true, prepareOnly: true })
    }).toThrow(/BUDDY_AUTH_ORIGIN/u)
    // A key that is not Ed25519.
    expect(() => { validateDesktopPackageEnvironment(
      {
        DSH_DESKTOP_APP_ID: 'com.example.internal', DSH_DESKTOP_UNSIGNED: '1',
        BUDDY_UPDATE_PUBLIC_KEY: 'garbage', BUDDY_AUTH_ORIGIN: ORIGIN,
      },
      { platform: 'win32', arch: 'x64' },
      { unsigned: true, prepareOnly: true })
    }).toThrow(/Ed25519/u)
  })

  it('accepts an ordinary unsigned build with no key', async () => {
    const { validateDesktopPackageEnvironment } = await import(ENV_URL) as unknown as EnvModule
    expect(() => {
      validateDesktopPackageEnvironment(
        { DSH_DESKTOP_APP_ID: 'com.example.internal', DSH_DESKTOP_UNSIGNED: '1' },
        { platform: 'win32', arch: 'x64' },
        { unsigned: true, prepareOnly: true },
      )
    }).not.toThrow()
  })
})

it('requires a private Windows x64 key and an explicit supported channel when configured', async () => {
  const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
  const base = { DSH_DESKTOP_UNSIGNED: '1', BUDDY_AUTH_ORIGIN: ORIGIN }
  expect(() => createElectronBuilderConfig(base, 'win32', 'x64')).toThrow(/PUBLIC_KEY/u)
  const signed = { ...base, BUDDY_UPDATE_PUBLIC_KEY: publicKey() }
  expect(() => createElectronBuilderConfig(signed, 'win32', 'arm64')).toThrow(/x64/u)
  for (const channel of ['develop', 'experimental']) {
    expect(() => createElectronBuilderConfig({ ...signed, DSH_DESKTOP_UPDATE_CHANNEL: channel }, 'win32', 'x64')).toThrow(/channel/u)
  }
  for (const channel of ['stable', 'nightly']) {
    const config = createElectronBuilderConfig({ ...signed, DSH_DESKTOP_UPDATE_CHANNEL: channel }, 'win32', 'x64')
    expect(config.extraMetadata.dshDesktopUpdateChannel).toBe(channel)
  }
})
