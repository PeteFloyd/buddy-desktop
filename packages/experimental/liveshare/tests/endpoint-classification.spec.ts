/**
 * Runtime cases for the viewer endpoint classification.
 *
 * The Host derives `POLICY_DECIDED_ACTIONS` from this table and checks it against the policy roles at
 * runtime; these cases pin the diagnostics it reports when the derived action set drifts.
 */
import { describe, expect, it } from 'vitest'
import { VIEWER_ENDPOINT_CLASSES, assertSameViewerActions } from '../src/endpoint-classification.ts'

/** The table's keys, used as the expected set in the runtime cases. */
const CLASSIFIED = Object.keys(VIEWER_ENDPOINT_CLASSES)

describe('viewer endpoint classification', () => {
  it('reports the endpoint a classification is missing', () => {
    const incomplete = Object.fromEntries(
      Object.entries(VIEWER_ENDPOINT_CLASSES).filter(([endpoint]) => endpoint !== 'session/prompt'),
    )
    expect(() => { assertSameViewerActions(Object.keys(incomplete), CLASSIFIED, 'VIEWER_ENDPOINT_CLASSES') })
      .toThrow('liveshare: VIEWER_ENDPOINT_CLASSES must name exactly the same actions; '
        + 'missing ["session/prompt"]; unexpected []')
  })

  it('reports the endpoint a classification adds beyond the expected set', () => {
    const extra = { ...VIEWER_ENDPOINT_CLASSES, 'newPlugin/endpoint': 'plugin-offered' }
    expect(() => { assertSameViewerActions(Object.keys(extra), CLASSIFIED, 'VIEWER_ENDPOINT_CLASSES') })
      .toThrow('liveshare: VIEWER_ENDPOINT_CLASSES must name exactly the same actions; '
        + 'missing []; unexpected ["newPlugin/endpoint"]')
  })
})

describe('owner-only namespaces', () => {
  it('classifies every permission preset endpoint, read or write, as owner-only', () => {
    const presets = Object.entries(VIEWER_ENDPOINT_CLASSES)
      .filter(([endpoint]) => endpoint.startsWith('permissionPresets/'))
    // A preset write changes the source Session's sandbox and approval, so a new endpoint classified as
    // reader-* here would hand a reader the reach `/permission` is refused for. The Client face's
    // `satisfies` declaration proves a new endpoint has a row; this case proves the row stays owner-only.
    expect(presets).not.toHaveLength(0)
    for (const [endpoint, classOf] of presets) expect(classOf, endpoint).toBe('owner-only')
  })
})


it('keeps desktop direct sign-in endpoints unavailable to share viewers', () => {
  expect(VIEWER_ENDPOINT_CLASSES['buddyAccount/startDesktopSso']).toBe('owner-only')
  expect(VIEWER_ENDPOINT_CLASSES['buddyAccount/completeDesktopSso']).toBe('owner-only')
})

it('keeps Shanqiao’s personal surfaces owner-only', () => {
  // An employee's own libraries and built-in skill switches are never a share
  // viewer's to read, whatever the viewer holds.
  for (const endpoint of [
    'knowledgeLocal/getSnapshot', 'knowledgeLocal/createLibrary',
    'knowledgeLocal/deleteLibrary', 'knowledgeLocal/deleteDocument',
    'knowledgeLocal/addDocumentByPath', 'knowledgeLocal/addDocumentUpload',
    'skillPlaza/listSkills', 'skillPlaza/setSkillEnabled',
    // The desktop platform surface: one employee's managed plugins and their
    // own credit balance are never a share viewer's to read or refresh.
    'pluginSync/getSnapshot', 'pluginSync/refresh',
  ]) {
    expect(VIEWER_ENDPOINT_CLASSES[endpoint as keyof typeof VIEWER_ENDPOINT_CLASSES]).toBe('owner-only')
  }
})
