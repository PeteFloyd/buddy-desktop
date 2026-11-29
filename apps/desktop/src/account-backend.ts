/** Native account commands and Gateway state stream; no renderer receives credentials. */
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { parseRemoteStreamServerMessage, REMOTE_STREAM_MUX_PATH } from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import type { BuddyAccountState } from '@deepseek-ai/dsh-buddy-account/types'

/** Authenticated unary caller shared with native onboarding. */
export type AccountInvoke = (request: { namespace: string; method: string; args: Record<string, unknown> }) => Promise<unknown>

/**
 * Narrow one wire value to an account state this build understands.
 * @param value - decoded state from HTTP or WebSocket.
 * @returns the account state.
 * @throws Error when the payload is not a state this client can render.
 */
export function accountState(value: unknown): BuddyAccountState {
  if (typeof value !== 'object' || value === null || !('status' in value)) throw new Error('desktop account: invalid state')
  switch (value.status) {
    case 'signed_out': {
      const reason = 'reason' in value ? value.reason : undefined
      if (reason !== 'initial' && reason !== 'manual_logout' && reason !== 'session_expired') {
        throw new Error('desktop account: invalid signed-out reason')
      }
      return { status: 'signed_out', reason }
    }
    case 'signing_in': {
      if (!('username' in value) || typeof value.username !== 'string') throw new Error('desktop account: invalid signing-in state')
      return { status: 'signing_in', username: value.username }
    }
    case 'sign_in_failed': {
      const code = 'errorCode' in value ? value.errorCode : undefined
      if (!('username' in value) || typeof value.username !== 'string'
        || (code !== 'INVALID_CREDENTIALS' && code !== 'ACCOUNT_DISABLED' && code !== 'NETWORK_ERROR')) {
        throw new Error('desktop account: invalid failure state')
      }
      return { status: 'sign_in_failed', username: value.username, errorCode: code }
    }
    case 'signed_in': {
      const user = 'user' in value ? value.user : undefined
      if (typeof user !== 'object' || user === null || !('id' in user) || typeof user.id !== 'string'
        || !('username' in user) || typeof user.username !== 'string' || user.username === ''
        || !('displayName' in user) || typeof user.displayName !== 'string' || user.displayName === '') {
        throw new Error('desktop account: invalid signed-in user')
      }
      return { status: 'signed_in', user: { id: user.id, username: user.username, displayName: user.displayName } }
    }
    default: throw new Error('desktop account: unknown account status')
  }
}

/** Native account operations and explicitly owned stream lifetime. */
export interface DesktopAccountBackend {
  /** @returns current account snapshot. */
  state(): Promise<BuddyAccountState>
  /**
   * @param listener - state recipient.
   * @param failed - stream failure recipient.
   * @param expired - live session-expiry recipient.
   * @param onAnalyticsEnabledChanged - optional Desktop collection-policy recipient; disconnected streams publish false.
   * @returns stream disposer.
   */
  watch(
    listener: (state: BuddyAccountState) => void, failed: () => void, expired: () => void,
    onAnalyticsEnabledChanged?: (enabled: boolean) => void,
  ): () => void
}

/**
 * Connect native account operations to the standard authenticated Web backend.
 * @param origin - Host Web origin.
 * @param invoke - validated unary RPC caller.
 * @param cookie - Host authentication Cookie header for the account WebSocket.
 * @returns account operations; watch callers own their subscriptions.
 */
export function desktopAccountBackend(origin: string, invoke: AccountInvoke, cookie: string): DesktopAccountBackend {
  return {
    async state() {
      return accountState(await invoke({ namespace: 'buddyAccount', method: 'getState', args: {} }))
    },
    watch(listener, failed, expired, onAnalyticsEnabledChanged) {
      let closed = false
      let socket: WebSocket | undefined
      let retry: ReturnType<typeof setTimeout> | undefined
      const connect = (): void => {
        const streamId = randomUUID()
        const expiryStreamId = randomUUID()
        const analyticsPolicyStreamId = randomUUID()
        const url = new URL(REMOTE_STREAM_MUX_PATH, origin)
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        socket = new WebSocket(url, { headers: { cookie, origin }, maxPayload: 65_536 })
        socket.on('open', () => {
          if (onAnalyticsEnabledChanged !== undefined) socket?.send(JSON.stringify({ type: 'open', streamId: analyticsPolicyStreamId, endpoint: 'productAnalytics/watchPolicy', payload: { args: {} } }))
          socket?.send(JSON.stringify({ type: 'open', streamId: expiryStreamId, endpoint: 'buddyAccount/watchState', payload: { args: {} } }))
          socket?.send(JSON.stringify({ type: 'open', streamId, endpoint: 'buddyAccount/watchState', payload: { args: {} } }))
        })
        socket.on('message', (data) => {
          try {
            const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
            const frame = parseRemoteStreamServerMessage(bytes.toString('utf8'))
            if (frame.streamId === analyticsPolicyStreamId) {
              if (frame.type === 'item' && typeof frame.value === 'boolean') onAnalyticsEnabledChanged?.(frame.value)
              else onAnalyticsEnabledChanged?.(false)
              return
            }
            if (frame.streamId !== streamId && frame.streamId !== expiryStreamId) throw new Error('desktop account: unexpected stream')
            if (frame.type !== 'item') { socket?.close(); return }
            const state = accountState(frame.value)
            listener(state)
            // The expiry stream carries the same states; an expired session is the only one that changes the window.
            if (state.status === 'signed_out' && state.reason === 'session_expired') expired()
          } catch { socket?.close() }
        })
        socket.on('error', () => { socket?.close() })
        socket.on('close', () => { if (!closed) { onAnalyticsEnabledChanged?.(false); failed(); retry = setTimeout(connect, 1000) } })
      }
      connect()
      return () => { closed = true; onAnalyticsEnabledChanged?.(false); clearTimeout(retry); socket?.close() }
    },
  }
}
