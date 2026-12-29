/** Capture only the public inputs of the final x64 NSIS invocation. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'

/** @param {string} file Regular input file. @param {string} algorithm Digest name. @returns {Promise<string>} Lower-case hex digest. */
export async function fileHash(file, algorithm = 'sha256') {
  const hash = createHash(algorithm)
  for await (const part of createReadStream(file)) hash.update(part)
  return hash.digest('hex')
}

/** SHA-256 pinned by the installed app-builder-lib toolchain. */
export const NSIS_ARCHIVE_SHA256 = '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa'
const kitRoot = '@BUDDY_KIT@'
const runnerPath = /[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_-]+[\\/]/u
const credentials = /(?:^|[\r\n])\s*(?:export\s+)?SSO_CLIENT_SECRET\s*=|BUDDY_SYNTHETIC_PRIVATE_MARKER/u

/** @param {object} input Final invocation, pinned tool directories and public output directory. @returns {Promise<string>} Digest of the published manifest. */
export async function captureNsisKit({ kit, source, templates, desktop, output, plugins, sevenZip, compiler, icon, compressedExtensions = [], defines, commands, script, warningsAsErrors }) {
  if (!/^[0-9a-f]{40}$/u.test(source) || defines.APP_ID !== 'com.shanqiao.ai-platform' ||
      !defines.APP_64 || !defines.UNINSTALLER_OUT_FILE || 'BUILD_UNINSTALLER' in defines || 'BUDDY_PRIVATE_SSO_FILE' in defines) {
    throw new Error('Expected the final public Shanqiao x64 installer')
  }
  if (Object.keys(defines).some(k => /SSO|SECRET|PASSWORD|TOKEN/u.test(k)) || credentials.test(script)) throw new Error('Unexpected private NSIS input')
  if (dirname(defines.APP_64) !== output || !defines.APP_64.endsWith('.nsis.7z') ||
      dirname(defines.UNINSTALLER_OUT_FILE) !== output || !defines.UNINSTALLER_OUT_FILE.endsWith('.__uninstaller.exe')) throw new Error('Unexpected payload location')
  if (await fileHash(defines.APP_64, 'sha512') !== defines.APP_64_HASH?.toLowerCase()) throw new Error('Public payload hash mismatch')
  if (await fileHash(compiler) !== NSIS_ARCHIVE_SHA256) throw new Error('NSIS compiler archive hash mismatch')
  const mapped = new Map()
  const files = {}
  await mkdir(kit, { recursive: false })
  const map = (from, to) => mapped.set(from, kitRoot + '/' + to)
  async function add(from, to) {
    if (!(await lstat(from)).isFile()) throw new Error('Expected regular public input: ' + to)
    if (/\.(?:nsh|ps1|mjs|txt)$/iu.test(to) && credentials.test(await readFile(from, 'utf8'))) throw new Error('Private marker in ' + to)
    await mkdir(dirname(join(kit, to)), { recursive: true })
    await copyFile(from, join(kit, to))
    files[to] = await fileHash(join(kit, to))
    map(from, to)
  }
  await add(compiler, 'toolchain/nsis-3.0.4.1.7z')
  map(defines.PROJECT_DIR, 'project')
  map(defines.BUILD_RESOURCES_DIR, 'project')
  for (const sub of ['', 'include']) {
    const dir = join(templates, sub)
    map(dir, sub ? 'templates/include' : 'templates')
    for (const name of await readdir(dir)) {
      if (name.endsWith('.nsh') || name === 'empty-license.txt') await add(join(dir, name), ['templates', sub, name].filter(Boolean).join('/'))
    }
  }
  const scripts = ['installer.nsh', 'restart-banner.nsh', 'installer-directories.nsh', 'private-sso-install.nsh', 'private-sso-install.ps1', 'private-sso-config.mjs']
  for (const name of scripts) await add(join(desktop, 'scripts', name), 'project/scripts/' + name)
  for (const name of ['drawing.nsh', 'lifecycle.nsh', 'pages.nsh', 'path.nsh', 'theme.nsh', 'uninstall.nsh']) {
    await add(join(desktop, 'installer', name), 'project/installer/' + name)
  }
  const ui = join(desktop, '.desktop-build', 'targets', 'win-x64', 'installer-ui')
  for (const name of ['strings.nsh', 'window-frame.dll', 'brand.bmp', 'brand-2x.bmp', 'brand-dark.bmp', 'brand-dark-2x.bmp', 'uninstaller-sidebar.bmp']) {
    await add(join(ui, name), 'ui/' + name)
  }
  for (const name of ['7za.exe', 'installSection.nsh', 'installUtil.nsh', 'uninstaller.nsh', 'allowOnlyOneInstallerInstance.nsh']) {
    await add(join(output, '.nsis-directory-installer', name), 'adapted/' + name)
  }
  for (const name of ['LICENSE.txt', 'COPYING']) await add(join(sevenZip, name), 'sevenzip/' + name)
  map(sevenZip, 'sevenzip')
  for (const name of ['EmbedHTML', 'INetC', 'SpiderBanner', 'StdUtils', 'UAC', 'WinShell', 'nsProcess', 'nsis7z', 'nsisunz']) {
    await add(join(plugins, name + '.dll'), 'plugins/' + name + '.dll')
  }
  map(plugins, 'plugins')
  await add(defines.APP_64, 'payload/app-64.7z')
  await add(defines.UNINSTALLER_OUT_FILE, 'payload/uninstaller.exe')
  if (!icon || !icon.toLowerCase().endsWith('.ico')) throw new Error('Expected the generated Windows icon')
  await add(icon, 'ui/installer.ico')
  for (const match of script.matchAll(/^!include "([^"\r\n]+-messages\.nsh)"\s*$/gmu)) {
    const path = match[1]
    if (!/^[a-z0-9]+-messages\.nsh$/u.test(basename(path)) || !(await readFile(path, 'utf8')).split(/\r?\n/u)
      .every(line => !line || /^LangString \w+ \d+ ".*"$/u.test(line))) throw new Error('Unexpected generated translations')
    await add(path, 'messages/' + basename(path))
  }
  const resources = join(output, 'win-unpacked', 'resources')
  let mediaCount = 0
  for (const match of script.matchAll(/^\s*File "\/oname=\$INSTDIR\\[^"\r\n]+" "([^"\r\n]+)"\s*$/gmu)) {
    const file = match[1]
    const inside = relative(resources, file)
    if (!inside || inside.split(sep).includes('..') || isAbsolute(inside) || !compressedExtensions.includes(extname(file))) {
      throw new Error('Unexpected external payload resource')
    }
    await add(file, 'media/' + mediaCount++ + extname(file))
  }
  // Replace complete paths only. A new generator input requires an explicit capture rule.
  const normalize = value => {
    if (typeof value !== 'string') return value
    const result = mapped.get(value) ?? value.replace(/"([^"\r\n]+)"/gu, (all, path) => mapped.has(path) ? '"' + mapped.get(path) + '"' : all)
    if (runnerPath.test(result) || /(?:^|[\s"'=])\/(?:home|tmp|Users|private|opt|usr|mnt)\//mu.test(result) || credentials.test(result)) {
      throw new Error('Unmapped or private NSIS value')
    }
    return result
  }
  const safeDefines = Object.fromEntries(Object.entries(defines).map(([k, v]) => [k, normalize(v)]))
  safeDefines.INSTALLER_BUILD_DIR = kitRoot + '/ui'
  const safeCommands = {}
  for (const [k, v] of Object.entries(commands)) {
    if (!['OutFile', 'VIProductVersion', 'VIAddVersionKey', 'Unicode', 'SetCompressor', 'SetCompress'].includes(k)) throw new Error('Unknown NSIS command ' + k)
    safeCommands[k] = k === 'OutFile' ? '"@BUDDY_OUTPUT@"' : Array.isArray(v) ? v.map(normalize) : normalize(v)
  }
  const nsi = join(kit, 'installer.nsi')
  await writeFile(nsi, normalize(script))
  files['installer.nsi'] = await fileHash(nsi)
  const manifest = join(kit, 'manifest.json')
  await writeFile(manifest, JSON.stringify({ format: 1, source, compiler: 'nsis-3.0.4.1', warningsAsErrors, defines: safeDefines, commands: safeCommands, files }, null, 2) + '\n')
  return fileHash(manifest)
}
