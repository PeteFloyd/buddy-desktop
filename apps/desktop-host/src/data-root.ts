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

import { homedir } from 'node:os'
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
