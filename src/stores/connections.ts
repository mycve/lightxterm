import { ref } from 'vue'
import { credential } from '@/api/tauri'
import type { ConnectionConfig } from './app'
import { forgetKeyPassphrase, rememberKeyPassphrase } from '@/utils/sshCredentials'

const storageKey = 'lightxterm_connections'

export function createConnections() {
  const connections = ref<ConnectionConfig[]>([])
  const selectedConnectionId = ref<string | null>(null)
  const credentialWarning = ref(false)
  const pendingMigration = new Set<string>()

  async function restoreConnections() {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return
    const records: ConnectionConfig[] = JSON.parse(raw)
    credentialWarning.value = false
    pendingMigration.clear()
    const migrated: string[] = []
    for (const item of records) {
      try {
        if (item.password) {
          const id = crypto.randomUUID()
          await credential(id, 'write', item.password)
          item.credentialId = id
          migrated.push(id)
        } else if (item.credentialId) {
          item.password = await credential(item.credentialId, 'read') ?? undefined
          if (!item.password) credentialWarning.value = true
        }
      } catch {
        // Keep the original record intact until its password has a durable replacement.
        if (item.password) pendingMigration.add(item.id)
        credentialWarning.value = true
      }
    }
    if (migrated.length) {
      try {
        persistConnections(records)
      } catch {
        for (const id of migrated) removeCredential(id)
        for (const item of records) {
          if (item.password && item.credentialId && migrated.includes(item.credentialId)) {
            pendingMigration.add(item.id)
            delete item.credentialId
          }
        }
        credentialWarning.value = true
      }
    }
    connections.value = records
  }

  function persistConnections(source = connections.value) {
    const records = source.map(item => {
      const { id, name, host, port, user, authType, credentialId, privateKeyPath, certificatePath,
        autoReconnect, forwardRules, group, jumpHostId, sftpBookmarks, note, favorite, lastUsed } = item
      return { id, name, host, port, user, authType, credentialId, privateKeyPath, certificatePath,
        autoReconnect, forwardRules, group, jumpHostId, sftpBookmarks, note, favorite, lastUsed,
        password: pendingMigration.has(id) ? item.password : undefined }
    })
    localStorage.setItem(storageKey, JSON.stringify(records))
  }

  // 添加或更新连接配置
  async function saveConnection(config: ConnectionConfig) {
    const previous = connections.value.find(item => item.id === config.id)
    const previousKey = previous?.credentialId
    if (previousKey && previous?.password === undefined && config.authType === 'password' && !config.password) {
      throw new Error('Credential unavailable')
    }
    const nextKey = config.password ? crypto.randomUUID() : undefined
    if (nextKey) await credential(nextKey, 'write', config.password)
    const index = connections.value.findIndex(item => item.id === config.id)
    if (connections.value[index] !== previous) {
      if (nextKey) removeCredential(nextKey)
      throw new Error('Connection changed while saving')
    }
    const { keyPassphrase: _keyPassphrase, ...saved } = config
    const updated = { ...saved, credentialId: nextKey, forwardRules: previous?.forwardRules,
      sftpBookmarks: previous?.sftpBookmarks, favorite: previous?.favorite, lastUsed: previous?.lastUsed ?? config.lastUsed }
    const next = connections.value.slice()
    if (index >= 0) next[index] = updated
    else next.unshift(updated)
    const migrating = pendingMigration.delete(config.id)
    try {
      persistConnections(next)
    } catch (error) {
      if (migrating) pendingMigration.add(config.id)
      if (nextKey) removeCredential(nextKey)
      throw error
    }
    connections.value = next
    rememberKeyPassphrase(config)
    selectedConnectionId.value = config.id
    if (previousKey) removeCredential(previousKey)
  }

  function removeCredential(id: string) {
    void credential(id, 'delete').catch(() => { credentialWarning.value = true })
  }

  // 删除连接配置
  function deleteConnection(id: string) {
    const key = connections.value.find(item => item.id === id)?.credentialId
    const next = connections.value.filter(c => c.id !== id)
    persistConnections(next)
    pendingMigration.delete(id)
    forgetKeyPassphrase(id)
    connections.value = next
    if (selectedConnectionId.value === id) {
      selectedConnectionId.value = null
    }
    if (key) removeCredential(key)
  }

  return { connections, selectedConnectionId, credentialWarning, restoreConnections,
    saveConnection, deleteConnection, persistConnections }
}
