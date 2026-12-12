<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore, type ContextDockTab } from '@/stores/app'
import SftpPanel from '@/components/SftpPanel.vue'
import ForwardPanel from '@/components/ForwardPanel.vue'
import SshMcpPanel from '@/components/SshMcpPanel.vue'

const { t } = useI18n()
const store = useAppStore()

// 用 computed 保证切换语言后标签跟着更新
const tabs = computed<Array<{ key: ContextDockTab; label: string }>>(() => [
  { key: 'sftp', label: t('sftp.title') },
  { key: 'forward', label: t('dock.forward') },
  { key: 'mcp', label: 'MCP' },
])

const resizing = ref(false)
const showSftpPanes = computed(() => store.contextDockTab === 'sftp' && store.sftpDualPane)
const dockWidth = computed(() => showSftpPanes.value
  ? 'max(' + store.contextDockWidth + 'px, min(800px, 68vw))'
  : store.contextDockWidth + 'px')

function selectTab(key: ContextDockTab) {
  store.contextDockTab = key
  store.saveToStorage()
}

function startResize(event: MouseEvent) {
  event.preventDefault()
  resizing.value = true
  const startX = event.clientX
  const startWidth = store.contextDockWidth
  const target = store.activeSession

  const onMove = (moveEvent: MouseEvent) => {
    if (store.activeSession !== target) return onUp()
    // 面板在右侧：向左拖动 = 变宽。拖动过程中只更新内存，不写 localStorage
    const next = startWidth + (startX - moveEvent.clientX)
    store.contextDockWidth = Math.min(720, Math.max(300, Math.round(next)))
  }

  const onUp = (): void => {
    stopResize = undefined
    resizing.value = false
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    // 松手时再落盘
    store.saveToStorage()
  }

  stopResize = onUp
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
}

let stopResize: (() => void) | undefined
onUnmounted(() => stopResize?.())
</script>

<template>
  <aside class="context-dock" :style="{ width: dockWidth, maxWidth: 'calc(100% - ' + (290 + (store.showHostRail ? store.railWidth : 0)) + 'px)' }">
    <div v-if="!showSftpPanes" class="dock-resizer" :class="{ 'is-active': resizing }" @mousedown="startResize"></div>

    <div class="dock-header">
      <div class="dock-tabs">
        <button
          v-for="tab in tabs"
          :key="tab.key"
          type="button"
          class="dock-tab"
          :class="{ 'is-active': store.contextDockTab === tab.key }"
          @click="selectTab(tab.key)"
        >
          <span class="dock-tab-label">{{ tab.label }}</span>
        </button>
      </div>
      <div class="dock-actions">
        <button
          v-if="store.contextDockTab === 'sftp'"
          class="dock-panes"
          type="button"
          :aria-pressed="store.sftpDualPane"
          @click="store.sftpDualPane = !store.sftpDualPane; store.saveToStorage()"
        >{{ t('sftp.dualPane') }}</button>
        <button class="dock-close" type="button" :title="t('common.close')" @click="store.toggleContextDock()">✕</button>
      </div>
    </div>

    <div class="dock-body">
      <div v-show="store.contextDockTab === 'sftp'" class="dock-pane">
        <SftpPanel />
      </div>
      <div v-show="store.contextDockTab === 'forward'" class="dock-pane">
        <ForwardPanel :key="store.activeSessionId ?? undefined" />
      </div>
      <div v-show="store.contextDockTab === 'mcp'" class="dock-pane">
        <SshMcpPanel />
      </div>
    </div>
  </aside>
</template>

<style scoped>
.dock-actions { display: flex; align-items: center; gap: 6px; }
.dock-panes {
  padding: 3px 7px;
  border: 1px solid var(--app-border);
  border-radius: 5px;
  background: transparent;
  color: var(--color-text-2);
  cursor: pointer;
  white-space: nowrap;
  font-size: 12px;
}
.dock-panes[aria-pressed='true'] { background: var(--color-fill-2); color: var(--color-text-1); }

.context-dock {
  position: relative;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 300px;
  background: var(--panel-bg);
  border-left: 1px solid var(--app-border);
}

.dock-resizer {
  position: absolute;
  left: -3px;
  top: 0;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  z-index: 10;
}

.dock-resizer:hover,
.dock-resizer.is-active {
  background: rgb(var(--primary-6));
  opacity: 0.35;
}

.dock-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: var(--workspace-header);
  padding-inline: var(--sidebar-inset);
  border-bottom: 1px solid var(--app-border);
  flex-shrink: 0;
}

.dock-tabs {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--color-fill-2);
  min-width: 0;
}

.dock-tab {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: var(--density-pad-y) 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-2);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}

.dock-tab:hover {
  color: var(--color-text-1);
}

.dock-tab.is-active {
  background: var(--card-bg);
  color: var(--color-text-1);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

.dock-close {
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-3);
  font-size: 11px;
  cursor: pointer;
}

.dock-close:hover {
  background: var(--color-fill-2);
  color: var(--color-text-1);
}

.dock-body {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
  padding: var(--sidebar-inset);
}

.dock-pane {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.dock-pane > * {
  flex: 1;
  min-height: 0;
  min-width: 0;
}
</style>
