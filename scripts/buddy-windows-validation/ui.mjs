/** Installed Electron → real desktop profile → gateway → real tool acceptance. Windows only. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile, appendFile, readdir, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { startGateway } from './gateway.mjs'
import { writeDocuments } from './fixtures.mjs'
import { probeInstalledCli } from './cli-probe.mjs'
import { readSsoLogs, verifySsoAttempts } from './sso-log.mjs'
import { verifyInstalledSyntheticConfig } from './synthetic-sso.mjs'

assert.equal(process.platform, 'win32', 'This runner requires native Windows, not Wine')
const root = process.env.VALIDATION_ROOT
const evidence = join(root, 'evidence')
const executable = process.env.PRODUCT_EXE
const home = process.env.SHANQIAO_HOME
const ssoMode = process.env.SSO_MODE ?? 'desktop_direct_demo'
assert.ok(['server_delegated', 'desktop_direct_demo'].includes(ssoMode), 'SSO validation mode must be explicit')
const defaultModelId = 'DeepSeek-V4.1-Flash-1017'
const internalInstaller = process.env.INSTALLATION_MODE === 'installer_internal'
const script = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(process.env.PLAYWRIGHT_ROOT, 'package.json'))
const { chromium } = require('playwright')
await mkdir(evidence, { recursive: true })
await writeFile(join(root, 'firewall-rule.txt'), `BuddyValidation-${process.pid}`)
const report = {
  status: 'running',
  ssoMode,
  configurationDelivery: internalInstaller ? 'installer_internal; no pre-import' : 'historical companion import',
  entry: 'Installed Chinese EXE; unmodified Electron main and desktop profile; Playwright CDP renderer',
  substitutes: ['Company IdP HTTP server', 'HQ HTTP server', 'OpenAI-compatible model HTTP server'],
  gaps: ['真实公司SSO/HQ/模型由负责人另验', ...(ssoMode === 'desktop_direct_demo' ? ['本机直连为显式内测模式，网关暂信客户端身份，未验证公司签名'] : []), '同一EXE覆盖安装不等于跨版本升级，另见生命周期工作流', '本工作流只验证旧配置/项目标记，真实旧DSH共存另见生命周期工作流', 'Midscene/Stagehand未配置，本轮使用Playwright和Windows UIAutomation'],
  cases: [],
}
let gateway, child, browser, page, launchNumber = 0
let offline = false
let sessionA
let personalLibraryId
let blankSessionKey
let sessionB
let processWatch
const processHistory = join(evidence, 'installed-process-history.jsonl')
const ruleName = `BuddyValidation-${process.pid}`
// Match app.setName + app.setAppLogsPath, using the same actual APPDATA as the EXE.
const ssoLogDirectory = join(process.env.APPDATA, '山桥AI平台', 'logs')
const logs = []
const redact = text => String(text)
  .replace(/(Bearer\s+)[\w.+/=-]+/gi, '$1[redacted]')
  .replace(/([?&](?:token|code|state|proof)=)[^\s&#"']+/gi, '$1[redacted]')
  .replace(/("(?:token|password|proof|access_token)"\s*:\s*")[^"]*/gi, '$1[redacted]')
function log(name, value) {
  const write = appendFile(join(evidence, name), `${redact(value)}\n`)
  logs.push(write)
}
async function poll(fn, timeout = 60_000) {
  const end = Date.now() + timeout
  while (true) {
    const value = await fn()
    if (value) return value
    if (Date.now() >= end) throw new Error(`Condition timed out after ${timeout}ms`)
    await delay(200)
  }
}
async function command(file, args, timeout = 60_000, env = process.env) {
  return await new Promise((resolve, reject) => {
    const proc = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', timedOut = false
    proc.stdout.on('data', b => { stdout += b })
    proc.stderr.on('data', b => { stderr += b })
    const timer = setTimeout(() => { timedOut = true; proc.kill() }, timeout)
    proc.once('error', error => { clearTimeout(timer); reject(error) })
    proc.once('close', code => {
      clearTimeout(timer)
      if (timedOut || code !== 0) reject(new Error(`${file}: exit=${code} timedOut=${timedOut}\n${redact(stderr)}`))
      else resolve(stdout)
    })
  })
}
async function native(action, args = []) {
  return await command('pwsh', ['-NoProfile', '-STA', '-File', join(script, 'native.ps1'), '-Action', action, ...args], action === 'interrupt-install' ? 115_000 : 60_000)
}
async function save(name) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(evidence, `${name}.png`), fullPage: true })
    await writeFile(join(evidence, `${name}.ui.json`), JSON.stringify({ url: page.url().split('?')[0], text: redact(await page.locator('body').innerText()) }, null, 2))
  }
}
async function scenario(id, action, dependencies = []) {
  const missing = dependencies.find(name => report.cases.find(c => c.id === name)?.status !== 'passed')
  if (missing) { report.cases.push({ id, status: 'blocked', reason: `Depends on ${missing}` }); return false }
  const row = { id, status: 'running', startedAt: new Date().toISOString() }
  report.cases.push(row)
  await writeFile(join(evidence, 'ui-results.json'), JSON.stringify(report, null, 2))
  try { row.details = await action(); row.status = 'passed' }
  catch (error) { row.status = 'failed'; row.error = redact(error.stack); console.error(`${id}: ${redact(error.message)}`) }
  try { await save(id) } catch (error) { row.evidenceError = redact(error.message) }
  row.finishedAt = new Date().toISOString()
  await writeFile(join(evidence, 'ui-results.json'), JSON.stringify(report, null, 2))
  return row.status === 'passed'
}
async function findPage(selector) {
  return await poll(async () => {
    assert.ok(browser.isConnected(), 'Installed Electron CDP connection unexpectedly closed')
    for (const context of browser.contexts()) for (const candidate of context.pages()) {
      try {
        if (!candidate.isClosed() && await candidate.locator(selector).count()) return candidate
      } catch (error) {
        // Successful login closes Welcome while its replacement Workspace opens.
        if (!candidate.isClosed()) throw error
      }
    }
  }, 120_000)
}
async function start() {
  launchNumber++
  const port = 19220 + launchNumber
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/TOKEN|SECRET|PASSWORD|KEY|GATEWAY_BUNDLE|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE/i.test(key)))
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path')
  assert.ok(pathKey, 'Windows PATH missing')
  const removed = []
  env[pathKey] = env[pathKey].split(';').filter(directory => {
    const globalRuntime = ['node.exe', 'pnpm.cmd', 'pnpm.exe'].some(name => existsSync(join(directory.replaceAll('"', ''), name)))
    if (globalRuntime) removed.push(directory)
    return !globalRuntime
  }).join(';')
  await writeFile(join(evidence, `launch-${launchNumber}-runtime-path.json`), JSON.stringify({ removedGlobalNodePnpmPaths: removed, product: executable }, null, 2))
  child = spawn(executable, [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', '--lang=zh-CN', '--enable-logging=stderr'], {
    cwd: dirname(executable), env: { ...env, BUDDY_AUTH_ORIGIN: gateway.origin, DSH_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.on('error', error => log('electron.stderr.log', error.stack))
  child.stdout.on('data', b => log('electron.stdout.log', b))
  child.stderr.on('data', b => log('electron.stderr.log', b))
  await poll(async () => {
    if (child.exitCode !== null) throw new Error(`Electron exited ${child.exitCode}`)
    try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok } catch { return false }
  }, 120_000)
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const attach = candidate => {
    candidate.setDefaultTimeout(30_000)
    candidate.on('console', message => log('renderer-console.jsonl', JSON.stringify({ type: message.type(), text: message.text() })))
    candidate.on('pageerror', error => log('renderer-errors.log', error.stack))
    candidate.on('requestfailed', request => log('renderer-network.jsonl', JSON.stringify({ url: request.url().split('?')[0], failure: request.failure() })))
  }
  for (const context of browser.contexts()) { context.on('page', attach); for (const candidate of context.pages()) attach(candidate) }
}
async function stop() {
  if (child && child.exitCode === null) {
    // This explicitly tests abrupt process-tree restart; it does not claim normal quit coverage.
    try { await command('taskkill', ['/PID', String(child.pid), '/T', '/F']) }
    catch (error) {
      // taskkill can report an already-exited renderer while successfully ending its parent.
      try { await poll(() => child.exitCode !== null, 15_000) }
      catch { throw error }
    }
    await poll(() => child.exitCode !== null, 15_000)
  }
  browser = undefined; page = undefined; child = undefined
}
async function passwordLogin(user, wrong = false) {
  page = await findPage('#sso-login-button')
  await page.locator('#auth-method-switch').click()
  if (internalInstaller) { await page.locator('#account-input').waitFor(); await save(`welcome-password-${launchNumber}`) }
  await page.locator('#account-input').fill(user.username)
  if (wrong) {
    await page.locator('#password-input').fill('deliberately-wrong-password')
    await page.locator('#login-button').click()
    await page.locator('#form-feedback').waitFor({ state: 'visible' })
    assert.match(await page.locator('#form-feedback').innerText(), /账号|密码/)
    assert.equal(await page.locator('#password-input').inputValue(), '')
    await save('password-rejected')
  }
  await page.locator('#password-input').fill(user.password)
  await page.locator('#login-button').click()
  page = await findPage('[data-signed-out="false"]')
}
async function signOut() {
  await page.locator('[data-signed-out="false"]').click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  const confirmation = page.getByRole('dialog')
  // The current implementation asks only for running/unknown tasks.
  await poll(async () => {
    if (page.isClosed()) return true
    if (await confirmation.count()) {
      await confirmation.getByRole('button', { name: /^(退出登录|中断并退出)$/ }).click()
      return true
    }
    return browser.contexts().some(c => c.pages().some(p => p.url().includes('welcome')))
  })
  page = await findPage('#sso-login-button')
}
async function chooseDirectory(directory, first = false) {
  const picker = native('pick', ['-ProductPid', String(child.pid), '-Directory', directory, '-Output', join(evidence, `folder-${Date.now()}.json`)])
  // Attach rejection immediately while the browser action opens the OS dialog.
  const settled = picker.then(() => ({ ok: true }), error => ({ error }))
  if (first) {
    await page.getByRole('button', { name: '选择工作区', exact: true }).click()
    const add = page.getByRole('menuitem', { name: '添加工作区…', exact: true })
    // An existing default workspace opens a menu; a genuinely empty list opens the picker directly.
    const menuOpened = await Promise.race([
      settled.then(() => false),
      add.waitFor({ state: 'visible', timeout: 50_000 }).then(() => true),
    ])
    if (menuOpened) await add.click()
  } else await page.getByRole('button', { name: '添加工作区', exact: true }).click()
  const outcome = await settled
  if (outcome.error) throw outcome.error
  await page.locator('[data-composer-input][contenteditable="true"]').last().waitFor()
  await poll(async () => (await page.locator('body').innerText()).includes(directory.split(/[\\/]/).at(-1)))
}
async function selectSession(key, directory) {
  const workspace = page.locator('[data-row-key^="workspace:"]').filter({ hasText: directory.split(/[\\/]/).at(-1) })
  await workspace.waitFor()
  // Workspace expansion is retained independently of the active session. A
  // restart can legitimately restore B collapsed while A remains selected.
  if (await workspace.getAttribute('aria-expanded') === 'false') await workspace.click()
  const session = page.locator(`[data-row-key="${key}"]`)
  await session.click()
  await poll(async () => await session.getAttribute('aria-selected') === 'true')
}
/**
 * Open a genuinely blank home through the public UI.
 *
 * The hero shell — and with it the campaign slogan and mark — is rendered only
 * for a blank session (`ConversationMainPanel` gates it on `blank`), so a
 * session that already answered a policy question has no hero at all. The
 * sidebar's New Session button is the same entry an employee uses.
 */
async function openBlankHome() {
  const create = page.getByRole('button', { name: '新建会话', exact: true })
  await create.first().waitFor()
  await create.first().click()
  await poll(async () => {
    if (!await page.locator('[class*="_heroHeadline"]').count()) return false
    const selected = page.locator('[data-row-key^="session:"][aria-selected="true"]')
    const key = await selected.getAttribute('data-row-key')
    return key !== null && await page.locator('[class*="_heroHeadline"]').isVisible()
  }, 120_000)
  blankSessionKey = await page.locator('[data-row-key^="session:"][aria-selected="true"]').getAttribute('data-row-key')
}

/**
 * Leave a full-page main panel (the personal knowledge base, the plaza) and
 * return to the conversation, where the composer and the model menu live.
 * The panel tabs stay mounted, so clicking the session row is what selects chat.
 */
async function returnToChat() {
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  if (await composer.count() && await composer.last().isVisible()) return
  const selected = page.locator('[data-row-key^="session:"][aria-selected="true"]').first()
  if (await selected.count()) { await selected.click(); }
  else {
    const first = page.locator('[data-row-key^="session:"]').first()
    await first.waitFor()
    await first.click()
  }
  await poll(async () => await composer.last().isVisible(), 60_000)
}
async function ask(id, text, steps, timeout = 90_000) {
  const expected = gateway.control.plan({ id, steps }).expectedModel
  let plan, modelSelection
  try {
    await returnToChat()
    assert.equal(expected, defaultModelId, 'The controlled gateway catalog must publish the required desktop default model')
    assert.equal(await page.locator('[data-model-menu]').filter({ visible: true }).count(), 0, 'The model menu must remain closed during default-model acceptance')
    const label = page.locator('[data-composer-card]').filter({ visible: true }).last().locator('button[aria-haspopup="menu"] [data-provider-id][data-model-id]')
    await label.waitFor({ state: 'visible' })
    modelSelection = { provider: await label.getAttribute('data-provider-id'), model: await label.getAttribute('data-model-id') }
    assert.deepEqual(modelSelection, { provider: 'buddy-account', model: expected }, 'A new session must use the Buddy gateway catalog without manual model selection')
    const input = page.locator('[data-composer-input][contenteditable="true"]').last()
    await input.fill(`[${id}] ${text}`)
    await input.press('Enter')
    plan = await poll(() => {
      const current = gateway.control.snapshot().plan
      if (current?.failed) throw new Error(`Model plan: ${current.error}`)
      return current?.completed ? current : false
    }, timeout)
  } catch (error) {
    gateway.control.abort(error.message)
    throw error
  }
  await page.locator('[data-chat-flow-kind="assistant-step"]').filter({ hasText: `[${id}]` }).last().waitFor({ timeout: 60_000 })
  assert.ok(plan.requests.length > 0, 'No ordinary chat request reached the real gateway and controlled upstream')
  assert.ok(plan.requests.every(request => request.model === modelSelection.model), 'The upstream received a different model than the visible composer selection')
  return { ...plan, modelSelection }
}
const tool = (match, args = {}) => ({ match, args })
const prepare = () => tool('prepare_personal_documents')
const query = text => tool('mcp__local-knowledge__query_documents', { query: text })
function queryContent(plan) {
  const calls = plan.results.filter(result => result.name === 'mcp__local-knowledge__query_documents')
  assert.ok(calls.length, 'No real query_documents tool result')
  return calls.map(result => typeof result.content === 'string' ? result.content : JSON.stringify(result.content)).join('\n')
}
async function expandTools() {
  // Only published disclosure buttons are activated, never DOM/state injection.
  for (let n = 0; n < 30; n++) {
    const closed = page.locator('[data-turn-process][aria-expanded="false"]:enabled, [data-chat-group-key] button[aria-expanded="false"], [data-tool] [aria-expanded="false"]').filter({ visible: true })
    if (!await closed.count()) return
    await closed.first().click()
  }
}
async function localCitation(name, expected) {
  await expandTools()
  // The citation view renders ToolDetails directly, without ToolRow's data-tool
  // wrapper. Select its real visible file control; verify the opened path/body below.
  const link = page.getByRole('button', { name, exact: true }).first()
  await link.click()
  const preview = page.locator('[data-textpreview-path]').last()
  await preview.waitFor()
  assert.ok((await preview.innerText()).includes(name), 'Preview path does not match citation')
  // Each media kind owns its own body: a spreadsheet renders [data-excel-preview],
  // a PDF its page canvases, everything else the text renderer.
  if (/\.xlsx$/iu.test(name)) {
    // The spreadsheet renders through a canvas, so cell text is not in the DOM.
    // Acceptance is the real workbook surface: a live grid plus its sheet tab.
    const workbook = page.locator('[data-excel-preview]').last()
    await workbook.waitFor({ timeout: 120_000 })
    const grid = workbook.locator('canvas, .fortune-sheet-container, [class*="luckysheet"]').first()
    await grid.waitFor({ timeout: 120_000 })
    const tabs = (await workbook.innerText()).trim()
    assert.ok(tabs.length > 0, 'Excel preview rendered no sheet tab')
    assert.ok(await workbook.locator('canvas').count() > 0, 'Excel preview rendered no canvas grid')
    assert.ok(!(await workbook.locator('[role="alert"]').count()), 'Excel preview reported an error state')
    return { filename: name, previewPath: await preview.innerText(), kind: 'excel', sheets: tabs.split('\n').filter(Boolean), internalPreview: true }
  }
  if (/\.pdf$/iu.test(name)) {
    await page.locator('[data-textpreview-content]').last().locator('[data-pdf-page="1"] canvas').waitFor({ timeout: 120_000 })
  }
  await poll(async () => (await page.locator('[data-textpreview-content]').last().innerText()).includes(expected), 120_000)
  return { filename: name, previewPath: await preview.innerText(), nativeOpen: false, internalPreview: true }
}
async function findStoredLibraryId(name) {
  // Library ids are directory names under the account root; resolve the one whose
  // manifest carries this title instead of guessing from naming.
  const accountRoot = join(home, 'data', 'knowledge-local', 'libraries')
  if (!existsSync(accountRoot)) return undefined
  for (const account of await readdir(accountRoot, { withFileTypes: true })) {
    if (!account.isDirectory()) continue
    const manifestPath = join(accountRoot, account.name, 'manifest.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    const match = (manifest.libraries ?? []).find(library => library.name === name)
    if (match) return match.id
  }
  return undefined
}
async function findStoredFile(name, libraryId) {
  // Uploads copy into `<libraries>/<accountKey>/<libraryId>/<name>`, and the same
  // file name can exist in several libraries, so the library id is part of the
  // lookup instead of matching the first hit anywhere under the account root.
  const accountRoot = join(home, 'data', 'knowledge-local', 'libraries')
  if (!existsSync(accountRoot)) return undefined
  for (const account of await readdir(accountRoot, { withFileTypes: true })) {
    if (!account.isDirectory()) continue
    const libraryRoot = join(accountRoot, account.name, libraryId)
    if (!existsSync(libraryRoot)) continue
    const stack = [libraryRoot]
    while (stack.length > 0) {
      const current = stack.pop()
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const path = join(current, entry.name)
        if (entry.isDirectory()) stack.push(path)
        else if (entry.name === name) return path
      }
    }
  }
  return undefined
}
async function indexDirectories(path = join(home, 'state', 'knowledge-local', 'index')) {
  if (!existsSync(path)) return []
  return (await readdir(path, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name).sort()
}
async function processSnapshot(name) {
  await native('snapshot', ['-Executable', executable, '-Output', join(evidence, `${name}.processes.json`)])
}
async function networkProbe(address, expected, label) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/TOKEN|SECRET|PASSWORD|KEY|GATEWAY_BUNDLE|NODE_OPTIONS|NODE_PATH/i.test(key)))
  const output = await command(executable, [join(script, 'network-probe.mjs'), address, expected], 15_000, { ...env, ELECTRON_RUN_AS_NODE: '1' })
  await writeFile(join(evidence, `${label}.json`), output)
}
async function installSsoConfig() {
  const config = gateway.desktopSsoConfig
  if (ssoMode !== 'desktop_direct_demo') {
    assert.equal(config, undefined, 'Legacy checkpoint unexpectedly received direct configuration')
    assert.equal(existsSync(join(process.env.APPDATA, '山桥AI平台', 'sso-client.env')), false, 'Legacy checkpoint must not inherit direct configuration')
    return
  }
  assert.ok(config, 'Direct validation requires synthetic main-only configuration')
  if (internalInstaller) {
    await verifyInstalledSyntheticConfig(join(process.env.APPDATA, '山桥AI平台', 'sso-client.env'))
    const permissions = JSON.parse(await command('pwsh', ['-NoProfile', '-File', join(script, 'verify-sso-config.ps1'), '-Action', 'installed']))
    await writeFile(join(evidence, 'sso-installer-config.json'), JSON.stringify(permissions, null, 2))
    return
  }
  const companion = join(root, 'private', 'sso-demo-companion')
  await mkdir(companion, { recursive: true })
  const content = Object.entries(config).map(([key, value]) => `${key}=${value}\r\n`).join('')
  await writeFile(join(companion, 'sso-client.env'), content, { flag: 'wx', mode: 0o600 })
  await copyFile(join(script, 'install-sso-client.ps1'), join(companion, 'install-sso-client.ps1'))
  const oldFile = JSON.parse(await command('pwsh', ['-NoProfile', '-File', join(script, 'verify-sso-config.ps1'), '-Action', 'seed']))
  await command('pwsh', ['-NoProfile', '-File', join(companion, 'install-sso-client.ps1')])
  const actual = await readFile(join(process.env.APPDATA, '山桥AI平台', 'sso-client.env'), 'utf8')
  assert.ok(actual === content, 'One-click SSO import did not preserve the synthetic configuration')
  const permissions = JSON.parse(await command('pwsh', ['-NoProfile', '-File', join(script, 'verify-sso-config.ps1')]))
  await writeFile(join(evidence, 'sso-config-import.json'), JSON.stringify({ ...permissions, oldFileCounterexample: oldFile }, null, 2))
}
try {
  gateway = await startGateway({ root, evidence, ssoMode, syntheticInstaller: internalInstaller })
  await installSsoConfig()
  processWatch = command('pwsh', ['-NoProfile', '-File', join(script, 'native.ps1'), '-Action', 'watch', '-Executable', executable, '-Output', processHistory], 48 * 60_000)
    .then(() => ({ ok: true }), error => ({ error: redact(error.message) }))
  await poll(() => existsSync(processHistory))
  const a = await writeDocuments(join(root, '项目资料甲'))
  await writeFile(join(root, 'preserve-files.json'), JSON.stringify([a.docx, a.pdf, a.xlsx, join(a.directory, '原目录保留.txt')]))
  await scenario('welcome-default-sso', async () => {
    await start()
    page = await findPage('#sso-login-button')
    assert.equal(await page.locator('#password-input').count(), 0)
    assert.match(await page.locator('#welcome-heading').innerText(), /单点登录/)
    assert.match(await page.locator('body').innerText(), /山桥AI平台/)
    const bounds = await page.locator('#auth-method-switch').boundingBox()
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    assert.ok(bounds.x > viewport.width / 2 && bounds.y < viewport.height / 3, 'Method switch is not top-right')
    let approvedLayout
    if (internalInstaller) {
      const brand = await page.locator('.brand-panel').boundingBox()
      const auth = await page.locator('.auth-panel').boundingBox()
      const heading = await page.locator('#welcome-heading').boundingBox()
      assert.ok(brand && auth && heading && brand.x + brand.width <= auth.x + 4, 'The approved brand and authentication columns are not visible side by side')
      assert.ok(heading.y < auth.y + auth.height / 2 && Math.abs(heading.x + heading.width / 2 - (auth.x + auth.width / 2)) < auth.width * 0.2, 'The authentication title is not centered in the upper area')
      const text = await page.locator('body').innerText()
      assert.ok(!text.includes('使用公司统一身份认证进入工作区') && !text.includes('点击后将在系统浏览器中完成公司认证，再返回此窗口。'), 'Removed static SSO instructions are still visible')
      approvedLayout = { brandColumn: brand, authColumn: auth, heading, staticInstructionsRemoved: true }
    }
    await processSnapshot('startup')
    assert.ok(existsSync(join(home, 'profiles', 'desktop')), 'Electron did not create the desktop profile')
    return { language: await page.locator('html').getAttribute('lang'), switchBounds: bounds, approvedLayout }
  })
  await scenario('password-login-and-blank-workspace', async () => {
    await passwordLogin(gateway.users[0], true)
    await page.getByRole('button', { name: '选择工作区', exact: true }).waitFor()
    assert.equal(await page.locator('[data-row-key^="workspace:"]').count(), 0)
    assert.equal(await page.locator('[data-row-key^="session:"]').count(), 0)
    assert.equal(existsSync(join(home, 'data', 'knowledge-local', 'package')), false)
  }, ['welcome-default-sso'])
  await scenario('password-restart-persistence', async () => {
    await stop(); await start()
    page = await findPage('[data-signed-out="false"]')
    assert.ok((await page.locator('body').innerText()).includes(gateway.users[0].displayName))
    return { restart: 'forced Electron process-tree termination, same SHANQIAO_HOME' }
  }, ['password-login-and-blank-workspace'])
  await scenario('installed-cli-arguments-cwd-and-exit', () => probeInstalledCli(executable, root, evidence), ['password-restart-persistence'])
  await scenario('password-signout', signOut, ['password-restart-persistence'])
  await scenario('sso-browser-cancel-retry', async () => {
    const forbiddenValues = [...gateway.users.flatMap(user => [user.username, user.displayName, user.password]),
      ...(gateway.desktopSsoConfig ? [gateway.desktopSsoConfig.SSO_CLIENT_SECRET, 'validation-direct-user-1', 'validation-direct-staff-1', '成品验收直连用户1'] : [])]
    const readLog = () => readSsoLogs(ssoLogDirectory, { allowMissing: true, forbiddenValues })
    const baseline = (await readLog()).events.map(row => row.traceId)
    const beforeRequests = gateway.control.snapshot().events
    if (ssoMode === 'desktop_direct_demo') assert.equal(gateway.control.directAccount().exists, false, 'Direct identity was pre-created instead of testing automatic creation')
    const fresh = snapshot => snapshot.events.filter(row => !baseline.includes(row.traceId))
    gateway.control.idp('cancel')
    await page.locator('#sso-login-button').click()
    await page.locator('#sso-feedback').waitFor({ state: 'visible' })
    assert.equal(await page.locator('#sso-feedback').innerText(), '已取消单点登录，请重试。')
    await save('sso-cancelled')
    const cancelledLog = await poll(async () => {
      const snapshot = await readLog()
      return fresh(snapshot).some(row => row.stage === 'attempt' && row.status === 'cancelled')
        && fresh(snapshot).some(row => row.stage === 'browser_open' && row.status === 'succeeded') ? snapshot : false
    }, 15_000)
    verifySsoAttempts(cancelledLog.events, baseline, ['cancelled'], ssoMode)
    if (ssoMode === 'desktop_direct_demo') assert.equal(gateway.control.directAccount().exists, false, 'Cancelled direct SSO created an account')
    gateway.control.idp('success')
    await page.locator('#sso-login-button').click()
    page = await findPage('[data-signed-out="false"]')
    const completedLog = await poll(async () => {
      const snapshot = await readLog()
      return fresh(snapshot).some(row => row.stage === 'workspace' && row.status === 'succeeded')
        && new Set(fresh(snapshot).filter(row => row.stage === 'browser_open' && row.status === 'succeeded').map(row => row.traceId)).size === 2 ? snapshot : false
    }, 15_000)
    assert.ok(completedLog.segments.includes('sso.log'), 'The installed app did not create the fixed sso.log')
    const logSummary = { path: '%APPDATA%\\山桥AI平台\\logs\\sso.log', segments: completedLog.segments,
      bytes: completedLog.bytes, lines: completedLog.events.length, safeVocabulary: true,
      ...verifySsoAttempts(completedLog.events, baseline, ['cancelled', 'succeeded'], ssoMode) }
    const afterRequests = gateway.control.snapshot().events
    const delta = Object.fromEntries(Object.keys(afterRequests).map(key => [key, afterRequests[key] - beforeRequests[key]]))
    assert.equal(delta.entry, 2, 'Cancellation and retry must each contact the company entry')
    assert.equal(delta.authorize, 2, 'Both attempts must use the real system-browser IdP page')
    assert.equal(delta.token, 1, 'Only successful retry may exchange its code')
    assert.equal(delta.userInfo, 1, 'Only successful retry may fetch employee information')
    if (ssoMode === 'desktop_direct_demo') {
      assert.equal(delta.gatewayCompanyFetch, 0, 'Direct SSO gateway contacted the company service')
      assert.equal(delta.directStart, 2, 'Desktop did not register both direct attempts')
      assert.equal(delta.directComplete, 1, 'Desktop did not finish exactly one direct attempt')
      assert.equal(delta.delegatedStart + delta.delegatedComplete, 0, 'Direct SSO silently used delegated routes')
      // The product creates this independent account. HQ access is an explicit test fixture added afterwards.
      logSummary.accountFixture = gateway.control.directAccount({ bindPolicy: true })
      assert.equal(logSummary.accountFixture.distinctFromPasswordAccounts, true)
      assert.equal(logSummary.accountFixture.count, gateway.users.length + 1)
    } else assert.equal(delta.gatewayCompanyFetch, 4, 'Legacy SSO did not use its expected gateway company requests')
    logSummary.requestCounts = delta
    await writeFile(join(evidence, 'sso-log-summary.json'), JSON.stringify(logSummary, null, 2))
    // A workspace appearing is insufficient: its freshly issued session must remain valid.
    await stop(); await start()
    page = await findPage('#sso-login-button, [data-signed-out="false"]')
    assert.equal(await page.locator('[data-signed-out="false"]').count(), 1, 'Completed SSO session did not survive startup validation')
    return { callback: 'http://127.0.0.1:3000/callback', browser: 'OS default via Electron coordinator; no direct test HTTP callback', ssoLog: logSummary }
  }, ['password-signout'])
  await scenario('native-workspace-and-ordinary-chat', async () => {
    // If SSO failed, recover through the already-tested password UI, retaining the SSO failure.
    if (!page || page.isClosed() || await page.locator('#sso-login-button').count()) {
      await stop(); await start()
      page = await findPage('#sso-login-button, [data-signed-out="false"]')
      if (await page.locator('#sso-login-button').count()) await passwordLogin(gateway.users[0])
    }
    await chooseDirectory(a.directory, true)
    await page.getByRole('button', { name: '新建会话', exact: true }).last().click()
    assert.equal(await page.locator('[data-chat-flow-kind="assistant-step"]').count(), 0, 'Default-model acceptance must start in an empty conversation')
    const plan = await ask('ordinary-chat', '你好，请确认收到这条普通问候。', [])
    assert.equal(plan.results.length, 0)
    assert.match(await page.locator('[data-chat-flow-kind="assistant-step"]').filter({ hasText: '[ordinary-chat]' }).last().innerText(), /完成（普通聊天，无工具调用）/)
    const defaultModel = { ...plan.modelSelection, expectedFromGatewayCatalog: plan.expectedModel, manualModelSelection: false,
      newConversation: true, newSsoAccount: ssoMode === 'desktop_direct_demo' && report.cases.find(row => row.id === 'sso-browser-cancel-retry')?.status === 'passed',
      providerEvidence: 'Visible composer ModelSelect data-provider-id; provider is not part of the OpenAI HTTP body',
      modelEvidence: 'Actual ordinary request received by the controlled upstream through the real gateway',
      ordinaryRequestModels: plan.requests.map(request => request.model), ordinaryAssistantReply: true }
    await writeFile(join(evidence, 'default-model.json'), JSON.stringify(defaultModel, null, 2))
    assert.equal(existsSync(join(home, 'data', 'knowledge-local', 'package')), false)
    assert.equal(existsSync(join(home, 'data', 'knowledge-local', 'package.staging')), false)
    assert.equal(existsSync(join(home, 'data', 'knowledge-local', 'models')), false)
    sessionA = await page.locator('[data-row-key^="session:"][aria-selected="true"]').getAttribute('data-row-key')
    assert.ok(sessionA, 'No selected real session after UI submission')
    return { nativeDialog: true, ordinaryChatTools: 0, noPersonalResourcesCreated: true, defaultModel }
  }, ['password-login-and-blank-workspace'])
  await scenario('policy-match-and-citation-readback', async () => {
    gateway.control.hq('match')
    const plan = await ask('policy-match', '差旅报销需要哪些材料？请查制度。', [tool('search_policy', { query: '差旅报销材料' })])
    assert.ok(plan.results.some(r => r.name === 'search_policy'))
    await expandTools()
    const rows = page.locator('.policy-citations').last().locator('.policy-citation')
    assert.equal(await rows.count(), 2)
    for (let i = 0; i < 2; i++) await rows.nth(i).getByRole('button').click()
    const documents = gateway.policyDocuments
    for (let i = 0; i < 2; i++) {
      const content = rows.nth(i).locator('.policy-citation-content')
      await content.waitFor()
      assert.ok((await content.innerText()).includes(documents[i].content))
      assert.ok(!(await content.innerText()).includes(documents[1 - i].content))
    }
    return { sameChunkDifferentDocuments: true }
  }, ['native-workspace-and-ordinary-chat'])
  for (const [mode, text] of [['denied', '当前账号无权查看规章制度知识库'], ['empty', '未找到相关制度条文。'], ['fault', '规章制度知识库暂时不可用，请稍后重试。']]) {
    await scenario(`policy-${mode}`, async () => {
      gateway.control.hq(mode)
      await ask(`policy-${mode}`, '查询差旅制度。', [tool('search_policy', { query: '差旅制度' })])
      await expandTools()
      assert.equal(await page.locator('.policy-citation-empty').last().innerText(), text)
      assert.equal(await page.locator('[data-signed-out="false"]').count(), 1)
    }, ['native-workspace-and-ordinary-chat'])
  }
  gateway.control.hq('match')
  // ---- Phase 3: brand + Skill Plaza (S2 / S3) --------------------------------
  await scenario('phase3-brand-and-sidebar-order', async () => {
    // The policy scenarios above leave a non-blank session, and the hero shell is
    // rendered only for a blank one, so enter the blank home through the public
    // New Session entry before asserting it.
    await openBlankHome()
    const brandName = page.locator('[class*="_brandName"]').first()
    await brandName.waitFor()
    assert.equal((await brandName.innerText()).trim(), '山桥AI平台', 'Sidebar brand name is not Shanqiao')
    assert.ok(!/\d+\.\d+\.\d+/.test(await brandName.innerText()), 'Brand name still carries a version number')
    const headline = page.locator('[class*="_heroHeadline"]').first()
    await headline.waitFor()
    assert.equal((await headline.innerText()).trim(), '领路先行 尽善尽美', 'Blank-home hero slogan is missing')
    const mark = page.locator('[class*="_heroMark"]').first()
    assert.ok(await mark.count(), 'Blank-home hero mark is missing')
    assert.equal(await mark.getAttribute('alt'), '三峰党建', 'Hero mark is not the party emblem')
    // No official whale artwork may ride the hero. The branded mark inherits the
    // host's `fish` class and adds `heroMark`, and `filter({ hasNot })` inspects
    // descendants — which an <img> never has — so the exclusion has to be part of
    // the selector. A real legacy whale (fish without heroMark) still matches.
    const whale = page.locator('img[class*="fish"]:not([class*="_heroMark"]), svg[class*="fish"]:not([class*="_heroMark"])')
    assert.equal(await whale.count(), 0, `Official whale mark still painted alongside the branded hero (${await whale.count()} node(s))`)
    const order = []
    for (const label of ['个人知识库', '技能广场', '插件', '自动化任务']) {
      const button = page.getByRole('button', { name: label, exact: true }).first()
      assert.ok(await button.count(), `Sidebar entry missing: ${label}`)
      order.push({ label, y: (await button.boundingBox()).y })
    }
    for (let index = 1; index < order.length; index++) {
      assert.ok(order[index - 1].y < order[index].y, `Sidebar order wrong at ${order[index].label}`)
    }
    // Hand the answered session back to the scenarios that need it; the blank
    // session stays addressable through `blankSessionKey`.
    await returnToChat()
    await selectSession(sessionA, a.directory)
    return { brand: '山桥AI平台', headline: '领路先行 尽善尽美', markAlt: '三峰党建', blankSessionKey, order: order.map(entry => entry.label) }
  }, ['native-workspace-and-ordinary-chat'])
  await scenario('phase3-skill-plaza-toggle', async () => {
    await page.getByRole('button', { name: '技能广场', exact: true }).first().click()
    const heading = page.getByRole('heading', { name: '技能广场', exact: true }).last()
    await heading.waitFor()
    const cards = page.locator('[class*="_grid"] button[class*="_card"]')
    await poll(async () => await cards.count() === 6, 60_000)
    assert.equal(await cards.count(), 6, 'Skill Plaza must list the six built-in skills')
    const summary = await page.locator('[class*="_sectionCount"]').first().innerText()
    assert.match(summary, /6 项/, summary)
    // Disable one skill through its detail dialog, then re-enable it.
    const pick = cards.filter({ hasText: '会议纪要' }).first()
    await pick.click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    const action = dialog.getByRole('button', { name: /停用技能|启用技能/ })
    const before = await action.innerText()
    await action.click()
    await poll(async () => (await action.innerText()) !== before, 60_000)
    const afterToggle = await action.innerText()
    await action.click()
    await poll(async () => (await action.innerText()) === before, 60_000)
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await returnToChat()
    return { cards: 6, summary: summary.trim(), toggle: { before, afterToggle, restored: before } }
  }, ['phase3-brand-and-sidebar-order'])
  // ---- Phase 3: personal knowledge base (S4 / S5) ---------------------------
  await scenario('phase3-personal-library-upload', async () => {
    await page.getByRole('button', { name: '个人知识库', exact: true }).first().click()
    const pageRoot = page.locator('section[aria-label="个人知识库"]').first()
    await pageRoot.waitFor()
    const libraryName = `验收库-${Date.now()}`
    await pageRoot.getByRole('button', { name: '新建知识库', exact: true }).click()
    const create = page.getByRole('dialog')
    await create.waitFor()
    await create.getByPlaceholder('例如：技术工艺库').fill(libraryName)
    await create.getByRole('button', { name: '创建', exact: true }).click()
    await poll(async () => (await pageRoot.locator('button[class*="_libraryCard"]').filter({ hasText: libraryName }).count()) === 1, 120_000)
    const card = pageRoot.locator('[class*="_libraryCard"]').filter({ hasText: libraryName }).first()
    await card.click()
    // Upload the three real fixtures through the page's own file dialog.
    for (const file of [a.docx, a.pdf, a.xlsx]) {
      await pageRoot.getByRole('button', { name: '添加资料', exact: true }).click()
      const add = page.getByRole('dialog')
      await add.waitFor()
      await add.locator('input[type="file"]').setInputFiles(file)
      await add.getByRole('button', { name: '添加到知识库', exact: true }).click()
      await poll(async () => (await pageRoot.locator('[class*="_rowName"]').filter({ hasText: file.split(/[\\/]/).at(-1).replace(/\.[^.]+$/u, '') }).count()) > 0, 300_000)
    }
    const rows = await pageRoot.locator('[class*="_rowName"]').count()
    assert.ok(rows >= 3, `Expected three uploaded documents, saw ${rows}`)
    // Every upload must reach the index: the row's own status label proves it,
    // and the page-level "runtime preparing" notice must be gone.
    await poll(async () => {
      const labels = await pageRoot.locator('[class*="_rowMeta"]').allInnerTexts()
      return labels.length >= 3 && labels.every(label => label.includes('已入库'))
    }, 10 * 60_000)
    const bodyText = await pageRoot.innerText()
    assert.ok(!bodyText.includes('检索运行时尚未就绪'), 'Runtime still reported as not ready after upload')
    const scopes = await indexDirectories()
    assert.ok(scopes.length >= 1, 'No account index directory after upload')
    // Later scenarios address this library by id, read from the account root.
    personalLibraryId = await findStoredLibraryId(libraryName)
    assert.ok(personalLibraryId, `No account library directory for ${libraryName}`)
    return { library: libraryName, documents: rows, indexScopes: scopes, libraryId: personalLibraryId }
  }, ['phase3-brand-and-sidebar-order'])
  await scenario('phase3-personal-eager-tools', async () => {
    // Eager registration: these tools exist without any on-demand loader call.
    const plan = await ask('personal-eager', '查我的个人知识库：项目周报约定及差旅材料，分别返回编号。', [
      prepare(), tool('mcp__local-knowledge__status'), query('项目周报约定与差旅报销编号'),
    ], 8 * 60_000)
    await writeFile(join(evidence, 'personal-eager-tools.json'), JSON.stringify(plan, null, 2))
    const names = plan.requests.flatMap(request => (request.tools ?? []).map(entry => entry.function?.name ?? entry.name))
    assert.ok(names.includes('prepare_personal_documents'), 'prepare_personal_documents missing from the model tool list')
    assert.ok(names.some(name => /^mcp__local-knowledge__query_documents$/.test(name ?? '')), 'query_documents missing from the model tool list')
    assert.ok(!names.includes('mcp__local-knowledge__load_tools'), 'Legacy on-demand loader must not be registered')
    const content = queryContent(plan)
    assert.ok(content.includes('A-DOCX-701'), content)
    assert.ok(content.includes('A-PDF-802'), content)
    assert.ok(content.includes('A-XLSX-903'), content)
    return { eagerTools: true, verified: ['A-DOCX-701', 'A-PDF-802', 'A-XLSX-903'] }
  }, ['phase3-personal-library-upload'])
  await scenario('phase3-personal-xlsx-preview', async () => {
    // A headless renderer cannot settle the right-hand dock's track width, so the
    // preview is only decided by this scenario on a real Electron window. The
    // failure message carries the measured state to make that verdict actionable.
    const preview = await localCitation('差旅预算.xlsx', 'A-XLSX-903')
    assert.equal(preview.kind, 'excel', 'Citation did not open the spreadsheet preview')
    assert.ok(preview.sheets.includes('预算'), `Sheet tab missing: ${JSON.stringify(preview.sheets)}`)
    return { filename: '差旅预算.xlsx', nativeExcelPreview: true, sheets: preview.sheets }
  }, ['phase3-personal-eager-tools'])
  await scenario('phase3-personal-delete', async () => {
    await page.getByRole('button', { name: '个人知识库', exact: true }).first().click()
    const pageRoot = page.locator('section[aria-label="个人知识库"]').first()
    await pageRoot.waitFor()
    const before = await indexDirectories()
    const target = '差旅办法.pdf'
    // Upload copies the bytes into the library, so the original fixture stays
    // put forever. Assert the library's own copy, found under the account root.
    const stored = await findStoredFile(target, personalLibraryId)
    assert.ok(stored, `No stored library copy of ${target} before deletion`)
    const row = pageRoot.locator('li').filter({ hasText: target.replace(/\.[^.]+$/u, '') }).first()
    await row.getByRole('button', { name: '删除资料', exact: true }).click()
    const confirm = page.getByRole('dialog')
    await confirm.waitFor()
    await confirm.getByRole('button', { name: /^(删除|确认)/ }).click()
    await poll(async () => (await pageRoot.locator('li').filter({ hasText: target.replace(/\.[^.]+$/u, '') }).count()) === 0, 180_000)
    assert.ok(!existsSync(stored), 'Deleted document file still exists in the library')
    return { deleted: target, deletedLibraryCopy: stored, originalFixtureKept: existsSync(a.pdf), indexScopes: before }
  }, ['phase3-personal-eager-tools'])
  await scenario('phase3-personal-account-isolation', async () => {
    const before = await indexDirectories()
    await signOut()
    await passwordLogin(gateway.users[1])
    await page.getByRole('button', { name: '个人知识库', exact: true }).first().click()
    const pageRoot = page.locator('section[aria-label="个人知识库"]').first()
    await pageRoot.waitFor()
    await poll(async () => /还没有知识库/.test(await pageRoot.innerText()), 120_000)
    const body = await pageRoot.innerText()
    assert.ok(!body.includes('验收库-'), 'The previous employee libraries leaked into this account')
    await signOut()
    await passwordLogin(gateway.users[0])
    const after = await indexDirectories()
    assert.deepEqual(after, before, 'Account index directories changed across an employee switch')
    return { isolation: 'library list empty for the second employee; index scopes unchanged' }
  }, ['phase3-personal-library-upload'])
  await scenario('install-command-from-application-menu', async () => {
    const activation = command('pwsh', ['-NoProfile', '-STA', '-File', join(script, 'cli-menu.ps1'),
      '-ProductPid', String(child.pid), '-Output', join(evidence, 'cli-menu.json')], 60_000)
      .then(() => ({ ok: true }), error => ({ error }))
    await page.getByRole('menuitem', { name: '应用', exact: true }).click()
    const outcome = await activation
    if (outcome.error) throw outcome.error
    let dialog = await findPage('body.visible #actions button')
    assert.equal(await dialog.title(), '管理 dsh 命令')
    await dialog.getByRole('button', { name: '安装', exact: true }).click()
    dialog = await poll(async () => {
      // The shell destroys its old dialog after the response. The workers may
      // finish later and open a new WebContentsView, so observe the current one.
      for (const context of browser.contexts()) for (const current of context.pages()) {
        try {
          if (current.isClosed() || !await current.locator('body.visible #actions button').first().isVisible()) continue
          if (await current.title() !== '管理 dsh 命令') continue
          const keep = current.getByRole('button', { name: '继续', exact: true })
          if (await keep.isVisible()) { await keep.click(); return false }
          if ((await current.locator('#title').innerText()) === 'Desktop 命令已安装。') return current
        } catch (error) { if (!current.isClosed()) throw error }
      }
      return false
    })
    const detail = await dialog.locator('#detail').innerText()
    assert.ok(detail.includes('新终端'), detail)
    await dialog.screenshot({ path: join(evidence, 'cli-menu-installed.png') })
    await dialog.locator('#actions').getByRole('button', { name: '关闭', exact: true }).click()
    return { entry: 'real caption Application menu → native popup → visible command-management dialog', detail }
  }, ['password-restart-persistence'])
} catch (error) {
  report.cases.push({ id: 'runner', status: 'failed', error: redact(error.stack) })
} finally {
  try { if (offline) await native('offline-off', ['-RuleName', ruleName]) } catch (error) { report.cases.push({ id: 'firewall-cleanup', status: 'failed', error: redact(error.message) }) }
  try { await stop() } catch (error) { report.cases.push({ id: 'process-cleanup', status: 'failed', error: redact(error.message) }) }
  if (processWatch) {
    await writeFile(`${processHistory}.stop`, '')
    const outcome = await processWatch
    if (outcome.error) report.cases.push({ id: 'process-watch', status: 'failed', error: outcome.error })
  }
  if (gateway) {
    try { await writeFile(join(evidence, 'gateway-final.json'), JSON.stringify(gateway.control.snapshot(), null, 2)); await gateway.close() }
    catch (error) { report.cases.push({ id: 'gateway-cleanup', status: 'failed', error: redact(error.message) }) }
  }
  await Promise.all(logs)
  report.status = report.cases.some(c => c.status === 'failed' || c.status === 'blocked') ? 'failed' : 'passed-with-explicit-gaps'
  await writeFile(join(evidence, 'ui-results.json'), JSON.stringify(report, null, 2))
  await writeFile(join(evidence, 'report.md'), `# Windows 成品验收\n\n${report.status}\n\n入口：${report.entry}\n\n外部替代：${report.substitutes.join('、')}。网关源码、Electron profile、MCP 插件不替代。\n\n| 场景 | 结果 | 详情 |\n|---|---|---|\n${report.cases.map(c => `| ${c.id} | ${c.status} | ${(c.error ?? c.reason ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ')} |`).join('\n')}\n\n## 未覆盖\n\n${report.gaps.map(g => `- ${g}`).join('\n')}\n\n原始证据：同目录截图、UI JSON、renderer/Electron日志、模型真实工具回包、进程和安装生命周期JSON。\n`)
  if (report.status === 'failed') process.exitCode = 1
}
