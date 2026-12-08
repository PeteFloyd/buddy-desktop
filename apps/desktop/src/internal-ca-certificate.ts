/** Public CA parsing for packaging and Node trust for installed Desktop startup. */
import { X509Certificate } from 'node:crypto'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'

/**
 * Append the validated packaged CA to the main process's existing Node roots.
 * @param pem - canonical public PEM returned by internalCaPemOf.
 */
export function installInternalCa(pem: string): void {
  setDefaultCACertificates([...new Set([...getCACertificates('default'), pem])])
}

/**
 * Read exactly one PEM CA certificate; keys, bundles and trailing data are refused.
 * @param pem - untrusted build input or packaged metadata.
 * @returns the parsed CA, whose toString() is canonical PEM.
 */
export function parseInternalCa(pem: unknown): X509Certificate {
  if (typeof pem !== 'string' || /PRIVATE KEY/u.test(pem) ||
    !/^\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/u.test(pem)) {
    throw new Error('desktop internal CA: expected one public PEM CA certificate, without PRIVATE KEY data')
  }
  const certificate = new X509Certificate(pem)
  const der = Buffer.from(pem.replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s/gu, ''), 'base64')
  if (!certificate.raw.equals(der)) throw new Error('desktop internal CA: trailing certificate data')
  if (!certificate.ca) throw new Error('desktop internal CA: certificate must be a CA')
  return certificate
}

/**
 * Decode the optional build setting, refusing non-canonical base64 or non-CA PEM.
 * @param encoded - public PEM encoded as base64 by the release tool.
 * @returns canonical PEM, or undefined for an unset setting.
 */
export function decodeInternalCa(encoded: string | undefined): string | undefined {
  if (encoded === undefined || encoded === '') return undefined
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) throw new Error('desktop internal CA: invalid base64')
  return parseInternalCa(bytes.toString('utf8')).toString()
}

/**
 * Read optional packaged CA metadata and validate any declared value.
 * @param manifest - parsed application package.json.
 * @returns canonical public PEM, or undefined when the field is absent.
 */
export function internalCaPemOf(manifest: unknown): string | undefined {
  if (manifest === null || typeof manifest !== 'object' || !('dshBuddyInternalCaPem' in manifest)) return undefined
  return parseInternalCa(manifest.dshBuddyInternalCaPem).toString()
}
