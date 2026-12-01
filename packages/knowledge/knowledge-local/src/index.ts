/**
 * Shanqiao's own document search: mounts the third-party MCP server
 * `mcp-local-rag` for the folder the employee opened, against an install tree
 * and model cache this plugin prepares on first use inside Shanqiao's home.
 *
 * The server owns ingestion, chunking, embedding and retrieval. This plugin owns
 * only what a host must decide for it: the pinned version, where its files live,
 * and which folder it may read. Two employees, or Shanqiao beside an installed
 * DeepSeek Harness, therefore never share an index.
 *
 * @module @deepseek-ai/dsh-knowledge-local
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-buddy-account'
import type {} from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-system-prompt'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'
import type { JsonValue as JsonLike } from '@deepseek-ai/dsh-util-values'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { KnowledgePreparer, prepared, type PrepareState } from './prepare.ts'

/** Server name the MCP manager keys this registration by; also the tool prefix. */
export const SERVER_NAME = 'local-knowledge'

/**
 * The one tool registered up front. It provisions the pinned server on first
 * use; everything the server offers is discovered from that point on.
 */
export const FIRST_USE_TOOL = 'prepare_personal_documents'

/**
 * Services this plugin reads. Cordis refuses an undeclared access, so every
 * service the mount touches is declared here and waited for before `apply`.
 */
/** Cordis plugin name, as the profile row and diagnostics report it. */
export const name = 'knowledge-local'

export const inject = ['buddyAccount', 'sessions', 'systemPrompt', 'tools', 'workingDirectory']

/** How long a first-use sync may run before it is reported as unfinished. */
export const SYNC_TIMEOUT_MS = 10 * 60 * 1000

/** How often an unfinished sync job is polled. */
export const SYNC_POLL_MS = 500

/** Pinned plugin version. Upgrading is a reviewed change, not a floating range. */
export const PLUGIN_VERSION = '0.23.3'

/** Package specifier prepared by this plugin. */
export const PACKAGE_SPEC = `mcp-local-rag@${PLUGIN_VERSION}`

/** Embedding model the plugin downloads and then reuses offline. */
export const EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2'

/** Deployment choices of the local-knowledge mount. */
export interface Config {
  /** Folder whose documents may be searched; empty keeps the server unmounted. */
  documentsRoot: string
  /** Absolute package directory; empty derives Shanqiao's own runtime tree. */
  packageRoot: string
  /** Absolute index directory; empty derives a per-folder path inside Shanqiao's home. */
  databaseRoot: string
  /** Absolute model cache; empty derives Shanqiao's own cache. */
  modelCache: string
  /** Bundled Node executable that runs the server; empty defers to `PATH`. */
  nodeExecutable: string
}

/** Deployment settings; exported so a test can type `ctx.plugin(KnowledgeLocal, …)`. */
export const Config = Schema.object({
  documentsRoot: Schema.string().default(''),
  packageRoot: Schema.string().default(''),
  databaseRoot: Schema.string().default(''),
  modelCache: Schema.string().default(''),
  nodeExecutable: Schema.string().default(''),
})

/** The three absolute paths one mount needs, all under Shanqiao's home by default. */
export interface KnowledgePaths {
  readonly packageRoot: string
  readonly database: string
  readonly modelCache: string
  readonly entry: string
}

/**
 * Derive every path from Shanqiao's home, the signed-in employee and the opened
 * folder. The index is keyed by BOTH, so neither switching folders nor switching
 * accounts can reuse another scope's index.
 * @param config - deployment settings.
 * @param documentsRoot - absolute folder the employee opened.
 * @param accountId - signed-in employee id; empty keeps the folder-only key.
 * @returns the absolute paths and the server entry point.
 */
export function resolveKnowledgePaths(config: Config, documentsRoot: string, accountId = ''): KnowledgePaths {
  const packageRoot = config.packageRoot === ''
    ? dshPath('data', 'knowledge-local', 'package')
    : config.packageRoot
  const scope = accountId === '' ? folderKey(documentsRoot) : `${accountId}-${folderKey(documentsRoot)}`
  return {
    packageRoot,
    // A configured root is a parent, never one shared index: two employees, or
    // two folders of one employee, must never read each other's passages.
    database: config.databaseRoot === '' ? dshPath('state', 'knowledge-local', 'index', scope) : join(config.databaseRoot, scope),
    modelCache: config.modelCache === '' ? dshPath('data', 'knowledge-local', 'models') : config.modelCache,
    entry: join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
  }
}

/**
 * Stable directory key for one folder (or one account id). The key is derived,
 * never the value itself, so a Windows path or a raw account id never reaches a
 * directory name.
 * @param value - absolute folder path or account id.
 * @returns a filesystem-safe key.
 */
export function folderKey(value: string): string {
  // A simple stable digest keeps the name short and identical across runs.
  let hash = 0x811c9dc5
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * The managed server entry. Document root, index and model cache travel as
 * plain environment values, so the third-party server needs no Shanqiao patch.
 * @param config - deployment settings.
 * @param paths - resolved paths.
 * @returns the entry handed to `ctx.mcpManager.register`.
 */
export function knowledgeServerEntry(config: Config, paths: KnowledgePaths, documentsRoot: string) {
  return {
    transport: 'stdio' as const,
    command: config.nodeExecutable === '' ? 'node' : config.nodeExecutable,
    args: [paths.entry],
    cwd: documentsRoot,
    env: {
      BASE_DIR: documentsRoot,
      DB_PATH: paths.database,
      CACHE_DIR: paths.modelCache,
      MODEL_NAME: EMBEDDING_MODEL,
      // The server defaults to dropping chunks shorter than 50 characters.
      // Chinese notes can be meaningful well below that; retain them through
      // its native option while leaving garbage filtering to the server.
      CHUNK_MIN_LENGTH: '1',
    },
    // The first start downloads the embedding model; that is far longer than a
    // managed server's ordinary discovery budget, so it is budgeted explicitly.
    startupTimeoutMs: 600_000,
    // The model consults the employee's files on demand rather than carrying
    // every document tool in every unrelated turn.
    toolLoading: 'on-demand' as const,
  }
}

/**
 * Mount the server for the opened folder, preparing its tree on first use.
 *
 * The mount is deferred until the tree verifies: mounting a server whose entry
 * point is missing would only fail discovery, and the employee would get an
 * opaque "unavailable" instead of the preparation state this plugin owns.
 * @param ctx - Host context carrying the MCP manager.
 * @param config - deployment settings.
 * @param shell - bundled Node and pnpm used for the one-time download.
 * @returns the registration disposer, or undefined when no folder is open.
 */
export async function apply(
  ctx: Context,
  config: Config = Config({}),
  shell?: { node: string; pnpm: string; registry?: string },
): Promise<(() => void) | undefined> {
  const resolved = Config(config)
  // The model must know how to cite and open what the server returns, whether
  // or not a folder is open yet.
  applyGuidance(ctx)
  /**
   * The folder one call belongs to. A configured folder wins; otherwise it is
   * the requesting session's own working directory — never another session's,
   * so two open projects cannot answer from each other's index.
   * @param session - session that initiated the work, when one is known.
   */
  const folderOf = (session?: SessionLike): string => {
    const configured = resolved.documentsRoot.trim()
    if (configured !== '') return configured
    const directory = ctx.get('workingDirectory')
    if (directory === undefined) return ''
    if (session !== undefined) return directory.get(session as Parameters<typeof directory.get>[0])
    const sessions = ctx.get('sessions')
    const live = sessions?.list().at(-1)
    return live === undefined ? directory.defaultDirectory : directory.get(live)
  }
  /** The subset of a Session the directory service reads. */
  type SessionLike = { readonly id: string }
  const documentsRoot = folderOf()
  if (documentsRoot === '') return undefined

  /**
   * One mounted server per requesting Agent, together with the identity and
   * folder it was prepared for. Each Session therefore reads only its own
   * folder's index: A and B open at once never answer from each other, and
   * returning to A resumes A's own mount instead of B's.
   */
  const mounts = new Map<Agent, { accountId: string; folder: string; scope: Scope; ready: Promise<string | undefined> }>()
  /**
   * Per-Session serialization. Two first uses can start in the same step; the
   * second must wait for the first mount (and so for its sync) rather than
   * racing it into a second scope.
   */
  const inFlight = new WeakMap<Agent, { accountId: string; folder: string; ready: Promise<string | undefined> }>()
  /**
   * Marks the async chain of one plugin-owned dispatch. An execution-identity
   * exemption, not an interval: concurrent unrelated calls never inherit it.
   */
  const internalCalls = new AsyncLocalStorage<true>()
  /**
   * The lifecycle generation: bumped when the identity changes or the plugin
   * is disposed, never by one Session's own withdrawal. A mount that suspends
   * (the first-use download can take minutes) checks it before publishing, so
   * a sign-out during preparation cannot mount the old employee's server.
   */
  let epoch = 0
  /**
   * Per-Session generations. Withdrawing one Session bumps only its own, so a
   * concurrent first use in another Session cannot cancel this one's pending
   * mount — and returning to a folder still starts a fresh mount.
   */
  const agentEpochs = new WeakMap<Agent, number>()
  const epochOf = (agent: Agent): number => agentEpochs.get(agent) ?? 0
  let disposed = false
  /**
   * A disposed Session takes its server with it: the mount holds a child
   * process and an index handle, and neither may outlive the Agent that asked
   * for it. `createScope` ties registration visibility to the Agent, not the
   * scope's lifetime, so this listener is what actually ends the mount.
   */
  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => {
    withdraw(agent as Agent)
  }), 'knowledge-local: withdraw on agent disposal')
  /** Withdraw every mount, or only those of one Agent. */
  const withdraw = (agent?: Agent): void => {
    if (agent === undefined) {
      epoch++
      for (const [owner, current] of mounts) {
        mounts.delete(owner)
        void current.scope.dispose()
      }
      return
    }
    agentEpochs.set(agent, epochOf(agent) + 1)
    const current = mounts.get(agent)
    if (current === undefined) return
    mounts.delete(agent)
    void current.scope.dispose()
  }

  /**
   * Mount for the signed-in identity, or withdraw when signed out. A different
   * identity always withdraws first: another employee's server (and the tools
   * that read its index) must never stay mounted across a sign-out.
   */
  /**
   * The bundled Node and pnpm a first use must run. A deployment that names a
   * shell explicitly wins; otherwise the desktop shell publishes them in the
   * Host environment, which is how an ordinary profile load reaches them.
   */
  const bundledShell = (): { node: string; pnpm: string } | undefined => {
    if (shell !== undefined) return shell
    const node = process.env.DSH_DESKTOP_NODE_EXECUTABLE?.trim() ?? ''
    const pnpm = process.env.DSH_DESKTOP_PNPM_ENTRY?.trim() ?? ''
    return node === '' || pnpm === '' ? undefined : { node, pnpm }
  }

  /**
   * One preparer per install tree, so a concurrent first use waits for the run
   * already in progress instead of starting a second install into the same
   * staging directory.
   */
  let preparer: { key: string; instance: KnowledgePreparer } | undefined
  /**
   * The last failed preparation, keyed the same way. It stays here so the next
   * use reports the same reason, and retries: a network drop must not end the
   * session's only attempt.
   */
  let lastFailure: { key: string; state: PrepareState } | undefined
  const prepareOnce = async (
    paths: KnowledgePaths,
  ): Promise<PrepareState | { status: 'unavailable'; message: string }> => {
    const manager = bundledShell()
    if (manager === undefined) {
      return { status: 'unavailable', message: `knowledge-local: ${PACKAGE_SPEC} is not prepared at ${paths.packageRoot} and no bundled Node/pnpm is available` }
    }
    const key = paths.packageRoot
    if (preparer?.key !== key) {
      preparer = {
        key,
        instance: new KnowledgePreparer({
          node: manager.node,
          pnpm: manager.pnpm,
          registry: shell?.registry ?? '',
          packageRoot: paths.packageRoot,
          entry: paths.entry,
        }),
      }
    }
    // A failure is retried on the next use by the very same preparer; Cordis
    // keeps this plugin loaded, so the employee needs no restart.
    const state = await preparer.instance.prepare()
    lastFailure = state.status === 'failed' ? { key, state } : undefined
    return lastFailure?.state.status === 'failed' ? lastFailure.state : state
  }

  /**
   * Mount the server for one (employee, folder) scope. Preparation happens here,
   * on first use, and never at sign-in: a normal conversation downloads nothing.
   */
  const scope = (agent: Agent, accountId: string, folder: string, signal: AbortSignal): Promise<string | undefined> => {
    // Reserve synchronously: two first uses in one step both call this before
    // either awaits, so a check-then-await would let both start a mount.
    const claimed = inFlight.get(agent)
    if (claimed !== undefined) {
      if (claimed.accountId === accountId && claimed.folder === folder) return claimed.ready
      // A different folder is queued behind the current one. That queued work
      // is itself the Session's pending mount, so it is registered too: later
      // callers join it instead of each starting a successor. The account and
      // generation it was accepted under are re-checked when it starts.
      const accepted = epoch
      const ready: Promise<string | undefined> = claimed.ready
        .catch(() => undefined)
        .then(() => {
          // Signed out, or replaced by a newer identity, while this waited.
          if (disposed || accepted !== epoch) return undefined
          return mountScope(agent, accountId, folder, signal)
        })
      inFlight.set(agent, { accountId, folder, ready })
      void ready.catch(() => undefined).finally(() => {
        if (inFlight.get(agent)?.ready === ready) inFlight.delete(agent)
      })
      return ready
    }
    const ready = mountScope(agent, accountId, folder, signal)
    inFlight.set(agent, { accountId, folder, ready })
    void ready.catch(() => undefined).finally(() => {
      if (inFlight.get(agent)?.ready === ready) inFlight.delete(agent)
    })
    return ready
  }
  /**
   * Mount one (employee, folder) scope for a Session. Callers reach this only
   * through {@link scope}, which keeps one mount per Session.
   */
  const mountScope = async (agent: Agent, accountId: string, folder: string, signal: AbortSignal): Promise<string | undefined> => {
    const existing = mounts.get(agent)
    if (existing?.accountId === accountId && existing.folder === folder) {
      // The same folder may be asked again while its index is still filling:
      // wait for the mount's own readiness, then report any unfinished sync.
      return await existing.ready
    }
    withdraw(agent)
    if (accountId === '' || disposed) return undefined
    const mine = epoch
    const myAgentEpoch = epochOf(agent)
    const paths = resolveKnowledgePaths(resolved, folder, accountId)
    await mkdir(paths.database, { recursive: true })
    await mkdir(paths.modelCache, { recursive: true })
    if (!await prepared(paths.entry)) {
      const state = await prepareOnce(paths)
      if (state.status === 'unavailable') throw new Error(state.message)
      if (state.status !== 'ready') {
        const reason = state.status === 'failed' ? state.reason : state.status
        throw new Error(`knowledge-local: preparation failed (${reason})`)
      }
    }
    // The identity may have changed, or the plugin been disposed, while the
    // preparation ran: then this one may never be published.
    if (disposed || epoch !== mine || epochOf(agent) !== myAgentEpoch) return undefined
    // The server mounts under the requesting Agent's own scope, so its tools
    // and its index belong to that Session and end with it. Activation awaits
    // the initial connection and tool sync, so the caller's first search never
    // runs against a server that is still connecting.
    const scoped = createScope(ctx, agent)
    // Readiness covers activation AND the folder's first reconciliation: the
    // server's `query_documents` only reads what is already indexed, so a
    // mounted-but-unsynced folder would answer "no documents" to a real
    // question. Anything else waiting on this mount thereby waits for the index.
    const ready: Promise<string | undefined> = (async () => {
      try {
        const entry = knowledgeServerEntry(resolved, paths, folder)
        await scoped.ctx.plugin(McpClient, McpClient.Config({
          ...entry,
          serverName: SERVER_NAME,
          // A Session's first search must not run against a half-open server.
          failOnStartupError: true,
        }))
      } catch (error) {
        await scoped.dispose()
        throw error
      }
      // A denied or failed sync is reported, not hidden: the folder stays
      // queryable but the caller must know its index may be incomplete.
      return await syncNow(agent, signal).catch((error: unknown) =>
        error instanceof Error ? error.message : String(error))
    })()
    mounts.set(agent, { accountId, folder, scope: scoped, ready })
    try {
      return await ready
    } catch (error) {
      if (mounts.get(agent)?.ready === ready) mounts.delete(agent)
      throw error
    }
  }

  /**
   * Drive the pinned server's own index sync for one Session and wait for the
   * job. Ingestion belongs to the server; this only asks it to reconcile the
   * folder the employee opened, so the first question finds the files already
   * there instead of an empty index.
   * @param agent - Session whose scoped server should reconcile its folder.
   * @param signal - caller cancellation; a cancelled wait leaves the job to finish.
   * @returns undefined when the folder is in sync, else why it is not.
   */
  /**
   * Read the JSON payload the pinned server puts in its text content. Its
   * `sync_start`/`sync_status` answers are a text block containing the JSON,
   * possibly followed by warning blocks; they carry no `structuredContent`.
   * @param value - canonical MCP result.
   * @returns the parsed first text block, or undefined when it is not JSON.
   */
  const payload = (value: JsonLike): Record<string, unknown> | undefined => {
    const blocks = typeof value === 'object' && value !== null && 'content' in value
      ? (value.content as Array<{ type?: string; text?: string }> | undefined)
      : undefined
    const text = blocks?.find(block => block.type === 'text')?.text
    if (typeof text !== 'string') return undefined
    try {
      const parsed: unknown = JSON.parse(text)
      return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
    } catch {
      return undefined
    }
  }
  /**
   * Drive the server's own index sync for one Session and wait for the job.
   * Ingestion belongs to the server; this only asks it to reconcile the folder
   * the employee opened, so the first question finds the files already there.
   *
   * The tools are invoked through their registered definitions rather than a
   * model batch: this is plugin-owned work, and a batch call would be refused
   * as parentless under a program-transport preset.
   * @param agent - Session whose scoped server should reconcile its folder.
   * @param signal - caller cancellation; a cancelled wait leaves the job to finish.
   * @returns undefined when the folder is in sync, else why it is not.
   */
  const syncNow = async (agent: Agent, signal: AbortSignal): Promise<string | undefined> => {
    // The shared pipeline applies the same guards and pre/post-execute policy as
    // a model call; only the program transport's parentless-call rule, which is
    // about model-facing dispatch, does not apply to this plugin-owned work.
    const pipeline = new ToolExecutionPipeline(ctx)
    const call = async (rawName: string, args: Record<string, unknown>): Promise<JsonLike> => {
      const name = `mcp__${SERVER_NAME}__${rawName}`
      const invoke = async (tool: string, payloadArgs: Record<string, unknown>): Promise<JsonLike> => {
        // This plugin already owns the mount a model call would wait for, so
        // only this dispatch chain is exempt from the readiness gate.
        return await internalCalls.run(true, () => invokeOnce(tool, payloadArgs))
      }
      const invokeOnce = async (tool: string, payloadArgs: Record<string, unknown>): Promise<JsonLike> => {
        const batch = await executeToolBatch({
          agent,
          signal,
          calls: [{ type: 'tool-call', id: brandString<ToolCallId>(`knowledge-${rawName}`), name: tool, arguments: JSON.stringify(payloadArgs) }],
        }, pipeline, () => 1)
        const result = batch.results[0]?.result
        if (result === undefined || result.isError) throw new Error(result?.error?.message ?? `${rawName} did not run`)
        return result.value
      }
      if (ctx.tools.get(name, agent) !== undefined) return await invoke(name, args)
      // The server publishes its tools on demand; load exactly what this uses.
      const loader = `mcp__${SERVER_NAME}__load_tools`
      if (ctx.tools.get(loader, agent) === undefined) throw new Error(`${rawName} is not available from ${SERVER_NAME}`)
      await invoke(loader, { tools: ['sync_start', 'sync_status'] })
      return await invoke(name, args)
    }
    const started = payload(await call('sync_start', {}))
    const jobId = started?.jobId
    if (typeof jobId !== 'string') return 'sync_start returned no job'
    const deadline = Date.now() + SYNC_TIMEOUT_MS
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      const job = payload(await call('sync_status', { jobId }))
      if (job?.state === 'succeeded') return undefined
      if (job?.state === 'failed') return typeof job.error === 'string' ? job.error : 'sync failed'
      await new Promise((resolve) => { setTimeout(resolve, SYNC_POLL_MS) })
    }
    return '同步超时'
  }

  const identityOf = async (): Promise<string> => {
    const account = ctx.get('buddyAccount')
    if (account === undefined) return ''
    const state = await account.getState()
    return state.status === 'signed_in' ? folderKey(state.user.id) : ''
  }

  /**
   * Native tool calls answered by this plugin's own server must not run before
   * that Session's mount has finished activating and reconciling: the server's
   * `query_documents` only reads what is already indexed, so an early call
   * would report "no documents" for a folder that is still being indexed.
   *
   * Only this Session's own pending mount is awaited, and only while it is
   * pending; once it is absent the mount is either ready or never happened.
   */
  ctx.effect(() => ctx.on('tools/execute', async (exec, next) => {
    if (!exec.name.startsWith(`mcp__${SERVER_NAME}__`)) return next()
    if (exec.name.endsWith('__load_tools')) return next()
    const agent = exec.agent
    if (agent === undefined) return next()
    // The plugin's own sync runs these very tools while the mount is pending;
    // waiting on itself would deadlock, so its marker skips this gate.
    if (internalCalls.getStore() === true) return next()
    // The test lever that holds a sync answer is not a document query.
    if (exec.name.endsWith('__hold_sync')) return next()
    const pending = inFlight.get(agent)
    if (pending !== undefined) {
      // Wait for the mount, but only as long as THIS call is still wanted: a
      // stopped query stops waiting without cancelling the shared mount.
      const stopped = new Promise<void>((resolve) => {
        if (exec.signal.aborted) { resolve(); return }
        exec.signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
      await Promise.race([pending.ready.catch(() => undefined), stopped])
      exec.signal.throwIfAborted()
    }
    return next()
  }), 'knowledge-local: await sync before serving a query')

  // Follow the account for this plugin's lifetime, so a sign-out that lands
  // during the first mount is observed too.
  const lifetime = new AbortController()
  ctx.effect(() => () => {
    disposed = true
    lifetime.abort()
    withdraw()
  }, 'knowledge-local: account scope')
  /**
   * The mounted scope is keyed by the signed-in employee only. A sign-in or
   * sign-out withdraws the previous scope; it never installs anything, so a
   * plain sign-in or an ordinary conversation downloads and mounts nothing.
   */
  let activeAccount = await identityOf()
  void (async () => {
    const account = ctx.get('buddyAccount')
    if (account === undefined) return
    try {
      for await (const state of account.watch(lifetime.signal)) {
        // Only an identity change withdraws: the stream re-announces the same
        // state, and a withdraw on every frame would tear down a mount that a
        // first use just published.
        const next = state.status === 'signed_in' ? folderKey(state.user.id) : ''
        if (next === activeAccount) continue
        activeAccount = next
        withdraw()
      }
    } catch (_closed) {
      // A closed stream ends this plugin's follow, not its mounted server.
    }
  })()

  // A first use discovers the tool through this one registrar; it then mounts
  // the pinned server for the requesting session's own folder. The registrar
  // stays registered for the plugin's lifetime, so a later folder or employee
  // is served without a Host restart.
  ctx.effect(() => ctx.tools.register(defineTool({
    name: FIRST_USE_TOOL,
    description: [
      'Prepare and search the employee\'s own document folder ("个人资料").',
      'Use this the first time personal documents are needed in a session;',
      'it provisions the local search index for the requesting session\'s folder',
      'and then lists the available document tools.',
    ].join(' '),
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(_args, exec) {
      exec.signal.throwIfAborted()
      // Read the account now: the watch stream may not have advanced yet.
      const account = await identityOf()
      if (account === '') return '请先登录山桥账号后再使用个人资料。'
      activeAccount = account
      const agent = exec.agent
      if (agent === undefined) return '尚未打开任何文件夹，无法检索个人资料。'
      const next = folderOf(agent.session as SessionLike)
      if (next === '') return '尚未打开任何文件夹，无法检索个人资料。'
      let unfinished: string | undefined
      try {
        unfinished = await scope(agent, account, next, exec.signal)
      } catch (error) {
        // Only an identity change can cancel a preparation; a failure on the
        // same account is reported and retried on the next call.
        if (activeAccount !== account) return '个人资料准备已取消，请重试。'
        const state = lastFailure?.state
        if (state === undefined) {
          return `个人资料首次准备失败：${error instanceof Error ? error.message : String(error)}`
        }
        return `个人资料首次准备失败（${state.status === 'failed' ? state.reason : 'unknown'}），请检查网络后重试。`
      }
      if (!mounts.has(agent)) return '个人资料尚未就绪，请重试。'
      // An unfinished reconciliation is named: the folder is mounted, but its
      // index may not contain every file yet.
      return unfinished === undefined
        ? '个人资料已就绪，可继续检索或同步。'
        : `个人资料已就绪，但首次同步未完成（${unfinished}），可再次尝试。`
    },
  })), 'knowledge-local: first use')

  // Moving a Session to another project re-scopes only that Session's mount; it
  // never begins one, so a project switch alone still downloads nothing.
  if (resolved.documentsRoot.trim() === '') {
    ctx.effect(() => {
      // A Session event, not a Cordis event: the header records the move.
      const off = ctx.on('session/event', (session: SessionLike, event: { type?: string }) => {
        if (disposed || event.type !== 'workspace-root/change') return
        const agent = ctx.get('agents')?.get(session.id as never)
        if (agent === undefined || !mounts.has(agent)) return
        const next = folderOf(session)
        if (next === '' || next === mounts.get(agent)?.folder) return
        // A background re-scope keeps its own lifetime signal: the move is
        // Host-initiated, so there is no caller to cancel it. Its readiness is
        // still what a later search waits on.
        if (activeAccount !== '') void scope(agent, activeAccount, next, lifetime.signal).catch(() => undefined)
      })
      return () => { off() }
    }, 'knowledge-local: follow workspace moves')
  }

  return withdraw
}

/** What the model reads about the local document search in the system prompt. */
const GUIDANCE = [
  'Tools named `mcp__local-knowledge__*` search the employee\'s own document folder.',
  'Call the feature "个人资料" in Chinese.',
  'Answer only from returned passages, and cite the file name with the line or page the server reported;',
  'never claim a page the server did not return.',
  'When the employee says a file changed, call `sync_start` and then poll `sync_status` until it stops running,',
  'then search again: the index is updated by the server itself, and a stale answer is not acceptable.',
].join(' ')

/**
 * Tell the model how to cite and open local documents, for this plugin's life.
 * @param ctx - Host context carrying the system prompt.
 * @returns the section disposer.
 */
export function applyGuidance(ctx: Context): () => void {
  return ctx.systemPrompt.section({
    name: SERVER_NAME,
    order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
    text: GUIDANCE,
  })
}
