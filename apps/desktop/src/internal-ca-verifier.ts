/** Scoped X.509 verification for Chromium's default and updater sessions. */
import { X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import { parseInternalCa } from './internal-ca-certificate.ts'

/** The certificate fields supplied by Electron's verification callback. */
interface CertificateRequest {
  readonly hostname: string
  readonly certificate: { readonly data: string }
}

function normalizedHost(host: string): string {
  return host.replace(/^\[|\]$/gu, '').toLowerCase()
}

/**
 * Build a verifier that overrides system trust only for the gateway host.
 * @param origin - HTTPS gateway origin baked into the application.
 * @param caPem - one validated public CA certificate.
 * @param now - current time, evaluated for every connection.
 * @returns 0 for verified gateway leaves, -2 for refusals, -3 for system verification elsewhere.
 */
export function createInternalCaVerifier(
  origin: string,
  caPem: string,
  now: () => number = Date.now,
): (request: CertificateRequest) => 0 | -2 | -3 {
  const url = new URL(origin)
  if (url.protocol !== 'https:') throw new Error('desktop internal CA: verifier requires an HTTPS origin')
  const host = normalizedHost(url.hostname)
  const ca = parseInternalCa(caPem)
  return (request) => {
    if (normalizedHost(request.hostname) !== host) return -3
    try {
      const leaf = new X509Certificate(request.certificate.data)
      const time = now()
      const valid = (certificate: X509Certificate): boolean =>
        time >= certificate.validFromDate.getTime() && time <= certificate.validToDate.getTime()
      const matches = isIP(host) !== 0 ? leaf.checkIP(host) : leaf.checkHost(host, { subject: 'never' })
      return valid(ca) && valid(leaf) && !leaf.ca && leaf.checkIssued(ca)
        && (leaf.keyUsage === undefined || leaf.keyUsage.includes('1.3.6.1.5.5.7.3.1'))
        && leaf.verify(ca.publicKey) && matches !== undefined ? 0 : -2
    } catch {
      // Malformed network certificate data must refuse this gateway connection.
      return -2
    }
  }
}
