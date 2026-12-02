/** Recompile the public NSIS recipe on a private Linux workstation. */
import { execFileSync } from 'node:child_process'
import { chmod, copyFile, link, lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { fileHash, NSIS_ARCHIVE_SHA256 } from './nsis-replay-kit.mjs'
import { validPrivateSsoFile } from './private-sso-config.mjs'


async function inventory(dir, prefix = '') {
  const paths = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = prefix + entry.name
    if (!/^[A-Za-z0-9._/-]+$/u.test(name) || entry.name.startsWith('.')) throw new Error('Invalid kit entry')
    if (entry.isDirectory()) paths.push(...await inventory(join(dir, entry.name), name + '/'))
    else if (entry.isFile()) paths.push(name)
    else throw new Error('Kit contains a link or special file')
  }
  return paths
}

/** @param {object} options Kit and pinned source/manifest identities, compiler archive, destination and optional private file. @returns {Promise<string>} Installer SHA-256. */
export async function replayNsis({ kit, source, manifest, compiler, sevenZip = '7z', output, config }) {
  if (process.platform !== 'linux') throw new Error('NSIS replay requires Linux')
  kit = await realpath(kit)
  output = join(await realpath(dirname(resolve(output))), basename(resolve(output)))
  if (!output.endsWith('.exe') || output.startsWith(kit + sep) || /["$\r\n\\]/u.test(kit + output)) throw new Error('Invalid output or kit path')
  if (config && !output.endsWith('-internal.exe')) throw new Error('Private output must end in -internal.exe')
  const manifestFile = join(kit, 'manifest.json')
  if (!/^[0-9a-f]{64}$/u.test(manifest) || await fileHash(manifestFile) !== manifest) throw new Error('Manifest hash mismatch')
  const recipe = JSON.parse(await readFile(manifestFile, 'utf8'))
  if (recipe.format !== 1 || recipe.compiler !== 'nsis-3.0.4.1' || !/^[0-9a-f]{40}$/u.test(source) || recipe.source !== source) throw new Error('Source or compiler mismatch')
  const names = (await inventory(kit)).filter(name => name !== 'manifest.json').sort()
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(recipe.files).sort())) throw new Error('Kit inventory mismatch')
  for (const name of names) {
    if (await fileHash(join(kit, name)) !== recipe.files[name]) throw new Error('Input hash mismatch: ' + name)
  }
  compiler ??= join(kit, 'toolchain', 'nsis-3.0.4.1.7z')
  if (await fileHash(compiler) !== NSIS_ARCHIVE_SHA256) throw new Error('NSIS archive hash mismatch')
  const temp = await mkdtemp(join(dirname(output), '.nsis-replay-'))
  try {
    const staged = join(temp, 'output.exe')
    const tool = join(temp, 'nsis')
    execFileSync(sevenZip, ['x', '-y', '-o' + tool, resolve(compiler)], { stdio: 'ignore' })
    if (config) {
      const stat = await lstat(config)
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 65536) throw new Error('Expected a private regular config file of at most 64 KiB')
      const privateFile = join(temp, 'config')
      await copyFile(config, privateFile)
      if (!validPrivateSsoFile(privateFile)) throw new Error('Invalid desktop-direct config')
      recipe.defines.BUDDY_PRIVATE_SSO_FILE = privateFile
    }
    const expand = value => String(value).replaceAll('@BUDDY_KIT@', () => kit).replaceAll('@BUDDY_OUTPUT@', () => staged)
    const args = [...(recipe.warningsAsErrors ? ['-WX'] : []), '-INPUTCHARSET', 'UTF8']
    for (const [name, value] of Object.entries(recipe.defines)) {
      const escaped = expand(value).replace(/\r\n|\r|\n/gu, ' ').replace(/\$(?![{(])/gu, '$$$$').replace(/"/gu, '$\\"')
      args.push(value === null ? '-D' + name : '-D' + name + '=' + escaped)
    }
    for (const [key, values] of Object.entries(recipe.commands)) {
      for (const value of [].concat(values)) args.push('-X' + key + ' ' + expand(value))
    }
    const script = expand(await readFile(join(kit, 'installer.nsi'), 'utf8'))
    // Only public source inputs and file paths reach makensis. The private config is a binary File operand.
    execFileSync(join(tool, 'linux/makensis'), [...args, '-'], {
      input: script, cwd: join(kit, 'templates'), env: { PATH: process.env.PATH, LANG: 'C.UTF-8', NSISDIR: tool },
      stdio: ['pipe', 'ignore', 'inherit'],
    })
    await chmod(staged, config ? 0o600 : 0o644)
    const digest = await fileHash(staged)
    await link(staged, output)
    return digest
  } finally { await rm(temp, { recursive: true, force: true }) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries(['kit', 'source', 'manifest', 'compiler', 'sevenZip', 'output', 'config'].map(k => [k, { type: 'string' }])) })
    for (const k of ['kit', 'source', 'manifest', 'output']) if (!values[k]) throw new Error('Missing --' + k)
    console.log('Installer SHA-256 ' + await replayNsis(values))
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
