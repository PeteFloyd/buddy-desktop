/** Main-only integration for the explicitly enabled client-identity inner-test flow. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { createCompanySsoClient, type CompanySsoConfig } from './company-sso-client.ts'
import type { CompanySsoStageEvent, CompanySsoReason } from './company-sso-log.ts'
import type { DesktopWelcomeBackend } from './welcome-backend.ts'
import type { SsoCoordinatorDeps } from './sso-coordinator.ts'
import type { BuddySsoErrorCode } from '@deepseek-ai/dsh-buddy-account/types'

/** Parsed private file. Invalid opt-in never falls back to server-side exchange. */
export type DesktopDirectSsoConfig = { mode: 'server' } | { mode: 'invalid' } | { mode: 'desktop-direct'; company: CompanySsoConfig }

/**
 * Read the fixed private configuration without changing the process or Host environment.
 * @param userData - Electron's private application data directory.
 * @returns Disabled, explicitly configured, or fail-closed invalid configuration.
 */
export async function readDesktopDirectSsoConfig(userData: string): Promise<DesktopDirectSsoConfig> {
  let source: string
  try { source = await readFile(join(userData, 'sso-client.env'), 'utf8') }
  catch (error) { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT' ? { mode: 'server' } : { mode: 'invalid' } }
  if (Buffer.byteLength(source) > 65536) return { mode: 'invalid' }
  let env: Record<string, string | undefined>
  try { env = parseEnv(source) } catch (_invalidPrivateFile) { return { mode: 'invalid' } }
  const mode = env.SSO_DESKTOP_DIRECT_DEMO
  if (mode === undefined || mode === '0') return { mode: 'server' }
  if (mode !== '1' || !env.SSO_CLIENT_SECRET || !env.SSO_CLIENT_ID) return { mode: 'invalid' }
  return { mode: 'desktop-direct', company: {
    clientId: env.SSO_CLIENT_ID, clientSecret: env.SSO_CLIENT_SECRET,
    ...(env.SSO_ENTRY_URL === undefined ? {} : { entryUrl: env.SSO_ENTRY_URL }),
    ...(env.SSO_AUTHORIZE_URL === undefined ? {} : { authorizeUrl: env.SSO_AUTHORIZE_URL }),
    ...(env.SSO_TOKEN_URL === undefined ? {} : { tokenUrl: env.SSO_TOKEN_URL }),
    ...(env.SSO_USERINFO_URL === undefined ? {} : { userInfoUrl: env.SSO_USERINFO_URL }),
  } }
}

function panelError(reason: CompanySsoReason): BuddySsoErrorCode {
  if (reason === 'cancelled' || reason === 'authorization_denied') return 'SSO_CANCELLED'
  if (reason === 'expired' || reason === 'attempt_used') return 'SSO_ATTEMPT_EXPIRED'
  if (reason === 'not_configured' || reason === 'unavailable' || reason === 'timeout') return 'SSO_UNAVAILABLE'
  return 'SSO_FAILED'
}

/**
 * Adapt the local company transport to the welcome window's owned gateway attempt.
 * @param config - Explicit main-only private configuration.
 * @param backend - Authenticated Host operations; company credentials are never passed to it.
 * @param record - Credential-free diagnostic sink shared with the coordinator.
 * @returns Direct-mode operations; the coordinator retains listener and cancellation ownership.
 */
export function desktopDirectSsoOperations(
  config: Exclude<DesktopDirectSsoConfig, { mode: 'server' }>,
  backend: Pick<DesktopWelcomeBackend, 'startDesktopSso' | 'completeDesktopSso' | 'cancelSso'>,
  record: (event: CompanySsoStageEvent) => void,
): Pick<SsoCoordinatorDeps, 'start' | 'complete' | 'cancel' | 'exchangeMode'> {
  type LocalClient = ReturnType<typeof createCompanySsoClient>
  const active = new Map<string, { client: LocalClient; localId: string; traceId: string; signal: AbortSignal }>()
  const emit = (event: CompanySsoStageEvent): void => {
    try { record(event) } catch (_diagnosticFailure) { /* Diagnostics cannot alter authentication. */ }
  }
  return {
    exchangeMode: 'desktop-direct',
    async start(context) {
      if (config.mode === 'invalid') {
        emit({ traceId: context.traceId, stage: 'attempt', status: 'failed', errorCode: 'not_configured' })
        return { ok: false, errorCode: 'SSO_UNAVAILABLE' }
      }
      const client = createCompanySsoClient(config.company, { record: (event) => {
        if (event.stage === 'attempt' || event.stage === 'account_session' || event.stage === 'start') return
        emit({ ...event, traceId: context.traceId })
      } })
      const local = await client.start(context.signal)
      if (!local.ok) return { ok: false, errorCode: panelError(local.reason) }
      if (context.signal.aborted) { client.cancel(); return { ok: false, errorCode: 'SSO_CANCELLED' } }
      emit({ traceId: context.traceId, stage: 'gateway_start', status: 'started' })
      let gateway: Awaited<ReturnType<DesktopWelcomeBackend['startDesktopSso']>>
      try {
        gateway = await backend.startDesktopSso({ authorizeUrl: local.attempt.authorizeUrl, expiresAt: local.attempt.expiresAt })
      }
      catch (error) { client.cancel(); throw error }
      emit({ traceId: context.traceId, stage: 'gateway_start', status: gateway.ok ? 'succeeded' : 'failed', ...gateway.ok ? {} : { errorCode: gateway.errorCode } })
      if (!gateway.ok) { client.cancel(); return gateway }
      active.set(gateway.attempt.attemptId, { client, localId: local.attempt.attemptId, traceId: context.traceId, signal: context.signal })
      return gateway
    },
    async complete(input) {
      const local = active.get(input.attemptId)
      if (local === undefined) return { ok: false, errorCode: 'SSO_FAILED' }
      const query = new URLSearchParams({ state: input.state, code: input.code }).toString()
      const approval = await local.client.complete(local.localId, query, local.signal)
      if (!approval.ok) return { ok: false, errorCode: panelError(approval.reason) }
      if (local.signal.aborted) return { ok: false, errorCode: 'SSO_CANCELLED' }
      emit({ traceId: local.traceId, stage: 'backend_complete', status: 'started' })
      const result = await backend.completeDesktopSso({ attemptId: input.attemptId, proof: input.proof, state: input.state,
        identity: { uid: approval.credential.uid, ...approval.identity } })
      if (!local.signal.aborted) emit({ traceId: local.traceId, stage: 'backend_complete', status: result.ok ? 'succeeded' : 'failed', ...result.ok ? {} : { errorCode: result.errorCode } })
      active.delete(input.attemptId)
      return result
    },
    async cancel(attemptId, proof) {
      const local = active.get(attemptId)
      local?.client.cancel(local.localId); active.delete(attemptId)
      await backend.cancelSso(attemptId, proof)
    },
  }
}
