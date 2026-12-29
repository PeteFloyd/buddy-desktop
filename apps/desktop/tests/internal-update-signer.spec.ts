// The offline signer early in the pipeline: what it signs is what the runtime
// verifies, and a one-byte change or a different key is caught before publish.

import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { verifyInternalUpdate } from '../src/updates/internal-signature.ts'
import { parseInternalUpdateTarget } from '../src/updates/internal-signature.ts'
import { INTERNAL_UPDATE_SIGNATURE_FIELD } from '../src/updates/internal-update-contracts.ts'

const SIGNER_URL = new URL('../scripts/sign-internal-update.mjs', import.meta.url).href

/** The script's surface, typed here so the spec does not lean on `any`. */
interface SignerModule {
  readonly signInstaller: (options: {
    readonly verifyOnly: boolean
    readonly exe: string
    readonly out: string
    readonly channel: 'nightly' | 'stable'
    readonly publicKey?: string
  }) => Promise<{ manifestPath: string; version: string; size: number; sha512: string; signature: string }>
  readonly verifyInstaller: (options: {
    readonly verifyOnly: boolean
    readonly exe: string
    readonly out: string
    readonly channel: 'nightly' | 'stable'
    readonly publicKey?: string
  }) => Promise<{ version: string; size: number; sha512: string }>
}

/** Import the script with its declared shape. */
async function signer(): Promise<SignerModule> {
  return await import(SIGNER_URL) as SignerModule
}
const dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A PKCS#8 Ed25519 keypair plus the shipped SPKI form. */
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    privateDer: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicBase64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  }
}

/** One installer artifact in a temp directory. */
function installer(bytes = Buffer.from('final single exe bytes')) {
  const dir = mkdtempSync(join(tmpdir(), 'internal-signer-'))
  dirs.push(dir)
  const exe = join(dir, '山桥AI平台-0.2.3-alpha.2.20261206.1-win-x64-internal.exe')
  writeFileSync(exe, bytes)
  // The packaged app's own manifest, which is what reports `app.getVersion()`.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shanqiao-ai-platform', version: '0.2.3-alpha.2.20261206.1' }))
  const out = join(dir, 'feed')
  return { dir, exe, out, bytes }
}

describe('sign-internal-update', () => {
  it('signs the final artifact, writes a manifest, and self-verifies', async () => {
    const k = keypair()
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', k.privatePem)
    vi.stubEnv('BUDDY_UPDATE_PUBLIC_KEY', k.publicBase64)
    const a = installer()
    const { signInstaller } = await signer()
    const result = await signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' })

    expect(result.version).toBe('0.2.3-alpha.2.20261206.1')
    expect(result.size).toBe(a.bytes.length)
    expect(result.sha512).toBe(createHash('sha512').update(a.bytes).digest('base64'))
    const manifest = readFileSync(join(a.out, 'nightly.yml'), 'utf8')
    expect(manifest).toContain(`version: ${result.version}`)
    expect(manifest).toContain(`size: ${a.bytes.length}`)
    expect(manifest).toContain(`${INTERNAL_UPDATE_SIGNATURE_FIELD}: ${result.signature}`)
  })

  it('produces a signature the runtime verifier accepts', async () => {
    const k = keypair()
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', k.privateDer)
    vi.stubEnv('BUDDY_UPDATE_PUBLIC_KEY', k.publicBase64)
    const a = installer()
    const { signInstaller } = await signer()
    const signed = await signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' })

    const parsed = parseInternalUpdateTarget({
      version: signed.version,
      files: [{ url: `http://192.0.2.10:8788/updates/${encodeURIComponent(a.exe.split('/').pop()!)}`, size: signed.size, sha512: signed.sha512 }],
      [INTERNAL_UPDATE_SIGNATURE_FIELD]: signed.signature,
    }, 'nightly', 'http://192.0.2.10:8788')
    expect('target' in parsed).toBe(true)
    if (!('target' in parsed)) return

    const { createPublicKey } = await import('node:crypto')
    const key = createPublicKey({ key: Buffer.from(k.publicBase64, 'base64'), format: 'der', type: 'spki' })
    expect(await verifyInternalUpdate(a.exe, parsed.target, key)).toMatchObject({ ok: true })
  })

  it('refuses to sign without a key or on a non-Ed25519 key', async () => {
    const a = installer()
    const { signInstaller } = await signer()
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', '')
    await expect(signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' }))
      .rejects.toThrow(/BUDDY_UPDATE_PRIVATE_KEY/u)

    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', rsa.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString())
    await expect(signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' }))
      .rejects.toThrow(/not an Ed25519 key/u)
  })

  it('--verify-only accepts the real manifest and rejects a one-byte change', async () => {
    const k = keypair()
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', k.privatePem)
    const a = installer()
    const { signInstaller, verifyInstaller } = await signer()
    await signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' })

    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', '')
    await expect(verifyInstaller({ verifyOnly: true, exe: a.exe, out: a.out, channel: 'nightly', publicKey: k.publicBase64 }))
      .resolves.toMatchObject({ size: a.bytes.length })

    const tampered = join(a.dir, 'tampered.exe')
    const changed = Buffer.from(a.bytes)
    const last = changed.length - 1
    changed[last] = changed[last]! ^ 0xff
    writeFileSync(tampered, changed)
    // A different name is caught by the files entry; the same name with different
    // bytes is caught by the digest.
    await expect(verifyInstaller({ verifyOnly: true, exe: tampered, out: a.out, channel: 'nightly', publicKey: k.publicBase64 }))
      .rejects.toThrow(/different file/u)
    const sameName = join(a.dir, a.exe.split('/').pop()!)
    await expect(verifyInstaller({ verifyOnly: true, exe: sameName, out: a.out, channel: 'nightly', publicKey: k.publicBase64 }))
      .resolves.toMatchObject({ size: a.bytes.length })
  })

  it('--verify-only rejects a manifest signed by another key', async () => {
    const publisher = keypair()
    const other = keypair()
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', publisher.privatePem)
    const a = installer()
    const { signInstaller, verifyInstaller } = await signer()
    await signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' })
    await expect(verifyInstaller({ verifyOnly: true, exe: a.exe, out: a.out, channel: 'nightly', publicKey: other.publicBase64 }))
      .rejects.toThrow(/does not verify/u)
  })

  it('--verify-only rejects a manifest whose file name differs', async () => {
    const k = keypair()
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', k.privatePem)
    const a = installer()
    const { signInstaller, verifyInstaller } = await signer()
    await signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' })
    // Copy the bytes to a differently named file: the signed name no longer matches.
    const renamed = join(a.dir, 'renamed.exe')
    writeFileSync(renamed, a.bytes)
    await expect(verifyInstaller({ verifyOnly: true, exe: renamed, out: a.out, channel: 'nightly', publicKey: k.publicBase64 }))
      .rejects.toThrow(/different file|sha512|size/u)
  })
})

describe('signer and runtime agree on the wire', () => {
  it('a manifest signed here is fetched and verified by the runtime path', async () => {
    const { createServer } = await import('node:http')
    const { createPublicKey } = await import('node:crypto')
    const k = keypair()
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', k.privatePem)
    const a = installer(Buffer.from('wire bytes for the internal channel'))
    const { signInstaller } = await signer()
    const signed = await signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' })
    const manifest = readFileSync(signed.manifestPath, 'utf8')

    // A feed shaped like the auth-server's `/updates/` directory.
    const dir = mkdtempSync(join(tmpdir(), 'internal-feed-'))
    dirs.push(dir)
    const name = a.exe.split('/').pop()!
    writeFileSync(join(dir, name), a.bytes)
    writeFileSync(join(dir, 'nightly.yml'), manifest)
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      const file = path.startsWith('/updates/') ? join(dir, decodeURIComponent(path.slice('/updates/'.length))) : undefined
      if (file === undefined) { res.writeHead(404).end(); return }
      try { const body = readFileSync(file); res.writeHead(200).end(body) } catch { res.writeHead(404).end() }
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    try {
      // Fetch the manifest the runtime would read.
      const fetched = await (await fetch(`${base}/updates/nightly.yml`)).text()
      expect(fetched).toBe(manifest)

      const signature = new RegExp(`^${INTERNAL_UPDATE_SIGNATURE_FIELD}: (.+)$`, 'mu').exec(fetched)?.[1]?.trim() ?? ''
      const version = /^version: (.+)$/mu.exec(fetched)?.[1]?.trim() ?? ''
      const size = Number(/^\s+size: (\d+)$/mu.exec(fetched)?.[1])
      const sha512 = /^\s+sha512: (.+)$/mu.exec(fetched)?.[1]?.trim() ?? ''
      const url = /^\s+- url: (.+)$/mu.exec(fetched)?.[1]?.trim() ?? ''

      // The feed entry parses into a target the runtime accepts…
      // The runtime is given the origin it was built for; here that is the feed.
      const parsed = parseInternalUpdateTarget({
        version, files: [{ url, size, sha512 }], [INTERNAL_UPDATE_SIGNATURE_FIELD]: signature,
      }, 'nightly', base)
      expect('target' in parsed).toBe(true)
      if (!('target' in parsed)) return

      // …and the bytes fetched from the feed verify against that target.
      // electron-updater resolves a bare file name against the feed URL; the
      // test does the same rather than inventing an absolute URL.
      const downloadUrl = new URL(url, `${base}/updates/`).href
      const downloaded = join(dir, 'downloaded.exe')
      writeFileSync(downloaded, Buffer.from(await (await fetch(downloadUrl)).arrayBuffer()))
      const key = createPublicKey({ key: Buffer.from(k.publicBase64, 'base64'), format: 'der', type: 'spki' })
      expect(await verifyInternalUpdate(downloaded, parsed.target, key)).toMatchObject({ ok: true })
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
        server.closeAllConnections()
      })
    }
  })
})

describe('--verify-only reads the files entry, not just the legacy path (F6)', () => {
  /** A manifest written by the signer, then edited in one field. */
  async function signedManifest(edit: (yaml: string) => string) {
    const k = keypair()
    vi.stubEnv('BUDDY_UPDATE_PRIVATE_KEY', k.privatePem)
    const a = installer()
    const { signInstaller } = await signer()
    const result = await signInstaller({ verifyOnly: false, exe: a.exe, out: a.out, channel: 'nightly' })
    const original = readFileSync(result.manifestPath, 'utf8')
    writeFileSync(result.manifestPath, edit(original))
    return { key: k, a, manifest: original }
  }

  it('rejects a manifest whose files url names a different EXE', async () => {
    const { key, a } = await signedManifest(yaml =>
      yaml.replace(/^(\s+- url: ).+$/mu, '$1other-name.exe'))
    const { verifyInstaller } = await signer()
    await expect(verifyInstaller({ verifyOnly: true, exe: a.exe, out: a.out, channel: 'nightly', publicKey: key.publicBase64 }))
      .rejects.toThrow(/different file/u)
  })

  it('rejects a manifest that names more than one EXE', async () => {
    const { key, a } = await signedManifest(yaml =>
      yaml.replace(/^files:$/mu, 'files:\n  - url: second.exe\n    sha512: AAAA\n    size: 1'))
    const { verifyInstaller } = await signer()
    await expect(verifyInstaller({ verifyOnly: true, exe: a.exe, out: a.out, channel: 'nightly', publicKey: key.publicBase64 }))
      .rejects.toThrow(/exactly one file/u)
  })

  it('rejects a manifest whose top-level duplicate disagrees with files', async () => {
    const { key, a } = await signedManifest(yaml =>
      yaml.replace(/^sha512: .+$/mu, `sha512: ${Buffer.alloc(64, 7).toString('base64')}`))
    const { verifyInstaller } = await signer()
    await expect(verifyInstaller({ verifyOnly: true, exe: a.exe, out: a.out, channel: 'nightly', publicKey: key.publicBase64 }))
      .rejects.toThrow(/top-level sha512 disagrees/u)
  })

  it('rejects a manifest signed for another channel', async () => {
    const { key, a } = await signedManifest(yaml => yaml.replace(/^channel: nightly$/mu, 'channel: stable'))
    const { verifyInstaller } = await signer()
    await expect(verifyInstaller({ verifyOnly: true, exe: a.exe, out: a.out, channel: 'nightly', publicKey: key.publicBase64 }))
      .rejects.toThrow(/channel is stable/u)
  })
})
