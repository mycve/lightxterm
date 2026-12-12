import { startForward } from '@/api/tauri'
import type { ForwardRule, useAppStore } from '@/stores/app'

type AppStore = ReturnType<typeof useAppStore>

export async function activateForward(store: AppStore, id: string): Promise<boolean> {
  const rule = store.forwards.find(item => item.id === id)
  if (!rule || (rule.status !== 'waiting' && rule.status !== 'failed')) return false
  const connectionId = rule.connectionId
  if (!store.sessions.some(item => item.sessionId === connectionId && item.status === 'connected')) return false
  rule.status = 'starting'
  rule.error = undefined
  const isCurrent = () => store.forwards.includes(rule) && rule.connectionId === connectionId && rule.status === 'starting'

  try {
    await startForward({
      id,
      connection_id: connectionId,
      local_port: rule.localPort,
      remote_host: rule.remoteHost,
      remote_port: rule.remotePort,
    })
    if (!isCurrent()) return false
    rule.status = 'enabled'
    store.rememberForward(rule)
    return true
  } catch (error) {
    if (isCurrent()) {
      rule.status = 'failed'
      rule.error = typeof error === 'string' ? error : String(error)
    }
    return false
  }
}

export async function restoreForwards(store: AppStore, sessionId: string) {
  const session = store.sessions.find(item => item.sessionId === sessionId)
  if (session?.status !== 'connected') return
  const saved = store.connections.find(item => item.id === session.configId)?.forwardRules ?? []
  for (const rule of saved) store.addForward({ ...rule, connectionId: sessionId, status: 'waiting' })
  await Promise.all(store.forwards
    .filter((rule: ForwardRule) => rule.connectionId === sessionId && rule.status === 'waiting')
    .map(rule => activateForward(store, rule.id)))
}
