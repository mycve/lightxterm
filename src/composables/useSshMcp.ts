import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Message } from '@arco-design/web-vue'
import { startSshMcp, stopSshMcp } from '@/api/tauri'
import { useAppStore, type Session } from '@/stores/app'
import { copyText } from '@/utils/clipboard'

const pending = ref(new Set<string>())

export function useSshMcp() {
  const store = useAppStore()
  const { t } = useI18n()

  async function toggleMcp(session: Session | null) {
    if (!session || session.local || (!session.mcpUrl && session.status !== 'connected')) return
    session.mcpTabId ??= session.sessionId
    const id = session.mcpTabId
    if (pending.value.has(id)) return
    pending.value.add(id)
    try {
      if (session.mcpUrl) {
        await stopSshMcp(id)
        session.mcpUrl = undefined
        Message.success(t('terminal.mcpStopped'))
        return
      }
      const url = await startSshMcp(session.sessionId, id, store.encoding, session.mcpPermissions ?? { exec: true, upload: true, download: true })
      if (!store.sessions.includes(session)) {
        await stopSshMcp(id)
        return
      }
      session.mcpUrl = url
      Message.success(t('terminal.mcpStarted'))
    } catch (error) {
      Message.error(String(error))
    } finally {
      pending.value.delete(id)
    }
  }

  async function copyMcpUrl(session: Session | null) {
    if (!session?.mcpUrl) return
    try {
      await copyText(session.mcpUrl)
      Message.success(t('message.copySuccess'))
    } catch {
      Message.error(t('message.copyFailed'))
    }
  }

  return { mcpPending: pending, toggleMcp, copyMcpUrl }
}
