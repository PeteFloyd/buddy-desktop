/** Pinned electron-updater integration for transport, cold downloads and cache hits. */
import type { AppUpdater } from 'electron-updater'
import { DesktopUpdateHttpExecutor } from './http-executor.ts'
import { INTERNAL_UPDATE_PUBLISHER_NAME } from '../internal-update-contracts.ts'

/** @param updater - The process-owned updater. */
export function installUpdateTransport(updater: AppUpdater): void {
  const owner = updater as AppUpdater & { httpExecutor: DesktopUpdateHttpExecutor }
  owner.httpExecutor = new DesktopUpdateHttpExecutor(
    Number(process.env.DSH_DESKTOP_UPDATE_HTTP_IDLE_TIMEOUT_MS ?? 60_000),
    (authInfo, callback) => { updater.emit('login', authInfo, callback) },
  )
}

/**
 * @param updater - NSIS updater for a build with a baked-in public key.
 * @param verify - Check the temporary installer against the currently selected signed target.
 */
export function installInternalSignature(updater: AppUpdater, verify: (path: string) => Promise<string | null>): void {
  const owner = updater as AppUpdater & { verifyUpdateCodeSignature: (names: string[], path: string) => Promise<string | null> }
  owner.verifyUpdateCodeSignature = async (names, path) => {
    if (names.length !== 1 || names[0] !== INTERNAL_UPDATE_PUBLISHER_NAME) return 'unexpected publisher name'
    return verify(path)
  }
}

/**
 * @param updater - Owner of the pending NSIS installation.
 * @returns The exact installer path consumed by BaseUpdater, never the auxiliary package.
 */
export function downloadedUpdatePath(updater: object): string | undefined {
  const owner = updater as { downloadedUpdateHelper?: { _file?: string } | null }
  return owner.downloadedUpdateHelper?._file
}
