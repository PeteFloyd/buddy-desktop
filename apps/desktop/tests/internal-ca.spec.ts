/** Real certificates and HTTPS handshakes through the shipped CA preparation module. */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createServer } from 'node:https'
import { X509Certificate, createHash, generateKeyPairSync, sign } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import { prepareInternalCaEnvironment } from '../src/internal-ca.ts'
import { createInternalCaVerifier } from '../src/internal-ca-verifier.ts'
import { readInternalUpdateSetup } from '../src/updates/internal-update-setup.ts'
import { internalUpdatePayload } from '../src/updates/internal-signature.ts'

const dir = mkdtempSync(join(tmpdir(), 'desktop-ca-'))
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })
function openssl(...args: string[]): void { execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' }) }
function chain(name: string, san = 'IP:127.0.0.1') {
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${name}-ca.key`, '-out', `${name}-ca.pem`, '-days', '2', '-subj', `/CN=${name} CA`, '-addext', 'basicConstraints=critical,CA:TRUE')
  openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', '/CN=localhost')
  writeFileSync(join(dir, `${name}.ext`), `subjectAltName=${san}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n`)
  openssl('x509', '-req', '-in', `${name}.csr`, '-CA', `${name}-ca.pem`, '-CAkey', `${name}-ca.key`, '-CAcreateserial', '-out', `${name}.pem`, '-days', '1', '-extfile', `${name}.ext`)
  return { ca: readFileSync(join(dir, `${name}-ca.pem`), 'utf8'), cert: readFileSync(join(dir, `${name}.pem`), 'utf8'), key: readFileSync(join(dir, `${name}.key`), 'utf8') }
}
const good = chain('good')
const other = chain('other')
const untrusted = chain('untrusted')

/** Node reads NODE_EXTRA_CA_CERTS at process start; no mocked TLS transport. */
async function fetchInChild(url: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', 'try { const r = await fetch(process.argv[1]); process.exit(r.status === 200 ? 0 : 2) } catch { process.exit(1) }', url], { env, stdio: 'ignore' })
    child.once('error', reject)
    child.once('exit', resolve)
  })
}

describe('Host bundled CA', () => {
  it('injects a Unicode-path multi-CA bundle into real child fetch and https without losing default roots', async () => {
    const servers = [good, other, untrusted].map(material =>
      createServer({ key: material.key, cert: material.cert }, (_req, res) => { res.end('ok') }))
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))))
    try {
      const userData = join(dir, '中文用户', '山桥AI平台')
      mkdirSync(userData, { recursive: true })
      const previous = join(userData, '原有企业CA.pem')
      writeFileSync(previous, other.ca)
      const prepared = await prepareInternalCaEnvironment({ dshBuddyInternalCaPem: good.ca }, userData, { NODE_EXTRA_CA_CERTS: previous })
      const bootstrap = new URL('../../desktop-host/src/internal-ca.ts', import.meta.url).href
      const urls = servers.map(server => `https://127.0.0.1:${(server.address() as AddressInfo).port}/health`)
      expect(await fetchInChild(urls[0]!, prepared)).toBe(0)
      expect(await fetchInChild(urls[1]!, prepared)).toBe(0)
      expect(await fetchInChild(urls[2]!, prepared)).toBe(1)
      const mainCa = join(userData, 'main.pem')
      writeFileSync(mainCa, good.ca)
      const invalid = join(userData, 'invalid.pem')
      writeFileSync(invalid, '-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----')
      const empty = join(userData, 'empty.pem')
      writeFileSync(empty, 'no certificates')
      for (const [file, mode] of [[prepared.DSH_INTERNAL_CA_FILE!, 'valid'], [invalid, 'invalid'],
        [empty, 'invalid'], [join(userData, 'missing.pem'), 'invalid'], [userData, 'invalid'],
        [mainCa, 'main']] as const) {
        const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
          const child = spawn(process.execPath, ['--import', 'tsx/esm', fileURLToPath(new URL('./fixtures/internal-ca-child.mjs', import.meta.url)),
            mode === 'main' ? new URL('../src/internal-ca-certificate.ts', import.meta.url).href : bootstrap, mode, ...urls], {
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DSH_INTERNAL_CA_FILE: file },
            stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
          })
          let output = ''
          child.stdout.on('data', (chunk) => { output += String(chunk) })
          child.stderr.on('data', (chunk) => { output += String(chunk) })
          child.once('error', reject)
          child.once('close', code => resolve({ code, output }))
        })
        expect(result.code, result.output).toBe(0)
        expect(result.output).toContain('HOST_CA_OK\n')
      }
    } finally {
      await Promise.all(servers.map(server => new Promise<void>((resolve) => {
        server.close(() => resolve()); server.closeAllConnections()
      })))
    }
  })

  it('passes Unicode bundle paths through the Host variable and preserves an existing extra CA path', async () => {
    const userData = join(dir, '中文用户', '山桥AI平台')
    const previous = join(dir, '企业证书.pem')
    writeFileSync(previous, other.ca)
    for (const environment of [{}, { NODE_EXTRA_CA_CERTS: previous }]) {
      const trusted = await prepareInternalCaEnvironment({ dshBuddyInternalCaPem: good.ca }, userData, environment)
      expect(trusted.DSH_INTERNAL_CA_FILE).toBe(join(userData,
        'NODE_EXTRA_CA_CERTS' in environment ? 'internal-ca-bundle.pem' : 'internal-ca.pem'))
      expect(trusted.NODE_EXTRA_CA_CERTS).toBe(trusted.DSH_INTERNAL_CA_FILE)
      expect(readFileSync(trusted.DSH_INTERNAL_CA_FILE!, 'utf8')).toContain(good.ca.trim())
    }
  })

  it('enables a real HTTPS child fetch while untrusted TLS fails', async () => {
    const server = createServer({ key: good.key, cert: good.cert }, (_req, res) => { res.end('ok') })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/health`
      const env = { ...process.env }
      delete env.NODE_EXTRA_CA_CERTS
      delete env.NODE_TLS_REJECT_UNAUTHORIZED
      expect(await fetchInChild(url, env)).toBe(1)
      const trusted = await prepareInternalCaEnvironment({ dshBuddyInternalCaPem: good.ca }, join(dir, 'profile'), env)
      expect(trusted.NODE_EXTRA_CA_CERTS).toBe(join(dir, 'profile/internal-ca.pem'))
      expect(await fetchInChild(url, trusted)).toBe(0)
      expect(trusted.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
    }
  })

  it('merges readable existing roots so both HTTPS servers remain trusted', async () => {
    const previous = join(dir, 'proxy-ca.pem')
    writeFileSync(previous, other.ca)
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_EXTRA_CA_CERTS: previous }
    delete env.NODE_TLS_REJECT_UNAUTHORIZED
    const trusted = await prepareInternalCaEnvironment({ dshBuddyInternalCaPem: good.ca }, join(dir, 'merged'), env)
    expect(trusted.NODE_EXTRA_CA_CERTS).toBe(join(dir, 'merged/internal-ca-bundle.pem'))
    expect(readFileSync(previous, 'utf8')).toBe(other.ca)
    const merged = readFileSync(trusted.NODE_EXTRA_CA_CERTS!, 'utf8')
    expect(merged).toContain(other.ca.trim())
    expect(merged).toContain(good.ca.trim())
    const goodOnly = await prepareInternalCaEnvironment({ dshBuddyInternalCaPem: good.ca }, join(dir, 'good-only'), {})
    for (const material of [good, other]) {
      const server = createServer({ key: material.key, cert: material.cert }, (_req, res) => { res.end('ok') })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/health`
        expect(await fetchInChild(url, trusted)).toBe(0)
        if (material === good) expect(await fetchInChild(url, env)).toBe(1)
        else expect(await fetchInChild(url, goodOnly)).toBe(1)
      } finally {
        await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
      }
    }
    expect(await prepareInternalCaEnvironment({}, join(dir, 'absent'), env)).toBe(env)
    await expect(prepareInternalCaEnvironment({ dshBuddyInternalCaPem: 'invalid' }, join(dir, 'invalid'), env)).rejects.toThrow()
  })
})

describe('scoped Electron certificate verification', () => {
  it('accepts only the configured host with a CA-signed SAN-matching valid certificate', () => {
    const verify = createInternalCaVerifier('https://127.0.0.1:8789', good.ca)
    const req = { hostname: '127.0.0.1', certificate: { data: good.cert } }
    expect(verify(req)).toBe(0)
    expect(verify({ ...req, hostname: 'updates.example' })).toBe(-3)
    expect(verify({ ...req, certificate: { data: other.cert } })).toBe(-2)
    expect(verify({ ...req, certificate: { data: 'garbage' } })).toBe(-2)
    // A matching CN is insufficient when the leaf's SAN is only 127.0.0.1.
    const byName = createInternalCaVerifier('https://localhost:8789', good.ca)
    expect(byName({ ...req, hostname: 'LOCALHOST' })).toBe(-2)
    const expired = createInternalCaVerifier('https://127.0.0.1', good.ca, () => Date.now() + 36 * 3600_000)
    expect(expired(req)).toBe(-2)
    const future = createInternalCaVerifier('https://127.0.0.1', good.ca, () => 0)
    expect(future(req)).toBe(-2)
  })

  it('supports DNS and bracketed IPv6 SANs and refuses an expired CA even for a current leaf', () => {
    // All leaves below are signed by the same temporary CA, so SAN/CA failures
    // cannot pass merely because the signature check already failed.
    openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'named.key', '-out', 'named.csr', '-subj', '/CN=wrong.example')
    writeFileSync(join(dir, 'named.ext'), 'subjectAltName=DNS:gateway.example,IP:::1\nbasicConstraints=CA:FALSE\n')
    openssl('x509', '-req', '-in', 'named.csr', '-CA', 'good-ca.pem', '-CAkey', 'good-ca.key', '-CAcreateserial', '-out', 'named.pem', '-days', '4', '-extfile', 'named.ext')
    const certificate = { data: readFileSync(join(dir, 'named.pem'), 'utf8') }
    expect(createInternalCaVerifier('https://gateway.example', good.ca)({ hostname: 'GATEWAY.EXAMPLE', certificate })).toBe(0)
    expect(createInternalCaVerifier('https://[::1]:8789', good.ca)({ hostname: '[::1]', certificate })).toBe(0)
    expect(createInternalCaVerifier('https://127.0.0.1', good.ca)({ hostname: '127.0.0.1', certificate })).toBe(-2)
    const future = Date.now() + 3 * 86400_000
    expect(new X509Certificate(certificate.data).validToDate.getTime()).toBeGreaterThan(future)
    expect(createInternalCaVerifier('https://gateway.example', good.ca, () => future)({ hostname: 'gateway.example', certificate })).toBe(-2)
  })
})

describe('public CA packaging metadata', () => {
  it('embeds a validated public CA and refuses private keys, multiple certificates and garbage', async () => {
    const configUrl = new URL('../scripts/electron-builder-config.mjs', import.meta.url).href
    const { createElectronBuilderConfig } = await import(configUrl)
    const base = { DSH_DESKTOP_APP_ID: 'com.example.ca', DSH_DESKTOP_UNSIGNED: '1' }
    const build = (value?: string) => createElectronBuilderConfig({ ...base,
      ...(value === undefined ? {} : { BUDDY_INTERNAL_CA_PEM_B64: value }),
    }, 'win32', 'x64')
    expect(build().extraMetadata).not.toHaveProperty('dshBuddyInternalCaPem')
    expect(build(Buffer.from(good.ca).toString('base64')).extraMetadata.dshBuddyInternalCaPem).toBe(good.ca)
    for (const invalid of ['garbage', good.ca + good.key, good.ca + other.ca, good.cert]) {
      expect(() => build(Buffer.from(invalid).toString('base64'))).toThrow()
    }
    expect(() => build('!!!!')).toThrow()
    const { validateDesktopPackageEnvironment } = await import(new URL('../scripts/desktop-package-environment.mjs', import.meta.url).href)
    expect(() => validateDesktopPackageEnvironment({ ...base, BUDDY_INTERNAL_CA_PEM_B64: '!!!!' }, { platform: 'win32', arch: 'x64' }, { unsigned: true, prepareOnly: true })).toThrow()
  })

  it('retains the real signed update gate with an HTTPS app-update.yml', async () => {
    const { writeInternalAppUpdateConfig } = await import(new URL('../scripts/internal-app-update-config.mjs', import.meta.url).href)
    const origin = 'https://192.0.2.10:8789'
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const resources = join(dir, 'resources')
    await writeInternalAppUpdateConfig(resources, { origin, channel: 'nightly', publicKey: key }, 'shanqiao-ai-platform-updater')
    const previous = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources })
    try {
      const setup = readInternalUpdateSetup({ dshBuddyUpdatePublicKey: key, dshBuddyInternalCaPem: good.ca }, origin, true)
      expect(setup.kind).toBe('configured')
      if (setup.kind !== 'configured') throw new Error('HTTPS signed updater setup failed')
      const exe = join(dir, 'setup-win-x64.exe')
      const bytes = Buffer.from('signed installer bytes')
      writeFileSync(exe, bytes)
      const fields = { channel: 'nightly' as const, version: '0.2.3-alpha.2.20261208.1', file: 'setup-win-x64.exe', size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') }
      const signature = sign(null, Buffer.from(internalUpdatePayload(fields)), privateKey).toString('base64')
      const info = { version: fields.version, files: [{ url: `${origin}/updates/setup-win-x64.exe`, size: fields.size, sha512: fields.sha512 }], shanqiaoSignature: signature }
      const target = setup.gate.readTarget(info, 'nightly')
      if (!('target' in target)) throw new Error(target.problem)
      expect(await setup.gate.verify(exe, target.target)).toEqual({ ok: true })
      writeFileSync(exe, 'tampered installer')
      expect(await setup.gate.verify(exe, target.target)).toMatchObject({ ok: false })
    } finally {
      if (previous !== undefined) Object.defineProperty(process, 'resourcesPath', previous)
      else Reflect.deleteProperty(process, 'resourcesPath')
    }
  })
})
