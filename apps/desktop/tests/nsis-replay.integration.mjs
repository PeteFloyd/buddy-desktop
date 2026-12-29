/** Full final NSIS fixture. Run with the checksum-verified compiler/resources and a full 7z executable. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile, rename, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { captureNsisKit, fileHash } from '../scripts/nsis-replay-kit.mjs'
import { replayNsis } from '../scripts/nsis-replay.mjs'
import { installWindowsDirectoryInstaller } from '../scripts/windows-directory-installer.mjs'
import { readInstallerLocales, renderInstallerStrings } from '../scripts/installer-locales.mjs'

const [compilerArg, resourcesArg, sevenArg] = process.argv.slice(2)
if (!compilerArg || !resourcesArg || !sevenArg) throw new Error('Pass nsis-3.0.4.1.7z, nsis-resources-3.4.1.7z and a full 7z binary')
const compiler = resolve(compilerArg), resources = resolve(resourcesArg), sevenZip = resolve(sevenArg)
assert.equal(await fileHash(compiler), '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa')
assert.equal(await fileHash(resources), '593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103')
const base = await mkdtemp(join(tmpdir(), 'shanqiao-nsis-test-'))
const desktop = join(base, 'desktop'), kit = join(base, 'kit'), output = join(base, 'artifacts')
const source = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const repoDesktop = resolve(import.meta.dirname, '..')
const ui = join(desktop, '.desktop-build', 'targets', 'win-x64', 'installer-ui')
await mkdir(ui, { recursive: true })
await mkdir(output)
for (const [archive, dir] of [[compiler, 'nsis'], [resources, 'res']]) {
  execFileSync(sevenZip, ['x', '-y', '-o' + join(base, dir), archive], { stdio: 'ignore' })
}
const nsis = join(base, 'nsis'), plugins = join(base, 'res/plugins/x86-unicode')
const bitmap = join(nsis, 'Contrib/Graphics/Wizard/nsis3-metro.bmp')
const icon = join(nsis, 'Contrib/Graphics/Icons/modern-install.ico')
const locales = readInstallerLocales()
await writeFile(join(ui, 'strings.nsh'), renderInstallerStrings(locales))
for (const name of ['brand', 'brand-2x', 'brand-dark', 'brand-dark-2x', 'uninstaller-sidebar']) await copyFile(bitmap, join(ui, name + '.bmp'))
await copyFile(join(plugins, 'StdUtils.dll'), join(ui, 'window-frame.dll'))
for (const [dir, names] of Object.entries({
  scripts: ['installer.nsh', 'restart-banner.nsh', 'installer-directories.nsh', 'private-sso-install.nsh', 'private-sso-install.ps1', 'private-sso-config.mjs'],
  installer: ['drawing.nsh', 'lifecycle.nsh', 'pages.nsh', 'path.nsh', 'theme.nsh', 'uninstall.nsh'],
})) {
  await mkdir(join(desktop, dir))
  for (const name of names) await copyFile(join(repoDesktop, dir, name), join(desktop, dir, name))
}
const toolRoot = join(base, 'sevenzip')
await mkdir(join(toolRoot, 'bin'), { recursive: true })
for (const name of ['bin/7za.exe', 'LICENSE.txt', 'COPYING']) await writeFile(join(toolRoot, name), 'synthetic ' + name)
process.env.ELECTRON_BUILDER_7ZIP_PATH = join(toolRoot, 'bin/7za.exe')
process.env.ELECTRON_BUILDER_NSIS_RESOURCES_DIR = join(base, 'res')
installWindowsDirectoryInstaller()
const require = createRequire(import.meta.url)
const templates = join(dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis')
const { NsisTarget } = require('app-builder-lib/out/targets/nsis/NsisTarget.js')
const target = Object.create(NsisTarget.prototype)
const messages = { count: 0 }
const include = join(desktop, 'scripts/installer.nsh')
Object.assign(target, { name: 'nsis', outDir: output, options: { oneClick: false, include, installerLanguages: locales.map(l => l.id) },
  packager: { config: {}, appInfo: { updaterCacheDirName: 'shanqiao-ai-platform-updater' }, resourceList: [],
    info: { buildResourcesDir: join(desktop, 'build'), cancellationToken: { cancelled: false } }, fileAssociations: [],
    getResource: async custom => custom ?? null, getTempFile: async () => join(base, ++messages.count + '-messages.nsh'), signIf: async () => {} } })
const header = await target.computeCommonInstallerScriptHeader()
const script = header + await target.computeFinalScript(await readFile(join(templates, 'installer.nsi'), 'utf8'), true, new Map())
const archive = join(output, 'app-x64.nsis.7z'), uninstaller = join(output, 'demo.__uninstaller.exe')
await writeFile(join(base, 'payload.txt'), 'synthetic application')
execFileSync(sevenZip, ['a', archive, 'payload.txt'], { cwd: base, stdio: 'ignore' })
await writeFile(uninstaller, 'synthetic uninstaller')
const defines = { APP_ID: 'com.shanqiao.ai-platform', APP_GUID: 'd991a731-b7c7-4967-b771-ced3f66898bb', UNINSTALL_APP_KEY: 'ShanqiaoFixture',
  PRODUCT_NAME: '山桥AI平台', PRODUCT_FILENAME: '山桥AI平台', APP_FILENAME: '山桥AI平台', APP_DESCRIPTION: 'Synthetic fixture',
  VERSION: '1.2.3', PROJECT_DIR: desktop, BUILD_RESOURCES_DIR: join(desktop, 'build'), APP_PACKAGE_NAME: 'shanqiao-ai-platform',
  APP_64: archive, APP_64_NAME: 'app-x64.nsis.7z', APP_64_HASH: await fileHash(archive, 'sha512'), APP_64_UNPACKED_SIZE: '1',
  APP_INSTALLER_STORE_FILE: 'shanqiao-ai-platform-updater\\installer.exe', COMPRESSION_METHOD: '7z', SHORTCUT_NAME: '山桥AI平台',
  UNINSTALL_DISPLAY_NAME: '山桥AI平台', INSTALL_MODE_PER_ALL_USERS_REQUIRED: null, COMPRESS: 'auto',
  MUI_ICON: icon, MUI_UNICON: icon, MUI_WELCOMEFINISHPAGE_BITMAP: join(ui, 'uninstaller-sidebar.bmp'),
  MUI_UNWELCOMEFINISHPAGE_BITMAP: join(ui, 'uninstaller-sidebar.bmp'), UNINSTALLER_OUT_FILE: uninstaller, ESTIMATED_SIZE: '1' }
const commands = { OutFile: '"' + join(output, 'public.exe') + '"', VIProductVersion: '1.2.3.0', Unicode: true, SetCompressor: 'zlib',
  VIAddVersionKey: ['ProductName', 'FileDescription', 'LegalCopyright', 'FileVersion'].map(key => '/LANG=1033 ' + key + ' "山桥AI平台"') }
const capture = { kit, source, templates, desktop, output, plugins, sevenZip: toolRoot, compiler, icon, defines, commands, script, warningsAsErrors: true }
const manifest = await captureNsisKit(capture)
const options = { kit, source, manifest, sevenZip, output: join(base, 'public.exe') }
await assert.rejects(captureNsisKit({ ...capture, kit: join(base, 'bad-path'), script: script + '\n!include "D:\\foreign\\bad.nsh"' }), /Unmapped/)
await assert.rejects(captureNsisKit({ ...capture, kit: join(base, 'bad-stage'), defines: { ...defines, BUILD_UNINSTALLER: null } }), /final public/)
await assert.rejects(captureNsisKit({ ...capture, kit: join(base, 'bad-marker'), script: script + '\n; BUDDY_SYNTHETIC_PRIVATE_MARKER' }), /private NSIS/)
await assert.rejects(replayNsis({ ...options, source: 'a'.repeat(40) }), /Source/)
await assert.rejects(replayNsis({ ...options, manifest: '0'.repeat(64) }), /Manifest hash/)
const original = join(kit, 'payload/uninstaller.exe')
await rename(original, join(base, 'missing'))
await assert.rejects(replayNsis(options), /inventory/)
await writeFile(original, 'wrong')
await assert.rejects(replayNsis(options), /Input hash/)
await rename(join(base, 'missing'), original)
const marker = 'BUDDY_SYNTHETIC_PRIVATE_MARKER_' + Date.now()
const config = join(base, 'fixture.env')
const contents = 'SSO_DESKTOP_DIRECT_DEMO=1\nSSO_CLIENT_ID=fixture\nSSO_CLIENT_SECRET=' + marker + '\n'
await writeFile(config, contents, { mode: 0o600 })
const privateOutput = join(base, 'synthetic-internal.exe')
await assert.rejects(replayNsis({ ...options, config }), /internal.exe/)
await chmod(config, 0o644)
await assert.rejects(replayNsis({ ...options, config, output: privateOutput }), /private regular/)
await chmod(config, 0o600)
await writeFile(config, 'SSO_DESKTOP_DIRECT_DEMO=0\n')
await assert.rejects(replayNsis({ ...options, config, output: privateOutput }), /Invalid desktop-direct/)
await writeFile(config, contents)
await assert.rejects(replayNsis({ ...options, compiler: archive }), /archive hash/)
const publicDigest = await replayNsis(options)
const privateDigest = await replayNsis({ ...options, config, output: privateOutput })
assert.notEqual(publicDigest, privateDigest)
assert.equal((await stat(privateOutput)).mode & 0o777, 0o600)
for (const [file, label] of [[options.output, 'public'], [privateOutput, 'internal']]) {
  assert.equal((await readFile(file)).subarray(0, 2).toString(), 'MZ')
  const list = execFileSync(sevenZip, ['l', '-slt', file], { encoding: 'utf8' })
  assert.ok(list.includes('app-64.7z') && list.includes('Uninstall 山桥AI平台.exe'))
  assert.equal(list.includes('private-sso/config'), label === 'internal')
  if (label === 'internal') {
    assert.equal(execFileSync(sevenZip, ['x', '-so', file, '$PLUGINSDIR/private-sso/config'], { encoding: 'utf8' }), contents)
  } else {
    const all = execFileSync(sevenZip, ['x', '-so', file], { maxBuffer: 20000000 })
    assert.equal(all.includes(marker), false)
  }
}
console.log(JSON.stringify({ fixture: base, source, manifest, publicDigest, privateDigest, files: Object.keys(JSON.parse(await readFile(join(kit, 'manifest.json'))).files).length }))

// Exercise the actual compiled PE through the publisher and installed application's verifier.
const { generateKeyPairSync } = await import('node:crypto')
const { load } = await import('js-yaml')
const { signInstaller, verifyInstaller } = await import('../scripts/sign-internal-update.mjs')
const { writeInternalAppUpdateConfig } = await import('../scripts/internal-app-update-config.mjs')
const { readInternalUpdateSetup } = await import('../src/updates/internal-update-setup.ts')
// An isolated gateway checkout can serve the replayed PE through its actual /updates handler.
async function serveFeed(root) {
  const { pathToFileURL } = await import('node:url')
  const { createServer, AuthStore } = await import(pathToFileURL(join(root, 'src/server.ts')).href)
  const env = { BUDDY_UPDATES_DIR: base }
  const store = new AuthStore(':memory:', Date.now, { env })
  const server = createServer(store, { env })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return { origin: `http://127.0.0.1:${server.address().port}`, close() { server.close(); store.close() } }
}
const gateway = process.env.GATEWAY_ROOT ? await serveFeed(process.env.GATEWAY_ROOT) : undefined
const origin = gateway?.origin ?? 'https://gateway.example.com'
const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const exe = join(base, '山桥AI平台-1.2.3-win-x64-internal.exe')
await copyFile(privateOutput, exe)
process.resourcesPath = join(base, 'resources')
try {
  for (const channel of ['stable', 'nightly']) {
    const request = { exe, channel, out: base, publicKey }
    process.env.BUDDY_UPDATE_VERSION = '1.2.3'
    process.env.BUDDY_UPDATE_PRIVATE_KEY = keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
    const signed = await signInstaller(request)
    delete process.env.BUDDY_UPDATE_PRIVATE_KEY
    await verifyInstaller(request)
    await writeInternalAppUpdateConfig(process.resourcesPath, { channel, origin }, 'shanqiao-ai-platform-updater')
    const setup = readInternalUpdateSetup({ dshBuddyUpdatePublicKey: publicKey, dshDesktopUpdateChannel: channel }, origin, true)
    assert.equal(setup.kind, 'configured')
    const yaml = await readFile(signed.manifestPath, 'utf8')
    if (gateway) {
      const metadata = await fetch(`${origin}/updates/${channel}.yml`)
      assert.equal(metadata.status, 200)
      assert.equal(await metadata.text(), yaml)
      const binary = await fetch(`${origin}/updates/${encodeURIComponent(load(yaml).files[0].url)}`)
      assert.equal(binary.status, 200)
      assert.deepEqual(Buffer.from(await binary.arrayBuffer()), await readFile(exe))
      console.log(`Gateway /updates/${channel}.yml and installer returned matching bytes`)
    }
    const parsed = setup.gate.readTarget(load(yaml), channel)
    assert.ok(parsed.target, parsed.problem)
    assert.deepEqual(await setup.gate.verify(exe, parsed.target), { ok: true })
    const altered = await readFile(exe)
    altered[altered.length - 1] ^= 1
    const damaged = join(base, 'damaged.exe')
    await writeFile(damaged, altered)
    assert.deepEqual(await setup.gate.verify(damaged, parsed.target), { ok: false, reason: 'sha512-mismatch' })
    console.log(`NSIS ${channel} verified ${signed.size} bytes, rejected one changed byte`)
  }
} finally {
  gateway?.close()
}
