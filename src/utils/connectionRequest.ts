import { reactive } from 'vue'
import type { ConnectionConfig } from '@/stores/app'

export type ConnectionOutcome =
  | { status: 'connected'; sessionId: string }
  | { status: 'cancelled' | 'busy' }
  | { status: 'failed'; error?: string }

export interface ConnectionRequest {
  config: ConnectionConfig
  label?: string
  restoring?: boolean
  respond: (result: Promise<ConnectionOutcome>) => void
}

export const pendingConnections = reactive(new Set<string>())

export function requestConnection(config: ConnectionConfig, label?: string, restoring = false): Promise<ConnectionOutcome> {
  let result: Promise<ConnectionOutcome> | undefined
  window.dispatchEvent(new CustomEvent<ConnectionRequest>('lightxterm-connect', {
    detail: { config, label, restoring, respond: response => { result = response } },
  }))
  return result ?? Promise.resolve({ status: 'failed' })
}
