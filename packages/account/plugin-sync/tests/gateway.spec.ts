import { describe, expect, it } from 'vitest'
import { parseManifest } from '../src/gateway.ts'
import { redact, retryable } from '../src/traces.ts'

const origin = 'https://buddy.example'
const principalKey = 'local:fixture'
const release = {
  packageName: '@shanqiao/fixture', displayName: '财务查询', version: '1.2.3', engines: { dsh: '^0.4.0-rc.1' }, requiredBuddyApi: '1',
  platforms: [`${process.platform}-${process.arch}`], releaseNote: 'Test', url: `${origin}/a.tgz`, byteSize: 1024,
  installMode: 'required', sha256: 'a'.repeat(64), hasClientUi: true,
}
const data = { schemaVersion: 2, principalKey, plugins: [release], generation: 4, complete: true, unavailable: [], revoked: [] }

describe('v2 response boundary', () => {
  it('accepts a prerelease range and keeps unpublished distinct from revocation', () => {
    expect(parseManifest(data, principalKey, origin).plugins[0]?.version).toBe('1.2.3')
    const unpublished = { packageName: release.packageName, reason: 'unpublished', installMode: 'required' }
    expect(parseManifest({ ...data, plugins: [], unavailable: [unpublished], complete: false }, principalKey, origin))
      .toMatchObject({ unavailable: [{ packageName: release.packageName, required: true }], revoked: [] })
  })
  it.each([
    { principalKey: 'other' }, { plugins: [release, release] }, { revoked: [release.packageName] }, { complete: false },
    ...[{ displayName: '' }, { version: 'x' }, { engines: { dsh: '^0.5.0' } }, { sha256: 'ab' }, { platforms: [] }, { byteSize: 32 * 1024 * 1024 + 1 },
      { packageName: '../foo' }, { url: 'https://other.example/a.tgz' }, { url: 'https://buddy.example@other.example/' }]
      .map(fields => ({ plugins: [{ ...release, ...fields }] })),
  ])('rejects unsafe or contradictory manifests %#', (patch) => {
    expect(() => parseManifest({ ...data, ...patch }, principalKey, origin)).toThrow()
  })
})

it('redacts multiple credentials and retains ordinary text', () => {
  const token = ['sk', '-', 'abcd1234'.repeat(4)].join('')
  expect(redact(`前 ${token} 中 ${token} 后`)).toBe('前 [REDACTED] 中 [REDACTED] 后')
})
it('defers throttled, timed out and server-failed uploads only', () => {
  expect([408, 429, 500, 503, 599].every(retryable)).toBe(true)
  expect([200, 400, 403, 413].some(retryable)).toBe(false)
})

it('suppresses opaque gateway credentials, mobile numbers and query data', () => {
  const text = redact('Bearer opaqueToken password="fixture value" 138-0013-8000 138 0013 8000 password=private 13800138000 https://example.test/path?query=sensitive')
  expect(text).not.toMatch(/opaqueToken|private|fixture|value|138|8000|sensitive/)
  expect(text).toContain('https://example.test/path')
})
