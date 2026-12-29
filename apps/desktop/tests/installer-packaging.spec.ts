import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { join } from 'node:path'
import { readInstallerLocales } from '../scripts/installer-locales.mjs'
import { tmpdir } from 'node:os'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Arch, Platform } from 'electron-builder'
import { AppInfo, Packager } from 'app-builder-lib'
import { expandMacro } from 'app-builder-lib/out/util/macroExpander.js'
import { describe, expect, it, vi } from 'vitest'

const { execute, write } = vi.hoisted(() => ({ execute: vi.fn(async () => undefined), write: vi.fn(async () => undefined) }))
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), writeFile: write,
}))

describe('installer preparation preserves application dependencies', () => {
  it('stages a local Linux AppImage with a named executable and no publish provider', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.shanqiao.ai-platform', DSH_DESKTOP_UNSIGNED: '1' }, 'linux', 'x64')
    expect(config).toMatchObject({ toolsets: { appimage: '1.0.3' }, linux: { syncDesktopName: true, target: ['AppImage'], executableName: 'shanqiao-ai-platform', executableArgs: [] }, publish: null })
    expect(config.files).toContainEqual(expect.objectContaining({ to: 'dsh' }))
    expect(config.files).toContainEqual(expect.objectContaining({ to: 'dsh/node_modules' }))
    expect(config.extraResources).not.toContainEqual(expect.objectContaining({ to: 'dsh' }))
    expect(config.directories.output).toContain('linux-x64')
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { desktopName: string }
    expect(manifest.desktopName).toBe('shanqiao-ai-platform.desktop')
    expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
  })

  it.skipIf(process.platform === 'win32').each([0, 1])('passes Linux sandbox fallback flags only for a failed namespace probe (%i)', async (status) => {
    const { generateAppRunScript } = await import('app-builder-lib/out/targets/appimage/appImageUtil.js')
    const appDir = mkdtempSync(join(tmpdir(), 'dsh-apprun-'))
    try {
      const launcher = generateAppRunScript({ ExecutableName: 'shanqiao-ai-platform', DesktopFileName: 'shanqiao-ai-platform.desktop', ProductFilename: '山桥AI平台', ProductName: '山桥AI平台', ResourceName: 'shanqiao-ai-platform' })
      writeFileSync(join(appDir, 'AppRun'), launcher)
      writeFileSync(join(appDir, 'unshare'), `#!/bin/sh\nexit ${status}\n`, { mode: 0o755 })
      writeFileSync(join(appDir, 'shanqiao-ai-platform'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
      const output = execFileSync('bash', [join(appDir, 'AppRun'), 'shanqiao://open'], {
        env: { ...process.env, APPDIR: appDir, APPIMAGE_EXIT_AFTER_INSTALL: '' }, encoding: 'utf8',
      })
      expect(output.trim().split('\n')).toEqual(status === 0 ? ['shanqiao://open'] : ['--no-sandbox', 'shanqiao://open'])
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it.each(['stable', 'develop', 'nightly'])('embeds the production %s feed in the Linux AppImage', async (channel) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.shanqiao.ai-platform',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production', DSH_DESKTOP_UPDATE_CHANNEL: channel,
      DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com' }, 'linux', 'x64')
    expect(config).toMatchObject({ toolsets: { appimage: '1.0.3' }, appId: 'com.shanqiao.ai-platform', extraMetadata: { dshDesktopUpdateChannel: channel },
      publish: [{ provider: 'generic', url: 'https://download.deepseek.com/dsh-desk/feeds/linux-x64/', channel }] })
  })

  it('keeps native wide strings independent of the compiler code page', () => {
    const directory = new URL('../installer/', import.meta.url)
    const files = readdirSync(directory).filter(name => /\.(?:h|cpp)$/u.test(name))
    expect(files.length).toBeGreaterThan(0)
    const nonAscii: string[] = []
    for (const file of files) {
      const source = readFileSync(new URL(file, directory), 'utf8')
      for (const literal of source.matchAll(/L"(?:\\[\s\S]|[^"\\])*"/gu)) {
        if (/[^\x00-\x7f]/u.test(literal[0])) nonAscii.push(file)
      }
    }
    expect(nonAscii).toEqual([])
    const compiler = readFileSync(new URL('../scripts/prepare-windows-installer.ps1', import.meta.url), 'utf8')
    expect(compiler).toMatch(/cl \/nologo \/utf-8 /u)
  })

  it.each(['win32', 'darwin'] as const)('rejects a missing production policy before signing on %s', async (platform) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    expect(() => createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://test.example.com',
    }, platform, 'x64')).toThrow('DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN')
  })
  it.each(['win32', 'darwin'] as const)('preserves installer metadata and dependency ownership on %s', async (platform) => {
    execute.mockClear()
    write.mockClear()
    const env = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: platform,
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: platform === 'win32' ? '1' : '0',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
      DOWNLOAD_TEST_ORIGIN: 'https://desktop-updates.example.com', DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    try {
      const { createElectronBuilderConfig } = await import('../electron-builder.config.mjs')
      const config = createElectronBuilderConfig(env, platform, 'x64')
      expect(config).not.toHaveProperty('toolsets')
      const metadataPackager = new Packager({ projectDir: tmpdir() })
      const metadata: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
      Object.defineProperties(metadataPackager, {
        config: { value: config },
        metadata: { value: metadata },
      })
      const appInfo = new AppInfo(metadataPackager, undefined)
      expect(appInfo.companyName).toBe('Hangzhou DeepSeek Artificial Intelligence Co., Ltd.')
      expect(appInfo.copyright).toBe(`Copyright © ${new Date().getFullYear()} 山桥AI平台`)
      if (platform === 'win32') {
        expect(expandMacro(config.nsis.uninstallDisplayName, null, appInfo, {}, false)).toBe('山桥AI平台')
        expect(config.nsis.installerLanguages).toEqual(readInstallerLocales().map(locale => locale.id))
      }
      const aboutIcon = config.extraResources.find(resource => resource.to === 'icon.png')
      expect(aboutIcon).toBeDefined()
      expect(readFileSync(aboutIcon!.from)).toEqual(readFileSync(new URL('../resources/icon-windows.png', import.meta.url)))
      // Only the Windows package carries the tray bitmaps; macOS keeps the Dock.
      const trayIcon = config.extraResources.find(resource => resource.to === 'tray.ico')
      if (platform === 'win32') {
        expect(readFileSync(trayIcon!.from)).toEqual(readFileSync(new URL('../resources/tray-windows.ico', import.meta.url)))
      } else {
        expect(trayIcon).toBeUndefined()
      }
      const packager = new Packager({ projectDir: tmpdir() })
      // A foreign source-build target avoids rebuilding modules; the real dependency ownership decision still runs.
      Object.defineProperties(packager, {
        config: { value: { beforeBuild: config.beforeBuild, buildDependenciesFromSource: true } },
        framework: { value: { isNpmRebuildRequired: true, version: '42.0.0' } },
        appInfo: { value: { type: 'module' } },
      })
      vi.spyOn(packager, 'getWorkspaceRoot').mockResolvedValue(tmpdir())
      await packager.installAppDependencies(process.platform === 'win32' ? Platform.LINUX : Platform.WINDOWS, Arch.x64)
      expect(packager.areNodeModulesHandledExternally).toBe(false)
      expect(execute).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
      expect(write).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
      if (platform === 'win32') {
        expect(write).toHaveBeenCalledWith(expect.stringMatching(/installer-ui[\\/]strings\.nsh$/u),
          expect.stringContaining('LangString INSTALLER_INSTALL ${LANG_JAPANESE}'), 'utf8')
      }
    } finally {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    }
  })

  it('names unsigned Windows artifacts so they cannot pass for release builds', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'win32', 'x64')
    expect(config.artifactName).toBe('山桥AI平台-${version}-${os}-${arch}-unsigned.${ext}')
    expect(config.productName).toBe('山桥AI平台')
    // Shanqiao must not share the legacy DSH protocol or install record.
    expect(config.protocols).toEqual([{ name: '山桥AI平台', schemes: ['shanqiao'] }])
  })

  it('embeds the Buddy gateway origin in the packaged application metadata', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
      BUDDY_AUTH_ORIGIN: 'https://gateway.example.com',
      BUDDY_UPDATE_PUBLIC_KEY: generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    }, 'win32', 'x64')
    expect(config.extraMetadata).toMatchObject({ dshBuddyAuthOrigin: 'https://gateway.example.com' })
  })

  it('packages every preload entry point the shell loads', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const sourceDirectory = new URL('../src/', import.meta.url)
    const referenced = new Set<string>()
    for (const entry of readdirSync(sourceDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      for (const match of readFileSync(new URL(entry.name, sourceDirectory), 'utf8').matchAll(/preload-[a-z-]+\.cjs/gu)) referenced.add(match[0])
    }
    expect(referenced.size).toBeGreaterThan(0)
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://harness-test.deepseek.com',
      DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
    }, 'darwin', 'arm64')
    const packaged = new Set(config.files.filter((entry): entry is string => typeof entry === 'string'))
    for (const name of referenced) expect(packaged.has(`lib/${name}`)).toBe(true)
  })
})
