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
 * Derive every path from Shanqiao's home and the opened folder. The index is
 * keyed by folder, so switching folders cannot reuse the previous index.
 * @param config - deployment settings.
 * @param documentsRoot - absolute folder the employee opened.
 * @returns the absolute paths and the server entry point.
 */
export function resolveKnowledgePaths(config: Config, documentsRoot: string): KnowledgePaths {
  const packageRoot = config.packageRoot === ''
    ? dshPath('data', 'knowledge-local', 'package')
    : config.packageRoot
  return {
    packageRoot,
    database: config.databaseRoot === '' ? dshPath('state', 'knowledge-local', 'index', folderKey(documentsRoot)) : config.databaseRoot,
    modelCache: config.modelCache === '' ? dshPath('data', 'knowledge-local', 'models') : config.modelCache,
    entry: join(packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
  }
}

/**
 * Stable directory key for one folder. The key is derived, never the path
 * itself, so a Windows path never reaches a directory name.
 * @param documentsRoot - absolute folder.
 * @returns a filesystem-safe key.
 */
export function folderKey(documentsRoot: string): string {
  // A simple stable digest keeps the name short and identical across runs.
  let hash = 0x811c9dc5
  for (const character of documentsRoot) {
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
  const documentsRoot = resolved.documentsRoot.trim()
  if (documentsRoot === '') return undefined
  const paths = resolveKnowledgePaths(resolved, documentsRoot)
  await mkdir(paths.database, { recursive: true })
  await mkdir(paths.modelCache, { recursive: true })
  if (shell !== undefined) {
    const preparer = new KnowledgePreparer({
      node: shell.node,
      pnpm: shell.pnpm,
      registry: shell.registry ?? '',
      packageRoot: paths.packageRoot,
      entry: paths.entry,
    })
    const prepared = await preparer.prepare()
    if (prepared.status !== 'ready') {
      throw new Error(`knowledge-local: preparation failed (${prepared.status === 'failed' ? prepared.reason : prepared.status})`)
    }
  } else if (!await prepared(paths.entry)) {
    throw new Error(`knowledge-local: ${PACKAGE_SPEC} is not prepared at ${paths.packageRoot}`)
  }
  return ctx.mcpManager.register(SERVER_NAME, knowledgeServerEntry(resolved, paths, documentsRoot))
}
