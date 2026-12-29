/** Filesystem ownership for the Electron-managed desktop installation. */

import { join } from 'node:path'
import { resolveShanqiaoHome } from './data-root.ts'

/** Stable desktop installation paths under the Shanqiao home. */
export interface DesktopPaths {
  readonly profile: string
  readonly lock: string
}

/**
 * Resolve every Electron-owned path without changing the shared data roots.
 * @param dshHome - Absolute Shanqiao home shared by the shell and its bundled CLI.
 * @returns immutable desktop path set.
 */
export function resolveDesktopPaths(dshHome: string = resolveShanqiaoHome()): DesktopPaths {
  return {
    profile: join(dshHome, 'profiles', 'desktop'),
    lock: join(dshHome, 'profiles', 'desktop', 'lock'),
  }
}
