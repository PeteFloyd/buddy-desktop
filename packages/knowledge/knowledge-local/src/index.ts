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

/** The one answer a page gets when no employee is signed in. */
const EMPTY_SNAPSHOT: KnowledgeWorkspaceSnapshot = {
  signedIn: false, libraries: [], documents: [], runtimePrepared: false,
}

/** A write that outlived the account that requested it. */
const STALE_DELETE: KnowledgeDeleteResult = { ok: false, code: 'STALE_ACCOUNT', message: '账号已切换' }
const STALE_LIBRARY: KnowledgeLibraryResult = STALE_DELETE
const STALE_DOCUMENT: KnowledgeDocumentResult = STALE_DELETE

/** The index refused a delete; nothing on disk is removed, so the employee can retry. */
const DELETE_INDEX_FAILED: KnowledgeDeleteResult = {
  ok: false, code: 'IO_ERROR', message: '检索运行时暂时无法删除该资料，请稍后重试',
}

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
export function resolveConfig(config: Partial<Config> | undefined): Config {
  // The desktop profile passes only the fields it varies, so every deployment
  // field is filled here rather than assumed present by the callers.
  const value = config ?? {}
  return {
    documentsRoot: value.documentsRoot ?? '',
    packageRoot: value.packageRoot ?? '',
    databaseRoot: value.databaseRoot ?? '',
    modelCache: value.modelCache ?? '',
    nodeExecutable: value.nodeExecutable ?? '',
    ...(value.extraEnv === undefined ? {} : { extraEnv: value.extraEnv }),
  }
}

/**
 * Resolve one account's fixed paths.
 * @param config - deployment settings, possibly partial from the profile.
 * @param userId - signed-in employee id.
 * @returns absolute paths and the server entry.
 */
export function accountPaths(config: Partial<Config>, userId: string): AccountPaths {
  const resolved = resolveConfig(config)
  const layout = accountLayout(userId)
  const packageRoot = resolved.packageRoot === ''
    ? dshPath('data', 'knowledge-local', 'package')
    : resolved.packageRoot
  return {
    ...layout,
    packageRoot,
    modelCache: resolved.modelCache === ''
      ? dshPath('data', 'knowledge-local', 'models')
      : resolved.modelCache,
    entry: join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
  }
}

/** The managed server entry, rooted at one account's libraries. */
export function knowledgeServerEntry(config: Partial<Config>, paths: AccountPaths) {
  const resolved = resolveConfig(config)
  return {
    transport: 'stdio' as const,
    command: resolved.nodeExecutable === '' ? 'node' : resolved.nodeExecutable,
    args: [paths.entry],
    cwd: paths.librariesRoot,
    env: {
      BASE_DIR: paths.librariesRoot,
      DB_PATH: paths.indexRoot,
      CACHE_DIR: paths.modelCache,
      MODEL_NAME: EMBEDDING_MODEL,
      CHUNK_MIN_LENGTH: '1',
      ...(resolved.extraEnv ?? {}),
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
  /**
   * One in-flight preparation per install tree. `packageRoot` is shared by every
   * account, so a second account's first use must join this promise instead of
   * starting a second installer that deletes the first one's staging directory.
   */
  private readonly preparations = new Map<string, Promise<void>>()
  /** Library names and scopes the model may choose between, refreshed on change. */
  private guidance = ''

  /**
   * @param ctx - Host context carrying the account stream and tool registry.
   * @param config - deployment settings.
   */
  constructor(ctx: Context, config: Partial<Config> = {}) {
    super(ctx, 'knowledgeLocal', { namespace: 'knowledgeLocal' })
    this.config = resolveConfig(config)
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
        const pending = await this.serial(async () => await this.retryPending(owner, epoch))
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
        this.guidance = ''
        void this.withdraw()
      }
    }, 'knowledge-local: account stream')
  }

  private async track(signal: AbortSignal): Promise<void> {
    try {
      for await (const state of this.ctx.buddyAccount.watch(signal)) {
        this.observe(state)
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
  private observe(state: BuddyAccountState): void {
    // The identity and the generation advance synchronously: a slow disk or a
    // pending child-process dispose can never delay the next snapshot, so an
    // A→B→A round trip cannot merge into a stale owner.
    if (state.status === 'signed_in' && this.owner?.userId === state.user.id) return
    if (state.status !== 'signed_in' && this.owner === undefined) return
    const epoch = ++this.epoch
    // Guidance is retired with the identity, never after cleanup finishes.
    this.guidance = ''
    const previous = this.owner
    this.owner = undefined
    if (previous?.fiber !== undefined) {
      void previous.fiber.dispose().catch((error: unknown) => {
        this.ctx.logger.warn(`knowledge-local: closing the previous server failed: ${String(error)}`)
      })
    }
    if (this.disposed || state.status !== 'signed_in') return
    const userId = state.user.id
    const paths = accountPaths(this.config, userId)
    const owner: Owner = { userId, epoch, layout: paths, paths }
    this.owner = owner
    void (async () => {
      await mkdir(paths.librariesRoot, { recursive: true })
      await mkdir(join(paths.indexRoot, '..'), { recursive: true })
      if (this.active(epoch, userId) !== owner) return
      await this.publishGuidance()
    })().catch((error: unknown) => {
      if (this.active(epoch, userId) === owner) {
        this.ctx.logger.warn(`knowledge-local: preparing account roots failed: ${String(error)}`)
      }
    })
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

  /** Retire the current owner, its guidance, and its server. */
  private async withdraw(): Promise<void> {
    const current = this.owner
    this.owner = undefined
    this.guidance = ''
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
        await this.prepareInstallTree(owner.paths)
        // A preparation that ended with another account mounting does not make
        // this owner's tree ready; the entry check is the only evidence.
        if (!await prepared(owner.paths.entry)) throw new Error('knowledge-local: preparation finished without a usable tree')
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
   * Install the pinned package once per shared tree.
   *
   * The bundled installer owns a staging directory inside `packageRoot`; two
   * concurrent installs there would delete each other's work, so every caller
   * waits on the same promise and a failure is retried by the next caller.
   * @param paths - one account's resolved paths (the tree is shared).
   */
  private async prepareInstallTree(paths: AccountPaths): Promise<void> {
    const key = paths.packageRoot
    const inFlight = this.preparations.get(key)
    if (inFlight !== undefined) return await inFlight
    const node = process.env.DSH_DESKTOP_NODE_EXECUTABLE?.trim() ?? ''
    const pnpm = process.env.DSH_DESKTOP_PNPM_ENTRY?.trim() ?? ''
    if (node === '' || pnpm === '') throw new Error(`knowledge-local: ${PACKAGE_SPEC} is not prepared and no bundled Node/pnpm is available`)
    const task = new KnowledgePreparer({
      node, pnpm, registry: '',
      packageRoot: paths.packageRoot,
      entry: paths.entry,
    }).prepare().then((state) => {
      if (state.status !== 'ready') throw new Error(`knowledge-local: preparation failed (${state.status})`)
    })
    this.preparations.set(key, task)
    try {
      await task
    } finally {
      if (this.preparations.get(key) === task) this.preparations.delete(key)
    }
  }

  /**
   * Re-ingest every document that was stored while the runtime was unavailable.
   * @param owner - owner the work was accepted under.
   * @param epoch - that owner's generation.
   * @returns how many documents are still not indexed.
   */
  private async retryPending(owner: Owner, epoch: number): Promise<number> {
    // This runs inside the account's serial slot and re-reads the manifest
    // there, so a library or document committed while the retry was queued is
    // never overwritten by an older snapshot.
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
      const latest = await readManifest(owner.layout)
      if (this.active(epoch, owner.userId) !== owner) return pending.length - settled.size
      latest.documents = latest.documents.map(entry => settled.get(entry.id) ?? entry)
      await writeManifest(owner.layout, latest)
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
    if (owner === undefined) return EMPTY_SNAPSHOT
    const epoch = owner.epoch
    const manifest = await readManifest(owner.layout)
    // A read that outlived its account must not publish that account's rows.
    if (this.active(epoch, owner.userId) !== owner) return EMPTY_SNAPSHOT
    const runtimePrepared = await prepared(owner.paths.entry)
    if (this.active(epoch, owner.userId) !== owner) return EMPTY_SNAPSHOT
    return {
      signedIn: true,
      libraries: manifest.libraries.map(library => ({
        ...library,
        documentCount: manifest.documents.filter(document => document.libraryId === library.id).length,
      })),
      documents: manifest.documents,
      runtimePrepared,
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
      if (this.active(epoch, owner.userId) !== owner) return STALE_LIBRARY
      const manifest = await readManifest(owner.layout)
      if (this.active(epoch, owner.userId) !== owner) return STALE_LIBRARY
      manifest.libraries.push(library)
      await writeManifest(owner.layout, manifest)
      if (this.active(epoch, owner.userId) !== owner) return STALE_LIBRARY
      await this.publishGuidance()
      // Guidance reads the manifest asynchronously; the identity it was
      // published for may be gone by the time this call answers.
      if (this.active(epoch, owner.userId) !== owner) return STALE_LIBRARY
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
      if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
      // Indexed rows exist only in the runtime's database. Without it the rows
      // cannot be removed, so the library is kept and the call is retryable.
      if (!mounted && documents.some(document => document.indexStatus === 'ready')) {
        return DELETE_INDEX_FAILED
      }
      if (mounted && documents.length > 0) {
        // The index is authoritative for retrieval: an untouched row would keep
        // answering from a library the page no longer lists.
        for (const document of documents) {
          const removed = await this.call(owner, epoch, 'delete_file', {
            filePath: document.extractedPath ?? document.filePath,
          })
          if (removed === undefined) return DELETE_INDEX_FAILED
        }
        if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
      }
      await removeLibraryDir(owner.layout, libraryId)
      if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
      const latest = await readManifest(owner.layout)
      if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
      latest.libraries = latest.libraries.filter(library => library.id !== libraryId)
      latest.documents = latest.documents.filter(document => document.libraryId !== libraryId)
      await writeManifest(owner.layout, latest)
      await this.publishGuidance()
      if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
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
      if (this.active(epoch, owner.userId) !== owner) return STALE_DOCUMENT
      const manifest = await readManifest(owner.layout)
      if (!manifest.libraries.some(library => library.id === libraryId)) {
        return { ok: false, code: 'LIBRARY_NOT_FOUND', message: '未找到知识库' }
      }
      const id = randomUUID()
      const storedName = uniqueName(manifest.documents, libraryId, fileName)
      const target = documentPath(owner.layout, libraryId, storedName)
      await mkdir(libraryDir(owner.layout, libraryId), { recursive: true })
      // `wx` proves the path was free at write time; the manifest check alone
      // cannot see a file another uninstalled copy left behind.
      try {
        await writeFile(target, bytes, { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          return { ok: false, code: 'IO_ERROR', message: '同名文件已存在，请重命名后再添加' }
        }
        return { ok: false, code: 'IO_ERROR', message: '无法写入资料文件' }
      }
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
        return STALE_DOCUMENT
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
        return STALE_DOCUMENT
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
      if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
      // Same rule as the library: an indexed row exists only in the runtime's
      // database. Without it the row cannot be removed, so the file and the
      // record stay and the call is retryable.
      if (!mounted && document.indexStatus === 'ready') return DELETE_INDEX_FAILED
      if (mounted) {
        const removed = await this.call(owner, epoch, 'delete_file', {
          filePath: document.extractedPath ?? document.filePath,
        })
        // A refused delete keeps the record and the file: the employee can retry
        // once the runtime is free, instead of losing the only handle on a ghost.
        if (removed === undefined) return DELETE_INDEX_FAILED
        if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
      }
      await removeDocumentFiles(document)
      if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
      const latest = await readManifest(owner.layout)
      if (this.active(epoch, owner.userId) !== owner) return STALE_DELETE
      latest.documents = latest.documents.filter(entry => entry.id !== documentId)
      await writeManifest(owner.layout, latest)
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
  // Windows (and macOS by default) compare file names case-insensitively, so a
  // case-only difference is the same file. Folding keeps the two records from
  // sharing one path, which would let a delete destroy the other's original.
  const taken = new Set(documents
    .filter(document => document.libraryId === libraryId)
    .map(document => document.fileName.toLocaleLowerCase('en-US')))
  const free = (candidate: string): boolean => !taken.has(candidate.toLocaleLowerCase('en-US'))
  if (free(fileName)) return fileName
  const dot = fileName.lastIndexOf('.')
  const stem = dot <= 0 ? fileName : fileName.slice(0, dot)
  const extension = dot <= 0 ? '' : fileName.slice(dot)
  for (let index = 2; ; index++) {
    const candidate = `${stem} (${index})${extension}`
    if (free(candidate)) return candidate
  }
}

function baseNameOf(fileName: string): string {
  const extension = extname(fileName)
  return extension === '' ? fileName : fileName.slice(0, -extension.length)
}

/** Document type re-export so the client can type its filters. */
export type { KnowledgeDocType }

export default KnowledgeLocalService
