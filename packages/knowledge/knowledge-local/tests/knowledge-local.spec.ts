/**
 * The pinned server contract and the fixed account root: version, model,
 * environment the third-party server receives, and the one-time preparation
 * path. End-to-end library behaviour lives in `knowledge-base.host.spec.ts`.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EMBEDDING_MODEL, PACKAGE_SPEC, PLUGIN_VERSION, accountLayout, knowledgeServerEntry,
} from '../src/index.ts'

afterEach(() => { vi.unstubAllEnvs() })

const config = { documentsRoot: '', packageRoot: '', databaseRoot: '', modelCache: '', nodeExecutable: '' }

describe('pinned runtime', () => {
  it('pins the plugin version and embedding model', () => {
    expect(PLUGIN_VERSION).toBe('0.23.3')
    expect(PACKAGE_SPEC).toBe('mcp-local-rag@0.23.3')
    expect(EMBEDDING_MODEL).toBe('Xenova/all-MiniLM-L6-v2')
  })

  it('hands the account root, index and cache to the third-party server', () => {
    vi.stubEnv('DSH_HOME', join(homedir(), '.shanqiao'))
    const layout = accountLayout('employee-a')
    const entry = knowledgeServerEntry(config, {
      ...layout,
      packageRoot: join(homedir(), '.shanqiao', 'data', 'knowledge-local', 'package'),
      modelCache: join(homedir(), '.shanqiao', 'data', 'knowledge-local', 'models'),
      entry: join(homedir(), '.shanqiao', 'data', 'knowledge-local', 'package', 'node_modules', 'mcp-local-rag', 'dist', 'index.js'),
    })
    expect(entry.env.BASE_DIR).toBe(layout.librariesRoot)
    expect(entry.env.DB_PATH).toBe(layout.indexRoot)
    expect(entry.env.MODEL_NAME).toBe(EMBEDDING_MODEL)
    // Chinese notes can be meaningful below the server's 50-character default.
    expect(entry.env.CHUNK_MIN_LENGTH).toBe('1')
    // Eager: the plugin dispatches these tools itself, outside any Agent scope.
    expect(entry.toolLoading).toBe('eager')
  })

  it('uses the bundled Node executable when the desktop provides one', () => {
    const layout = accountLayout('employee-a')
    const entry = knowledgeServerEntry({ ...config, nodeExecutable: 'C:/app/node.exe' }, {
      ...layout, packageRoot: 'p', modelCache: 'm', entry: 'e',
    })
    expect(entry.command).toBe('C:/app/node.exe')
  })
})
