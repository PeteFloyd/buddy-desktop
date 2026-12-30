import { expect, it } from 'vitest'
import { VIEWER_ENDPOINT_CLASSES } from '../src/endpoint-classification.ts'

it('keeps employee accounts and policy sources private to the owner', () => {
  const methods = Object.entries(VIEWER_ENDPOINT_CLASSES).filter(([endpoint]) => endpoint.startsWith('buddyAccount/'))
  expect(methods.length).toBeGreaterThanOrEqual(11)
  for (const [, access] of methods) expect(access).toBe('owner-only')
  expect(VIEWER_ENDPOINT_CLASSES['policySource/read']).toBe('owner-only')
})

it('restricts desktop plugin management, receipts, traces and credits to the owner', () => {
  const methods = Object.entries(VIEWER_ENDPOINT_CLASSES).filter(([name]) => name.startsWith('pluginSync/'))
  expect(methods).toHaveLength(11)
  for (const [, access] of methods) expect(access).toBe('owner-only')
})
