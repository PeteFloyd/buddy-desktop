/** Fresh Desktop sessions consume the shipped profile default without a model-picker edit. */
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { boot, composeEntries, initProfile, loadProfileDirectory, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { BuddyAccount } from '@deepseek-ai/dsh-buddy-account'
import * as BuddyLlm from '@deepseek-ai/dsh-llm-buddy-account'
import * as OfficialLlm from '@deepseek-ai/dsh-llm-deepseek-api-key'
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import Sessions from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import { AgentModel, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import { createPluginProfile } from '../src/project-manager.ts'

const MODEL = 'DeepSeek-V4.1-Flash-1017'

async function fixture(name = 'desktop', patch = '') {
  const root = await mkdtemp(join(tmpdir(), 'desktop-default-model-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'profiles', name)
  if (name === 'desktop') createPluginProfile(dir)
  else initProfile(dir, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
  await writeFile(join(dir, 'cordis.yml'), '[]\n')
  if (patch) await writeFile(join(dir, 'cordis.patch.yml'), patch)
  const installAnchor = fileURLToPath(new URL('../../cli/package.json', import.meta.url))
  const profile = loadProfileDirectory('dsh', dir, installAnchor)
  const rows = composeEntries([...profile.layers.map(layer => layer.patches), profile.patches])
  const defaults = rows.filter(row => row.id === 'agent-default-model')
  expect(defaults).toHaveLength(1)
  const context: ProfileContext = { name, dir, home: root, patchPath: join(dir, 'cordis.patch.yml'), installAnchor, cwd: root,
    startedBundles: profile.layers.map(layer => layer.packageName), overlayPaths: [], telemetryDisabledEnv: undefined }
  const bodies: Array<{ model: string }> = [], auth: string[] = []
  const server = createServer((req, res) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk))
    if (req.url === '/api/auth/login') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 'fixture-session', user: { id: 'u1', username: 'employee', displayName: '员工' } })); return }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: MODEL }] })); return }
    if (req.url === '/v1/chat/completions') {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as { model: string }); auth.push(req.headers.authorization ?? '')
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"choices":[{"delta":{"content":"已连接山桥模型"},"finish_reason":null}]}\n\ndata: [DONE]\n\n'); return
    }
    res.writeHead(404).end()
  })().catch(() => { res.writeHead(500).end() }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }) })
  const address = server.address(); if (address === null || typeof address === 'string') throw new Error('missing gateway listener')
  const start = () => boot('desktop-default-model', join(dir, 'cordis.yml'), [{ insert: defaults.map(row => ({ ...row, name: 'cordis:default-model' })) }], async (ctx) => {
    ctx.provide('profileContext', context)
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([]))
    ctx.loader.builtins['default-model'] = DefaultModel
    await ctx.plugin(LocalCredentialProvider, { path: join(root, 'credentials.yaml'), watch: false })
    await ctx.plugin(BuddyAccount, { authOrigin: `http://127.0.0.1:${address.port}` })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(DeepSeekAuth)
    await ctx.plugin(OfficialLlm, { models: [{ id: 'deepseek-flash' }] })
    await ctx.plugin(BuddyLlm, {})
    await ctx.plugin(Sessions)
    await ctx.plugin(Projections)
  })
  let ctx = await start()
  onTestFinished(() => ctx.fiber.dispose())
  let projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const create = () => {
    const session = ctx.sessions.create()
    const defaults = ctx.agentDefaultModel
    return { session, model: new AgentModel(() => projection.stateOf(session), session, {
      get provider() { return defaults.currentSelection().provider }, get model() { return defaults.currentSelection().model },
    }) }
  }
  return { get ctx() { return ctx }, create, bodies, auth, dir,
    restart: async () => {
      await ctx.fiber.dispose(); ctx = await start()
      projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    },
    patch: () => readFile(join(dir, 'cordis.patch.yml'), 'utf8') }
}

it('routes the first new Desktop session through the signed-in Buddy gateway without an official API key', async () => {
  const f = await fixture()
  await f.ctx.buddyAccount.signIn('employee', 'synthetic-password')
  const fresh = f.create(), selected = fresh.model.current()
  if (selected === undefined) throw new Error('No initial model')
  const chunks = []
  for await (const chunk of f.ctx.llm.stream({ ...selected, messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] })) chunks.push(chunk)
  expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: '已连接山桥模型' }))
  expect(selected).toEqual({ provider: 'buddy-account', model: MODEL })
  expect(f.bodies).toEqual([expect.objectContaining({ model: MODEL })])
  expect(f.auth).toEqual(['Bearer fixture-session'])
  await f.restart()
  expect((await f.ctx.buddyAccount.getState()).status).toBe('signed_in')
  const afterRestart = f.create().model.current()
  expect(afterRestart).toEqual({ provider: 'buddy-account', model: MODEL })
  if (afterRestart === undefined) throw new Error('No model after restart')
  for await (const _chunk of f.ctx.llm.stream({ ...afterRestart, messages: [{ role: 'user', content: [{ type: 'text', text: '重启后你好' }] }] })) { /* Consume the real gateway response. */ }
  expect(f.bodies.map(body => body.model)).toEqual([MODEL, MODEL])
  expect(f.auth).toEqual(['Bearer fixture-session', 'Bearer fixture-session'])
})


it('keeps other profile defaults and a saved Desktop selection without rewriting the profile', async () => {
  const web = await fixture('web')
  expect(web.create().model.current()).toEqual({ provider: 'deepseek-official', model: 'deepseek-flash' })
  const patch = '- id: agent-default-model\n  config:\n    provider: configured-provider\n    model: employee-choice\n'
  const desktop = await fixture('desktop', patch)
  expect(desktop.create().model.current()).toEqual({ provider: 'configured-provider', model: 'employee-choice' })
  expect(await desktop.patch()).toBe(patch)
})

it('retains recorded Session choices while fresh and blank sessions follow the corrected deployment default', async () => {
  const f = await fixture(), chosen = f.create(), used = f.create(), blank = f.create()
  chosen.model.select({ provider: 'configured-provider', model: 'chosen-model' })
  used.session.append('request/header', { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } }, reason: 'initial' })
  expect(chosen.model.current()).toEqual({ provider: 'configured-provider', model: 'chosen-model' })
  expect(used.model.current()).toEqual({ provider: 'deepseek-official', model: 'deepseek-flash' })
  expect(blank.model.current()).toEqual({ provider: 'buddy-account', model: MODEL })
  expect(f.create().model.current()).toEqual({ provider: 'buddy-account', model: MODEL })
})

it('does not change the default while the account catalog is unavailable or still signed out', async () => {
  const f = await fixture()
  expect(await f.ctx.llm.listModels('buddy-account')).toEqual([])
  expect(f.create().model.current()).toEqual({ provider: 'buddy-account', model: MODEL })
})
