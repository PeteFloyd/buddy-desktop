/** Process-local TLS setup shared by Electron main and the Node Host. */
import { X509Certificate } from 'node:crypto'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'

/** @param certificates - PEM blocks read from the packaged manifest or a local enterprise bundle. */
export function appendCaRoots(certificates: readonly string[]): void {
  const roots = [...getCACertificates('default'), ...certificates].map(pem => new X509Certificate(pem).toString())
  setDefaultCACertificates([...new Set(roots)])
}
