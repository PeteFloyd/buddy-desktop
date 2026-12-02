import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import { needsWelcome, WELCOME_IPC, type WelcomeSsoResult } from '../src/welcome-api.ts'

const electron = vi.hoisted(() => ({
  create: vi.fn<(options: unknown) => ReturnType<typeof createWindow>>(),
  root: '/desktop-app',
  handlers: new Map<string, (event: unknown, value?: unknown, attributes?: unknown) => Promise<unknown>>(),
}))
vi.mock('electron', () => ({
  app: { getAppPath: () => electron.root },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn(), off: vi.fn() },
  BrowserWindow: vi.fn(function (options: unknown) { return electron.create(options) }),
  ipcMain: {
    handle: (name: string, handler: (event: unknown, value?: unknown, attributes?: unknown) => Promise<unknown>) => {
      if (electron.handlers.has(name)) throw new Error(`duplicate IPC handler: ${name}`)
      electron.handlers.set(name, handler)
    },
    removeHandler: (name: string) => electron.handlers.delete(name),
  },
}))

// Loading follows installation of the Electron module replacement.
const { openWelcomeWindow: openWindow, welcomeWindowOptions } = await import('../src/welcome-window.ts')
const sso = {
  start: vi.fn(async () => ({ ok: false as const, errorCode: 'SSO_UNAVAILABLE' as const })),
  cancel: vi.fn(async (_attemptId: string) => {}),
  subscribe: vi.fn((_listener: (result: WelcomeSsoResult) => void) => vi.fn()),
}
const openWelcomeWindow = (
  locale: Parameters<typeof openWindow>[0], operations: Parameters<typeof openWindow>[1], singleSignOn = sso,
) => openWindow(locale, operations, singleSignOn)

function createWindow() {
  return {
    webContents: {
      mainFrame: {},
      send: vi.fn(),
      setWindowOpenHandler: vi.fn<(handler: () => { action: string }) => void>(),
      on: vi.fn<(name: string, handler: (event: { preventDefault(): void }) => void) => void>(),
    },
    loadFile: vi.fn<(path: string) => Promise<undefined>>().mockResolvedValue(undefined),
    isDestroyed: vi.fn().mockReturnValue(false),
    destroy: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    show: vi.fn(),
    once: vi.fn<(name: string, callback: () => void) => void>(),
  }
}

beforeEach(() => { electron.create.mockReset(); electron.handlers.clear() })

const operations = {
  analyticsEnabled: async () => true,
  takeNotice: async () => undefined,
  signIn: () => Promise.resolve({ ok: false as const, errorCode: 'INVALID_CREDENTIALS' as const }),
}

describe('desktop welcome window', () => {
  it.each(['darwin', 'win32', 'linux'] as const)('keeps the %s preview screen-bounded and sandboxed', (platform) => {
    const options = welcomeWindowOptions(platform, resolveDesktopLocale('zh-CN'))
    expect(options).toMatchObject({
      width: 960, height: 640, minWidth: 640, minHeight: 560, useContentSize: true, center: true, show: false,
      resizable: true, maximizable: false, fullscreenable: false,
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
        additionalArguments: ['--dsh-welcome-locale=zh-CN'],
      },
    })
    expect(options.webPreferences?.preload).toMatch(/preload-welcome\.cjs$/u)
    if (platform === 'darwin') {
      expect(options.vibrancy).toBe('menu')
      expect(options.visualEffectState).toBe('active')
      expect(options.trafficLightPosition).toEqual({ x: 21, y: 21 })
    } else if (platform === 'win32') {
      expect(options.backgroundMaterial).toBe('acrylic')
      expect(options.titleBarOverlay).toMatchObject({ height: 42 })
    } else {
      expect(options.backgroundColor).toBe('#FFFFFF')
      expect(options.vibrancy).toBeUndefined()
      expect(options.backgroundMaterial).toBeUndefined()
    }
  })

  it('fits a small display while keeping a resizable narrow layout', () => {
    const options = welcomeWindowOptions('win32', resolveDesktopLocale('zh-CN'), { width: 640, height: 560 })
    expect(options).toMatchObject({ width: 640, height: 560, minWidth: 640, minHeight: 560, resizable: true })
  })

  it('waits for its local document and blocks renderer navigation', async () => {
    const window = createWindow()
    const loaded = Promise.withResolvers<undefined>()
    window.loadFile.mockReturnValue(loaded.promise)
    electron.create.mockReturnValue(window)
    const opening = openWelcomeWindow(resolveDesktopLocale('en'), operations)
    expect(window.show).not.toHaveBeenCalled()
    expect(window.loadFile).toHaveBeenCalledWith(join(electron.root, 'renderer', 'welcome.html'))
    expect(window.webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
    const event = { preventDefault: vi.fn() }
    window.webContents.on.mock.calls[0]![1](event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    loaded.resolve(undefined)
    expect(await opening).toBe(window)
    expect(window.show).toHaveBeenCalledOnce()
  })

  it('destroys a window whose document fails to load', async () => {
    const window = createWindow()
    window.loadFile.mockRejectedValue(new Error('missing welcome document'))
    electron.create.mockReturnValue(window)
    await expect(openWelcomeWindow(resolveDesktopLocale('en'), operations)).rejects.toThrow('missing welcome document')
    expect(window.destroy).toHaveBeenCalledOnce()
    expect(electron.handlers.size).toBe(0)
    expect(window.show).not.toHaveBeenCalled()
  })

  it('does not show a window closed while its document was loading', async () => {
    const window = createWindow()
    window.isDestroyed.mockReturnValue(true)
    electron.create.mockReturnValue(window)
    await openWelcomeWindow(resolveDesktopLocale('en'), operations)
    expect(window.show).not.toHaveBeenCalled()
    expect(window.destroy).not.toHaveBeenCalled()
  })

  it('accepts sign-in only from its own top frame and removes handlers on close', async () => {
    const window = createWindow()
    electron.create.mockReturnValue(window)
    const signIn = vi.fn(operations.signIn)
    const takeNotice = vi.fn(async () => 'session-expired' as const)
    await openWelcomeWindow(resolveDesktopLocale('en'), { ...operations, signIn, takeNotice })
    const own = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
    const take = electron.handlers.get(WELCOME_IPC.takeNotice)!
    await expect(take({ ...own, senderFrame: {} })).rejects.toThrow('unowned frame')
    expect(takeNotice).not.toHaveBeenCalled()
    expect(await take(own)).toBe('session-expired')
    expect(takeNotice).toHaveBeenCalledOnce()

    const submit = electron.handlers.get(WELCOME_IPC.signIn)!
    await expect(submit({ sender: {}, senderFrame: {} }, 'demo', 'secret')).rejects.toThrow('unowned frame')
    await expect(submit({ ...own, senderFrame: {} }, 'demo', 'secret')).rejects.toThrow('unowned frame')
    // Boundary validation: malformed fields never reach the Host, and no credential appears in the reply.
    expect(await submit(own, '', 'secret')).toEqual({ ok: false, errorCode: 'NETWORK_ERROR' })
    expect(await submit(own, 'demo', '')).toEqual({ ok: false, errorCode: 'NETWORK_ERROR' })
    expect(await submit(own, 42, 'secret')).toEqual({ ok: false, errorCode: 'NETWORK_ERROR' })
    expect(signIn).not.toHaveBeenCalled()
    expect(await submit(own, '  demo  ', 'secret')).toEqual({ ok: false, errorCode: 'INVALID_CREDENTIALS' })
    expect(signIn).toHaveBeenCalledExactlyOnceWith('  demo  ', 'secret')
    window.once.mock.calls[0]![1]()
    expect(electron.handlers.size).toBe(0)
  })

  it('does not show a superseded window when its delayed document finishes loading', async () => {
    const previous = createWindow()
    const current = createWindow()
    const loaded = Promise.withResolvers<undefined>()
    previous.loadFile.mockReturnValue(loaded.promise)
    electron.create.mockReturnValueOnce(previous).mockReturnValueOnce(current)
    const opening = openWelcomeWindow(resolveDesktopLocale('en'), operations)
    await openWelcomeWindow(resolveDesktopLocale('en'), operations)
    loaded.resolve(undefined)
    await opening
    expect(previous.show).not.toHaveBeenCalled()
    expect(current.show).toHaveBeenCalledOnce()
    previous.once.mock.calls[0]![1]()
    current.once.mock.calls[0]![1]()
  })

  it('replaces handlers before the previous native window emits closed', async () => {
    const previous = createWindow()
    const current = createWindow()
    electron.create.mockReturnValueOnce(previous).mockReturnValueOnce(current)
    const previousStart = vi.fn(operations.signIn)
    const currentStart = vi.fn(operations.signIn)
    await openWelcomeWindow(resolveDesktopLocale('en'), { ...operations, signIn: previousStart })
    const previousHandler = electron.handlers.get(WELCOME_IPC.signIn)!
    const previousSender = { sender: previous.webContents, senderFrame: previous.webContents.mainFrame }
    await openWelcomeWindow(resolveDesktopLocale('en'), { ...operations, signIn: currentStart })
    const currentHandler = electron.handlers.get(WELCOME_IPC.signIn)!
    await expect(previousHandler(previousSender)).rejects.toThrow('unowned frame')
    await expect(currentHandler(previousSender)).rejects.toThrow('unowned frame')
    previous.once.mock.calls[0]![1]()
    expect(electron.handlers.get(WELCOME_IPC.signIn)).toBe(currentHandler)
    await currentHandler({ sender: current.webContents, senderFrame: current.webContents.mainFrame }, 'demo', 'secret')
    expect(currentStart).toHaveBeenCalledOnce()
    expect(previousStart).not.toHaveBeenCalled()
    current.once.mock.calls[0]![1]()
    expect(electron.handlers.size).toBe(0)
  })

  it('opens the entry exactly while no account session is stored', () => {
    expect(needsWelcome({ loggedIn: true })).toBe(false)
    expect(needsWelcome({ loggedIn: false })).toBe(true)
  })
})

it('accepts only permitted event fields and reads the current policy over IPC', async () => {
  const window = createWindow()
  electron.create.mockReturnValue(window)
  const analytics = vi.fn(async () => {})
  let enabled = true
  await openWelcomeWindow(resolveDesktopLocale('en'), { ...operations, analytics, analyticsEnabled: async () => enabled })
  const own = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
  const policy = electron.handlers.get(WELCOME_IPC.analyticsEnabled)!
  expect(await policy(own)).toBe(true)
  enabled = false
  expect(await policy(own)).toBe(false)
  const report = electron.handlers.get(WELCOME_IPC.analytics)!
  await report(own, 'auth_page_click', { button_name: 'sign_in' })
  expect(analytics).toHaveBeenLastCalledWith('auth_page_click', { button_name: 'sign_in' })
  await report(own, 'auth_page_view', {})
  expect(analytics).toHaveBeenLastCalledWith('auth_page_view', {})
  // The removed API-key path is no longer an accepted event.
  await expect(report(own, 'auth_page_click', { button_name: 'api-key' })).rejects.toThrow('invalid analytics')
  await expect(report(own, 'auth_page_click', { button_name: 'sign_in', token: 'private' })).rejects.toThrow('invalid analytics')
  await expect(report(own, 'desktop_app_launch', {})).rejects.toThrow('invalid analytics')
  await expect(report(own, 'auth_page_view', null)).rejects.toThrow('invalid analytics')
})

it('owns SSO IPC and releases its result subscription on replacement and close', async () => {
  const previous = createWindow()
  const current = createWindow()
  electron.create.mockReturnValueOnce(previous).mockReturnValueOnce(current)
  await openWelcomeWindow(resolveDesktopLocale('en'), operations, sso)
  const own = { sender: previous.webContents, senderFrame: previous.webContents.mainFrame }
  const start = electron.handlers.get(WELCOME_IPC.startSso)!
  await expect(start({ ...own, senderFrame: {} })).rejects.toThrow('unowned frame')
  expect(await start(own)).toEqual({ ok: false, errorCode: 'SSO_UNAVAILABLE' })
  await electron.handlers.get(WELCOME_IPC.cancelSso)!(own, 'a1')
  expect(sso.cancel).toHaveBeenLastCalledWith('a1')
  const receive = sso.subscribe.mock.calls.at(-1)![0]
  const unsubscribe = sso.subscribe.mock.results.at(-1)!.value
  receive({ ok: false, errorCode: 'SSO_CANCELLED' })
  expect(previous.webContents.send).toHaveBeenCalledWith(WELCOME_IPC.ssoResult, { ok: false, errorCode: 'SSO_CANCELLED' })
  await openWelcomeWindow(resolveDesktopLocale('en'), operations, sso)
  expect(unsubscribe).toHaveBeenCalledOnce()
  previous.webContents.send.mockClear()
  receive({ ok: false, errorCode: 'SSO_FAILED' })
  expect(previous.webContents.send).not.toHaveBeenCalled()
  current.once.mock.calls[0]![1]()
  expect(sso.subscribe.mock.results.at(-1)!.value).toHaveBeenCalledOnce()
})
