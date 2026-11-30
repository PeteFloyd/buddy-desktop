/** Real subprocess and filesystem coverage for first-use package preparation. */
import { spawn, type SpawnOptions } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PREPARE_TIMEOUT_MS, KnowledgePreparer, classifyFailure, prepared, prepareInvocation } from '../src/prepare.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length > 0) await cleanups.pop()!()
})

const install = `
await mkdir(join(target, 'node_modules/mcp-local-rag/dist'), { recursive: true });
await writeFile(join(target, 'node_modules/mcp-local-rag/dist/index.js'), 'export {};');
await writeFile(join(target, 'node_modules/mcp-local-rag/package.json'), JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }));
await writeFile(join(target, 'package.json'), JSON.stringify({ dependencies: { 'mcp-local-rag': '0.23.3' } }));
await writeFile(join(target, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0');
`

async function scratch(body = install) {
  const root = await mkdtemp(join(tmpdir(), 'dsh knowledge 资料-'))
  cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
  const packageRoot = join(root, 'knowledge-local', 'package')
  const entry = join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js')
  const pnpm = join(root, 'pnpm fixture.mjs')
  const calls = join(root, 'calls.jsonl')
  const script = (source: string) => `
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const args = process.argv.slice(2);
const target = args.find(arg => arg.startsWith('--dir=')).slice('--dir='.length);
await appendFile(${JSON.stringify(calls)}, JSON.stringify({ args, cwd: process.cwd(), ignoreScripts: process.env.npm_config_ignore_scripts }) + '\\n');
${source}
`
  await writeFile(pnpm, script(body))
  return {
    root, packageRoot, entry, pnpm, calls, staging: `${packageRoot}.staging`,
    environment: { node: process.execPath, pnpm, registry: 'https://registry.example.test/', packageRoot, entry },
    replace: (source: string) => writeFile(pnpm, script(source)),
  }
}

describe('prepare invocation', () => {
  it('runs bundled pnpm with scripts disabled but native optional dependencies enabled', async () => {
    const paths = await scratch()
    const invocation = prepareInvocation(paths.environment, 'mcp-local-rag@0.23.3', paths.staging)
    expect(invocation.command).toBe(process.execPath)
    expect(invocation.args).toEqual([
      paths.pnpm, 'add', '--ignore-scripts', '--prod', '--reporter', 'ndjson',
      `--dir=${paths.staging}`, '--registry=https://registry.example.test/', 'mcp-local-rag@0.23.3',
    ])
    expect(invocation.env.npm_config_ignore_scripts).toBe('true')
  })
})

describe('first-use preparation', () => {
  it('passes real argv, cwd and environment, then promotes the complete staged tree', async () => {
    const paths = await scratch()
    const preparer = new KnowledgePreparer(paths.environment)
    expect(preparer.state()).toEqual({ status: 'idle' })
    expect(await preparer.prepare()).toEqual({ status: 'ready' })
    expect(await prepared(paths.entry)).toBe(true)
    expect(await readFile(paths.entry, 'utf8')).toBe('export {};')
    expect(JSON.parse(await readFile(join(paths.packageRoot, 'package.json'), 'utf8'))).toEqual({ dependencies: { 'mcp-local-rag': '0.23.3' } })
    expect(await readFile(join(paths.packageRoot, 'pnpm-lock.yaml'), 'utf8')).toBe('lockfileVersion: 9.0')
    expect(JSON.parse(await readFile(paths.calls, 'utf8'))).toEqual({
      args: ['add', '--ignore-scripts', '--prod', '--reporter', 'ndjson', `--dir=${paths.staging}`, '--registry=https://registry.example.test/', 'mcp-local-rag@0.23.3'],
      cwd: paths.staging, ignoreScripts: 'true',
    })
    await expect(stat(paths.staging)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    ['missing entry', 'await mkdir(join(target, \'node_modules/half\'), { recursive: true });'],
    ['directory entry', `${install}\nawait rm(join(target, 'node_modules/mcp-local-rag/dist/index.js'));\nawait mkdir(join(target, 'node_modules/mcp-local-rag/dist/index.js'));`],
    ['empty entry', `${install}\nawait writeFile(join(target, 'node_modules/mcp-local-rag/dist/index.js'), '');`],
    ['invalid metadata', `${install}\nawait writeFile(join(target, 'node_modules/mcp-local-rag/package.json'), '{');`],
    ['wrong version', `${install}\nawait writeFile(join(target, 'node_modules/mcp-local-rag/package.json'), JSON.stringify({ name: 'mcp-local-rag', version: '0.0.0' }));`],
  ])('rejects %s before promotion, then allows repair', async (_name, body) => {
    const paths = await scratch(body)
    const preparer = new KnowledgePreparer(paths.environment)
    expect(await preparer.prepare()).toMatchObject({ status: 'failed', reason: 'verification' })
    expect(await prepared(paths.entry)).toBe(false)
    await expect(stat(paths.packageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(paths.staging)).rejects.toMatchObject({ code: 'ENOENT' })
    await paths.replace(install)
    expect(await preparer.prepare()).toEqual({ status: 'ready' })
  })

  it('classifies a network failure, removes partial files, and supports explicit retry', async () => {
    const paths = await scratch(`${install}\nconsole.error(JSON.stringify({ err: { code: 'ETIMEDOUT', message: 'registry unreachable' } })); process.exitCode = 1;`)
    const preparer = new KnowledgePreparer(paths.environment)
    expect(await preparer.prepare()).toMatchObject({ status: 'failed', reason: 'network', message: expect.stringContaining('ETIMEDOUT') })
    await expect(stat(paths.staging)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(paths.packageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await paths.replace(install)
    expect(await preparer.prepare()).toEqual({ status: 'ready' })
    expect((await readFile(paths.calls, 'utf8')).trim().split('\n')).toHaveLength(2)
  })

  it('discards stale staging and replaces an invalid existing installation', async () => {
    const paths = await scratch()
    await mkdir(join(paths.staging, 'node_modules', 'half'), { recursive: true })
    await mkdir(join(paths.packageRoot, 'node_modules', 'half'), { recursive: true })
    await writeFile(join(paths.packageRoot, 'node_modules', 'half', 'broken'), 'partial')
    expect(await new KnowledgePreparer(paths.environment).prepare()).toEqual({ status: 'ready' })
    expect(await prepared(paths.entry)).toBe(true)
    await expect(stat(join(paths.packageRoot, 'node_modules', 'half'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(paths.staging)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reuses a prepared installation after restart without Node, pnpm or network', async () => {
    const paths = await scratch()
    expect(await new KnowledgePreparer(paths.environment).prepare()).toEqual({ status: 'ready' })
    await rm(paths.pnpm)
    const offline = new KnowledgePreparer({ ...paths.environment, node: join(paths.root, 'missing-node') })
    expect(await offline.prepare()).toEqual({ status: 'ready' })
    expect((await readFile(paths.calls, 'utf8')).trim().split('\n')).toHaveLength(1)
  })

  it('joins concurrent callers into one installation', async () => {
    const paths = await scratch()
    const preparer = new KnowledgePreparer(paths.environment)
    const first = preparer.prepare()
    const second = preparer.prepare()
    expect(second).toBe(first)
    expect(await first).toEqual({ status: 'ready' })
    expect((await readFile(paths.calls, 'utf8')).trim().split('\n')).toHaveLength(1)
  })

  it('reports a missing executable as spawn failure and permits retry', async () => {
    const paths = await scratch()
    const preparer = new KnowledgePreparer({ ...paths.environment, node: join(paths.root, 'missing-node') })
    expect(await preparer.prepare()).toMatchObject({ status: 'failed', reason: 'spawn' })
    await expect(stat(paths.staging)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await new KnowledgePreparer(paths.environment).prepare()).toEqual({ status: 'ready' })
  })

  it('waits for a timed-out child to close before cleanup and retry', async () => {
    const paths = await scratch(`${install}\nprocess.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('waiting');`)
    const ready = Promise.withResolvers<undefined>()
    let childClosed = false
    const trackedSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
      const child = spawn(command, args, options)
      child.once('close', () => { childClosed = true })
      const closed = once(child, 'close')
      const owned = child
      cleanups.push(async () => { owned.kill('SIGKILL'); await closed })
      child.stdout?.on('data', () => { ready.resolve(undefined) })
      return child
    }) as typeof spawn
    const preparer = new KnowledgePreparer(paths.environment, trackedSpawn)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const pending = preparer.prepare()
    await ready.promise
    expect(preparer.state()).toEqual({ status: 'preparing' })
    await vi.advanceTimersByTimeAsync(PREPARE_TIMEOUT_MS)
    expect(await pending).toMatchObject({ status: 'failed', reason: 'timeout' })
    expect(childClosed).toBe(true)
    await expect(stat(paths.staging)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(paths.packageRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    vi.useRealTimers()
    await paths.replace(install)
    expect(await preparer.prepare()).toEqual({ status: 'ready' })
  })
})

describe('failure classification', () => {
  it('distinguishes spawn, interruption, disk, network, and verification failures', () => {
    expect(classifyFailure({ kind: 'spawn', message: 'ENOENT' }, '')).toMatchObject({ reason: 'spawn' })
    expect(classifyFailure({ kind: 'exit', code: null, signal: 'SIGTERM' }, '')).toMatchObject({ reason: 'interrupted' })
    expect(classifyFailure({ kind: 'exit', code: 1, signal: null }, '{"err":{"code":"ENOSPC"}}')).toMatchObject({ reason: 'disk' })
    expect(classifyFailure({ kind: 'exit', code: 1, signal: null }, '{"code":"ETIMEDOUT"}')).toMatchObject({ reason: 'network' })
    expect(classifyFailure({ kind: 'exit', code: 1, signal: null }, '{"code":"ERR_PNPM_NO_MATCHING_VERSION","message":"not found in registry"}')).toMatchObject({ reason: 'verification' })
    expect(classifyFailure({ kind: 'exit', code: 2, signal: null }, 'weird')).toMatchObject({ reason: 'verification', message: 'weird' })
  })
})
