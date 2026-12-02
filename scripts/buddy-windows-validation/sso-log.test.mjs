/** Qualification of the installed-log verifier; bad evidence must fail without leaking its contents. */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseSsoLog, readSsoLogs, verifySsoAttempts } from './sso-log.mjs'

const time = '2026-12-02T10:00:00.000Z'
const row = (traceId, stage, status, extra = {}) => ({ time, traceId, stage, status, ...extra })
function attempt(traceId, success) {
  const common = [row(traceId, 'start', 'started'), row(traceId, 'gateway_start', 'started'), row(traceId, 'gateway_start', 'succeeded'), row(traceId, 'browser_open', 'started'), row(traceId, 'browser_open', 'succeeded'), row(traceId, 'callback_received', 'started'), row(traceId, 'callback_validated', 'succeeded')]
  return [...common, ...success ? [row(traceId, 'token_exchange', 'server_delegated'), row(traceId, 'userinfo', 'server_delegated'), row(traceId, 'backend_complete', 'started'), row(traceId, 'backend_complete', 'succeeded'), row(traceId, 'account_session', 'succeeded'), row(traceId, 'workspace', 'succeeded')] : [row(traceId, 'attempt', 'cancelled', { errorCode: 'SSO_CANCELLED' })]]
}
const cancelled = attempt('cancelled-0001', false)
const success = attempt('succeeded-0002', true)
const encode = rows => rows.map(value => JSON.stringify(value) + '\n').join('')
const check = events => verifySsoAttempts(events, [], ['cancelled', 'succeeded'])
function direct(rows) {
  return rows.flatMap(value => {
    if (value.stage === 'gateway_start' && value.status === 'started') return [row(value.traceId, 'entry', 'started'), row(value.traceId, 'entry', 'succeeded'), value]
    if (value.status === 'server_delegated') return [row(value.traceId, value.stage, 'started'), row(value.traceId, value.stage, 'response_received', { httpStatus: 200 }), row(value.traceId, value.stage, 'succeeded')]
    return [value]
  })
}

test('accepts fresh cancellation and successful retry with bounded, safe evidence only', () => {
  const rows = parseSsoLog(encode([...cancelled, ...success]))
  const summary = check(rows)
  assert.equal(summary.traceCount, 2)
  assert.equal(summary.distinctRetryTrace, true)
  assert.equal(summary.companyHttpMode, 'server_delegated')
  assert.equal(JSON.stringify(summary).includes('succeeded-0002'), false)
  const fastCallback = [...success]
  fastCallback.splice(4, 1)
  fastCallback.push(success[4])
  assert.equal(check([...cancelled, ...fastCallback]).traceCount, 2)
})

test('rejects old successes, merged attempts, missing or out-of-order stages and false client success', () => {
  assert.throws(() => verifySsoAttempts([...cancelled, ...success], ['succeeded-0002'], ['cancelled', 'succeeded']), /fresh attempts/)
  assert.throws(() => check([...cancelled, ...success.map(value => ({ ...value, traceId: 'cancelled-0001' }))]), /reused a trace/)
  assert.throws(() => check([...cancelled, ...success.filter(value => value.stage !== 'account_session')]), /required stage/)
  const misplaced = [...success]
  const [workspace] = misplaced.splice(misplaced.length - 1, 1)
  misplaced.unshift(workspace)
  assert.throws(() => check([...cancelled, ...misplaced]), /required stage/)
  assert.throws(() => check([...cancelled, row('cancelled-0001', 'account_session', 'succeeded'), ...success]), /Cancelled SSO/)
  assert.throws(() => check([...cancelled, ...success.map(value => value.stage === 'token_exchange' ? { ...value, status: 'succeeded' } : value)]), /required stage/)
  assert.throws(() => check([...cancelled, ...success, row('succeeded-0002', 'attempt', 'failed', { errorCode: 'SSO_FAILED' })]), /terminal failure/)
  assert.throws(() => check([...cancelled, ...success, row('orphan-0003', 'userinfo', 'server_delegated')]), /orphan trace/)
})

test('direct mode requires real entry/token/userinfo successes and rejects delegated checkpoint evidence', () => {
  const events = direct([...cancelled, ...success])
  assert.equal(verifySsoAttempts(events, [], ['cancelled', 'succeeded'], 'desktop_direct_demo').companyHttpMode, 'desktop_direct_demo')
  const duplicateStarts = events.flatMap(value => value.stage === 'start' ? [value, { ...value }] : [value])
  assert.equal(verifySsoAttempts(duplicateStarts, [], ['cancelled', 'succeeded'], 'desktop_direct_demo').traceCount, 2)
  assert.throws(() => verifySsoAttempts([...events, row('succeeded-0002', 'start', 'started')], [], ['cancelled', 'succeeded'], 'desktop_direct_demo'), /reused a trace/)
  assert.throws(() => verifySsoAttempts([...cancelled, ...success], [], ['cancelled', 'succeeded'], 'desktop_direct_demo'), /required stage/)
  assert.throws(() => verifySsoAttempts(events, [], ['cancelled', 'succeeded'], 'server_delegated'), /required stage/)
  assert.throws(() => verifySsoAttempts(events.filter(value => !(value.stage === 'userinfo' && value.status === 'succeeded')), [], ['cancelled', 'succeeded'], 'desktop_direct_demo'), /required stage/)
  assert.throws(() => verifySsoAttempts([...events, row('succeeded-0002', 'userinfo', 'server_delegated')], [], ['cancelled', 'succeeded'], 'desktop_direct_demo'), /delegated/)
})

test('rejects sensitive fields and arbitrary values without copying them into errors', () => {
  const marker = 'PRIVATE_FIXTURE_VALUE'
  const invalid = [
    { ...success[0], access_token: marker }, { ...success[0], state: marker }, { ...success[0], loginname: marker },
    { ...success[0], errorCode: marker }, { ...success[0], causeCode: marker }, { ...success[0], stage: marker },
    { ...success[0], status: marker }, { ...success[0], traceId: 'https://private.example/?code=' + marker },
    { ...success[0], time: marker }, { ...success[0], durationMs: marker }, { ...success[0], httpStatus: marker },
  ]
  for (const value of invalid) assert.throws(() => parseSsoLog(encode([value])), error => !error.message.includes(marker))
  assert.throws(() => parseSsoLog(encode([{ ...success[0], traceId: marker }]), [marker]), error => /private fixture value/.test(error.message) && !error.message.includes(marker))
  for (const content of ['{broken:PRIVATE_FIXTURE_VALUE}\n', JSON.stringify(success[0])]) assert.throws(() => parseSsoLog(content), error => !error.message.includes(marker))
  const duplicateKey = JSON.stringify(success[0]).replace('"stage":', '"stage":"PRIVATE_FIXTURE_VALUE","stage":') + '\n'
  assert.throws(() => parseSsoLog(duplicateKey), error => /canonical JSON/.test(error.message) && !error.message.includes(marker))
})

test('reads actual fixed files across a rotation, excludes baseline and rejects absent or oversized logs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-sso-log-'))
  const directory = join(root, '山桥AI平台', 'logs')
  try {
    assert.deepEqual((await readSsoLogs(directory, { allowMissing: true })).events, [])
    await assert.rejects(readSsoLogs(directory), /Cannot read/)
    await mkdir(directory, { recursive: true })
    const old = attempt('previous-0000', true)
    await writeFile(join(directory, 'sso.log.1'), encode([...old, ...cancelled]))
    await writeFile(join(directory, 'sso.log'), encode(success))
    const snapshot = await readSsoLogs(directory)
    assert.deepEqual(snapshot.segments, ['sso.log.1', 'sso.log'])
    assert.equal(verifySsoAttempts(snapshot.events, old.map(value => value.traceId), ['cancelled', 'succeeded']).traceCount, 2)
    await writeFile(join(directory, 'sso.log.2'), '')
    await assert.rejects(readSsoLogs(directory), /more than one/)
    await rm(join(directory, 'sso.log.2'))
    await writeFile(join(directory, 'sso.log'), 'x'.repeat(65537))
    await assert.rejects(readSsoLogs(directory), /64 KiB/)
    await rm(join(directory, 'sso.log'))
    await assert.rejects(readSsoLogs(directory), /did not create/)
    await rm(join(directory, 'sso.log.1'))
    await writeFile(join(directory, 'sso.log'), encode([...cancelled, ...success]))
    assert.equal(check((await readSsoLogs(directory)).events).traceCount, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})
