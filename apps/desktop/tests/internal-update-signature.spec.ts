// The internal channel's signature gate: the six-line payload, canonical base64,
// a fail-closed boot decision, and the three paths that could otherwise run an
// unverified installer.

import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ED25519_SPKI_DER_LENGTH,
  INTERNAL_UPDATE_PAYLOAD_HEADER,
  INTERNAL_UPDATE_PUBLISHER_NAME,
  INTERNAL_UPDATE_SIGNATURE_FIELD,
  type InternalUpdateVerificationTarget,
} from '../src/updates/internal-update-contracts.ts'
import {
  digestFile,
  internalUpdatePayload,
  isCanonicalBase64,
  parseInternalUpdatePublicKey,
  parseInternalUpdateTarget,
  readInternalAppUpdateConfig,
  verifyInternalUpdate,
} from '../src/updates/internal-signature.ts'
import { packagedAuthOriginOf, readInternalUpdateSetup } from '../src/updates/internal-update-setup.ts'

const ORIGIN = 'http://192.0.2.10:8788'
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** A fresh Ed25519 keypair as the shipped SPKI/base64 pair. */
function keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  return { publicKeyBase64: spki.toString('base64'), privateKey, publicKey }
}

/** One artifact on disk plus the target that signs exactly those bytes. */
function artifact(bytes: Buffer, overrides: Partial<InternalUpdateVerificationTarget> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'internal-update-'))
  dirs.push(dir)
  const path = join(dir, '山桥AI平台-0.2.3-alpha.2-win-x64.exe')
  writeFileSync(path, bytes)
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  const target: InternalUpdateVerificationTarget = {
    channel: 'nightly',
    version: '0.2.3-alpha.2',
    file: '山桥AI平台-0.2.3-alpha.2-win-x64.exe',
    expectedSize: bytes.length,
    expectedSha512: sha512,
    signatureBase64: '',
    ...overrides,
  }
  return { dir, path, target, sha512 }
}

/** Sign one target with the private half. */
function signed(target: InternalUpdateVerificationTarget, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']) {
  const payload = internalUpdatePayload({
    channel: target.channel,
    version: target.version,
    file: target.file,
    size: target.expectedSize,
    sha512: target.expectedSha512,
  })
  return { ...target, signatureBase64: sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64') }
}

describe('internal update payload', () => {
  it('is exactly the six frozen lines with no trailing newline', () => {
    expect(internalUpdatePayload({
      channel: 'nightly', version: '0.2.3-alpha.2', file: 'a.exe', size: 12, sha512: 'abc=',
    })).toBe([
      INTERNAL_UPDATE_PAYLOAD_HEADER,
      'channel=nightly',
      'version=0.2.3-alpha.2',
      'file=a.exe',
      'size=12',
      'sha512=abc=',
    ].join('\n'))
  })
})

describe('canonical base64 and key shape', () => {
  it('accepts a 44-byte Ed25519 SPKI and refuses everything else', () => {
    const k = keys()
    expect(Buffer.from(k.publicKeyBase64, 'base64').length).toBe(ED25519_SPKI_DER_LENGTH)
    expect(parseInternalUpdatePublicKey(k.publicKeyBase64)).toBeDefined()
    expect(parseInternalUpdatePublicKey('')).toBeUndefined()
    expect(parseInternalUpdatePublicKey('not base64!!')).toBeUndefined()
    // A valid key of another algorithm must not pass as Ed25519.
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const rsaSpki = rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    expect(parseInternalUpdatePublicKey(rsaSpki)).toBeUndefined()
  })

  it('requires exact length and a re-encoding that round-trips', () => {
    expect(isCanonicalBase64('AAAA', 3)).toBe(true)
    expect(isCanonicalBase64(Buffer.alloc(64).toString('base64'), 64)).toBe(true)
    expect(isCanonicalBase64(Buffer.alloc(63).toString('base64'), 64)).toBe(false)
    expect(isCanonicalBase64('', 0)).toBe(false)
    // A padded value that decodes shorter than claimed is refused.
    expect(isCanonicalBase64('AAAA', 4)).toBe(false)
  })
})

describe('verifyInternalUpdate', () => {
  it('accepts bytes, size and a signature that all agree', async () => {
    const { publicKey, privateKey } = keys()
    const a = artifact(Buffer.from('installer bytes'))
    const target = signed(a.target, privateKey)
    const result = await verifyInternalUpdate(a.path, target, publicKey)
    expect(result).toEqual({ ok: true, size: a.target.expectedSize, sha512: a.sha512 })
  })

  it('refuses a one-byte change, a mixed digest, a missing signature and a wrong key', async () => {
    const { publicKey, privateKey } = keys()
    const a = artifact(Buffer.from('installer bytes'))
    const good = signed(a.target, privateKey)

    // A single changed byte moves both size-independent digest and signature.
    const tampered = join(a.dir, 'tampered.exe')
    const altered = Buffer.from('installer bytez')
    writeFileSync(tampered, altered)
    expect(await verifyInternalUpdate(tampered, good, publicKey)).toMatchObject({ ok: false, reason: 'sha512-mismatch' })

    // A digest from another artifact fails before the signature is even read.
    const other = artifact(Buffer.from('a different build'))
    expect(await verifyInternalUpdate(a.path, { ...good, expectedSha512: other.sha512 }, publicKey))
      .toMatchObject({ ok: false, reason: 'sha512-mismatch' })

    expect(await verifyInternalUpdate(a.path, { ...good, signatureBase64: '' }, publicKey))
      .toMatchObject({ ok: false, reason: 'signature-malformed' })

    const stranger = keys().publicKey
    expect(await verifyInternalUpdate(a.path, good, stranger)).toMatchObject({ ok: false, reason: 'signature-invalid' })

    expect(await verifyInternalUpdate(a.path, { ...good, expectedSize: good.expectedSize + 1 }, publicKey))
      .toMatchObject({ ok: false, reason: 'size-mismatch' })

    expect(await verifyInternalUpdate(join(a.dir, 'absent.exe'), good, publicKey))
      .toMatchObject({ ok: false, reason: 'file-missing' })
  })

  it('binds channel, version and file name into the signed bytes', async () => {
    const { publicKey, privateKey } = keys()
    const a = artifact(Buffer.from('installer bytes'))
    const good = signed(a.target, privateKey)
    // Reusing the signature under a different channel or version must fail: the
    // payload those fields produce is not the one that was signed.
    for (const change of [{ channel: 'stable' as const }, { version: '9.9.9' }, { file: 'other.exe' }]) {
      expect(await verifyInternalUpdate(a.path, { ...good, ...change }, publicKey))
        .toMatchObject({ ok: false, reason: 'signature-invalid' })
    }
  })

  it('reports the real size and digest of the file it read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'internal-digest-'))
    dirs.push(dir)
    const path = join(dir, 'x.exe')
    writeFileSync(path, Buffer.alloc(4096, 7))
    const digest = await digestFile(path)
    expect(digest?.size).toBe(4096)
    expect(digest?.sha512).toBe(createHash('sha512').update(Buffer.alloc(4096, 7)).digest('base64'))
    expect(await digestFile(join(dir, 'missing'))).toBeUndefined()
  })
})

describe('parseInternalUpdateTarget', () => {
  const file = { url: `${ORIGIN}/updates/a-win-x64.exe`, size: 10, sha512: Buffer.alloc(64, 1).toString('base64') }
  const signature = Buffer.alloc(64, 2).toString('base64')

  it('accepts one installer with consistent path and files', () => {
    const parsed = parseInternalUpdateTarget({
      version: '0.2.3-alpha.2', files: [file], path: file.url, [INTERNAL_UPDATE_SIGNATURE_FIELD]: signature,
    }, 'nightly', ORIGIN)
    expect('target' in parsed && parsed.target).toMatchObject({
      channel: 'nightly', version: '0.2.3-alpha.2', file: 'a-win-x64.exe', expectedSize: 10,
    })
  })

  it('refuses a mismatch, a foreign origin, a nested path and a second installer', () => {
    const base = { version: '0.2.3-alpha.2', files: [file], [INTERNAL_UPDATE_SIGNATURE_FIELD]: signature }
    for (const info of [
      { ...base, files: [file, { ...file, url: `${ORIGIN}/updates/b.exe` }] },
      { ...base, files: [{ ...file, url: 'http://evil.example/updates/a-win-x64.exe' }] },
      { ...base, files: [{ ...file, url: `${ORIGIN}/updates/nested/a.exe` }] },
      { ...base, files: [{ ...file, url: `${ORIGIN}/plugins/a.exe` }] },
      { ...base, path: `${ORIGIN}/updates/b.exe` },
      { ...base, version: 'not a version' },
      { ...base, files: [{ ...file, size: 0 }] },
      { ...base, [INTERNAL_UPDATE_SIGNATURE_FIELD]: 'short' },
      { ...base, files: [{ ...file, url: `${ORIGIN}/updates/a.zip` }] },
    ]) {
      const result = parseInternalUpdateTarget(info, 'nightly', ORIGIN)
      expect('problem' in result).toBe(true)
      if ('problem' in result) expect(result.problem.length).toBeGreaterThan(0)
    }
  })
})

describe('readInternalAppUpdateConfig', () => {
  const good = {
    provider: 'generic',
    url: `${ORIGIN}/updates`,
    channel: 'nightly',
    publisherName: [INTERNAL_UPDATE_PUBLISHER_NAME],
    updaterCacheDirName: 'shanqiao-ai-platform-updater',
  }

  it('accepts the internal feed description', () => {
    expect(readInternalAppUpdateConfig(good, ORIGIN, 'nightly')).toMatchObject({ provider: 'generic', channel: 'nightly' })
  })

  it('refuses a missing file, another origin, a missing publisher and a wrong channel', () => {
    for (const raw of [
      undefined,
      { ...good, url: 'http://elsewhere/updates' },
      { ...good, publisherName: undefined },
      { ...good, publisherName: ['Someone Else'] },
      { ...good, channel: 'stable' },
    ]) {
      const result = readInternalAppUpdateConfig(raw, ORIGIN, 'nightly')
      expect('problem' in result).toBe(true)
      if ('problem' in result) expect(result.problem.length).toBeGreaterThan(0)
    }
  })
})

describe('readInternalUpdateSetup', () => {
  it('is absent when the build carries no public key', () => {
    expect(readInternalUpdateSetup({}, undefined, true)).toEqual({ kind: 'absent' })
  })

  it('is invalid, not absent, whenever the key is present but the rest is not', () => {
    const k = keys()
    for (const setup of [
      readInternalUpdateSetup({ dshBuddyUpdatePublicKey: k.publicKeyBase64 }, undefined, true),
      readInternalUpdateSetup({ dshBuddyUpdatePublicKey: 'garbage' }, ORIGIN, true),
      readInternalUpdateSetup({ dshBuddyUpdatePublicKey: k.publicKeyBase64 }, ORIGIN, false),
      readInternalUpdateSetup({ dshBuddyUpdatePublicKey: k.publicKeyBase64 }, ORIGIN, true, () => {
        throw new Error('missing')
      }),
      readInternalUpdateSetup({ dshBuddyUpdatePublicKey: k.publicKeyBase64 }, ORIGIN, true, () => ({ provider: 'github' })),
    ]) {
      expect(setup.kind).toBe('invalid')
      if (setup.kind === 'invalid') expect(setup.detail.length).toBeGreaterThan(0)
    }
  })

  it('builds a gate when the key, origin and feed all agree', async () => {
    // A packaged app always has `process.resourcesPath`; the setup reads its
    // `app-update.yml` from there, so stand one in for this process.
    Object.defineProperty(process, 'resourcesPath', { value: join('/tmp', 'resources'), configurable: true })
    const { publicKeyBase64, privateKey } = keys()
    const setup = readInternalUpdateSetup({ dshBuddyUpdatePublicKey: publicKeyBase64 }, ORIGIN, true, () => ({
      provider: 'generic',
      url: `${ORIGIN}/updates`,
      channel: 'nightly',
      publisherName: [INTERNAL_UPDATE_PUBLISHER_NAME],
      updaterCacheDirName: 'shanqiao-ai-platform-updater',
    }))
    expect(setup.kind).toBe('configured')
    if (setup.kind !== 'configured') return

    const a = artifact(Buffer.from('signed installer'))
    const target = signed(a.target, privateKey)
    expect(await setup.gate.verify(a.path, target)).toEqual({ ok: true })
    const tampered = join(a.dir, 'tampered.exe')
    writeFileSync(tampered, Buffer.from('signed installeR'))
    expect(await setup.gate.verify(tampered, target)).toEqual({ ok: false, reason: 'sha512-mismatch' })
  })
})

describe('the packaged origin is independent of the process environment (F2)', () => {
  it('reads the packaged origin from the manifest alone', () => {
    // This is the exact production resolver main uses.
    expect(packagedAuthOriginOf({ dshBuddyAuthOrigin: `  ${ORIGIN}  ` })).toBe(ORIGIN)
    expect(packagedAuthOriginOf({ dshBuddyAuthOrigin: '   ' })).toBeUndefined()
    expect(packagedAuthOriginOf({ dshBuddyAuthOrigin: 42 })).toBeUndefined()
    expect(packagedAuthOriginOf({})).toBeUndefined()
  })

  it('keeps the packaged origin usable whether or not the environment is set', async () => {
    Object.defineProperty(process, 'resourcesPath', { value: join('/tmp', 'resources'), configurable: true })
    const { publicKeyBase64 } = keys()
    const manifest = { dshBuddyAuthOrigin: ORIGIN, dshBuddyUpdatePublicKey: publicKeyBase64 }
    const feed = () => ({
      provider: 'generic',
      url: `${ORIGIN}/updates`,
      channel: 'nightly',
      publisherName: [INTERNAL_UPDATE_PUBLISHER_NAME],
      updaterCacheDirName: 'shanqiao-ai-platform-updater',
    })
    // Environment absent: the packaged value is used.
    delete process.env.BUDDY_AUTH_ORIGIN
    expect(readInternalUpdateSetup(manifest, packagedAuthOriginOf(manifest), true, feed).kind).toBe('configured')
    // Environment already set to the same origin: the packaged value is still
    // read, which is exactly the path that used to lose it.
    process.env.BUDDY_AUTH_ORIGIN = ORIGIN
    try {
      expect(packagedAuthOriginOf(manifest)).toBe(ORIGIN)
      expect(readInternalUpdateSetup(manifest, packagedAuthOriginOf(manifest), true, feed).kind).toBe('configured')
    } finally {
      delete process.env.BUDDY_AUTH_ORIGIN
    }
  })

  it('still refuses when the package itself carries no origin', () => {
    expect(readInternalUpdateSetup({ dshBuddyUpdatePublicKey: keys().publicKeyBase64 }, packagedAuthOriginOf({}), true))
      .toMatchObject({ kind: 'invalid', detail: expect.stringContaining('gateway origin') })
  })
})

describe('top-level duplicates must agree with files (F7)', () => {
  const base = {
    version: '0.2.3-alpha.2',
    files: [{ url: `${ORIGIN}/updates/a-win-x64.exe`, size: 10, sha512: Buffer.alloc(64, 1).toString('base64') }],
    [INTERNAL_UPDATE_SIGNATURE_FIELD]: Buffer.alloc(64, 2).toString('base64'),
  }

  it('accepts a feed whose duplicate fields match', () => {
    const parsed = parseInternalUpdateTarget({ ...base, sha512: base.files[0]!.sha512, size: 10 }, 'nightly', ORIGIN)
    expect('target' in parsed).toBe(true)
  })

  it('rejects a duplicate sha512 or size that describes another artifact', () => {
    for (const info of [
      { ...base, sha512: Buffer.alloc(64, 9).toString('base64') },
      { ...base, size: 11 },
      { ...base, size: 'ten' },
    ]) {
      const parsed = parseInternalUpdateTarget(info, 'nightly', ORIGIN)
      expect('problem' in parsed).toBe(true)
      if ('problem' in parsed) expect(parsed.problem).toContain('disagrees')
    }
  })
})
