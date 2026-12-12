<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { 
  Button, InputNumber, Input, Message, List, ListItem, ListItemMeta,
  Form, FormItem, Tag, Space, Empty
} from '@arco-design/web-vue'
import { useAppStore } from '@/stores/app'
import { stopForward } from '@/api/tauri'
import { activateForward } from '@/utils/sshForwards'
import { copyText } from '@/utils/clipboard'

const { t } = useI18n()
const store = useAppStore()

const form = ref({
  localPort: null as number | null,
  remoteHost: '127.0.0.1',
  remotePort: null as number | null,
})

const loading = ref(false)
const target = computed(() => store.activeSession?.status === 'connected' ? store.activeSession : null)
const sessionForwards = computed(() => {
  const sessionId = store.activeSession?.sessionId
  return sessionId ? store.forwards.filter(rule => rule.connectionId === sessionId) : []
})
const canSubmit = computed(() => !!target.value && !loading.value
  && validPort(form.value.localPort) && validPort(form.value.remotePort) && !!form.value.remoteHost.trim())

function validPort(port: number | null): port is number {
  return port !== null && Number.isInteger(port) && port >= 1 && port <= 65535
}

// 添加转发规则
async function handleSubmit() {
  const session = target.value
  if (!session || loading.value) return
  
  const { localPort, remotePort } = form.value
  const remoteHost = form.value.remoteHost.trim()
  if (!validPort(localPort) || !validPort(remotePort) || !remoteHost) {
    Message.warning(t('message.invalidConfig'))
    return
  }
  
  loading.value = true
  try {
    const ruleId = crypto.randomUUID()
    const added = store.addForward({
      id: ruleId,
      connectionId: session.sessionId,
      localPort,
      remoteHost,
      remotePort,
      status: 'waiting',
    })
    if (!added) return
    if (!await activateForward(store, ruleId)) return
    
    // 清空表单
    form.value.localPort = null
    form.value.remotePort = null
    
    Message.success(t('message.forwardEnabled'))
  } catch (error) {
    Message.error(typeof error === 'string' ? error : (error as Error)?.message || t('common.error'))
  } finally {
    loading.value = false
  }
}

async function handleRetry(ruleId: string) {
  await activateForward(store, ruleId)
}

// 删除转发规则
async function handleStop(ruleId: string) {
  store.removeForward(ruleId)
  try {
    await stopForward(ruleId)
    Message.success(t('message.forwardStopped'))
  } catch (error) {
    Message.error(typeof error === 'string' ? error : (error as Error)?.message || t('common.error'))
  }
}

async function copyLocalAddress(port: number) {
  try {
    await copyText(`127.0.0.1:${port}`)
    Message.success(t('message.copySuccess'))
  } catch {
    Message.error(t('message.copyFailed'))
  }
}

function endpoint(host: string, port: number) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`
}

// 获取连接名称
function getConnectionName(connectionId: string): string {
  const session = store.sessions.find(s => s.sessionId === connectionId)
  return session?.label || t('connection.unnamed')
}
</script>

<template>
  <div class="forward-panel">
    <!-- 转发列表 -->
    <div class="forward-list">
      <List v-if="sessionForwards.length > 0" :bordered="false" size="small">
        <ListItem v-for="rule in sessionForwards" :key="rule.id">
          <ListItemMeta
            :title="`127.0.0.1:${rule.localPort} → ${endpoint(rule.remoteHost, rule.remotePort)}`"
            :description="getConnectionName(rule.connectionId)"
          />
          <template #actions>
            <Space>
              <Tag :color="rule.status === 'enabled' ? 'green' : rule.status === 'failed' ? 'red' : 'gray'" size="small" :title="rule.error">
                {{ t(`forward.${rule.status}`) }}
              </Tag>
              <Button v-if="rule.status === 'failed'" size="mini" @click="handleRetry(rule.id)">{{ t('forward.retry') }}</Button>
              <Button v-if="rule.status === 'enabled'" size="mini" :title="t('forward.copyAddress')" :aria-label="t('forward.copyAddress')" @click="copyLocalAddress(rule.localPort)">
                {{ t('common.copy') }}
              </Button>
              <Button size="mini" status="danger" :disabled="rule.status === 'starting'" @click="handleStop(rule.id)">
                {{ t('forward.stop') }}
              </Button>
            </Space>
          </template>
        </ListItem>
      </List>
      
      <Empty v-else :description="t('forward.noForward')" />
    </div>
    
    <!-- 添加表单 -->
    <p class="forward-target" :role="target ? undefined : 'status'">
      {{ target ? t('forward.targetSession', { host: target.label }) : t('forward.connectToForward') }}
    </p>
    <Form v-if="target" :model="form" layout="vertical" size="small" class="forward-form" @submit="handleSubmit">
      <FormItem class="forward-host" :label="t('forward.remoteHost')">
        <Input
          v-model="form.remoteHost"
          :aria-label="t('forward.remoteHost')"
        />
      </FormItem>
      <FormItem :label="t('forward.localPort')">
        <InputNumber 
          v-model="form.localPort"
          :input-attrs="{ 'aria-label': t('forward.localPort') }"
          model-event="input"
          :min="1"
          :max="65535"
          hide-button
        />
      </FormItem>
      <FormItem :label="t('forward.remotePort')">
        <InputNumber 
          v-model="form.remotePort"
          :input-attrs="{ 'aria-label': t('forward.remotePort') }"
          model-event="input"
          :min="1"
          :max="65535"
          hide-button
        />
      </FormItem>
      <FormItem class="forward-submit" hide-label>
        <Button 
          type="primary" 
          size="small"
          :loading="loading"
          :disabled="!canSubmit"
          html-type="submit"
        >
          {{ t('forward.addForward') }}
        </Button>
      </FormItem>
    </Form>
  </div>
</template>

<style scoped>
.forward-panel {
  display: flex;
  flex-direction: column;
  gap: var(--sidebar-inset);
  overflow-y: auto;
  overflow-wrap: anywhere;
}

.forward-list {
  border-bottom: 1px solid var(--app-border);
  padding-bottom: var(--density-gap);
}

.forward-list :deep(.arco-list-item) {
  flex-wrap: wrap;
  gap: 8px;
  padding: var(--density-pad-y) 0;
}

.forward-list :deep(.arco-list-item-action) {
  margin: 0;
}

.forward-target {
  color: var(--color-text-2);
  font-size: 13px;
}

.forward-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sidebar-inset);
}

.forward-form :deep(.arco-form-item) {
  margin: 0;
  min-width: 0;
}

.forward-form :deep(.arco-form-item-label-col) {
  margin-bottom: 4px;
}

.forward-form :deep(.arco-form-item-label) {
  font-size: 12px;
  color: var(--color-text-2);
}

.forward-host,
.forward-submit {
  grid-column: 1 / -1;
}

.forward-submit :deep(.arco-btn) {
  width: 100%;
}
</style>
