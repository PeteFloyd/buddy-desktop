/** Atomic trust-bundle preparation for Node Host and its child processes. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { internalCaPemOf } from './internal-ca-certificate.ts'

/**
 * Add a packaged CA without replacing an existing readable enterprise CA bundle.
 * @param manifest - application package.json metadata.
 * @param userData - Desktop's writable user directory.
 * @param environment - final login-shell environment inherited by Host.
 * @returns the Host environment with its complete extra trust bundle.
 */
export async function prepareInternalCaEnvironment(
  manifest: unknown,
  userData: string,
  environment: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  const pem = internalCaPemOf(manifest)
  if (pem === undefined) return environment
  const previous = environment.NODE_EXTRA_CA_CERTS
  const existing = previous === undefined ? undefined : await readFile(previous, 'utf8')
  const path = join(userData, existing === undefined ? 'internal-ca.pem' : 'internal-ca-bundle.pem')
  await writeFileAtomic(path, existing === undefined ? pem : `${existing.trimEnd()}\n${pem}`, { mode: 0o600, dirMode: 0o700 })
  // Node children inherit the combined bundle. The Host also loads it through fs for Unicode Windows profiles.
  return { ...environment, DSH_INTERNAL_CA_FILE: path, NODE_EXTRA_CA_CERTS: path }
}
