/** Read the installed app's fixed log; never export raw rows or filesystem errors as evidence. */
import assert from 'node:assert/strict'
import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_BYTES = 64 * 1024
const FIELDS = new Set(['time', 'traceId', 'stage', 'status', 'errorCode', 'causeCode', 'httpStatus', 'durationMs'])
const STAGES = new Set(['start', 'entry', 'gateway_start', 'backend_complete', 'browser_open', 'callback_received', 'callback_validated', 'token_exchange', 'userinfo', 'account_session', 'workspace', 'attempt'])
const STATUSES = new Set(['started', 'response_received', 'succeeded', 'failed', 'cancelled', 'expired', 'server_delegated', 'not_attempted'])
const ERRORS = new Set(['not_configured', 'entry_rejected', 'callback_invalid', 'authorization_denied', 'attempt_used', 'cancelled', 'expired', 'timeout', 'unavailable', 'http_error', 'response_invalid', 'SSO_FAILED', 'SSO_UNAVAILABLE', 'SSO_CALLBACK_UNAVAILABLE', 'SSO_CANCELLED', 'SSO_ATTEMPT_EXPIRED', 'SSO_IDENTITY_UNBOUND', 'SSO_ACCOUNT_DISABLED'])
const CAUSES = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN', 'EADDRINUSE', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID'])

export function parseSsoLog(content, forbiddenValues = []) {
  assert.ok(Buffer.byteLength(content) <= MAX_BYTES, 'SSO log segment exceeds 64 KiB')
  assert.ok(content === '' || content.endsWith('\n'), 'SSO log has an incomplete record')
  assert.ok(!forbiddenValues.some(value => value && content.includes(value)), 'SSO log contains a private fixture value')
  return content.split('\n').filter(line => line !== '').map(line => {
    assert.ok(Buffer.byteLength(line) < 512, 'SSO log record exceeds its size bound')
    let row
    try { row = JSON.parse(line) } catch { throw new Error('SSO log contains invalid JSON') }
    assert.ok(row && typeof row === 'object' && !Array.isArray(row), 'SSO log record is not an object')
    // The product writes JSON.stringify rows. Reject hidden duplicate keys or escaped payloads.
    assert.ok(JSON.stringify(row) === line, 'SSO log record is not canonical JSON')
    assert.ok(Object.keys(row).every(key => FIELDS.has(key)), 'SSO log contains a forbidden field')
    assert.ok(typeof row.time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.time) && Number.isFinite(Date.parse(row.time)), 'SSO log timestamp is invalid')
    assert.ok(typeof row.traceId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(row.traceId), 'SSO log trace identifier is invalid')
    assert.ok(STAGES.has(row.stage) && STATUSES.has(row.status), 'SSO log stage or status is outside the safe vocabulary')
    assert.ok(!Object.hasOwn(row, 'errorCode') || ERRORS.has(row.errorCode), 'SSO log reason is outside the safe vocabulary')
    assert.ok(!Object.hasOwn(row, 'causeCode') || CAUSES.has(row.causeCode), 'SSO log cause is outside the safe vocabulary')
    assert.ok(!Object.hasOwn(row, 'httpStatus') || Number.isInteger(row.httpStatus) && row.httpStatus >= 100 && row.httpStatus <= 599, 'SSO log HTTP status is invalid')
    assert.ok(!Object.hasOwn(row, 'durationMs') || Number.isSafeInteger(row.durationMs) && row.durationMs >= 0, 'SSO log duration is invalid')
    return row
  })
}

export async function readSsoLogs(directory, { allowMissing = false, forbiddenValues = [] } = {}) {
  let names
  try { names = await readdir(directory) } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return { events: [], segments: [], bytes: 0 }
    throw new Error('Cannot read the installed app SSO log directory')
  }
  assert.ok(!names.some(name => /^sso\.log\./.test(name) && name !== 'sso.log.1'), 'SSO log has more than one rotated segment')
  const segments = [], events = []
  let bytes = 0
  for (const name of ['sso.log.1', 'sso.log']) {
    if (!names.includes(name)) continue
    let file, content
    try {
      file = await open(join(directory, name), 'r')
      const buffer = Buffer.alloc(MAX_BYTES + 1)
      let length = 0
      for (;;) {
        const result = await file.read(buffer, length, buffer.length - length, length)
        length += result.bytesRead
        if (result.bytesRead === 0 || length === buffer.length) break
      }
      assert.ok(length <= MAX_BYTES, 'SSO log segment exceeds 64 KiB')
      bytes += length
      content = buffer.subarray(0, length).toString('utf8')
    } catch (error) {
      if (error.code === 'ERR_ASSERTION') throw error
      throw new Error('Cannot read an installed app SSO log segment')
    } finally { await file?.close() }
    events.push(...parseSsoLog(content, forbiddenValues))
    segments.push(name)
  }
  assert.ok(allowMissing || segments.includes('sso.log'), 'The installed app did not create sso.log')
  return { events, segments, bytes }
}

/** Select the expected transport explicitly; old delegated events can never prove client direct. */
export function verifySsoAttempts(events, previousTraceIds, outcomes, mode = 'server_delegated') {
  assert.ok(['server_delegated', 'desktop_direct_demo'].includes(mode), 'Unknown expected SSO transport')
  const previous = new Set(previousTraceIds)
  const current = events.filter(row => !previous.has(row.traceId))
  const starts = current.filter(row => row.stage === 'start' && row.status === 'started')
  const ids = [...new Set(starts.map(row => row.traceId))]
  for (const id of ids) {
    const rows = current.filter(row => row.traceId === id)
    const startIndexes = rows.flatMap((row, index) => row.stage === 'start' && row.status === 'started' ? [index] : [])
    const firstRequest = rows.findIndex(row => ['entry', 'gateway_start'].includes(row.stage))
    assert.ok(startIndexes.length <= (mode === 'desktop_direct_demo' ? 2 : 1) && startIndexes.every(index => index < firstRequest), 'SSO retry reused a trace identifier')
  }
  assert.equal(ids.length, outcomes.length, 'SSO log does not contain the expected number of fresh attempts')
  assert.ok(current.every(row => ids.includes(row.traceId)), 'SSO log contains an orphan trace')
  const attempts = ids.map((id, attemptIndex) => {
    const rows = current.filter(row => row.traceId === id)
    const index = (stage, status) => rows.findIndex(row => row.stage === stage && row.status === status)
    const ordered = sequence => {
      let last = -1
      for (const [stage, status] of sequence) {
        const next = index(stage, status)
        assert.ok(next > last, 'SSO log is missing a required stage or recorded it out of order')
        last = next
      }
    }
    const common = [['start', 'started'], ...(mode === 'desktop_direct_demo' ? [['entry', 'started'], ['entry', 'succeeded']] : []), ['gateway_start', 'started'], ['gateway_start', 'succeeded'], ['browser_open', 'started']]
    ordered([...common, ['callback_received', 'started'], ['callback_validated', 'succeeded']])
    // shell.openExternal may resolve after the browser has already reached the callback.
    ordered([['browser_open', 'started'], ['browser_open', 'succeeded']])
    const outcome = outcomes[attemptIndex]
    if (outcome === 'cancelled') {
      ordered([['callback_validated', 'succeeded'], ['attempt', 'cancelled']])
      assert.ok(!rows.some(row => ['token_exchange', 'userinfo', 'backend_complete', 'account_session', 'workspace'].includes(row.stage)), 'Cancelled SSO attempt advanced to identity or account work')
    } else {
      assert.equal(outcome, 'succeeded', 'Unsupported expected SSO outcome')
      const company = mode === 'desktop_direct_demo'
        ? [['token_exchange', 'started'], ['token_exchange', 'succeeded'], ['userinfo', 'started'], ['userinfo', 'succeeded']]
        : [['token_exchange', 'server_delegated'], ['userinfo', 'server_delegated']]
      ordered([...common, ['callback_received', 'started'], ['callback_validated', 'succeeded'], ...company, ['backend_complete', 'started'], ['backend_complete', 'succeeded'], ['account_session', 'succeeded'], ['workspace', 'succeeded']])
      assert.ok(!rows.some(row => ['failed', 'cancelled', 'expired'].includes(row.status)), 'Successful SSO trace also contains a terminal failure')
      if (mode === 'desktop_direct_demo') assert.ok(!rows.some(row => row.status === 'server_delegated' || row.status === 'not_attempted'), 'Client-direct trace contains delegated or unattempted work')
      else assert.ok(!rows.some(row => ['token_exchange', 'userinfo'].includes(row.stage) && row.status !== 'server_delegated'), 'Gateway SSO stages were incorrectly reported as client direct')
    }
    return { attempt: attemptIndex + 1, outcome, stages: rows.map(({ stage, status, errorCode, causeCode, httpStatus }) => ({ stage, status, ...(errorCode === undefined ? {} : { errorCode }), ...(causeCode === undefined ? {} : { causeCode }), ...(httpStatus === undefined ? {} : { httpStatus }) })) }
  })
  return { traceCount: ids.length, distinctRetryTrace: ids.length > 1, companyHttpMode: mode, containsRawLog: false, attempts }
}
