<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import { Layout, LayoutHeader, LayoutContent, Card } from '@arco-design/web-vue'
import { useAppStore } from '@/stores/app'
import { onSshMcpActivity } from '@/api/tauri'

// 组件
import TopBar from '@/components/TopBar.vue'
import HostRail from '@/components/HostRail.vue'
import ContextDock from '@/components/ContextDock.vue'
import TerminalPanel from '@/components/TerminalPanel.vue'
import ConnectionModal from '@/components/ConnectionModal.vue'
import EditorModal from '@/components/EditorModal.vue'
import CommandPalette from '@/components/CommandPalette.vue'
import SettingsModal from '@/components/SettingsModal.vue'
import ImportSshConfigModal from '@/components/ImportSshConfigModal.vue'

const store = useAppStore()
let unsubscribeMcp: (() => void) | undefined
let disposed = false

// 从本地存储恢复状态
onMounted(() => {
  store.loadFromStorage()
  void onSshMcpActivity(store.recordMcpActivity).then(unsubscribe => {
    if (disposed) unsubscribe()
    else unsubscribeMcp = unsubscribe
  }).catch(error => console.warn('[MCP] Activity subscription failed:', error))
})

onUnmounted(() => {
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
      <HostRail v-if="store.showHostRail" />

      <main class="workspace-main">
        <Card class="panel terminal-card" :bordered="false">
          <TerminalPanel />
        </Card>
      </main>

      <ContextDock v-if="store.showContextDock" />
    </LayoutContent>

    <!-- 弹窗 / 浮层 -->
    <ConnectionModal />
    <EditorModal />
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
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 8px;
}

.panel {
  border-radius: 12px;
  background: var(--panel-bg);
  backdrop-filter: blur(20px);
  box-shadow: 0 4px 24px var(--panel-shadow);
  overflow: hidden;
  /* 去掉叠加的内边距和描边，把空间还给终端 */
  padding: 0;
  border: none;
}

.panel :deep(.arco-card-body) {
  padding: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
}

.terminal-card {
  flex: 1;
  min-height: 0;
}
</style>
