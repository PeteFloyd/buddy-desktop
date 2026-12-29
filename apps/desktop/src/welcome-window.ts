/** Native welcome window and its presentation-only renderer. */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, ipcMain, screen, nativeTheme, type BrowserWindowConstructorOptions, type IpcMainInvokeEvent } from 'electron'
import type { DesktopLocale } from './locale.ts'
import { WELCOME_IPC, type WelcomeHostOperations, type WelcomeSsoOperations } from './welcome-api.ts'

/**
 * Resolve the screen-bounded welcome window's native material and controls.
 * @param platform - operating system hosting Electron.
 * @param locale - shell-owned localized copy.
 * @param workArea - Available display dimensions used to bound the window.
 * @returns sandboxed window options with a locale-only preload.
 */
export function welcomeWindowOptions(
  platform: NodeJS.Platform, locale: DesktopLocale, workArea = { width: 960, height: 640 },
): BrowserWindowConstructorOptions {
  return {
    width: Math.min(960, workArea.width),
    height: Math.min(640, workArea.height),
    minWidth: Math.min(640, workArea.width),
    minHeight: Math.min(560, workArea.height),
    useContentSize: true,
    center: true,
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: locale.messages.welcomeTitle,
    backgroundColor: platform === 'darwin' || platform === 'win32' ? '#00000000' : '#FFFFFF',
    ...(platform === 'darwin' ? {
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 21, y: 21 },
      vibrancy: 'menu',
      visualEffectState: 'active',
    } as const : {}),
    ...(platform === 'win32' ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#F2F5F7' : '#0F1115', height: 42 },
      backgroundMaterial: 'acrylic',
    } as const : {}),
    webPreferences: {
      preload: fileURLToPath(new URL('./preload-welcome.cjs', import.meta.url)),
      additionalArguments: [`--dsh-welcome-locale=${locale.id}`],
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  }
}

let disposeActiveHandlers: (() => void) | undefined

/**
 * Open the process's sole welcome window with desktop-owned operations.
 * Replaces IPC ownership immediately; the caller closes the previous native window.
 * @param locale - shell-owned localized copy.
 * @param operations - the password sign-in forwarded to the account service.
 * @param sso - this window's single-sign-on operations and result subscription.
 * @returns the visible window; a failed load destroys it before rejecting.
 */
export async function openWelcomeWindow(
  locale: DesktopLocale,
  operations: WelcomeHostOperations,
  sso: WelcomeSsoOperations,
): Promise<BrowserWindow> {
  const options = welcomeWindowOptions(process.platform, locale, screen.getPrimaryDisplay().workAreaSize)
  const window = new BrowserWindow(options)
  const syncOverlay = (): void => {
    if (process.platform === 'win32' && !window.isDestroyed()) {
      window.setTitleBarOverlay({ color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#F2F5F7' : '#0F1115', height: 42 })
    }
  }
  nativeTheme.on('updated', syncOverlay)
  disposeActiveHandlers?.()
  let active = true
  const disposeHandlers = (): void => {
    if (!active) return
    active = false
    stopSso()
    nativeTheme.off('updated', syncOverlay)
    for (const channel of [
      WELCOME_IPC.analyticsEnabled, WELCOME_IPC.analytics, WELCOME_IPC.takeNotice, WELCOME_IPC.signIn,
      WELCOME_IPC.startSso, WELCOME_IPC.cancelSso,
    ]) {
      ipcMain.removeHandler(channel)
    }
    disposeActiveHandlers = undefined
  }
  disposeActiveHandlers = disposeHandlers
  const assertSender = (event: IpcMainInvokeEvent): void => {
    if (!active || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('desktop welcome: rejected action from an unowned frame')
    }
  }
  ipcMain.handle(WELCOME_IPC.analyticsEnabled, (event) => {
    assertSender(event)
    return operations.analyticsEnabled()
  })
  ipcMain.handle(WELCOME_IPC.analytics, async (event, eventName: unknown, attributes: unknown) => {
    assertSender(event)
    if (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes)) throw new Error('desktop welcome: invalid analytics attributes')
    if (eventName === 'auth_page_click' && 'button_name' in attributes && Object.keys(attributes).length === 1
      && attributes.button_name === 'sign_in') {
      await operations.analytics?.(eventName, { button_name: attributes.button_name })
    } else if (eventName === 'auth_page_view' && Object.keys(attributes).length === 0) {
      await operations.analytics?.(eventName, {})
    } else throw new Error('desktop welcome: invalid analytics event')
  })
  ipcMain.handle(WELCOME_IPC.takeNotice, async (event) => { assertSender(event); return operations.takeNotice() })
  ipcMain.handle(WELCOME_IPC.signIn, async (event, username: unknown, password: unknown) => {
    assertSender(event)
    // Boundary validation: a renderer is untrusted input even inside this process.
    if (typeof username !== 'string' || typeof password !== 'string'
      || username.trim() === '' || password === '' || username.length > 256 || password.length > 512) {
      return { ok: false, errorCode: 'NETWORK_ERROR' }
    }
    return operations.signIn(username, password)
  })
  ipcMain.handle(WELCOME_IPC.startSso, async (event) => {
    assertSender(event)
    return sso.start()
  })
  ipcMain.handle(WELCOME_IPC.cancelSso, async (event, attemptId: unknown) => {
    assertSender(event)
    if (typeof attemptId !== 'string' || attemptId === '') return
    await sso.cancel(attemptId)
  })
  // Terminal results are pushed, not corresponding to any request: the callback
  // may arrive long after `start` returned.
  const sendResult = (result: unknown): void => {
    if (!active || window.isDestroyed()) return
    window.webContents.send(WELCOME_IPC.ssoResult, result)
  }
  const stopSso = sso.subscribe(sendResult)
  window.once('closed', disposeHandlers)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => { event.preventDefault() })
  try {
    await window.loadFile(join(app.getAppPath(), 'renderer', 'welcome.html'))
  } catch (error) {
    disposeHandlers()
    if (!window.isDestroyed()) window.destroy()
    throw error
  }
  if (active && !window.isDestroyed()) {
    window.show()
    void operations.analytics?.('auth_page_view', {})
  }
  return window
}
