import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Message } from '@arco-design/web-vue'
import { useAppStore, type Session, type WorkspaceEntry } from '@/stores/app'
import { requestConnection, type ConnectionOutcome } from '@/utils/connectionRequest'
import { restorableEntries, restoredLayout, restoreTab } from '@/utils/workspace'

interface RestoreItem {
  entry: WorkspaceEntry
  status: 'waiting' | 'connecting' | ConnectionOutcome['status']
  error?: string
}

interface RestoreRun {
  tabs: WeakMap<Session, WorkspaceEntry>
  items: RestoreItem[]
  running: boolean
  stopping: boolean
}

const restoreRun = ref<RestoreRun>()

export function useWorkspaceRestore() {
  const store = useAppStore()
  const { t } = useI18n()

  function isOpen(entry: WorkspaceEntry) {
    return store.sessions.some(session => session.configId === entry.configId && session.label === entry.label)
  }

  const restorable = computed(() => {
    const previous = restoreRun.value
    const entries = previous
      ? previous.items.filter(item => item.status !== 'connected').map(item => item.entry)
      : store.startupWorkspace ?? store.lastWorkspace
    return restorableEntries(entries, store.connections).filter(entry => !isOpen(entry))
  })
  const running = computed(() => restoreRun.value?.running ?? false)
  const current = computed(() => restoreRun.value?.items.find(item => item.status === 'connecting'))
  const completed = computed(() => restoreRun.value?.items.filter(item => item.status === 'connected').length ?? 0)
  const processed = computed(() => restoreRun.value?.items.filter(item =>
    item.status !== 'waiting' && item.status !== 'connecting',
  ).length ?? 0)

  async function restoreWorkspace() {
    if (running.value || !restorable.value.length) return

    restoreRun.value = {
      tabs: restoreRun.value?.tabs ?? new WeakMap(),
      items: restorable.value.map(entry => ({ entry, status: 'waiting' })),
      running: true,
      stopping: false,
    }
    const run = restoreRun.value
    try {
      for (const item of run.items) {
        if (run.stopping) break
        if (isOpen(item.entry)) {
          item.status = 'connected'
          continue
        }
        const config = store.connections.find(entry => entry.id === item.entry.configId)
        if (!config) {
          item.status = 'failed'
          item.error = t('workspace.hostRemoved')
          continue
        }

        item.status = 'connecting'
        const result = await requestConnection(config, item.entry.label, true)
        item.status = result.status
        if (result.status === 'connected') {
          const session = store.sessions.find(tab => tab.sessionId === result.sessionId)
          if (session) {
            restoreTab(session, item.entry)
            run.tabs.set(session, item.entry)
          }
        }
        if (result.status === 'failed') item.error = result.error
        if (result.status === 'cancelled') break
      }
    } finally {
      run.running = false
    }

    // 只重排本次恢复（含重试）的标签，保留用户已打开的工作区。
    const tabs = new Map<Session, WorkspaceEntry>()
    for (const session of store.sessions) {
      const entry = run.tabs.get(session)
      if (entry) tabs.set(session, entry)
    }
    if (tabs.size && tabs.size === store.sessions.length && !store.editorVisible) {
      const layout = restoredLayout(tabs)
      store.split = layout.split
      store.panes = layout.panes
      if (layout.active) store.activeSessionId = layout.active
    }

    if (completed.value === run.items.length) {
      Message.success(t('workspace.restored', { count: completed.value }))
      restoreRun.value = undefined
    }
  }

  function stopRestore() {
    if (restoreRun.value?.running) restoreRun.value.stopping = true
  }

  function dismissResult() {
    if (!running.value) restoreRun.value = undefined
  }

  return { restorable, restoreRun, running, current, completed, processed, restoreWorkspace, stopRestore, dismissResult }
}
