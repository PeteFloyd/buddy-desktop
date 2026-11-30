/** The local-knowledge mount must stay inside Shanqiao's home and per folder. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EMBEDDING_MODEL,
  PACKAGE_SPEC,
  PLUGIN_VERSION,
  folderKey,
  knowledgeServerEntry,
  resolveKnowledgePaths,
} from '../src/index.ts'
import { prepared, prepareInvocation } from '../src/prepare.ts'

const config = { documentsRoot: '', packageRoot: '', databaseRoot: '', modelCache: '', nodeExecutable: '' }

afterEach(() => { vi.unstubAllEnvs() })

describe('local knowledge paths', () => {
  it('pins the plugin version and model', () => {
    expect(PLUGIN_VERSION).toBe('0.23.3')
    expect(PACKAGE_SPEC).toBe('mcp-local-rag@0.23.3')
    expect(EMBEDDING_MODEL).toBe('Xenova/all-MiniLM-L6-v2')
  })

  it('keeps the install tree, index and model cache inside Shanqiao home', () => {
    const home = join(homedir(), '.shanqiao')
    vi.stubEnv('DSH_HOME', home)
    const paths = resolveKnowledgePaths(config, 'D:\\项目资料')
    expect(paths.packageRoot.startsWith(home)).toBe(true)
    expect(paths.database.startsWith(home)).toBe(true)
    expect(paths.modelCache.startsWith(home)).toBe(true)
    expect(paths.entry).toBe(join(paths.packageRoot, 'node_modules', 'mcp-local-rag', 'dist', 'index.js'))
  })

  it('gives each folder AND each employee its own index', () => {
    vi.stubEnv('DSH_HOME', join(homedir(), '.shanqiao'))
    const alice = resolveKnowledgePaths(config, '/docs', 'alice')
    const bob = resolveKnowledgePaths(config, '/docs', 'bob')
    const anonymous = resolveKnowledgePaths(config, '/docs')
    // Same folder, different employee: never the same index.
    expect(alice.database).not.toBe(bob.database)
    expect(alice.database).not.toBe(anonymous.database)
    // Same employee and folder: stable across restarts.
    expect(resolveKnowledgePaths(config, '/docs', 'alice').database).toBe(alice.database)
  })

  it('gives each folder its own index', () => {
    vi.stubEnv('DSH_HOME', join(homedir(), '.shanqiao'))
    const first = resolveKnowledgePaths(config, '/docs/alpha')
    const second = resolveKnowledgePaths(config, '/docs/beta')
    expect(first.database).not.toBe(second.database)
    expect(folderKey('/docs/alpha')).toBe(folderKey('/docs/alpha'))
    expect(folderKey('/docs/alpha')).not.toBe(folderKey('/docs/beta'))
    // The key is a digest, so a Windows path never becomes a directory name.
    expect(folderKey('D:\\项目资料')).toMatch(/^[0-9a-f]{8}$/u)
  })

  it('honours explicit overrides without inventing defaults', () => {
    const paths = resolveKnowledgePaths({ ...config, packageRoot: '/opt/k', databaseRoot: '/opt/db', modelCache: '/opt/m' }, '/docs')
    expect(paths).toEqual({
      packageRoot: '/opt/k', database: '/opt/db', modelCache: '/opt/m',
      entry: join('/opt/k', 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
    })
  })

  it('reports an unprepared tree instead of pretending it is ready', async () => {
    expect(await prepared('/definitely/missing/index.js')).toBe(false)
  })
})

describe('the managed server entry', () => {
  it('hands the folder, index and cache to the third-party server as environment', () => {
    const paths = resolveKnowledgePaths(config, '/docs')
    const entry = knowledgeServerEntry(config, paths, '/docs')
    expect(entry).toMatchObject({
      transport: 'stdio',
      args: [paths.entry],
      cwd: '/docs',
      env: { BASE_DIR: '/docs', DB_PATH: paths.database, CACHE_DIR: paths.modelCache, MODEL_NAME: EMBEDDING_MODEL },
      toolLoading: 'on-demand',
    })
    // The first start downloads the embedding model, so discovery is budgeted well above the default.
    expect(entry.startupTimeoutMs).toBeGreaterThanOrEqual(300_000)
  })

  it('requires the GPU-free preparation path', () => {
    const paths = resolveKnowledgePaths(config, '/docs')
    const command = prepareInvocation(
      { node: process.execPath, pnpm: '/app/pnpm.cjs', registry: '', ...paths },
      PACKAGE_SPEC,
      `${paths.packageRoot}.staging`,
    )
    // Without this flag the onnxruntime postinstall fetches a GPU runtime and hangs.
    expect(command.args).toContain('--ignore-scripts')
    expect(command.env.npm_config_ignore_scripts).toBe('true')
    expect(command.args).toContain(PACKAGE_SPEC)
  })
})
