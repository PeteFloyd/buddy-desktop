import assert from 'node:assert/strict'
import test from 'node:test'
import { parseDiagnosticLog } from './diagnostic-log.mjs'

test('stage parser accepts only fixed diagnostic stages and bounded reason codes', () => {
  assert.deepEqual(parseDiagnosticLog('nsis.enter\r\nps.validate_old\r\nps.old_result 0\r\nps.acl_old -2147024891\r\nps.retained\r\nnsis.complete\r\n'), [
    { owner: 'nsis', stage: 'enter' }, { owner: 'ps', stage: 'validate_old' }, { owner: 'ps', stage: 'old_result', code: 0 },
    { owner: 'ps', stage: 'acl_old', code: -2147024891 }, { owner: 'ps', stage: 'retained' }, { owner: 'nsis', stage: 'complete' },
  ])
  for (const contents of ['ps.error PRIVATE_VALUE', 'nsis.enter 123', 'ps.old_result 3', 'ps.retained 1', 'ps.profile 2147483648', 'ps.unknown', 'https://private/?token=PRIVATE_VALUE', 'x'.repeat(16385)]) {
    assert.throws(() => parseDiagnosticLog(contents), error => !error.message.includes('PRIVATE_VALUE'))
  }
})
