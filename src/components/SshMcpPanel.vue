<script setup lang="ts">
import { computed } from 'vue'
import { Button, Empty, Space, Tag } from '@arco-design/web-vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { useSshMcp } from '@/composables/useSshMcp'
import { useTerminal } from '@/composables/useTerminal'
import { formatBytes } from '@/utils/formatBytes'

const { t } = useI18n()
const store = useAppStore()
const { toggleMcp, copyMcpUrl, mcpPending } = useSshMcp()
const { reconnect, reconnectingSessions } = useTerminal()
const session = computed(() => store.activeSession)
const mcpHost = computed(() => session.value?.mcpUrl ? new URL(session.value.mcpUrl).host : '')
const activities = computed(() => session.value?.mcpActivity ?? [])
const statusLabels = computed(() => ({
  running: t('mcp.running'),
  completed: t('mcp.completed'),
  failed: t('mcp.failed'),
  interrupted: t('mcp.interrupted'),
}))
const statusColors = { running: 'blue', completed: 'green', failed: 'red', interrupted: 'gray' }
</script>

<template>
  <section class="mcp-panel">
    <template v-if="session">
      <div class="mcp-controls">
        <strong>{{ session.label }}</strong>
        <span>{{ !session.mcpUrl ? t('mcp.disabled') : session.status === 'connected' ? t('mcp.enabled') : t('mcp.sshUnavailable') }}</span>
        <Space wrap>
          <Button
            size="small"
            :type="session.mcpUrl ? 'secondary' : 'primary'"
            :disabled="!session.mcpUrl && session.status !== 'connected'"
            :loading="mcpPending.has(session.mcpTabId ?? session.sessionId)"
            @click="toggleMcp(session)"
          >{{ session.mcpUrl ? t('terminal.stopMcp') : t('terminal.startMcp') }}</Button>
          <Button v-if="session.mcpUrl" size="small" @click="copyMcpUrl(session)">{{ t('terminal.copyMcpUrl') }}</Button>
          <Button
            v-if="session.mcpUrl && session.status === 'disconnected'"
            size="small"
            :loading="reconnectingSessions.has(session.sessionId)"
            @click="reconnect(session.sessionId)"
          >{{ t('terminal.reconnect') }}</Button>
        </Space>
        <small v-if="mcpHost">Streamable HTTP · {{ mcpHost }}</small>
      </div>
      <h3>{{ t('mcp.activity') }}</h3>
      <ul v-if="activities.length" class="mcp-activity">
        <li v-for="item in activities" :key="item.id">
          <div class="mcp-activity-row">
            <code>{{ item.tool }}</code>
            <Tag size="small" :color="statusColors[item.status]">{{ statusLabels[item.status] }}</Tag>
            <time>{{ new Date(item.started_at).toLocaleTimeString() }}</time>
          </div>
          <p v-if="item.bytes != null">{{ formatBytes(item.bytes) }}</p>
          <p v-if="item.exit_code != null">{{ t('mcp.exitCode', { code: item.exit_code }) }}</p>
          <p v-if="item.error">{{ item.error }}</p>
        </li>
      </ul>
      <Empty v-else :description="t('mcp.noActivity')" />
    </template>
    <Empty v-else :description="t('mcp.selectSession')" />
  </section>
</template>

<style scoped>
.mcp-panel, .mcp-controls {
  display: flex;
  flex-direction: column;
  gap: var(--density-gap);
}
.mcp-controls { align-items: flex-start; }
.mcp-panel h3 { font-size: 13px; }
.mcp-activity { list-style: none; }
.mcp-activity li {
  padding-block: 8px;
  border-bottom: 1px solid var(--app-border);
  overflow-wrap: anywhere;
}
.mcp-activity-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.mcp-activity-row time { margin-inline-start: auto; }
.mcp-activity-row time, .mcp-activity p, .mcp-controls small {
  color: var(--color-text-2);
  font-size: 12px;
}
</style>
