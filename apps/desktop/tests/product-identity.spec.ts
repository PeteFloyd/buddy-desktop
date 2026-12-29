/**
 * Shanqiao's installer and protocol identity must never coincide with the
 * legacy DeepSeek Harness one: Windows keys install records, protocols and
 * uninstall cleanup by that identity, and both products run side by side.
 */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { PRODUCT_APP_ID, PRODUCT_NAME, PRODUCT_SCHEME } from '../scripts/desktop-product-identity.mjs'
import { resolveDesktopAppId } from '../scripts/desktop-release-environment.mjs'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'
import sharp from 'sharp'

/** Assets the NSIS welcome/uninstall pages rasterize into the installer UI. */
const BITMAP_ASSETS = ['brand', 'brand-2x', 'brand-dark', 'brand-dark-2x', 'uninstaller-sidebar']


it('ships a 164×314 opaque white uninstaller sidebar without text', async () => {
  const image = sharp(readFileSync(new URL('../installer/assets/uninstaller-sidebar.png', import.meta.url)))
  const metadata = await image.metadata()
  expect(metadata.format).toBe('png')
  expect([metadata.width, metadata.height]).toEqual([164, 314])
  const pixels = await image.ensureAlpha().raw().toBuffer()
  expect(pixels.length).toBe(164 * 314 * 4)
  expect(pixels.every(value => value === 255)).toBe(true)
})

it('publishes one Shanqiao identity for installer, shortcuts and protocol', () => {
  expect(PRODUCT_NAME).toBe('山桥AI平台')
  expect(PRODUCT_APP_ID).toBe('com.shanqiao.ai-platform')
  expect(PRODUCT_SCHEME).toBe('shanqiao')
  // Neither the appId nor the scheme may be one the Phase 1 installer already owns.
  expect(PRODUCT_APP_ID).not.toBe('com.deepseek.dsh')
  expect(PRODUCT_SCHEME).not.toBe('dsh')
})

it('defaults to the Shanqiao identity and still refuses a malformed override', () => {
  expect(resolveDesktopAppId({})).toBe(PRODUCT_APP_ID)
  for (const id of ['com.deepseek.dsh', 'COM.DEEPSEEK.HARNESS']) {
    expect(() => resolveDesktopAppId({ DSH_DESKTOP_APP_ID: id })).toThrow(/reserved/u)
  }
  expect(resolveDesktopAppId({ DSH_DESKTOP_APP_ID: '  ' })).toBe(PRODUCT_APP_ID)
  expect(() => resolveDesktopAppId({ DSH_DESKTOP_APP_ID: 'not-a-bundle-id' })).toThrow(/reverse-DNS/u)
  expect(resolveDesktopAppId({ DSH_DESKTOP_APP_ID: 'com.example.other' })).toBe('com.example.other')
})

it('packages under the Shanqiao name, protocol and artifact stem', () => {
  const config = createElectronBuilderConfig({
    DSH_DESKTOP_TARGET_PLATFORM: 'win32',
    DSH_DESKTOP_TARGET_ARCH: 'x64',
    DSH_DESKTOP_UNSIGNED: '1',
  }, 'win32', 'x64')
  expect(config.productName).toBe(PRODUCT_NAME)
  expect(config.appId).toBe(PRODUCT_APP_ID)
  expect(config.protocols).toEqual([{ name: PRODUCT_NAME, schemes: [PRODUCT_SCHEME] }])
  const macro = (name: string): string => '$' + `{${name}}`
  // The downloaded file names the product itself (§4), and one module owns it.
  expect(config.artifactName).toBe(`${PRODUCT_NAME}-${macro('version')}-${macro('os')}-${macro('arch')}-unsigned.${macro('ext')}`)
  expect(config.nsis.uninstallDisplayName).toBe(macro('productName'))
})

it('installs and removes the CLI under the same Shanqiao owner key and mutex', () => {
  // A split here either displaces the legacy dsh PATH entry on install or
  // leaves Shanqiao's entry behind on uninstall.
  const installer = readFileSync(new URL('../scripts/command-path.ps1', import.meta.url), 'utf8')
  const uninstaller = readFileSync(new URL('../scripts/uninstall-registration.ps1', import.meta.url), 'utf8')
  const nsis = readFileSync(new URL('../installer/uninstall.nsh', import.meta.url), 'utf8')
  const ownerKey = /-OwnerKey '([^']+)'/u.exec(installer)?.[1]
  expect(ownerKey).toBe('Software\\ShanqiaoAIPlatform\\Command')
  expect(installer).toContain('Global\\ShanqiaoAIPlatform.Command.')
  expect(uninstaller).toContain('Global\\ShanqiaoAIPlatform.Command.')
  expect(nsis).toContain(`!define /ifndef DSH_COMMAND_OWNER_KEY "${ownerKey}"`)
  expect(nsis).toContain('!define /ifndef DSH_PROTOCOL_KEY "Software\\Classes\\shanqiao"')
  // No script may address the legacy product's owner key or protocol at all.
  expect(installer).not.toContain('Software\\DeepSeekHarness')
  expect(uninstaller).not.toContain('Software\\DeepSeekHarness')
  expect(nsis).not.toContain('Software\\DeepSeekHarness')
})

it('prepares every installer bitmap the welcome and uninstall pages load', () => {
  // AC-01 names the bitmap brand on both the light and dark welcome pages; the
  // assets themselves were re-rendered as the Shanqiao lockup, and this pins the
  // pipeline that turns them into the NSIS bitmaps.
  const prepare = readFileSync(new URL('../scripts/prepare-windows-installer.ps1', import.meta.url), 'utf8')
  const pages = readFileSync(new URL('../installer/pages.nsh', import.meta.url), 'utf8')
  for (const asset of BITMAP_ASSETS) expect(prepare).toContain(`'${asset}'`)
  // The welcome page must keep selecting a light and a dark bitmap.
  expect(pages).toContain('StrCpy $5 "brand"')
  expect(pages).toContain('StrCpy $5 "brand-dark"')
})

it('keeps both home trees out of Electron cache cleanup and rejects uninstaller launch candidates', () => {
  const script = readFileSync(new URL('../installer/uninstall.nsh', import.meta.url), 'utf8')
  const data = readFileSync(new URL('../installer/uninstall-data.h', import.meta.url), 'utf8')
  const cli = readFileSync(new URL('../cli/dsh.cmd', import.meta.url), 'utf8')
  expect(script.match(/ReadEnvStr \$UnHome \w+/gu)).toEqual(Array(2).fill('ReadEnvStr $UnHome SHANQIAO_HOME'))
  expect(script.match(/StrCpy \$UnTarget .+/gu)).toEqual([
    'StrCpy $UnTarget "$APPDATA\\${PRODUCT_FILENAME}"', 'StrCpy $UnTarget "$APPDATA\\${APP_PACKAGE_NAME}"',
    'StrCpy $UnTarget "$LOCALAPPDATA\\${DSH_UPDATER_CACHE_NAME}"',
  ])
  expect(data).toContain('if (value.empty()) value = L"~/.shanqiao"')
  expect(data).toContain('GetEnvironmentVariableW(L"USERPROFILE"')
  expect(data).toContain('Contains(path, home) || Contains(home, path)')
  expect(data).not.toContain('L"DSH_HOME"')
  expect(data).toContain('{protectedRoot, L"~/.shanqiao", L"~/.dsh"}')
  const shared = readFileSync(new URL('../../desktop-host/src/data-root.ts', import.meta.url), 'utf8')
  const key = 'Software\\\\Shanqiao\\\\AIPlatform\\\\ProtectedHomes'
  expect(shared).toContain(`HKCU\\\\${key}`)
  expect(data).toContain(`RegOpenKeyExW(HKEY_CURRENT_USER, L"${key}"`)
  expect(data).toContain('CheckRecordedHomes(key, path)')
  const preflight = readFileSync(new URL('../installer/path.nsh', import.meta.url), 'utf8')
  expect(preflight).toContain('ReadEnvStr $1 SHANQIAO_HOME')
  expect(preflight).toContain('::InstallerCheckHome(w "$InstallerPath", w r1)')
  for (const file of ['window-frame.cpp', 'uninstall-report.h', 'uninstall-data.h']) {
    expect(readFileSync(new URL(`../installer/${file}`, import.meta.url), 'utf8')).toContain('CheckHomeSeparation(path, protectedRoot)')
  }
  expect(cli).toContain('"%DSH_CANDIDATE:~0,9%"=="Uninstall"')
  expect(cli).not.toContain('山桥')
})
