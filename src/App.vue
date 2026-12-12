<script setup lang="ts">
import { onMounted, onUnmounted, watch } from 'vue'
import { Layout, LayoutHeader, LayoutContent } from '@arco-design/web-vue'
import { useAppStore } from '@/stores/app'
import { onSshMcpActivity } from '@/api/tauri'

// 组件
import ActivityRail from '@/components/ActivityRail.vue'
import WorkspaceStatus from '@/components/WorkspaceStatus.vue'
import TopBar from '@/components/TopBar.vue'
import HostRail from '@/components/HostRail.vue'
import ContextDock from '@/components/ContextDock.vue'
import TerminalPanel from '@/components/TerminalPanel.vue'
import ConnectionModal from '@/components/ConnectionModal.vue'
import EditorWorkspace from '@/components/EditorWorkspace.vue'
import CommandPalette from '@/components/CommandPalette.vue'
import SettingsModal from '@/components/SettingsModal.vue'
import ImportSshConfigModal from '@/components/ImportSshConfigModal.vue'

const store = useAppStore()
let unsubscribeMcp: (() => void) | undefined
let disposed = false

let systemTheme: MediaQueryList | undefined

function syncComponentTheme() {
  const dark = store.theme === 'night' || store.theme === 'slate'
    || (store.theme === 'system' && systemTheme?.matches)
  if (dark) document.body.setAttribute('arco-theme', 'dark')
  else document.body.removeAttribute('arco-theme')
}

watch(() => store.theme, syncComponentTheme)
onMounted(() => {
  systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
  systemTheme.addEventListener('change', syncComponentTheme)
  syncComponentTheme()
  void onSshMcpActivity(store.recordMcpActivity).then(unsubscribe => {
    if (disposed) unsubscribe()
    else unsubscribeMcp = unsubscribe
  }).catch(error => console.warn('[MCP] Activity subscription failed:', error))
})

onUnmounted(() => {
  systemTheme?.removeEventListener('change', syncComponentTheme)
  disposed = true
  unsubscribeMcp?.()
})
</script>

<template>
  <Layout class="app-layout">
    <!-- 顶栏 -->
    <LayoutHeader>
      <TopBar />
    </LayoutHeader>

    <!-- 三区工作台：主机栏 | 终端 | 上下文面板 -->
    <LayoutContent class="workspace">
      <ActivityRail />
      <HostRail v-if="store.showHostRail" />

      <main class="workspace-main">
        <TerminalPanel />
        <EditorWorkspace />
      </main>

      <ContextDock v-if="store.showContextDock" />
    </LayoutContent>
    <WorkspaceStatus />

    <!-- 弹窗 / 浮层 -->
    <ConnectionModal />
    <CommandPalette />
    <SettingsModal />
    <ImportSshConfigModal />
  </Layout>
</template>

<style>
/* 全局样式 */
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

html, body, #app {
  height: 100%;
  width: 100%;
  overflow: hidden;
}

body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  background: var(--app-bg);
}
</style>

<style scoped>
.app-layout {
  height: 100vh;
  background: transparent;
}

.app-layout :deep(.arco-layout-header) {
  height: auto;
  padding: 0;
  background: transparent;
  flex-shrink: 0;
}

/* 三区横向排布，中间终端吃掉剩余宽度 */
.workspace {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.workspace-main {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--terminal-bg);
  overflow: hidden;
}
</style>
