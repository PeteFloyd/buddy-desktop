/**
 * Shanqiao's personal knowledge base: several libraries per employee, each a
 * directory of real files (PDF, DOCX, XLSX, MD, TXT) indexed by the pinned
 * `mcp-local-rag@0.23.3` server.
 *
 * The server is authored around one process per index, so this plugin keeps one
 * owner per signed-in account instead of one per Session: every library, every
 * document and every derived workbook lives under the account's fixed root, and
 * one process may write that LanceDB at a time. All mutations therefore run on
 * one serial queue, and every await re-checks the account that accepted the
 * work.
 *
 * @module @deepseek-ai/dsh-knowledge-local
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-buddy-account'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
import { KnowledgePreparer, prepared } from './prepare.ts'
import {
  accountLayout, docTypeOf, documentPath, EXTRACTED_DIR, extractedPath, libraryDir,
  readManifest, removeDocumentFiles, removeLibraryDir, safeFileName, writeManifest,
  type AccountLayout,
} from './store.ts'
import { extractWorkbook } from './xlsx.ts'
import type {
  AddKnowledgeDocumentByPathInput, AddKnowledgeDocumentUploadInput, CreateKnowledgeLibraryInput,
  KnowledgeDeleteResult, KnowledgeDocumentRecord, KnowledgeDocumentResult, KnowledgeLibraryRecord,
  KnowledgeLibraryResult, KnowledgeWorkspaceSnapshot, KnowledgeDocType,
} from './types.ts'

export type * from './types.ts'
export type { XlsxExtraction } from './xlsx.ts'
export { extractWorkbook } from './xlsx.ts'
export {
  accountKey, accountLayout, docTypeOf, safeFileName,
} from './store.ts'

/** Server name the MCP client registers under; also the tool prefix. */
export const SERVER_NAME = 'local-knowledge'

/** Cordis plugin name. */
export const name = 'knowledge-local'

/** Pinned plugin version. */
export const PLUGIN_VERSION = '0.23.3'

/** Package specifier prepared by this plugin. */
export const PACKAGE_SPEC = `mcp-local-rag@${PLUGIN_VERSION}`

/** Embedding model the pinned server downloads, then reuses offline. */
export const EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2'

/** Largest file accepted from the renderer, in bytes. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

/**
 * The model's first use of personal documents.
 *
 * A conversation that never uploads anything still needs a way to start this
 * account's server: this tool mounts it, reconciles the index with every
 * library on disk, and retries documents that were stored while no runtime was
 * available. The MCP tools themselves appear once the server is mounted.
 */
export const FIRST_USE_TOOL = 'prepare_personal_documents'

/** Deployment settings. */
export interface Config {
  /** Unused; the libraries root is fixed per account. Kept for profile compatibility. */
  documentsRoot: string
  /** Absolute package directory; empty derives Shanqiao's own runtime tree. */
  packageRoot: string
  /** Unused; the index root is fixed per account. Kept for profile compatibility. */
  databaseRoot: string
  /** Absolute model cache; empty derives Shanqiao's own cache. */
  modelCache: string
  /** Bundled Node executable that runs the server; empty defers to `PATH`. */
  nodeExecutable: string
  /**
   * Additional child environment. Test fixtures read it to record their calls;
   * production leaves it empty, and it never carries a credential.
   */
  extraEnv?: Record<string, string>
}

/** One account's fixed paths. */
export interface AccountPaths extends AccountLayout {
  readonly packageRoot: string
  readonly modelCache: string
  readonly entry: string
}

/**
 * Resolve one account's fixed paths.
 * @param config - deployment settings.
 * @param userId - signed-in employee id.
 * @returns absolute paths and the server entry.
 */
export function accountPaths(config: Config, userId: string): AccountPaths {
  const layout = accountLayout(userId)
  const packageRoot = config.packageRoot === ''
    ? dshPath('data', 'knowledge-local', 'package')
    : config.packageRoot
  return {
    ...layout,
    packageRoot,
    modelCache: config.modelCache === ''
      ? dshPath('data', 'knowledge-local', 'models')
      : config.modelCache,
    entry: join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
  }
}

/** The managed server entry, rooted at one account's libraries. */
export function knowledgeServerEntry(config: Config, paths: AccountPaths) {
  return {
    transport: 'stdio' as const,
    command: config.nodeExecutable === '' ? 'node' : config.nodeExecutable,
    args: [paths.entry],
    cwd: paths.librariesRoot,
    env: {
      BASE_DIR: paths.librariesRoot,
      DB_PATH: paths.indexRoot,
      CACHE_DIR: paths.modelCache,
      MODEL_NAME: EMBEDDING_MODEL,
      CHUNK_MIN_LENGTH: '1',
      ...(config.extraEnv ?? {}),
    },
    startupTimeoutMs: 600_000,
    // Registered eagerly: this plugin dispatches the same tools itself (with no
    // Agent), and the on-demand loader only exists inside an Agent's scope. One
    // account-wide server also means one tool set for every conversation.
    toolLoading: 'eager' as const,
  }
}

/** Exactly one account's live server and library state. */
interface Owner {
  readonly userId: string
  readonly epoch: number
  readonly layout: AccountLayout
  readonly paths: AccountPaths
  /** The MCP client's own fiber; disposing it ends the server process. */
  fiber?: Fiber | undefined
  ready?: Promise<void> | undefined
}

/**
 * Host service backing the generated `knowledgeLocal` namespace.
 *
 * The page reads the manifest directly (fast), while mutations serialize
 * through one queue and one server owner. Every mutation re-checks the account
 * and owner generation after each await, so a switch can never publish the
 * previous employee's library list or write into their index.
 */
export class KnowledgeLocalService extends TypertRemoteService {
  static inject = ['buddyAccount', 'tools', 'systemPrompt']

  private readonly config: Config
  private owner: Owner | undefined
  private epoch = 0
  private chain: Promise<unknown> = Promise.resolve()
  private disposed = false
  /** Library names and scopes the model may choose between, refreshed on change. */
  private guidance = ''

  /**
   * @param ctx - Host context carrying the account stream and tool registry.
   * @param config - deployment settings.
   */
  constructor(ctx: Context, config: Config = {
    documentsRoot: '', packageRoot: '', databaseRoot: '', modelCache: '', nodeExecutable: '',
  }) {
    super(ctx, 'knowledgeLocal', { namespace: 'knowledgeLocal' })
    this.config = config
    ctx.effect(() => ctx.tools.register(defineTool({
      name: FIRST_USE_TOOL,
      description: [
        'Prepare the employee\'s own personal knowledge base ("个人知识库") for this conversation.',
        'Use it the first time their documents are needed; it starts the local search runtime,',
        'reconciles every library with the files on disk, and retries documents still waiting for',
        'the runtime. Afterwards the `mcp__local-knowledge__*` tools are available.',
      ].join(' '),
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value: string) => [{ type: 'text', text: value }],
      },
      execute: async (_args: unknown, exec: { signal: AbortSignal }) => {
        exec.signal.throwIfAborted()
        const owner = this.owner
        if (owner === undefined) return '请先登录山桥账号后再使用个人知识库。'
        const epoch = owner.epoch
        try {
          await this.mount(owner)
        } catch (error) {
          if (this.active(epoch, owner.userId) !== owner) return '个人知识库已随账号切换关闭，请重试。'
          return `个人知识库首次准备失败：${error instanceof Error ? error.message : String(error)}`
        }
        if (this.active(epoch, owner.userId) !== owner) return '个人知识库已随账号切换关闭，请重试。'
        const pending = await this.retryPending(owner, epoch)
        if (this.active(epoch, owner.userId) !== owner) return '个人知识库已随账号切换关闭，请重试。'
        return pending === 0
          ? '个人知识库已就绪，可继续检索或添加资料。'
          : `个人知识库已就绪，仍有 ${pending} 份资料未完成入库，请稍后再试。`
      },
    })), 'knowledge-local: first use')
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'local-knowledge-libraries',
      order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
      interpolate: false,
      text: () => this.guidance,
    }), 'knowledge-local: library guidance')
    ctx.effect(() => {
      const controller = new AbortController()
      void this.track(controller.signal)
      return () => {
        controller.abort()
        this.disposed = true
        this.epoch++
        void this.withdraw()
      }
    }, 'knowledge-local: account stream')
  }

  private async track(signal: AbortSignal): Promise<void> {
    try {
      for await (const state of this.ctx.buddyAccount.watch(signal)) {
        await this.observe(state)
      }
    } catch (error) {
      if (!signal.aborted) this.ctx.logger.warn(`knowledge-local: account stream failed: ${String(error)}`)
    }
  }

  /**
   * Adopt or withdraw the account owner.
   *
   * Identity is applied synchronously: a logout or switch withdraws the server
   * and invalidates the generation even while a previous load is suspended.
   * @param state - latest account snapshot.
   */
  private async observe(state: BuddyAccountState): Promise<void> {
    // A repeated snapshot of the same account is not a transition: it must not
    // advance the generation every mutation is checked against.
    if (state.status === 'signed_in' && this.owner?.userId === state.user.id) return
    if (state.status !== 'signed_in' && this.owner === undefined) return
    const epoch = ++this.epoch
    await this.withdraw()
    if (this.epoch !== epoch || this.disposed || state.status !== 'signed_in') return
    const paths = accountPaths(this.config, state.user.id)
    this.owner = { userId: state.user.id, epoch, layout: paths, paths }
    await mkdir(paths.librariesRoot, { recursive: true })
    await mkdir(join(paths.indexRoot, '..'), { recursive: true })
    await this.publishGuidance()
  }

  /**
   * Publish the libraries the model may choose a search scope from.
   *
   * The text names each library's directory, which is exactly the absolute
   * prefix the pinned server's `scope` argument accepts, and says plainly that
   * an empty base means this account has no documents yet.
   */
  private async publishGuidance(): Promise<void> {
    const owner = this.owner
    if (owner === undefined) {
      this.guidance = ''
      return
    }
    const manifest = await readManifest(owner.layout)
    if (this.owner !== owner) return
    const lines = manifest.libraries.map(library => (
      `- ${library.name} (${library.description === '' ? '无简介' : library.description}): scope ${JSON.stringify(libraryDir(owner.layout, library.id))}`
    ))
    this.guidance = lines.length === 0
      ? '个人知识库：当前账号还没有建立知识库。使用 `mcp__local-knowledge__*` 检索前先提示员工在「个人知识库」中添加资料。'
      : [
        '个人知识库：员工自己的资料由 `mcp__local-knowledge__*` 检索。',
        '回答只引用返回片段，并注明文件名与页码或行号；不要编造页码。',
        '按库检索时给 `query_documents` 传 scope 为该库目录；跨库检索省略 scope。',
        ...lines,
      ].join('\n')
  }

  private async withdraw(): Promise<void> {
    const current = this.owner
    this.owner = undefined
    if (current?.fiber !== undefined) await current.fiber.dispose()
  }

  private active(epoch: number, userId: string): Owner | undefined {
    if (this.disposed || this.epoch !== epoch) return undefined
    const owner = this.owner
    return owner !== undefined && owner.userId === userId && owner.epoch === epoch ? owner : undefined
  }

  /** One owner's server, mounted on first use and prepared lazily. */
  private async mount(owner: Owner): Promise<Owner> {
    if (owner.ready !== undefined) {
      await owner.ready
      return owner
    }
    if (owner.fiber !== undefined) return owner
    let fiber: Fiber | undefined
    const ready = (async () => {
      await mkdir(owner.paths.modelCache, { recursive: true })
      if (!await prepared(owner.paths.entry)) {
        const node = process.env.DSH_DESKTOP_NODE_EXECUTABLE?.trim() ?? ''
        const pnpm = process.env.DSH_DESKTOP_PNPM_ENTRY?.trim() ?? ''
        if (node === '' || pnpm === '') throw new Error(`knowledge-local: ${PACKAGE_SPEC} is not prepared and no bundled Node/pnpm is available`)
        const state = await new KnowledgePreparer({
          node, pnpm, registry: '',
          packageRoot: owner.paths.packageRoot,
          entry: owner.paths.entry,
        }).prepare()
        if (state.status !== 'ready') throw new Error(`knowledge-local: preparation failed (${state.status})`)
      }
      if (this.disposed || this.owner !== owner) throw new Error('knowledge-local: account changed while mounting')
      // Mounted unscoped: a scoped layer would be visible only to an Agent that
      // equals the scope key, while the plaza's own calls have no Agent and
      // every session must find the same account-wide server.
      fiber = this.ctx.plugin(McpClient, McpClient.Config({
        ...knowledgeServerEntry(this.config, owner.paths),
        serverName: SERVER_NAME,
        failOnStartupError: true,
      }))
      owner.fiber = fiber
      await fiber.await()
    })()
    owner.ready = ready
    try {
      await ready
    } catch (error) {
      owner.ready = undefined
      owner.fiber = undefined
      if (fiber !== undefined) await fiber.dispose()
      throw error
    }
    return owner
  }

  /**
   * Re-ingest every document that was stored while the runtime was unavailable.
   * @param owner - owner the work was accepted under.
   * @param epoch - that owner's generation.
   * @returns how many documents are still not indexed.
   */
  private async retryPending(owner: Owner, epoch: number): Promise<number> {
    const manifest = await readManifest(owner.layout)
    if (this.active(epoch, owner.userId) !== owner) return 0
    const pending = manifest.documents.filter(entry => entry.indexStatus !== 'ready')
    if (pending.length === 0) return 0
    const settled = new Map<string, KnowledgeDocumentRecord>()
    for (const entry of pending) {
      const indexed = await this.call(owner, epoch, 'ingest_file', {
        filePath: entry.extractedPath ?? entry.filePath,
      })
      if (this.active(epoch, owner.userId) !== owner) return pending.length - settled.size
      if (indexed === undefined) continue
      const { indexError: _dropped, ...ready } = entry
      settled.set(entry.id, { ...ready, indexStatus: 'ready', updatedAt: new Date().toISOString() })
    }
    if (settled.size > 0) {
      manifest.documents = manifest.documents.map(entry => settled.get(entry.id) ?? entry)
      await writeManifest(owner.layout, manifest)
    }
    return pending.length - settled.size
  }

  /** Run one mutation on the account's serial queue. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work)
    this.chain = next.catch(() => undefined)
    return next
  }

  /**
   * Dispatch one tool call for the owner that accepted the work.
   *
   * The check runs again after every await: a mutation queued for A must never
   * reach whichever account's server happens to be mounted when it runs.
   * @param owner - owner the work was accepted under.
   * @param epoch - generation that accepted it.
   * @param tool - upstream tool name.
   * @param args - tool arguments.
   * @returns the canonical value, or undefined when the call was refused.
   */
  private async call(
    owner: Owner,
    epoch: number,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    if (this.disposed || this.active(epoch, owner.userId) !== owner) return undefined
    const name = `mcp__${SERVER_NAME}__${tool}`
    const invoke = async (toolName: string, payload: Record<string, unknown>): Promise<unknown> => {
      const batch = await this.ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `knowledge-${toolName}` as never, name: toolName, arguments: JSON.stringify(payload) }],
        signal: new AbortController().signal,
      })
      return batch.results[0]?.result?.value
    }
    if (this.ctx.tools.get(name) === undefined) return undefined
    const value = await invoke(name, args)
    if (this.active(epoch, owner.userId) !== owner) return undefined
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
  }

  /** The page's snapshot; read from the manifest, never from the vector server. */
  @Remote
  async getSnapshot(): Promise<KnowledgeWorkspaceSnapshot> {
    const owner = this.owner
    if (owner === undefined) {
      return { signedIn: false, libraries: [], documents: [], runtimePrepared: false }
    }
    const manifest = await readManifest(owner.layout)
    return {
      signedIn: true,
      libraries: manifest.libraries.map(library => ({
        ...library,
        documentCount: manifest.documents.filter(document => document.libraryId === library.id).length,
      })),
      documents: manifest.documents,
      runtimePrepared: await prepared(owner.paths.entry),
    }
  }

  /** Create one library directory and its manifest record. */
  @Remote
  async createLibrary(input: CreateKnowledgeLibraryInput): Promise<KnowledgeLibraryResult> {
    const owner = this.owner
    if (owner === undefined) return { ok: false, code: 'NOT_SIGNED_IN', message: '请先登录山桥账号' }
    const label = input.name.trim()
    if (label === '') return { ok: false, code: 'INVALID_INPUT', message: '知识库名称不能为空' }
    const epoch = owner.epoch
    return this.serial(async () => {
      if (this.active(epoch, owner.userId) === undefined) return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      const id = randomUUID()
      const now = new Date().toISOString()
      const library: KnowledgeLibraryRecord = {
        id, name: label,
        description: input.description?.trim() ?? '',
        icon: input.icon ?? 'knowledge',
        createdAt: now, updatedAt: now, documentCount: 0,
      }
      await mkdir(libraryDir(owner.layout, id), { recursive: true })
      const manifest = await readManifest(owner.layout)
      manifest.libraries.push(library)
      await writeManifest(owner.layout, manifest)
      await this.publishGuidance()
      return { ok: true, library }
    })
  }

  /** Delete one library with its files, derived Markdown and index rows. */
  @Remote
  async deleteLibrary(libraryId: string): Promise<KnowledgeDeleteResult> {
    const owner = this.owner
    if (owner === undefined) return { ok: false, code: 'NOT_SIGNED_IN', message: '请先登录山桥账号' }
    const epoch = owner.epoch
    return this.serial(async () => {
      if (this.active(epoch, owner.userId) === undefined) return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      const manifest = await readManifest(owner.layout)
      if (!manifest.libraries.some(library => library.id === libraryId)) {
        return { ok: false, code: 'LIBRARY_NOT_FOUND', message: '未找到知识库' }
      }
      const documents = manifest.documents.filter(document => document.libraryId === libraryId)
      const mounted = await this.mount(owner).then(() => true, () => false)
      if (this.active(epoch, owner.userId) !== owner) return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      if (mounted) {
        for (const document of documents) {
          await this.call(owner, epoch, 'delete_file', { filePath: document.extractedPath ?? document.filePath })
        }
      }
      await removeLibraryDir(owner.layout, libraryId)
      manifest.libraries = manifest.libraries.filter(library => library.id !== libraryId)
      manifest.documents = manifest.documents.filter(document => document.libraryId !== libraryId)
      await writeManifest(owner.layout, manifest)
      await this.publishGuidance()
      return { ok: true }
    })
  }

  /** Ingest one file the employee already has at an absolute path. */
  @Remote
  async addDocumentByPath(input: AddKnowledgeDocumentByPathInput): Promise<KnowledgeDocumentResult> {
    const owner = this.owner
    if (owner === undefined) return { ok: false, code: 'NOT_SIGNED_IN', message: '请先登录山桥账号' }
    const fileName = basename(input.sourcePath)
    if (!safeFileName(fileName)) return { ok: false, code: 'INVALID_INPUT', message: '文件名无效' }
    let bytes: Uint8Array
    try {
      bytes = await readFile(input.sourcePath)
    } catch {
      return { ok: false, code: 'FILE_NOT_FOUND', message: '未找到该文件' }
    }
    return await this.ingest(owner, input.libraryId, fileName, bytes, input)
  }

  /** Ingest bytes uploaded through the renderer's file picker. */
  @Remote
  async addDocumentUpload(input: AddKnowledgeDocumentUploadInput): Promise<KnowledgeDocumentResult> {
    const owner = this.owner
    if (owner === undefined) return { ok: false, code: 'NOT_SIGNED_IN', message: '请先登录山桥账号' }
    if (!safeFileName(input.fileName)) return { ok: false, code: 'INVALID_INPUT', message: '文件名无效' }
    const bytes = Buffer.from(input.contentBase64, 'base64')
    if (bytes.byteLength > MAX_UPLOAD_BYTES) return { ok: false, code: 'FILE_TOO_LARGE', message: '文件过大' }
    return await this.ingest(owner, input.libraryId, input.fileName, bytes, input)
  }

  /** Write, extract and index one document, then record it. */
  private async ingest(
    owner: Owner,
    libraryId: string,
    fileName: string,
    bytes: Uint8Array,
    input: { readonly name?: string; readonly description?: string; readonly tags?: readonly string[] },
  ): Promise<KnowledgeDocumentResult> {
    const type = docTypeOf(fileName)
    if (type === undefined) return { ok: false, code: 'UNSUPPORTED_TYPE', message: '仅支持 PDF、DOCX、XLSX、MD、TXT' }
    const epoch = owner.epoch
    return this.serial(async () => {
      if (this.active(epoch, owner.userId) === undefined) return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      const manifest = await readManifest(owner.layout)
      if (!manifest.libraries.some(library => library.id === libraryId)) {
        return { ok: false, code: 'LIBRARY_NOT_FOUND', message: '未找到知识库' }
      }
      const id = randomUUID()
      const storedName = uniqueName(manifest.documents, libraryId, fileName)
      const target = documentPath(owner.layout, libraryId, storedName)
      await mkdir(libraryDir(owner.layout, libraryId), { recursive: true })
      await writeFile(target, bytes)
      let derived: string | undefined
      if (type === 'XLSX') {
        try {
          const extraction = await extractWorkbook(bytes)
          if (extraction.markdown !== '') {
            derived = extractedPath(owner.layout, libraryId, id, storedName)
            await mkdir(join(libraryDir(owner.layout, libraryId), EXTRACTED_DIR), { recursive: true })
            await writeFile(derived, extraction.markdown, 'utf8')
          }
        } catch {
          await rm(target, { force: true })
          return { ok: false, code: 'IO_ERROR', message: '无法解析该表格文件' }
        }
      }
      const mounted = await this.mount(owner).then(() => true, () => false)
      if (this.active(epoch, owner.userId) !== owner) {
        await rm(target, { force: true })
        if (derived !== undefined) await rm(derived, { force: true })
        return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      }
      const indexed = mounted
        ? await this.call(owner, epoch, 'ingest_file', { filePath: derived ?? target })
        : undefined
      const now = new Date().toISOString()
      const document: KnowledgeDocumentRecord = {
        id, libraryId, name: input.name?.trim() ?? baseNameOf(fileName),
        fileName: storedName, filePath: target,
        ...(derived === undefined ? {} : { extractedPath: derived }),
        type, sizeBytes: bytes.byteLength,
        description: input.description?.trim() ?? '',
        tags: [...(input.tags ?? [])],
        indexStatus: indexed === undefined ? 'pending_runtime' : 'ready',
        ...(indexed === undefined ? { indexError: '检索运行时尚未就绪，请稍后重试' } : {}),
        createdAt: now, updatedAt: now,
      }
      if (this.active(epoch, owner.userId) !== owner) {
        await rm(target, { force: true })
        if (derived !== undefined) await rm(derived, { force: true })
        return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      }
      manifest.documents.push(document)
      await writeManifest(owner.layout, manifest)
      await this.publishGuidance()
      return { ok: true, document }
    })
  }

  /** Delete one document, its files and its index rows. */
  @Remote
  async deleteDocument(documentId: string): Promise<KnowledgeDeleteResult> {
    const owner = this.owner
    if (owner === undefined) return { ok: false, code: 'NOT_SIGNED_IN', message: '请先登录山桥账号' }
    const epoch = owner.epoch
    return this.serial(async () => {
      if (this.active(epoch, owner.userId) === undefined) return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      const manifest = await readManifest(owner.layout)
      const document = manifest.documents.find(entry => entry.id === documentId)
      if (document === undefined) return { ok: false, code: 'DOCUMENT_NOT_FOUND', message: '未找到该资料' }
      const mounted = await this.mount(owner).then(() => true, () => false)
      if (this.active(epoch, owner.userId) !== owner) return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      if (mounted) await this.call(owner, epoch, 'delete_file', { filePath: document.extractedPath ?? document.filePath })
      if (this.active(epoch, owner.userId) !== owner) return { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
      await removeDocumentFiles(document)
      manifest.documents = manifest.documents.filter(entry => entry.id !== documentId)
      await writeManifest(owner.layout, manifest)
      await this.publishGuidance()
      return { ok: true }
    })
  }
}

/**
 * Pick a stored file name that is free inside one library.
 * @param documents - every recorded document.
 * @param libraryId - target library.
 * @param fileName - requested name.
 * @returns the requested name, or a numbered variant.
 */
function uniqueName(
  documents: readonly KnowledgeDocumentRecord[],
  libraryId: string,
  fileName: string,
): string {
  const taken = new Set(documents.filter(document => document.libraryId === libraryId).map(document => document.fileName))
  if (!taken.has(fileName)) return fileName
  const dot = fileName.lastIndexOf('.')
  const stem = dot <= 0 ? fileName : fileName.slice(0, dot)
  const extension = dot <= 0 ? '' : fileName.slice(dot)
  for (let index = 2; ; index++) {
    const candidate = `${stem} (${index})${extension}`
    if (!taken.has(candidate)) return candidate
  }
}

function baseNameOf(fileName: string): string {
  const extension = extname(fileName)
  return extension === '' ? fileName : fileName.slice(0, -extension.length)
}

/** Document type re-export so the client can type its filters. */
export type { KnowledgeDocType }

export default KnowledgeLocalService
