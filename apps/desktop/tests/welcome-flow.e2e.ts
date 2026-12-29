/** Built Desktop Host acceptance; run after the repository build, without provider credentials. */

import { randomUUID } from 'node:crypto'
import { localGateway, gatewayPath } from './local-gateway.ts'
import { chromium } from 'playwright'
import { serveWebDocument } from '../src/web-document.ts'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopHostProcess } from '../src/host-process.ts'
import { connectDesktopWelcome, type DesktopWelcomeBackend } from '../src/welcome-backend.ts'
import { builtHost, prepareDesktopHome, repository } from './harness.ts'

afterEach(() => { vi.unstubAllEnvs() })

/** Render the packaged Web entry with the same boot payload the Electron preload receives. */
async function checkDesktopPage(origin: string, cookie: string, injections: readonly unknown[], artifacts: string) {
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 850 } })
    await context.grantPermissions(['local-network-access'], { origin })
    await context.addCookies([{ name: 'dsh-desktop-session', value: cookie.slice(cookie.indexOf('=') + 1), url: origin, httpOnly: true }])
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname !== '/' && !url.pathname.startsWith('/assets/')) return route.continue()
      const response = await serveWebDocument(new Request(url), join(repository, 'apps/web/dist'))
      return route.fulfill({
        status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()),
      })
    })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
    await page.addInitScript((payload) => {
      Object.assign(globalThis, {
        // The preload's protocol marker tells the browser that native sign-in already ran.
        dshDesktop: { protocolVersion: 1 },
        dshDesktopBoot: { ready: async () => payload, failed: async (message: string) => console.error(message) },
      })
    }, { injections, streamBaseUrl: origin })
    page.setDefaultTimeout(15_000)
    const capture = async (name: string) => {
      writeFileSync(join(artifacts, `${name}.txt`), await page.locator('body').innerText())
      await page.screenshot({ path: join(artifacts, `${name}.png`) })
    }
    try {
      await page.goto(origin)
      const menu = page.getByRole('button', { name: '账号菜单', exact: true })
      await menu.getByText('local', { exact: true }).waitFor()
      await page.getByText('默认工作区', { exact: true }).first().waitFor()
      await page.getByText('local-catalog-model', { exact: true }).first().waitFor()
      await page.getByText('标准模式', { exact: true }).first().waitFor()
      await page.getByText('创造 质量 品牌', { exact: true }).waitFor()
      expect(await menu.count()).toBe(1)
      expect(await page.locator('[data-desktop-onboarding]').count()).toBe(0)
      await page.getByText('企业AI平台', { exact: true }).waitFor()
      expect(await page.getByText('预览版说明', { exact: true }).count()).toBe(0)
      await capture('desktop')
      await menu.click()
      await page.getByRole('menuitem', { name: '设置', exact: true }).click()
      await page.getByRole('button', { name: '切换账号' }).waitFor()
      await capture('settings')
    } catch (error) {
      await capture('failure')
      throw error
    } finally {
      writeFileSync(join(artifacts, 'browser.log'), errors.join('\n'))
    }
  } finally { await browser.close() }
}

describe.skipIf(!existsSync(builtHost))('built Desktop welcome flow', () => {
  it.skipIf(!existsSync(gatewayPath))('selects a listed Buddy model and restores the grant across Host restarts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-welcome-'))
    let host: DesktopHostProcess | undefined
    const platform = await localGateway()
    try {
      const { project, paths } = await prepareDesktopHome(root)
      const nodeBin = join(root, 'runtime/primary-runtime/dependencies/node/bin')
      mkdirSync(nodeBin, { recursive: true })
      cpSync(process.execPath, join(nodeBin, process.platform === 'win32' ? 'node.exe' : 'node'))
      // Isolate first-use workspace creation even when the operator has a real Documents folder.
      writeFileSync(join(paths.profile, 'cordis.patch.yml'), `- id: webserver
  config:
    host: 127.0.0.1
    port: 0
- id: buddy-account
  config:
    authOrigin: ${platform.origin}
- id: workspace-controller
  config:
    documentsDirectory: ${JSON.stringify(join(root, 'Documents'))}
`)
      let cookie = ''
      let backend: DesktopWelcomeBackend
      let hostOrigin = ''
      let injections: readonly unknown[] = []
      const restart = async (): Promise<void> => {
        await host?.stop()
        host = new DesktopHostProcess(process.execPath, project, paths.profile, {
          primaryRuntime: join(root, 'runtime', 'primary-runtime'),
        })
        const { url, authenticationCookie, injections: boot } = await host.start()
        if (!boot) throw new Error('Missing desktop boot payload')
        injections = boot
        cookie = authenticationCookie
        hostOrigin = new URL(url).origin
        backend = connectDesktopWelcome(url, authenticationCookie)
      }
      const status = async () => backend.read()
      const rpc = async (method: string, args: Record<string, string> = {}) => {
        const response = await fetch(`${hostOrigin}/api/${method}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }), redirect: 'error' })
        expect(response.status).toBe(200)
        const envelope = await response.json()
        expect(envelope.result.ok).toBe(true)
        return envelope.result.value
      }
      await restart()
      expect(await status()).toMatchObject({ loggedIn: false })
      expect(await backend!.signIn('local', platform.password)).toMatchObject({ ok: true })
      expect(await status()).toMatchObject({ loggedIn: true })
      await expect.poll(async () => (await rpc('models/catalog')).default).toMatchObject({ provider: 'buddy-account', model: 'local-catalog-model' })
      await host!.stop()
      writeFileSync(join(paths.profile, 'cordis.patch.yml'),
        readFileSync(join(paths.profile, 'cordis.patch.yml'), 'utf8') + '- id: locale\n  config:\n    preference: zh\n')
      await restart()
      expect(await status()).toMatchObject({ loggedIn: true, localePreference: 'zh' })
      const citation = { docId: 'handbook', chunkId: 'section1' }
      expect(await rpc('policySource/read', citation)).toMatchObject({
        ok: false, denied: false, message: expect.stringContaining('identity-unbound'),
      })
      const artifacts = process.env.DSH_DESKTOP_UI_ARTIFACTS
      if (artifacts) await checkDesktopPage(hostOrigin, cookie, injections, artifacts)
      await rpc('buddyAccount/signOut')
      expect(await rpc('policySource/read', citation)).toMatchObject({ ok: false, denied: true })
      expect(await status()).toMatchObject({ loggedIn: false })
      // A handle left open after acknowledged teardown must not fail the update handoff.
      vi.stubEnv('NODE_OPTIONS', `--import=data:text/javascript,${encodeURIComponent(
        "process.on('message', message => { if (message?.type === 'shutdown') setInterval(() => {}, 1000) })")}`)
      await restart()
      await host!.stop(true)
    } finally {
      await host?.stop()
      await platform.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
