// Real desktop-profile mount from build output: compose the shipped bundle
// patches for profile name `desktop`, then activate the two knowledge rows on a
// real Cordis Context with the services they declare. Proves the personal
// documents plugin and the policy Remote load from `lib/`, not from sources.
import { Context } from '@deepseek-ai/cordis'
import { readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const dir = await mkdtemp(join(tmpdir(), 'dsh-profile-'))
await writeFile(join(dir, 'package.json'), JSON.stringify({
  name: 'dsh-profile-desktop',
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
}))
await mkdir(join(dir, 'node_modules', '@deepseek-ai'), { recursive: true })
const require = createRequire(new URL('./package.json', import.meta.url))
await symlink(dirname(require.resolve('@deepseek-ai/dsh-web-app/package.json')),
  join(dir, 'node_modules', '@deepseek-ai', 'dsh-web-app'), 'dir')
await symlink(join(process.cwd(), 'packages/bundle/base'),
  join(dir, 'node_modules', '@deepseek-ai', 'dsh-base'), 'dir')

const installAnchor = new URL('./package.json', import.meta.url).pathname
const context = {
  name: 'desktop', dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor,
  cwd: process.cwd(), home: dir, startedBundles: [], overlayPaths: [], telemetryDisabledEnv: '1',
}
const { loadProfileDirectory } = await import('@deepseek-ai/dsh-app-boot')
const loaded = loadProfileDirectory('desktop', dir, installAnchor, { userLayer: false })
const patches = readProfilePatches('desktop', context, {
  name: 'desktop', dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor, layers: loaded.layers,
})
const rows = patches.flatMap(p => (p?.id !== undefined ? [p] : (p?.insert ?? p?.override ?? [])))
const row = id => rows.find(r => r.id === id)
if (row('knowledge-policy') === undefined || row('knowledge-local') === undefined) {
  throw new Error('desktop profile does not compose both knowledge rows')
}
// The desktop-only gate must be satisfied by this profile name.
const gate = row('knowledge-local').disabled
if (gate?.__jsExpr?.includes("'desktop'") !== true) throw new Error('knowledge-local is not gated to the desktop profile')

// Mount on a real Context with the services both plugins declare.
const ctx = new Context()
ctx.provide('profileContext', context)
const knowledgePolicy = await import('@deepseek-ai/dsh-knowledge-policy')
const knowledgeLocal = await import('@deepseek-ai/dsh-knowledge-local')
console.log('POLICY_META', knowledgePolicy.name, JSON.stringify(knowledgePolicy.inject))
console.log('LOCAL_META', knowledgeLocal.name, JSON.stringify(knowledgeLocal.inject))
// Mount a real profile: the shared services both rows inject, then the rows.
const { mountAgentLoopTestDependencies } = await import('@deepseek-ai/dsh-agent-loop-testkit')
await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
const { Service } = await import('@deepseek-ai/cordis')
class FakeAccount extends Service {
  constructor(inner) { super(inner, 'buddyAccount') }
  getState() { return Promise.resolve({ status: 'signed_out', reason: 'initial' }) }
  async *watch(signal) { while (!signal.aborted) await new Promise(() => {}) }
}
await ctx.plugin(FakeAccount, {})
await ctx.plugin(knowledgePolicy, knowledgePolicy.Config?.({}) ?? {})
const policySearch = ctx.tools.get('search_policy')
const policyRead = ctx.tools.get('read_policy_source')
console.log('POLICY_TOOLS_REGISTERED', policySearch !== undefined, policyRead !== undefined)
console.log('POLICY_REMOTE_REGISTERED', ctx.get('policySource') !== undefined)

const node = process.execPath
await ctx.plugin(knowledgeLocal, knowledgeLocal.Config({ documentsRoot: '', nodeExecutable: node }))
const firstUse = ctx.tools.get('prepare_personal_documents')
console.log('FIRST_USE_REGISTERED', firstUse !== undefined)
console.log('GUIDANCE_SECTION', ctx.get('systemPrompt') !== undefined)
await ctx.fiber.dispose()
console.log('DISPOSED_CLEAN')
