/** Connectivity witness run by the installed Electron binary in Node mode. */
import assert from 'node:assert/strict'
const [address, expected] = process.argv.slice(2)
assert.ok(expected === 'reachable' || expected === 'blocked')
const url = new URL(address)
assert.ok(url.protocol === 'http:' || url.protocol === 'https:')
let response, failure
try {
  response = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' })
  await response.body?.cancel()
} catch (error) { failure = error.cause?.code ?? error.name }
const reachable = response !== undefined
console.log(JSON.stringify({ executable: process.execPath, url: url.origin, expected, reachable, status: response?.status, failure }))
assert.equal(reachable, expected === 'reachable', 'Connectivity does not match the offline test precondition')
