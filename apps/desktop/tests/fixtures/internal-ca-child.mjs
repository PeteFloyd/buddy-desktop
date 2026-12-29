/** Real Node transport checks; imported bootstrap is the production Host initializer. */
import assert from 'node:assert/strict'
import { getCACertificates } from 'node:tls'
import { get } from 'node:https'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'

const [bootstrap, mode, ...urls] = process.argv.slice(2)
const roots = () => getCACertificates('default').map(pem => new X509Certificate(pem).fingerprint256).sort()
const initial = roots()
const httpsStatus = url => new Promise((resolve, reject) => {
  get(url, { agent: false }, response => {
    response.resume()
    response.once('end', () => resolve(response.statusCode))
  }).once('error', reject)
})
const rejected = async url => {
  await assert.rejects(fetch(url), error => error.cause?.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')
  await assert.rejects(httpsStatus(url), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
}
for (const url of urls) await rejected(url)
const initializer = await import(bootstrap)
if (mode === 'main') initializer.installInternalCa(readFileSync(process.env.DSH_INTERNAL_CA_FILE, 'utf8'))
else initializer.installInternalCaFromEnvironment()
const installed = roots()
assert(initial.every(cert => installed.includes(cert)), 'default trust roots were removed')
assert.equal(new Set(installed).size, installed.length, 'duplicate trust roots')
if (mode === 'invalid') {
  assert.deepEqual(installed, initial)
  for (const url of urls) await rejected(url)
} else {
  const accepted = mode === 'main' ? urls.slice(0, 1) : urls.slice(0, -1)
  for (const url of accepted) {
    assert.equal((await fetch(url)).status, 200)
    assert.equal(await httpsStatus(url), 200)
  }
  for (const url of urls.slice(accepted.length)) await rejected(url)
}
console.log('HOST_CA_OK')
