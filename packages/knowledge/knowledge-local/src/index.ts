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

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-buddy-account'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-system-prompt'
import Schema from '@deepseek-ai/schemastery'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { KnowledgePreparer, prepared } from './prepare.ts'

/** Server name the MCP manager keys this registration by; also the tool prefix. */
export const SERVER_NAME = 'local-knowledge'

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

const Config = Schema.object({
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
    database: config.databaseRoot === '' ? dshPath('state', 'knowledge-local', 'index', scope) : config.databaseRoot,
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
  // A configured folder wins; otherwise the folder is whatever directory the
  // employee's session works in, which changes when they move to another
  // project. Reading it through a call keeps a later move visible.
  const folderOf = (): string => {
    const configured = resolved.documentsRoot.trim()
    if (configured !== '') return configured
    const directory = ctx.get('workingDirectory')
    const session = ctx.get('sessions')
    if (directory === undefined || session === undefined) return ''
    const live = session.list().at(-1)
    return live === undefined ? directory.defaultDirectory : directory.get(live)
  }
  let documentsRoot = folderOf()
  if (documentsRoot === '') return undefined

  /**
   * The mounted server, together with the identity AND folder it was prepared
   * for: a different folder needs its own index even for the same employee.
   */
  let mounted: { accountId: string; folder: string; dispose: () => void } | undefined
  /**
   * Bumped by every scope change and by disposal. A mount that suspends (the
   * first-use download can take minutes) must observe the current epoch before
   * publishing, so a sign-out during preparation cannot still mount the old
   * employee's server afterwards.
   */
  let epoch = 0
  let disposed = false
  const withdraw = (): void => {
    epoch++
    const current = mounted
    mounted = undefined
    current?.dispose()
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

  const scope = async (accountId: string): Promise<void> => {
    if (mounted?.accountId === accountId && mounted.folder === documentsRoot) return
    withdraw()
    if (accountId === '' || disposed) return
    const mine = epoch
    const paths = resolveKnowledgePaths(resolved, documentsRoot, accountId)
    await mkdir(paths.database, { recursive: true })
    await mkdir(paths.modelCache, { recursive: true })
    const manager = bundledShell()
    if (!await prepared(paths.entry)) {
      if (manager === undefined) {
        throw new Error(`knowledge-local: ${PACKAGE_SPEC} is not prepared at ${paths.packageRoot} and no bundled Node/pnpm is available`)
      }
      const preparer = new KnowledgePreparer({
        node: manager.node,
        pnpm: manager.pnpm,
        registry: shell?.registry ?? '',
        packageRoot: paths.packageRoot,
        entry: paths.entry,
      })
      const preparedResult = await preparer.prepare()
      if (preparedResult.status !== 'ready') {
        throw new Error(`knowledge-local: preparation failed (${preparedResult.status === 'failed' ? preparedResult.reason : preparedResult.status})`)
      }
    }
    // The identity may have changed, or the plugin been disposed, while the
    // preparation ran: then this one may never be published.
    if (disposed || epoch !== mine) return
    const dispose = ctx.mcpManager.register(SERVER_NAME, knowledgeServerEntry(resolved, paths, documentsRoot))
    mounted = { accountId, folder: documentsRoot, dispose }
  }

  const identityOf = async (): Promise<string> => {
    const account = ctx.get('buddyAccount')
    if (account === undefined) return ''
    const state = await account.getState()
    return state.status === 'signed_in' ? folderKey(state.user.id) : ''
  }

  // Follow the account for this plugin's lifetime, so a sign-out that lands
  // during the first mount is observed too.
  const lifetime = new AbortController()
  ctx.effect(() => () => {
    disposed = true
    lifetime.abort()
    withdraw()
  }, 'knowledge-local: account scope')
  void (async () => {
    const account = ctx.get('buddyAccount')
    if (account === undefined) return
    try {
      for await (const state of account.watch(lifetime.signal)) {
        await scope(state.status === 'signed_in' ? folderKey(state.user.id) : '')
      }
    } catch (_closed) {
      // A closed stream ends this plugin's follow, not its mounted server.
    }
  })()

  // Moving the session to another project must re-scope too: the old folder's
  // index is not what the employee is working in any more.
  if (resolved.documentsRoot.trim() === '') {
    ctx.effect(() => {
      // A Session event, not a Cordis event: the header records the move.
      const off = ctx.on('session/event', (_session: unknown, event: { type?: string }) => {
        if (disposed || event.type !== 'workspace-root/change') return
        const next = folderOf()
        if (next === '' || next === documentsRoot) return
        documentsRoot = next
        void identityOf().then(id => scope(id)).catch(() => undefined)
      })
      return () => { off() }
    }, 'knowledge-local: follow workspace moves')
  }

  await scope(await identityOf())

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
