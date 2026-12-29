/** Initialize Node TLS trust before Desktop Host evaluates its profile. */
import { readFileSync } from 'node:fs'
import { appendCaRoots } from './ca-roots.ts'

/**
 * Append a UTF-8 PEM bundle read through Node's Unicode-safe filesystem API.
 * Missing or invalid bundles retain normal strict TLS verification.
 */
export function installInternalCaFromEnvironment(): void {
  const path = process.env.DSH_INTERNAL_CA_FILE
  if (!path) return
  try {
    const pem = readFileSync(path, 'utf8')
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu) ?? []
    if (blocks.length === 0) throw new Error('empty CA file')
    appendCaRoots(blocks)
  } catch (_error) {
    // An unreadable or invalid bundle must not abort startup or relax TLS trust.
    console.warn('desktop host: internal CA bundle unavailable; retaining default TLS verification')
  }
}

installInternalCaFromEnvironment()
