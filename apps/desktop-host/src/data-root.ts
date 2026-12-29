/**
 * Shanqiao's own user-data root.
 *
 * The legacy DeepSeek Harness resolves its home from `$DSH_HOME`, then
 * `~/.dsh`. Shanqiao must not inherit either: on a machine where DSH is
 * installed and running, `$DSH_HOME` points at *its* sessions, credentials and
 * profile, and adopting that value would hand Shanqiao another product's
 * sign-in and history. `$SHANQIAO_HOME` is the only override, and the default
 * is a sibling directory so both products can run at once.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'

/** Directory name for Shanqiao's default home under the OS home. */
export const SHANQIAO_HOME_DIR_NAME = '.shanqiao'

/** Environment variable that overrides Shanqiao's default home. */
export const SHANQIAO_HOME_ENV = 'SHANQIAO_HOME'

/** User-facing display form of Shanqiao's default home. */
export const DEFAULT_SHANQIAO_HOME_DISPLAY = `~/${SHANQIAO_HOME_DIR_NAME}`

/**
 * Resolve Shanqiao's data root. A blank override resolves to the default so a
 * bad environment value can never point the Host at the working directory.
 * @param env - environment to read; the Desktop process by default.
 * @returns the normalized absolute home path.
 */
export function resolveShanqiaoHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[SHANQIAO_HOME_ENV]?.trim() ?? ''
  if (configured === '') return join(homedir(), SHANQIAO_HOME_DIR_NAME)
  if (configured === '~') return homedir()
  if (configured.startsWith('~/') || configured.startsWith('~\\')) return normalize(join(homedir(), configured.slice(2)))
  return normalize(isAbsolute(configured) ? configured : join(homedir(), configured))
}

/**
 * Point the Host environment at Shanqiao's root. The Host itself keeps reading
 * `DSH_HOME`; Shanqiao only ensures the value it sees is its own.
 * @param environment - inherited environment to copy.
 * @returns a new environment with `DSH_HOME` set to Shanqiao's home.
 */
export function withShanqiaoHome(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const root = resolveShanqiaoHome(environment)
  return { ...environment, SHANQIAO_HOME: root, DSH_HOME: root }
}

/**
 * Preserve both the configured name and its target if the root or an ancestor is a junction.
 * @param root - Absolute profile directory about to be used by the installed runtime.
 * @returns Distinct paths that must survive even if the junction later moves.
 */
export function protectedHomePaths(root: string): string[] {
  mkdirSync(root, { recursive: true })
  return [...new Set([root, realpathSync.native(root)])]
}

/**
 * Windows Settings launches uninstall outside the environment of Desktop and CLI.
 * Keep every custom root under a per-user, product-owned key, even after switching
 * roots. The native guard only uses these paths to veto deletion.
 * @param root - Absolute data root selected before the first profile access.
 */
export function registerShanqiaoHome(root: string): void {
  if (platform() !== 'win32') return
  const system = process.env.SystemRoot
  if (!system) throw new Error('desktop: Windows SystemRoot unavailable for data protection')
  for (const path of protectedHomePaths(root)) {
    if (path === join(homedir(), SHANQIAO_HOME_DIR_NAME)) continue
    const id = createHash('sha256').update(path).digest('hex')
    execFileSync(join(system, 'System32', 'reg.exe'), [
      'add', 'HKCU\\Software\\Shanqiao\\AIPlatform\\ProtectedHomes', '/v', id, '/t', 'REG_SZ', '/d', path, '/f', '/reg:64',
    ], { windowsHide: true, stdio: 'pipe' })
  }
}
