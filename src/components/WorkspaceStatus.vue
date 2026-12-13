<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatBytes } from '@/utils/formatBytes'
import { Folder, ArrowLeftRight, Cable, ArrowDownUp } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useAppStore, type ContextDockTab } from '@/stores/app'
import { useSftpTransfers } from '@/composables/useSftpTransfers'

const { t } = useI18n()
const store = useAppStore()
const { transferCount, transferTasks } = useSftpTransfers()
const speed = ref(0)
const running = computed(() => transferTasks.value.filter(task => task.status === 'running' && task.operation !== 'delete'))
watch(() => running.value.length > 0, (active, _, cleanup) => {
  speed.value = 0
  if (!active) return
  const previous = new Map(running.value.map(task => [task.id, task.transferred]))
  let last = performance.now()
  const timer = window.setInterval(() => {
    let bytes = 0
    for (const task of running.value) {
      bytes += Math.max(0, task.transferred - (previous.get(task.id) ?? 0))
      previous.set(task.id, task.transferred)
    }
    const now = performance.now()
    speed.value = bytes * 1000 / Math.max(1, now - last)
    last = now
  }, 1000)
  cleanup(() => window.clearInterval(timer))
}, { immediate: true })
const tools = { sftp: Folder, forward: ArrowLeftRight, mcp: Cable }
function toggle(tab: ContextDockTab) {
  if (store.showContextDock && store.contextDockTab === tab) store.toggleContextDock()
  else store.openContextDock(tab)
}
</script>

<template>
  <footer>
    <span class="dot" :class="store.activeSession?.status"></span>
    <span class="label">{{ store.activeSession?.label || t('terminal.notConnected') }}</span>
    <span v-if="store.activeSession?.status">{{ t('terminal.' + store.activeSession.status) }}</span>
    <span v-if="store.credentialWarning" class="warning">{{ t('workbench.credentials') }}</span>
    <span v-if="store.activeSession?.status === 'connected' && store.activeSession.connectMs != null">
      · {{ t('workbench.duration') }} {{ store.activeSession.connectMs }} ms
    </span>
    <span class="encoding">{{ store.activeSession?.local ? 'UTF-8' : store.encoding.toUpperCase() }}</span>
    <span>{{ store.activeSession?.grid }}</span>
    <button v-if="transferTasks.length && !store.activeSession?.local" :title="t('transfer.tasks')" @click="store.openContextDock('sftp')">
      <ArrowDownUp :size="13" />{{ transferCount || transferTasks.length }}
      <span v-if="speed">{{ formatBytes(speed) }}/s</span>
    </button>
    <button v-for="(icon, key) in tools" v-show="!store.activeSession?.local" :key="key" :aria-pressed="store.showContextDock && store.contextDockTab === key" @click="toggle(key)">
      <component :is="icon" :size="14" />{{ key === 'forward' ? t('dock.forward') : key.toUpperCase() }}
    </button>
  </footer>
</template>

<style scoped>
footer, button { display: flex; align-items: center; gap: 6px; font: inherit; }
footer {
  height: 28px;
  flex: none;
  padding-inline: 14px 6px;
  background: var(--topbar-bg);
  border-top: 1px solid var(--app-border);
  font-size: 12px;
  color: var(--color-text-2);
}
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--color-text-3); }
.connected { background: #23b981; }
.connecting { background: #e6a23c; }
.warning { color: rgb(var(--danger-6)); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.label { max-width: 25vw; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.encoding { margin-left: auto; }
button { cursor: pointer; border: 0; background: transparent; height: 100%; padding: 0 9px; color: inherit; }
button:hover { background: var(--color-fill-2); }
button[aria-pressed="true"] { color: rgb(var(--primary-6)); background: rgba(var(--primary-6), .1); }
</style>
