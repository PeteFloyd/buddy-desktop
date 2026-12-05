/**
 * The assembled client imports the policy remote as a runtime value. Its
 * resolution must select the generated JavaScript, never the declaration.
 *
 * `lib/` is build output and absent from a clean checkout, so this case asserts
 * the declared export map everywhere and the runtime payload only where the
 * generated module exists. The runtime half is therefore covered by
 * `.forge/build-check.sh`, which generates Typert, compiles the imported
 * packages and runs this file — a separate gate from `.forge/ci.sh`, recorded
 * on its own so a clean snapshot still proves the subpath resolves to real JS.
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const manifestPath = require.resolve('@deepseek-ai/dsh-knowledge-policy/package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
  exports?: Record<string, { types?: string; default?: string }>
}
const generated = join(dirname(manifestPath), 'lib', 'typert.remote-client.js')

const skillPlazaManifestPath = require.resolve('@deepseek-ai/dsh-skill-plaza/package.json')
const skillPlazaManifest = JSON.parse(readFileSync(skillPlazaManifestPath, 'utf8')) as {
  exports?: Record<string, { types?: string; default?: string }>
}
const skillPlazaGenerated = join(dirname(skillPlazaManifestPath), 'lib', 'typert.remote-client.js')

const knowledgeLocalManifestPath = require.resolve('@deepseek-ai/dsh-knowledge-local/package.json')
const knowledgeLocalManifest = JSON.parse(readFileSync(knowledgeLocalManifestPath, 'utf8')) as {
  exports?: Record<string, { types?: string; default?: string }>
}
const knowledgeLocalGenerated = join(dirname(knowledgeLocalManifestPath), 'lib', 'typert.remote-client.js')

const pluginSyncManifestPath = require.resolve('@deepseek-ai/dsh-plugin-sync/package.json')
const pluginSyncManifest = JSON.parse(readFileSync(pluginSyncManifestPath, 'utf8')) as {
  exports?: Record<string, { types?: string; default?: string }>
}
const pluginSyncGenerated = join(dirname(pluginSyncManifestPath), 'lib', 'typert.remote-client.js')

describe('plugin sync remote export map', () => {
  it('declares the remote and typert subpaths for the generated modules', () => {
    expect(pluginSyncManifest.exports?.['./remote']).toEqual({
      types: './lib/typert.remote-client.d.ts',
      default: './lib/typert.remote-client.js',
    })
    expect(pluginSyncManifest.exports?.['./typert']).toEqual({
      types: './lib/typert.host.d.ts',
      default: './lib/typert.host.js',
    })
    // The generated Remote references the public types subpath, so a missing
    // export would resolve to no declarations at all.
    expect(pluginSyncManifest.exports?.['./types']).toEqual({
      types: './lib/types/types.d.ts',
      default: './lib/types/types.js',
    })
  })

  it.skipIf(!existsSync(pluginSyncGenerated))('imports the generated payload, not the declaration', async () => {
    const { default: pluginSyncRemote } = await import('@deepseek-ai/dsh-plugin-sync/remote')
    expect(pluginSyncRemote).toBeDefined()
    expect(Object.keys(pluginSyncRemote as object)).toContain('spec')
  })
})

describe('knowledge local remote export map', () => {
  it('declares the remote subpath for the generated runtime module', () => {
    expect(knowledgeLocalManifest.exports?.['./remote']).toEqual({
      types: './lib/typert.remote-client.d.ts',
      default: './lib/typert.remote-client.js',
    })
    expect(knowledgeLocalManifest.exports?.['./typert']).toEqual({
      types: './lib/typert.host.d.ts',
      default: './lib/typert.host.js',
    })
  })

  it.skipIf(!existsSync(knowledgeLocalGenerated))('imports the generated payload, not the declaration', async () => {
    const { default: knowledgeLocalRemote } = await import('@deepseek-ai/dsh-knowledge-local/remote')
    expect(knowledgeLocalRemote).toBeDefined()
    expect(Object.keys(knowledgeLocalRemote as object)).toContain('spec')
  })
})

describe('skill plaza remote export map', () => {
  it('declares the remote subpath for the generated runtime module', () => {
    expect(skillPlazaManifest.exports?.['./remote']).toEqual({
      types: './lib/typert.remote-client.d.ts',
      default: './lib/typert.remote-client.js',
    })
    expect(skillPlazaManifest.exports?.['./typert']).toEqual({
      types: './lib/typert.host.d.ts',
      default: './lib/typert.host.js',
    })
  })

  it.skipIf(!existsSync(skillPlazaGenerated))('imports the generated payload, not the declaration', async () => {
    const { default: skillPlazaRemote } = await import('@deepseek-ai/dsh-skill-plaza/remote')
    expect(skillPlazaRemote).toBeDefined()
    expect(Object.keys(skillPlazaRemote as object)).toContain('spec')
  })
})

describe('policy remote export map', () => {
  it('declares the remote subpath for the generated runtime module', () => {
    expect(manifest.exports?.['./remote']).toEqual({
      types: './lib/typert.remote-client.d.ts',
      default: './lib/typert.remote-client.js',
    })
  })

  it.skipIf(!existsSync(generated))('imports the generated payload, not the declaration', async () => {
    const { default: policySourceRemote } = await import('@deepseek-ai/dsh-knowledge-policy/remote')
    expect(policySourceRemote).toBeDefined()
    expect(Object.keys(policySourceRemote as object)).toContain('spec')
  })
})
