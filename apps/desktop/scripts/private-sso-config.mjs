/** Check the desktop-direct dotenv values without starting an authentication request. */
import { lstatSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { pathToFileURL } from 'node:url'

/**
 * Validate an installer input with the same dotenv parser and endpoint rules as the desktop.
 * @param {string} path - Local config file.
 * @returns {boolean} Whether this is an enabled desktop-direct configuration.
 */
export function validPrivateSsoFile(path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > 65536) return false
  const env = parseEnv(readFileSync(path, 'utf8'))
  const validText = (s, max) => typeof s === 'string' && !!s.trim() && s.length <= max
  if (env.SSO_DESKTOP_DIRECT_DEMO !== '1' || !validText(env.SSO_CLIENT_ID, 255) || !validText(env.SSO_CLIENT_SECRET, 16384)) return false
  const registeredEntry = 'http://121.22.44.8:9000/api/rest/ma/api/exec/CooHub/-interfaceMethod-externalLoginCallback-newRedirectuRL'
  for (const key of ['SSO_ENTRY_URL', 'SSO_AUTHORIZE_URL', 'SSO_TOKEN_URL', 'SSO_USERINFO_URL']) {
    const value = env[key]
    if (value === undefined || (key === 'SSO_ENTRY_URL' && value === registeredEntry)) continue
    const url = URL.parse(value)
    if (!url || url.username || url.password || url.search || url.hash) return false
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return false
  }
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = validPrivateSsoFile(process.argv[2]) ? 0 : 1 }
  catch (_unreadable) { process.exitCode = 2 }
}
