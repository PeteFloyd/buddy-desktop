// Channel binding through the real gate: a signature names the channel it was
// issued for, so a stable build verifies under stable and refuses under nightly
// (and the reverse), without any mocked target parsing.

import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readInternalUpdateSetup } from '../src/updates/internal-update-setup.ts'
import {
  INTERNAL_UPDATE_PUBLISHER_NAME,
  INTERNAL_UPDATE_SIGNATURE_FIELD,
  type InternalUpdateChannel,
} from '../src/updates/internal-update-contracts.ts'
import { internalUpdatePayload } from '../src/updates/internal-signature.ts'

const ORIGIN = 'http://192.0.2.10:8788'
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** One artifact plus a target signed for a named channel. */
function artifact(channel: InternalUpdateChannel) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const dir = mkdtempSync(join(tmpdir(), 'internal-channel-'))
  dirs.push(dir)
  const path = join(dir, 'setup-win-x64.exe')
  const bytes = Buffer.from(`bytes for ${channel}`)
  writeFileSync(path, bytes)
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  const version = '0.2.3-alpha.4'
  const payload = internalUpdatePayload({ channel, version, file: 'setup-win-x64.exe', size: bytes.length, sha512 })
  const signatureBase64 = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
  return {
    publicKeyBase64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    path, version, size: bytes.length, sha512, signatureBase64,
    info: {
      version,
      files: [{ url: `${ORIGIN}/updates/setup-win-x64.exe`, size: bytes.length, sha512 }],
      [INTERNAL_UPDATE_SIGNATURE_FIELD]: signatureBase64,
    },
  }
}

/** A configured gate over an in-memory app-update.yml. */
function gateFor(publicKeyBase64: string) {
  // `readInternalUpdateSetup` reads `resources/app-update.yml`; a packaged app
  // always has `process.resourcesPath`, so stand one in for the test.
  Object.defineProperty(process, 'resourcesPath', { value: join('/tmp', 'resources'), configurable: true })
  const setup = readInternalUpdateSetup({ dshBuddyUpdatePublicKey: publicKeyBase64 }, ORIGIN, true, () => ({
    provider: 'generic',
    url: `${ORIGIN}/updates`,
    channel: 'nightly',
    publisherName: [INTERNAL_UPDATE_PUBLISHER_NAME],
    updaterCacheDirName: 'shanqiao-ai-platform-updater',
  }))
  if (setup.kind !== 'configured') throw new Error(`expected a configured gate, got ${setup.kind}`)
  return setup.gate
}

describe('channel binding in the real gate', () => {
  it('accepts a stable signature under stable and refuses it under nightly', async () => {
    const a = artifact('stable')
    const gate = gateFor(a.publicKeyBase64)

    const stable = gate.readTarget(a.info, 'stable')
    expect('target' in stable).toBe(true)
    if (!('target' in stable)) return
    expect(await gate.verify(a.path, stable.target)).toEqual({ ok: true })

    // The same bytes under the other channel: either the target cannot be read
    // for that channel, or its signature does not verify — never `ok`.
    const nightly = gate.readTarget(a.info, 'nightly')
    if ('target' in nightly) {
      expect(await gate.verify(a.path, nightly.target)).toMatchObject({ ok: false })
    } else {
      expect(nightly.problem.length).toBeGreaterThan(0)
    }
  })

  it('accepts a nightly signature under nightly and refuses it under stable', async () => {
    const a = artifact('nightly')
    const gate = gateFor(a.publicKeyBase64)

    const nightly = gate.readTarget(a.info, 'nightly')
    expect('target' in nightly).toBe(true)
    if (!('target' in nightly)) return
    expect(await gate.verify(a.path, nightly.target)).toEqual({ ok: true })

    const stable = gate.readTarget(a.info, 'stable')
    if ('target' in stable) {
      expect(await gate.verify(a.path, stable.target)).toMatchObject({ ok: false })
    } else {
      expect(stable.problem.length).toBeGreaterThan(0)
    }
  })

  it('records the channel it was asked for on the target it returns', () => {
    const a = artifact('stable')
    const gate = gateFor(a.publicKeyBase64)
    const stable = gate.readTarget(a.info, 'stable')
    expect('target' in stable && stable.target.channel).toBe('stable')
    const nightly = gate.readTarget(a.info, 'nightly')
    expect('target' in nightly && nightly.target.channel).toBe('nightly')
  })
})

it('suspends on missing key and rejects develop and ARM binaries even under the right origin', () => {
  const a = artifact('nightly')
  const gate = gateFor(a.publicKeyBase64)
  expect(readInternalUpdateSetup({ dshBuddyAuthOrigin: ORIGIN }, ORIGIN, true).kind).toBe('invalid')
  expect(gate.readTarget(a.info, 'develop')).toHaveProperty('problem')
  expect(gate.readTarget({ ...a.info, files: [{ ...a.info.files[0], url: 'setup-win-arm64.exe' }] }, 'nightly')).toHaveProperty('problem')
})
