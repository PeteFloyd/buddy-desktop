/**
 * The Personal Knowledge Base Host half: fixed account root, multi-library
 * CRUD, real `.xlsx` extraction, and the account isolation the single-writer
 * architecture exists for.
 *
 * The vector server is not installed in the test environment, so its tool is
 * replaced by a recording stub: what these cases prove is this plugin's own
 * bookkeeping, paths, ordering and account fences, not the third-party index.
 */
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import ExcelJS from 'exceljs'
import KnowledgeLocal, {
  FIRST_USE_TOOL, SERVER_NAME, accountKey, accountLayout, docTypeOf, extractWorkbook, safeFileName,
} from '../src/index.ts'
import { accountPaths, knowledgeServerEntry as serverEntryOf } from '../src/index.ts'

/** Both helpers take a partial profile config, which is the point of F1. */
const accountPathsFor = accountPaths
const knowledgeServerEntryFor = serverEntryOf

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function fakeAccount() {
  let state: BuddyAccountState = { status: 'signed_out', reason: 'initial' }
  const listeners = new Set<() => void>()
  class Account extends Service {
    constructor(ctx: Context) { super(ctx, 'buddyAccount') }
    getState(): Promise<BuddyAccountState> { return Promise.resolve(state) }
    async *watch(signal: AbortSignal): AsyncIterable<BuddyAccountState> {
      let wake = (): void => {}
      const listener = (): void => { wake() }
      listeners.add(listener)
      signal.addEventListener('abort', () => { wake() }, { once: true })
      try {
        let announced: BuddyAccountState | undefined
        while (!signal.aborted) {
          if (announced !== state) {
            announced = state
            yield state
            continue
          }
          const next = Promise.withResolvers<undefined>()
          wake = () => { next.resolve(undefined) }
          await next.promise
        }
      } finally {
        listeners.delete(listener)
      }
    }
  }
  return {
    Account,
    signIn(id: string): void {
      state = { status: 'signed_in', user: { id, username: id, displayName: id } }
      for (const listener of listeners) listener()
    },
    signOut(): void {
      state = { status: 'signed_out', reason: 'manual_logout' }
      for (const listener of listeners) listener()
    },
  }
}

interface Bench {
  readonly ctx: Context
  readonly account: ReturnType<typeof fakeAccount>
  readonly service: KnowledgeLocal
  /** Every tool call the plugin made, in order. */
  readonly calls: Array<{ name: string; args: Record<string, unknown> }>
  readonly home: string
  settle(check: () => Promise<boolean>): Promise<void>
}

async function bench(options: {
  realServer?: boolean
  holdMount?: boolean
  installServer?: boolean
  refuseDelete?: boolean
  packageRoot?: string
} = {}): Promise<Bench> {
  const home = await mkdtemp(join(tmpdir(), 'knowledge-local-'))
  cleanups.push(async () => { await rm(home, { recursive: true, force: true }) })
  process.env.DSH_HOME = join(home, 'home')
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  const account = fakeAccount()
  await ctx.plugin(account.Account)
  const calls: Bench['calls'] = []
  await mkdir(join(home, 'calls'), { recursive: true })
  // Stand in for the pinned server's tools unless the case drives a real
  // process: the plugin's own dispatch is what this file mostly proves, and a
  // real 1.14 GB install is not a unit-test input.
  if (options.realServer === true) {
    if (options.installServer !== false) await installBarrierServer(home)
  } else for (const name of ['ingest_file', 'delete_file']) {
    ctx.tools.register(defineTool({
      name: `mcp__${SERVER_NAME}__${name}`,
      description: `stub ${name}`,
      parameters: {},
      output: { schema: { type: 'object', properties: { filePath: { type: 'string' } }, additionalProperties: false }, render: () => [] },
      execute: async (args: unknown) => {
        calls.push({ name, args: args as Record<string, unknown> })
        // The pinned server rejects a delete while another write owns its lock.
        if (name === 'delete_file' && options.refuseDelete === true) {
          throw new Error('Another write operation is already running')
        }
        return { filePath: String((args as { filePath?: string }).filePath ?? '') }
      },
    }))
  }
  await ctx.plugin(KnowledgeLocal, {
    documentsRoot: '', packageRoot: options.packageRoot ?? join(home, 'package'),
    databaseRoot: '', modelCache: join(home, 'models'),
    nodeExecutable: process.execPath,
    extraEnv: {
      CALLS_DIR: join(home, 'calls'),
      ...(options.holdMount === true ? { BARRIER_DIR: join(home, 'barrier') } : {}),
      ...(options.refuseDelete === true ? { REFUSE_DELETE: '1' } : {}),
    },
  })
  const service = ctx.get('knowledgeLocal') as KnowledgeLocal
  return {
    ctx, account, service, calls, home,
    async settle(check) {
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5))
        if (await check()) return
      }
      throw new Error('condition did not settle')
    },
  }
}

/** One real workbook, written with the same library production reads. */
async function workbook(path: string): Promise<void> {
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('参数表')
  sheet.addRow(['牌号', '电流', '电压'])
  sheet.addRow(['Q345', 180, 24])
  sheet.addRow(['', '', ''])
  sheet.addRow(['Q235', 160, 22])
  await book.xlsx.writeFile(path)
}

/** Everything the fixture servers recorded, across every account root. */
async function callLog(home: string): Promise<string> {
  const dir = join(home, 'calls')
  const names = await readdir(dir).catch(() => [] as string[])
  const parts = await Promise.all(names.map(async name => await readFile(join(dir, name), 'utf8').catch(() => '')))
  return parts.join('')
}

/** Lay the barrier fixture down where `prepared()` expects the pinned server. */
async function installBarrierServer(home: string): Promise<void> {
  const entry = join(home, 'package', 'node_modules', 'mcp-local-rag', 'dist')
  await mkdir(entry, { recursive: true })
  await copyFile(
    fileURLToPath(new URL('./fixtures/barrier-server.mjs', import.meta.url)),
    join(entry, 'index.js'),
  )
  await writeFile(join(home, 'package', 'node_modules', 'mcp-local-rag', 'package.json'),
    JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))
  await mkdir(join(home, 'calls'), { recursive: true })
  await mkdir(join(home, 'barrier'), { recursive: true })
}

describe('Personal Knowledge Base Host', () => {
  it('fixes the account root and derives a 32-hex key', () => {
    const key = accountKey('employee-a')
    expect(key).toMatch(/^[0-9a-f]{32}$/u)
    const layout = accountLayout('employee-a')
    expect(layout.librariesRoot.endsWith(join('data', 'knowledge-local', 'libraries', key))).toBe(true)
    expect(layout.indexRoot.endsWith(join('state', 'knowledge-local', 'index', `${key}-libraries`))).toBe(true)
    // No workspace is involved: the same paths serve a blank home session.
    expect(accountLayout('employee-a')).toEqual(layout)
  })

  it('classifies types and refuses escaping file names', () => {
    expect(docTypeOf('a.PDF')).toBe('PDF')
    expect(docTypeOf('b.docx')).toBe('DOCX')
    expect(docTypeOf('c.xlsx')).toBe('XLSX')
    expect(docTypeOf('d.md')).toBe('MD')
    expect(docTypeOf('e.txt')).toBe('TXT')
    expect(docTypeOf('f.exe')).toBeUndefined()
    expect(safeFileName('../escape.txt')).toBe(false)
    expect(safeFileName('a/b.txt')).toBe(false)
    expect(safeFileName('ok.txt')).toBe(true)
  })

  it('extracts a real workbook to sheet-headed, tab-separated Markdown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xlsx-'))
    cleanups.push(async () => { await rm(dir, { recursive: true, force: true }) })
    const path = join(dir, 'params.xlsx')
    await workbook(path)
    const extraction = await extractWorkbook(await readFile(path))
    expect(extraction.markdown.startsWith('# 参数表\n')).toBe(true)
    expect(extraction.markdown).toContain('牌号\t电流\t电压')
    expect(extraction.markdown).toContain('Q345\t180\t24')
    // The blank row contributes nothing.
    expect(extraction.markdown).not.toMatch(/\n\t*\n/u)
    expect(extraction.rowCount).toBe(3)
  })

  it('creates libraries, ingests real files, and cleans up on delete', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)

    const created = await b.service.createLibrary({ name: '技术工艺库', description: '工艺参数' })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error('library was not created')
    const libraryId = created.library.id

    const layout = accountLayout('employee-a')
    const dir = await mkdtemp(join(tmpdir(), 'upload-'))
    cleanups.push(async () => { await rm(dir, { recursive: true, force: true }) })
    const xlsxPath = join(dir, '工艺参数.xlsx')
    await workbook(xlsxPath)
    const added = await b.service.addDocumentUpload({
      libraryId, fileName: '工艺参数.xlsx',
      contentBase64: (await readFile(xlsxPath)).toString('base64'),
    })
    expect(added.ok).toBe(true)
    if (!added.ok) throw new Error('document was not added')
    expect(added.document.type).toBe('XLSX')
    expect(added.document.extractedPath).toBeDefined()

    // The derived Markdown sits under the library, so the server's scope works.
    const derived = await readFile(added.document.extractedPath!, 'utf8')
    expect(derived).toContain('Q345\t180\t24')
    expect(added.document.extractedPath!.startsWith(layout.librariesRoot)).toBe(true)
    // No runtime is installed here, so the document is stored and honestly
    // marked pending rather than claiming an index that does not exist.
    expect(added.document.indexStatus).toBe('pending_runtime')
    expect(added.document.indexError).toBeDefined()

    const snapshot = await b.service.getSnapshot()
    expect(snapshot.libraries).toHaveLength(1)
    expect(snapshot.libraries[0]?.documentCount).toBe(1)
    expect(snapshot.documents[0]?.name).toBe('工艺参数')

    const removed = await b.service.deleteDocument(added.document.id)
    expect(removed).toEqual({ ok: true })
    await expect(readFile(added.document.filePath)).rejects.toThrow()
    await expect(readFile(added.document.extractedPath!)).rejects.toThrow()
    expect((await b.service.getSnapshot()).documents).toHaveLength(0)
  })

  it('serializes same-account writes and refuses another account’s work', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const first = await b.service.createLibrary({ name: 'A库' })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('missing library')

    // Two concurrent writes: the second observes the first, and both land in order.
    const [one, two] = await Promise.all([
      b.service.createLibrary({ name: 'B库' }),
      b.service.createLibrary({ name: 'C库' }),
    ])
    expect(one.ok && two.ok).toBe(true)
    expect((await b.service.getSnapshot()).libraries.map(library => library.name)).toEqual(['A库', 'B库', 'C库'])

    // A different account starts empty and cannot see A's libraries.
    b.account.signIn('employee-b')
    await b.settle(async () => {
      const snapshot = await b.service.getSnapshot()
      return snapshot.signedIn && snapshot.libraries.length === 0
    })
    expect((await b.service.getSnapshot()).documents).toHaveLength(0)
  })

  it('reports NOT_SIGNED_IN and rejects unsupported uploads without touching disk', async () => {
    const b = await bench()
    expect((await b.service.getSnapshot()).signedIn).toBe(false)
    expect(await b.service.createLibrary({ name: 'x' })).toMatchObject({ ok: false, code: 'NOT_SIGNED_IN' })

    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    expect(await b.service.addDocumentUpload({
      libraryId: 'missing', fileName: 'a.exe', contentBase64: '',
    })).toMatchObject({ ok: false, code: 'UNSUPPORTED_TYPE' })
    expect(await b.service.deleteDocument('missing')).toMatchObject({ ok: false, code: 'DOCUMENT_NOT_FOUND' })
  })

  it('never dispatches account A’s work to account B’s server across a held mount', async () => {
    const b = await bench({ realServer: true, holdMount: true })
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const created = await b.service.createLibrary({ name: 'A库' })
    if (!created.ok) throw new Error('missing library')

    const dir = await mkdtemp(join(tmpdir(), 'upload-'))
    cleanups.push(async () => { await rm(dir, { recursive: true, force: true }) })
    const file = join(dir, 'note.md')
    await writeFile(file, '# 说明\nA 账号的资料')

    // A's ingest suspends inside the server's first initialize, which the
    // fixture holds until `release` appears.
    const ingesting = b.service.addDocumentUpload({
      libraryId: created.library.id, fileName: 'note.md',
      contentBase64: Buffer.from('# 说明\nA 账号的资料').toString('base64'),
    })
    await b.settle(async () => {
      try {
        await readFile(join(b.home, 'barrier', 'reached'))
        return true
      } catch { return false }
    })

    // The account changes before A's mount finishes.
    b.account.signIn('employee-b')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    await writeFile(join(b.home, 'barrier', 'release'), '')

    const outcome = await ingesting
    expect(outcome).toMatchObject({ ok: false, code: 'STALE_ACCOUNT' })
    // A's file never reached any mounted server, let alone B's.
    expect(await callLog(b.home)).toBe('')
    // A's partial file was cleaned up too.
    await expect(readFile(join(b.home, 'home', 'data', 'knowledge-local', 'libraries',
      accountKey('employee-a'), created.library.id, 'note.md'))).rejects.toThrow()
  })

  it('activates the runtime from the model’s first use and retries pending documents', async () => {
    // First boot: no runtime is installed yet, so the document is stored and
    // honestly marked pending rather than claiming an index.
    const b = await bench({ realServer: true, installServer: false })
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const created = await b.service.createLibrary({ name: '重启库' })
    if (!created.ok) throw new Error('missing library')
    const added = await b.service.addDocumentUpload({
      libraryId: created.library.id, fileName: '说明.md',
      contentBase64: Buffer.from('# 说明\n重启后仍需可检索').toString('base64'),
    })
    if (!added.ok) throw new Error('document was not added')
    expect(added.document.indexStatus).toBe('pending_runtime')

    // The runtime appears afterwards (the install the employee's machine did
    // between launches); the page still reads the same manifest, and no search
    // tool is mounted until the model calls first use.
    await installBarrierServer(b.home)
    expect(b.ctx.tools.get(`mcp__${SERVER_NAME}__query_documents`)).toBeUndefined()
    const activation = await b.ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: 'first-use' as never,
        name: FIRST_USE_TOOL, arguments: '{}',
      }],
      signal: new AbortController().signal,
    })
    const result = activation.results[0]?.result
    expect(result?.isError).not.toBe(true)
    expect(String(result?.value)).toContain('个人知识库已就绪')

    // The runtime is now live and the pending document was re-ingested.
    expect(b.ctx.tools.get(`mcp__${SERVER_NAME}__query_documents`)).toBeDefined()
    // The fixture names its log after the account root it was started for.
    expect(await callLog(b.home)).toContain('ingest_file')
    const snapshot = await b.service.getSnapshot()
    expect(snapshot.documents[0]?.indexStatus).toBe('ready')
  }, 20_000)

  it('publishes the account’s library scopes in the model guidance', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const created = await b.service.createLibrary({ name: '技术工艺库' })
    if (!created.ok) throw new Error('missing library')
    const assembly = await b.ctx.systemPrompt.assemble({})
    const prompt = assembly.sections.map(entry => entry.text).join('\n')
    const layout = accountLayout('employee-a')
    expect(prompt).toContain('技术工艺库')
    expect(prompt).toContain(join(layout.librariesRoot, created.library.id))
  })
})

describe('review fixes (#F1 #F5 #F11 #F12)', () => {
  it('accepts the partial configuration the desktop profile passes', () => {
    // The real profile row supplies only these two fields.
    const partial = { documentsRoot: '', nodeExecutable: '/usr/bin/node' }
    const paths = accountPathsFor(partial, 'employee-a')
    expect(paths.packageRoot).toContain('knowledge-local')
    expect(paths.entry.endsWith(join('node_modules', 'mcp-local-rag', 'dist', 'index.js'))).toBe(true)
    // The server entry derived from it is usable too.
    expect(knowledgeServerEntryFor(partial, paths).command).toBe('/usr/bin/node')
  })

  it('keeps a middle empty spreadsheet cell in its own column', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xlsx-gap-'))
    cleanups.push(async () => { await rm(dir, { recursive: true, force: true }) })
    const path = join(dir, 'gap.xlsx')
    const book = new ExcelJS.Workbook()
    const sheet = book.addWorksheet('参数表')
    sheet.addRow(['牌号', '电流', '电压'])
    sheet.addRow(['Q345', null, 24])
    await book.xlsx.writeFile(path)
    const extraction = await extractWorkbook(await readFile(path))
    expect(extraction.markdown).toContain('Q345\t\t24')
  })

  it('treats a case-only difference as the same file name', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const created = await b.service.createLibrary({ name: '大小写库' })
    if (!created.ok) throw new Error('missing library')
    const first = await b.service.addDocumentUpload({
      libraryId: created.library.id, fileName: 'Report.txt',
      contentBase64: Buffer.from('first').toString('base64'),
    })
    expect(first.ok).toBe(true)
    const second = await b.service.addDocumentUpload({
      libraryId: created.library.id, fileName: 'report.txt',
      contentBase64: Buffer.from('second').toString('base64'),
    })
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error('both uploads must land')
    // Distinct stored names and distinct bytes.
    expect(second.document.fileName).not.toBe(first.document.fileName)
    expect(await readFile(first.document.filePath, 'utf8')).toBe('first')
    expect(await readFile(second.document.filePath, 'utf8')).toBe('second')
  })
})

describe('review fixes (#F4 #F6 #F7 #F8 #F9 #F11 #F14)', () => {
  it('retries pending documents inside the account write queue', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const first = await b.service.createLibrary({ name: 'A库' })
    if (!first.ok) throw new Error('missing library')
    const added = await b.service.addDocumentUpload({
      libraryId: first.library.id, fileName: 'note.md',
      contentBase64: Buffer.from('# 说明\n待重试').toString('base64'),
    })
    if (!added.ok) throw new Error('document was not added')

    // Queue a create behind the retry: both must land, in either order, with
    // no record lost to a stale manifest snapshot.
    const [retried, created] = await Promise.all([
      b.ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'first-use' as never, name: FIRST_USE_TOOL, arguments: '{}' }],
        signal: new AbortController().signal,
      }),
      b.service.createLibrary({ name: 'B库' }),
    ])
    expect(retried.results[0]?.result?.isError).not.toBe(true)
    expect(created).toMatchObject({ ok: true })
    const names = (await b.service.getSnapshot()).libraries.map(library => library.name).sort()
    expect(names).toEqual(['A库', 'B库'])
  })

  it('switches owners without waiting for the previous server to close', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    await b.service.createLibrary({ name: 'A库' })
    b.account.signIn('employee-b')
    // B never inherits A's rows, and the switch does not wait on A's teardown.
    await b.settle(async () => {
      const snapshot = await b.service.getSnapshot()
      return snapshot.signedIn && snapshot.libraries.length === 0
    })
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).libraries.length === 1)
    expect((await b.service.getSnapshot()).libraries[0]?.name).toBe('A库')
  })

  it('withdraws the library guidance with the account', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    await b.service.createLibrary({ name: 'A机密工艺库' })
    await b.settle(async () => {
      const assembly = await b.ctx.systemPrompt.assemble({})
      return assembly.sections.some(section => section.text.includes('A机密工艺库'))
    })
    b.account.signOut()
    await b.settle(async () => {
      const assembly = await b.ctx.systemPrompt.assemble({})
      return !assembly.sections.some(section => section.text.includes('A机密工艺库'))
    })
  })

  it('keeps the record and file when the index refuses a delete', async () => {
    const b = await bench({ realServer: true, refuseDelete: true })
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const created = await b.service.createLibrary({ name: '拒删库' })
    if (!created.ok) throw new Error('missing library')
    const added = await b.service.addDocumentUpload({
      libraryId: created.library.id, fileName: 'keep.md',
      contentBase64: Buffer.from('# 保留').toString('base64'),
    })
    if (!added.ok) throw new Error('document was not added')
    const removed = await b.service.deleteDocument(added.document.id)
    expect(removed).toMatchObject({ ok: false, code: 'IO_ERROR' })
    // Nothing was destroyed: the record and its original still exist.
    expect((await b.service.getSnapshot()).documents).toHaveLength(1)
    expect((await readFile(added.document.filePath, 'utf8')).length).toBeGreaterThan(0)
  })
})

describe('review fixes (#F7)', () => {
  it('refuses a library receipt when the account changed during guidance', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const publish = (b.service as unknown as { publishGuidance(): Promise<void> })
    const original = publish.publishGuidance.bind(b.service)
    // Guidance publication is the last asynchronous step before the receipt;
    // the identity it started for may be gone by the time it returns.
    let armed = true
    publish.publishGuidance = async () => {
      if (armed) {
        armed = false
        b.account.signIn('employee-b')
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      await original()
    }
    const created = await b.service.createLibrary({ name: 'A库' })
    expect(created).toMatchObject({ ok: false, code: 'STALE_ACCOUNT' })
  })

  it('refuses a delete receipt when the account changed during guidance', async () => {
    const b = await bench()
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const created = await b.service.createLibrary({ name: 'A库' })
    if (!created.ok) throw new Error('missing library')
    const publish = (b.service as unknown as { publishGuidance(): Promise<void> })
    const original = publish.publishGuidance.bind(b.service)
    let armed = true
    publish.publishGuidance = async () => {
      if (armed) {
        armed = false
        b.account.signIn('employee-b')
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      await original()
    }
    const removed = await b.service.deleteLibrary(created.library.id)
    expect(removed).toMatchObject({ ok: false, code: 'STALE_ACCOUNT' })
  })
})

describe('review fixes (#F11)', () => {
  it('keeps an indexed document when the runtime cannot start', async () => {
    const b = await bench({ realServer: true })
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const created = await b.service.createLibrary({ name: '保持库' })
    if (!created.ok) throw new Error('missing library')
    const added = await b.service.addDocumentUpload({
      libraryId: created.library.id, fileName: 'keep.md',
      contentBase64: Buffer.from('# 已入索引').toString('base64'),
    })
    if (!added.ok) throw new Error('document was not added')
    expect(added.document.indexStatus).toBe('ready')

    // The next start fails: the entry exits before the MCP handshake.
    await writeFile(join(b.home, 'package', 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
      'process.exit(1)\n')
    b.account.signOut()
    await b.settle(async () => !(await b.service.getSnapshot()).signedIn)
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)

    const removed = await b.service.deleteDocument(added.document.id)
    expect(removed).toMatchObject({ ok: false, code: 'IO_ERROR' })
    // The row cannot be removed from the index, so the file and the record stay.
    expect((await b.service.getSnapshot()).documents.map(document => document.id))
      .toContain(added.document.id)
    expect((await readFile(added.document.filePath, 'utf8')).length).toBeGreaterThan(0)
  }, 20_000)

  it('keeps an indexed library when the runtime cannot start', async () => {
    const b = await bench({ realServer: true })
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    const created = await b.service.createLibrary({ name: '保持整库' })
    if (!created.ok) throw new Error('missing library')
    const added = await b.service.addDocumentUpload({
      libraryId: created.library.id, fileName: 'keep.md',
      contentBase64: Buffer.from('# 已入索引').toString('base64'),
    })
    if (!added.ok) throw new Error('document was not added')
    expect(added.document.indexStatus).toBe('ready')

    await writeFile(join(b.home, 'package', 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
      'process.exit(1)\n')
    b.account.signOut()
    await b.settle(async () => !(await b.service.getSnapshot()).signedIn)
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)

    const removed = await b.service.deleteLibrary(created.library.id)
    expect(removed).toMatchObject({ ok: false, code: 'IO_ERROR' })
    const snapshot = await b.service.getSnapshot()
    expect(snapshot.libraries.map(library => library.id)).toContain(created.library.id)
    expect(snapshot.documents.map(document => document.id)).toContain(added.document.id)
    expect((await readFile(added.document.filePath, 'utf8')).length).toBeGreaterThan(0)
  }, 20_000)
})

describe('review fixes (#F14)', () => {
  it('runs one preparation for one shared install tree', async () => {
    const tree = await mkdtemp(join(tmpdir(), 'knowledge-tree-'))
    cleanups.push(async () => { await rm(tree, { recursive: true, force: true }) })
    const runs = join(tree, 'runs.log')
    const pnpm = join(tree, 'pnpm.mjs')
    // A pnpm stand-in that records each install and creates the pinned entry.
    const entryDir = join(tree, 'package', 'node_modules', 'mcp-local-rag', 'dist')
    await mkdir(entryDir, { recursive: true })
    await writeFile(pnpm, [
      "import { appendFileSync, writeFileSync, mkdirSync } from 'node:fs'",
      `appendFileSync(${JSON.stringify(runs)}, 'run\\n')`,
      `mkdirSync(${JSON.stringify(entryDir)}, { recursive: true })`,
      `writeFileSync(${JSON.stringify(join(entryDir, 'index.js'))}, '// fixture entry\\n')`,
      `writeFileSync(${JSON.stringify(join(tree, 'package', 'node_modules', 'mcp-local-rag', 'package.json'))}, JSON.stringify({ name: 'mcp-local-rag', version: '0.23.3' }))`,
      'await new Promise(resolve => setTimeout(resolve, 50))',
    ].join('\n'))
    process.env.DSH_DESKTOP_NODE_EXECUTABLE = process.execPath
    process.env.DSH_DESKTOP_PNPM_ENTRY = pnpm

    const b = await bench({ packageRoot: join(tree, 'package') })
    b.account.signIn('employee-a')
    await b.settle(async () => (await b.service.getSnapshot()).signedIn)
    // The shared tree is prepared once even when two first uses ask at once.
    const [one, two] = await Promise.all([
      b.ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'first-a' as never, name: FIRST_USE_TOOL, arguments: '{}' }],
        signal: new AbortController().signal,
      }),
      b.ctx.tools.execute({
        calls: [{ type: 'tool-call', id: 'first-b' as never, name: FIRST_USE_TOOL, arguments: '{}' }],
        signal: new AbortController().signal,
      }),
    ])
    expect(one.results[0]?.result?.isError).not.toBe(true)
    expect(two.results[0]?.result?.isError).not.toBe(true)
    const log = await readFile(runs, 'utf8').catch(() => '')
    expect(log.trim().split('\n').filter(Boolean)).toHaveLength(1)
  }, 20_000)
})
