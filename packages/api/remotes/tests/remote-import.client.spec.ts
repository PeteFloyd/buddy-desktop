/**
 * The assembled client imports the policy remote as a runtime value. Its
 * resolution must select the generated JavaScript, never the declaration.
 */
import policySourceRemote from '@deepseek-ai/dsh-knowledge-policy/remote'
import { expect, it } from 'vitest'

it('resolves the policy remote to the generated runtime module', () => {
  expect(policySourceRemote).toBeDefined()
  // A declaration-only resolution carries no runtime payload; the generated
  // module exposes the remote info's own parts.
  const keys = Object.keys(policySourceRemote as object)
  expect(keys.length).toBeGreaterThan(0)
  expect(keys).toContain('spec')
})
