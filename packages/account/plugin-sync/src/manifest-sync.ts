/**
 * Pure reconciliation rules for role-driven plugin sync. No network, no file
 * system: the caller supplies the manifest, what this account already manages,
 * and what is installed, and receives the exact actions to take.
 *
 * Two invariants drive every rule here:
 * - a failed or missing manifest never means "revoke everything" — the caller
 *   keeps the last known state and passes it in;
 * - only packages this account manages are ever removed. A user-installed or
 *   officially bundled package is never touched.
 */

import { createHash } from 'node:crypto'
import type { ManagedPluginApplyState, PluginManifestItem } from './contracts.ts'
import type { InstalledPluginView, SyncDecision } from './types.ts'

/** A managed entry this account owns, as persisted between runs. */
export interface ManagedRecord {
  readonly packageName: string
  readonly version: string
  readonly sha256: string
  /** Outcome of the last attempt; a record that did not land is not current. */
  readonly state?: ManagedPluginApplyState
}

/** Whether a managed record describes a plugin that is actually in place. */
function isCurrent(record: ManagedRecord): boolean {
  // A record whose last attempt did not land is not evidence the package is in
  // place, so it must be reconciled again rather than kept.
  return record.state === undefined || record.state === 'applied' || record.state === 'restart-required'
}

/**
 * Compare two dotted version strings, tolerating a prerelease suffix.
 * `0.2.3-alpha.2` sorts below `0.2.3`, per semver's prerelease rule.
 * @param left - version under test.
 * @param right - version to compare against.
 * @returns negative, zero, or positive, like a comparator.
 */
export function compareVersions(left: string, right: string): number {
  const split = (value: string): { core: number[]; pre: string[] } => {
    const [core = '', pre = ''] = value.trim().replace(/^v/u, '').split('-', 2)
    return {
      core: core.split('.').map((part) => {
        const digits = /^\d+/u.exec(part)
        return digits === null ? 0 : Number(digits[0])
      }),
      pre: pre === '' ? [] : pre.split('.'),
    }
  }
  const a = split(left)
  const b = split(right)
  for (let index = 0; index < Math.max(a.core.length, b.core.length); index++) {
    const diff = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (diff !== 0) return diff
  }
  // A release outranks any prerelease of the same core version.
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const leftPart = a.pre[index]
    const rightPart = b.pre[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    const leftNumber = /^\d+$/u.test(leftPart)
    const rightNumber = /^\d+$/u.test(rightPart)
    if (leftNumber && rightNumber) {
      const diff = Number(leftPart) - Number(rightPart)
      if (diff !== 0) return diff
    } else if (leftNumber !== rightNumber) {
      return leftNumber ? -1 : 1
    } else if (leftPart !== rightPart) {
      return leftPart < rightPart ? -1 : 1
    }
  }
  return 0
}

/**
 * Whether a host version satisfies a plugin's declared minimum.
 *
 * The server publishes `minDshVersion` either as a caret/tilde range or as a
 * bare version. Only a leading `^`/`~`/`>=` is interpreted; anything else is
 * treated as an exact floor, which is the conservative reading.
 * @param minimum - the plugin's declared minimum.
 * @param host - the running harness version.
 */
export function satisfiesMinimum(minimum: string, host: string): boolean {
  const range = minimum.trim()
  if (range === '') return true
  const match = /^(\^|~|>=)?\s*(.+)$/u.exec(range)
  if (match === null) return false
  const operator = match[1] ?? ''
  const target = (match[2] ?? '').trim()
  if (target === '') return false
  const diff = compareVersions(host, target)
  if (operator === '^' || operator === '>=') return diff >= 0
  // A tilde pins the minor line; a bare version is an exact floor below.
  if (operator === '~') {
    if (diff < 0) return false
    const coreMinor = (value: string): string => value.trim().replace(/^v/u, '').split('-', 1)[0]?.split('.').slice(0, 2).join('.') ?? ''
    return coreMinor(host) === coreMinor(target)
  }
  return diff >= 0
}

/** Lowercase hex SHA-256 of one payload. */
export function digestOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Whether a downloaded payload is exactly what the manifest described.
 * @param bytes - downloaded body.
 * @param expectedSha256 - lowercase hex digest from the manifest.
 */
export function verifyDigest(bytes: Uint8Array, expectedSha256: string): boolean {
  return digestOf(bytes) === expectedSha256.trim().toLowerCase()
}

/**
 * Decide what to do with every manifest entry, given this account's managed
 * records and what is installed. A revoked plugin is removed only when this
 * account manages it; anything else is left alone.
 * @param manifest - the server's current manifest items.
 * @param managed - entries this account owns from earlier runs.
 * @param installed - what the local install tree currently holds.
 * @param hostVersion - running harness version, for the compatibility floor.
 * @returns one decision per managed or manifest package, plus removals.
 */
export function reconcileManifest(
  manifest: readonly PluginManifestItem[],
  managed: readonly ManagedRecord[],
  installed: readonly InstalledPluginView[],
  hostVersion: string,
): SyncDecision[] {
  const managedByName = new Map(managed.map(record => [record.packageName, record]))
  const installedByName = new Map(installed.map(entry => [entry.packageName, entry]))
  const offered = new Set(manifest.map(item => item.packageName))
  const decisions: SyncDecision[] = []

  for (const item of manifest) {
    if (!satisfiesMinimum(item.minDshVersion, hostVersion)) continue
    const current = installedByName.get(item.packageName)
    const record = managedByName.get(item.packageName)
    if (record !== undefined) {
      // A managed entry is current only when the ledger agrees *and* the tree
      // still holds that exact version: a package the user removed through the
      // manager must be reinstalled rather than reported as fine.
      const matches = isCurrent(record)
        && record.version === item.version
        && record.sha256 === item.sha256
        && current?.version === item.version
      // This account already owns the package, so keeping it current is not the
      // same question as adopting a new one: the required-only rule applies to
      // a first install, and an owned optional entry still upgrades.
      decisions.push({ item, action: matches ? 'keep' : 'install' })
      continue
    }
    // Anything this account does not manage belongs to the user or the bundle.
    // Ownership never changes on the strength of a manifest: an installed copy
    // at any version is left exactly as it is.
    if (current !== undefined) {
      decisions.push({ item, action: 'keep' })
      continue
    }
    // A first install happens only for a required capability.
    decisions.push({ item, action: item.installMode === 'required' ? 'install' : 'keep' })
  }

  // Revocation: only entries this account manages may be removed.
  for (const record of managed) {
    if (offered.has(record.packageName)) continue
    decisions.push({
      item: {
        packageName: record.packageName,
        displayName: record.packageName,
        version: record.version,
        url: '',
        sha256: record.sha256,
        capabilityKey: '',
        installMode: 'optional',
        minDshVersion: '',
      },
      action: 'remove',
    })
  }
  return decisions
}
