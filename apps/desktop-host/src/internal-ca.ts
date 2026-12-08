/** Initialize Node TLS trust before Desktop Host evaluates its profile. */
import { readFileSync } from 'node:fs'
import { X509Certificate } from 'node:crypto'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'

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
    const certificates = blocks.map(block => new X509Certificate(block).toString())
    if (certificates.length === 0) return
    setDefaultCACertificates([...new Set([...getCACertificates('default'), ...certificates])])
  } catch (_error) {
    // An unreadable or invalid bundle must not abort startup or relax TLS trust.
    console.warn('desktop host: internal CA bundle unavailable; retaining default TLS verification')
  }
}

installInternalCaFromEnvironment()
