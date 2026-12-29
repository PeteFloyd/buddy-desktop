import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'
/** Localized welcome copy and password sign-in forwarded to the account service. */

import { contextBridge, ipcRenderer } from 'electron'
import { resolveDesktopLocale } from './locale.ts'
import {
  WELCOME_IPC, type WelcomeApi, type WelcomeNotice, type WelcomeSignInResult, type WelcomeSsoResult, type WelcomeSsoStartResult,
} from './welcome-api.ts'

const prefix = '--dsh-welcome-locale='
const locale = process.argv.find(argument => argument.startsWith(prefix))?.slice(prefix.length)
if (locale === undefined) throw new Error('desktop welcome: missing window locale')
const api: WelcomeApi = {
  ...resolveDesktopLocale(locale),
  analytics: async (eventName, attributes) => {
    if (await api.analyticsEnabled()) await ipcRenderer.invoke(WELCOME_IPC.analytics, eventName, attributes)
  },
  analyticsEnabled: () => ipcRenderer.invoke(WELCOME_IPC.analyticsEnabled) as Promise<boolean>,
  takeNotice: () => ipcRenderer.invoke(WELCOME_IPC.takeNotice) as Promise<WelcomeNotice | undefined>,
  signIn: (username, password) => ipcRenderer.invoke(WELCOME_IPC.signIn, username, password) as Promise<WelcomeSignInResult>,
  onAccountState: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, state: BuddyAccountState): void => { listener(state) }
    ipcRenderer.on(WELCOME_IPC.state, receive)
    return () => { ipcRenderer.removeListener(WELCOME_IPC.state, receive) }
  },
  startSso: () => ipcRenderer.invoke(WELCOME_IPC.startSso) as Promise<WelcomeSsoStartResult>,
  cancelSso: attemptId => ipcRenderer.invoke(WELCOME_IPC.cancelSso, attemptId) as Promise<void>,
  onSsoResult: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, result: WelcomeSsoResult): void => { listener(result) }
    ipcRenderer.on(WELCOME_IPC.ssoResult, receive)
    return () => { ipcRenderer.removeListener(WELCOME_IPC.ssoResult, receive) }
  },
}
contextBridge.exposeInMainWorld('dshWelcome', api)
