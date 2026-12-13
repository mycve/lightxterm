<script setup lang="ts">
import { computed, ref, shallowRef, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { 
  Modal, Tabs, TabPane, Form, FormItem, Input, InputPassword, InputNumber, InputGroup, Checkbox,
  Select, Option, Button, Message, List, ListItem, ListItemMeta,
  Tag, Space, Empty, Switch, AutoComplete
} from '@arco-design/web-vue'
import { useAppStore, type ConnectionConfig } from '@/stores/app'
import { useTerminal } from '@/composables/useTerminal'
import { pickFile } from '@/api/tauri'
import { pendingConnections, type ConnectionOutcome, type ConnectionRequest } from '@/utils/connectionRequest'
import {
  describeSshError, displayHostFingerprint, forgetKeyPassphrase, getJumpHost, rememberKeyPassphrase, sshErrorDetail,
  trustedHostKey, trustHostKey, withKeyPassphrase,
} from '@/utils/sshCredentials'

const { t } = useI18n()
const store = useAppStore()
const { connect } = useTerminal()

const visible = ref(false)
const activeTab = ref('list')
const formConnecting = ref(false)
const saving = ref(false)
const saveOnConnect = ref(true)
const loginInputAttrs = { autocapitalize: 'none', autocorrect: 'off', spellcheck: false }

interface FingerprintPrompt {
  kind: 'fingerprint'
  config: ConnectionConfig
  fingerprint: string
  changed: boolean
  resolve: (approved: boolean) => void
}

interface PassphrasePrompt {
  kind: 'passphrase'
  config: ConnectionConfig
  incorrect: boolean
  resolve: (passphrase: string | undefined) => void
}

type ConnectionPrompt = FingerprintPrompt | PassphrasePrompt

const activePrompt = shallowRef<ConnectionPrompt>()
const fingerprintPrompt = computed(() => activePrompt.value?.kind === 'fingerprint' ? activePrompt.value : undefined)
const passphrasePrompt = computed(() => activePrompt.value?.kind === 'passphrase' ? activePrompt.value : undefined)
const cancelFingerprintButton = ref<InstanceType<typeof Button>>()
const passphraseField = ref<InstanceType<typeof Input>>()
const passphraseInput = ref('')
const promptQueue: ConnectionPrompt[] = []
let closingPrompt = false
let mounted = false

// 表单数据
function emptyForm(): Partial<ConnectionConfig> {
  return {
    name: '',
    host: '',
    port: 22,
    user: '',
    authType: 'password',
    password: '',
    privateKeyPath: '',
    certificatePath: '',
    keyPassphrase: '',
    autoReconnect: false,
    group: '',
    note: '',
  }
}

const form = ref(emptyForm())
const groupNames = computed(() => [...new Set(store.connections.flatMap(item => item.group ? [item.group] : []))]
  .sort((a, b) => a.localeCompare(b)))
const jumpHosts = computed(() => store.connections.filter(item => item.id !== form.value.id && !item.jumpHostId))

// 选择连接
function selectConnection(conn: ConnectionConfig) {
  store.selectedConnectionId = conn.id
  form.value = { ...withKeyPassphrase(conn) }
  activeTab.value = 'config'
}

async function connectConnection(conn: ConnectionConfig) {
  const draft = form.value
  const result = await handleConnect(conn)
  if (result.status === 'connected' && activeTab.value === 'list' && form.value === draft) {
    visible.value = false
  }
}

// 新增连接
function addConnection() {
  saveOnConnect.value = true
  form.value = emptyForm()
  activeTab.value = 'config'
}

function configFromForm(): ConnectionConfig | undefined {
  const host = form.value.host?.trim()
  const user = form.value.user?.trim()
  const port = form.value.port ?? 22
  if (!host || !user || !Number.isInteger(port) || port < 1 || port > 65535) return

  const authType = form.value.authType ?? 'password'
  return {
    id: form.value.id ?? crypto.randomUUID(),
    name: form.value.name?.trim() ?? '',
    host,
    port,
    user,
    authType,
    password: authType === 'password' ? form.value.password : undefined,
    privateKeyPath: authType === 'cert' ? form.value.privateKeyPath?.trim() || undefined : undefined,
    certificatePath: authType === 'cert' ? form.value.certificatePath?.trim() || undefined : undefined,
    keyPassphrase: authType === 'cert' ? form.value.keyPassphrase : undefined,
    autoReconnect: form.value.autoReconnect ?? false,
    group: form.value.group?.trim() || undefined,
    jumpHostId: form.value.jumpHostId || undefined,
    note: form.value.note,
  }
}

// 保存配置
async function saveConfig() {
  const config = configFromForm()
  if (!config?.name) {
    Message.warning(t('message.invalidConfig'))
    return
  }

  try {
    saving.value = true
    await store.saveConnection(config)
  } catch {
    Message.error(t('workbench.credentials'))
    return
  } finally {
    saving.value = false
  }
  form.value = { ...config }
  Message.success(t('message.configSaved'))
}

// 删除配置
function deleteConfig() {
  const draft = form.value
  const id = draft.id
  if (!id) return
  Modal.confirm({
    title: t('common.confirm'),
    content: t('connection.confirmDelete', { name: draft.name || draft.host }),
    okText: t('common.delete'),
    cancelText: t('common.cancel'),
    onOk: () => {
      store.deleteConnection(id)
      if (form.value === draft) {
        form.value = emptyForm()
        activeTab.value = 'list'
      }
      Message.success(t('message.configDeleted'))
    },
  })
}

async function selectKeyFile(field: 'privateKeyPath' | 'certificatePath') {
  const draft = form.value
  const file = await pickFile(false, t(field === 'privateKeyPath' ? 'connection.certPath' : 'connection.userCertificatePath'))
  if (typeof file === 'string' && draft === form.value) {
    draft[field] = file
  }
}

function enqueuePrompt(prompt: ConnectionPrompt) {
  if (activePrompt.value || closingPrompt) promptQueue.push(prompt)
  else activePrompt.value = prompt
}

async function confirmServer(config: ConnectionConfig, key: string, changed: boolean): Promise<boolean> {
  const fingerprint = await displayHostFingerprint(key)
  if (!mounted) return false
  return new Promise(resolve => enqueuePrompt({ kind: 'fingerprint', config, fingerprint, changed, resolve }))
}

function askForPassphrase(config: ConnectionConfig, incorrect: boolean): Promise<string | undefined> {
  if (!mounted) return Promise.resolve(undefined)
  return new Promise(resolve => enqueuePrompt({ kind: 'passphrase', config, incorrect, resolve }))
}

function closePrompt() {
  closingPrompt = true
  activePrompt.value = undefined
  passphraseInput.value = ''
}

function settleFingerprint(approved: boolean) {
  const prompt = fingerprintPrompt.value
  if (!prompt) return
  closePrompt()
  prompt.resolve(approved)
}

function settlePassphrase(passphrase?: string) {
  const prompt = passphrasePrompt.value
  if (!prompt) return
  closePrompt()
  prompt.resolve(passphrase)
}

function submitPassphrase() {
  if (passphraseInput.value) settlePassphrase(passphraseInput.value)
}

function showNextPrompt() {
  if (!closingPrompt) return
  closingPrompt = false
  activePrompt.value = promptQueue.shift()
}

function focusFingerprintDialog() {
  const button = cancelFingerprintButton.value?.$el as HTMLElement | undefined
  button?.focus()
}

async function copyFingerprint() {
  if (!fingerprintPrompt.value) return
  try {
    await navigator.clipboard.writeText(fingerprintPrompt.value.fingerprint)
    Message.success(t('message.copySuccess'))
  } catch {
    Message.error(t('common.error'))
  }
}

async function handleConnect(config: ConnectionConfig, label?: string, restoring = false): Promise<ConnectionOutcome> {
  if (!config.host || !config.user) {
    const error = t('message.selectConnection')
    if (!restoring) Message.warning(error)
    return { status: 'failed', error }
  }
  if (pendingConnections.has(config.id)) return { status: 'busy' }
  pendingConnections.add(config.id)
  try {
    if (config.authType === 'cert' && !config.privateKeyPath) throw new Error('ssh_key_missing')
    let credentials = withKeyPassphrase(config)
    const jump = getJumpHost(config, store.connections)
    let jumpCredentials = jump ? withKeyPassphrase(jump) : undefined
    let checkSavedKey = !!trustedHostKey(config)
    let changed = false
    let jumpChanged = false
    let probeJump = false
    while (mounted) {
      try {
        const result = await connect(credentials, checkSavedKey, label, !restoring, jumpCredentials
          ? { credentials: jumpCredentials, probeFingerprint: probeJump } : undefined)
        if ('fingerprint' in result) {
          const server = result.jumpFingerprint ? jumpCredentials : config
          if (!server) throw new Error('ssh_jump_missing')
          if (!await confirmServer(server, result.fingerprint, result.jumpFingerprint ? jumpChanged : changed)) return cancelled(restoring)
          trustHostKey(server, result.fingerprint)
          if (result.jumpFingerprint) probeJump = false
          else checkSavedKey = true
          continue
        }
        rememberKeyPassphrase(credentials)
        if (jumpCredentials) rememberKeyPassphrase(jumpCredentials)
        if (!restoring) Message.success(t('message.connectSuccess'))
        return { status: 'connected', sessionId: result.sessionId }
      } catch (error) {
        const raw = sshErrorDetail(error)
        const forJump = !!jumpCredentials && raw?.startsWith('ssh_jump:')
        const detail = forJump ? raw?.slice('ssh_jump:'.length) : raw
        if (detail === 'ssh_host_key_changed' && !(forJump ? jumpChanged : changed)) {
          if (forJump) {
            jumpChanged = true
            probeJump = true
          } else {
            changed = true
            checkSavedKey = false
          }
          continue
        }
        const server = forJump ? jumpCredentials : credentials
        const incorrect = detail === 'ssh_key_passphrase_invalid'
        if (server?.authType !== 'cert' || (!incorrect && detail !== 'ssh_key_passphrase_required')) throw error
        if (incorrect) forgetKeyPassphrase(server.id)
        const passphrase = await askForPassphrase(server, incorrect)
        if (passphrase == null) return cancelled(restoring)
        if (forJump) jumpCredentials = { ...server, keyPassphrase: passphrase }
        else credentials = { ...server, keyPassphrase: passphrase }
      }
    }
    return { status: 'cancelled' }
  } catch (error) {
    const message = describeSshError(error, t)
    if (!restoring) Message.error(message)
    return { status: 'failed', error: message }
  } finally {
    pendingConnections.delete(config.id)
  }
}

function cancelled(restoring: boolean): ConnectionOutcome {
  if (!restoring) Message.warning(t('connection.fingerprintRejected'))
  return { status: 'cancelled' }
}

async function connectFromForm() {
  if (formConnecting.value || saving.value) return
  const config = configFromForm()
  if (!config) {
    Message.warning(t('message.invalidConfig'))
    return
  }

  const draft = form.value
  const shouldSave = !draft.id && saveOnConnect.value
  if (shouldSave && !config.name) config.name = config.host
  formConnecting.value = true
  try {
    const result = await handleConnect(config)
    if (result.status !== 'connected') return
    if (shouldSave) {
      try {
        await store.saveConnection(withKeyPassphrase({ ...config, keyPassphrase: undefined, lastUsed: Date.now() }))
      } catch {
        Message.error(t('connection.saveFailed'))
        return
      }
    }
    if (activeTab.value === 'config' && form.value === draft) visible.value = false
  } finally {
    formConnecting.value = false
  }
}

// 打开弹窗事件
function openModal(event?: Event) {
  const detail = (event as CustomEvent | undefined)?.detail
  const conn = store.connections.find((c) => c.id === detail?.connectionId)
  if (conn && detail?.duplicate) {
    addConnection()
    const { name, host, port, user, authType, group, note, jumpHostId, privateKeyPath, certificatePath } = conn
    Object.assign(form.value, { name, host, port, user, authType, group, note, jumpHostId, privateKeyPath, certificatePath })
  } else if (conn) selectConnection(conn)
  else if (detail?.tab === 'config') addConnection()
  else {
    form.value = emptyForm()
    activeTab.value = 'list'
  }
  visible.value = true
}

// 外部（主机栏 / 命令面板）发起连接：复用同一套指纹确认流程
function onExternalConnect(event: Event) {
  const detail = (event as CustomEvent<ConnectionRequest>).detail
  if (!detail?.config) return
  const result = handleConnect(detail.config, detail.label, detail.restoring)
  detail.respond?.(result)
}

onMounted(() => {
  mounted = true
  window.addEventListener('open-connection-modal', openModal)
  window.addEventListener('lightxterm-connect', onExternalConnect)
})

onUnmounted(() => {
  mounted = false
  window.removeEventListener('open-connection-modal', openModal)
  window.removeEventListener('lightxterm-connect', onExternalConnect)
  const pending = activePrompt.value ? [activePrompt.value, ...promptQueue] : promptQueue
  for (const prompt of pending) {
    if (prompt.kind === 'fingerprint') prompt.resolve(false)
    else prompt.resolve(undefined)
  }
  activePrompt.value = undefined
  promptQueue.length = 0
})
</script>

<template>
  <Modal
    v-model:visible="visible"
    :title="t('connection.title')"
    :footer="false"
    :width="700"
    unmount-on-close
    :mask-closable="true"
  >
    <Tabs v-model:active-key="activeTab">
      <!-- 连接列表 -->
      <TabPane key="list" :title="t('connection.list')">
        <div class="connection-list">
          <List v-if="store.connections.length > 0" :bordered="false" hoverable>
            <ListItem v-for="conn in store.connections" :key="conn.id">
              <ListItemMeta
                :title="conn.name || t('connection.unnamed')"
                :description="`${conn.user}@${conn.host}:${conn.port}`"
              />
              <template #actions>
                <Space>
                  <Tag v-if="conn.authType === 'cert'" size="small" color="blue">
                    {{ t('connection.certificate') }}
                  </Tag>
                  <Tag v-else size="small">{{ t('connection.password') }}</Tag>
                  <Button size="small" @click="selectConnection(conn)">{{ t('common.edit') }}</Button>
                  <Button
                    size="small"
                    type="primary"
                    :loading="pendingConnections.has(conn.id)"
                    @click="connectConnection(conn)"
                  >{{ t('common.connect') }}</Button>
                </Space>
              </template>
            </ListItem>
          </List>
          
          <Empty v-else :description="t('connection.empty')">
            <template #image>
              <div style="font-size: 48px">🔗</div>
            </template>
          </Empty>
        </div>
        
        <Button type="primary" long style="margin-top: 16px" @click="addConnection">
          {{ t('connection.addNew') }}
        </Button>
      </TabPane>
      
      <!-- 配置表单 -->
      <TabPane key="config" :title="t('connection.config')">
        <Form class="connection-form" :model="form" :disabled="formConnecting || saving" layout="vertical" @submit="connectFromForm">
          <FormItem :label="t('connection.name')" field="name">
            <Input v-model="form.name" :placeholder="t('connection.namePlaceholder')" />
          </FormItem>
          
          <Space size="large" style="width: 100%">
            <FormItem :label="t('connection.host')" field="host" style="flex: 1">
              <Input v-model="form.host" :input-attrs="loginInputAttrs" :placeholder="t('connection.hostPlaceholder')" />
            </FormItem>
            
            <FormItem :label="t('connection.port')" field="port" style="width: 100px">
              <InputNumber v-model="form.port" :min="1" :max="65535" model-event="input" />
            </FormItem>
          </Space>
          
          <FormItem :label="t('connection.user')" field="user">
            <Input v-model="form.user" autocomplete="off" :input-attrs="loginInputAttrs" :placeholder="t('connection.userPlaceholder')" />
          </FormItem>
          
          <FormItem :label="t('connection.authType')" field="authType">
            <Select v-model="form.authType">
              <Option value="password">{{ t('connection.password') }}</Option>
              <Option value="cert">{{ t('connection.certificate') }}</Option>
            </Select>
          </FormItem>
          
          <FormItem v-if="form.authType === 'password'" :label="t('connection.password')" field="password">
            <InputPassword
              :key="form.id ?? 'new'"
              v-model="form.password"
              autocomplete="new-password"
              :placeholder="t('connection.passwordPlaceholder')" 
            />
          </FormItem>
          
          <FormItem v-if="form.authType === 'cert'" :label="t('connection.certPath')" field="privateKeyPath">
            <InputGroup>
              <AutoComplete
                :data="store.keyFiles"
                v-model="form.privateKeyPath"
                :placeholder="t('connection.certPathPlaceholder')"
                style="flex: 1"
              />
              <Button @click="selectKeyFile('privateKeyPath')">{{ t('connection.selectFile') }}</Button>
            </InputGroup>
          </FormItem>

          <FormItem
            v-if="form.authType === 'cert'"
            :label="t('connection.keyPassphrase')"
            :extra="t('connection.passphraseSessionOnly')"
            field="keyPassphrase"
          >
            <InputPassword
              :key="form.id ?? 'new'"
              v-model="form.keyPassphrase"
              autocomplete="off"
              :placeholder="t('connection.passphrasePlaceholder')"
            />
          </FormItem>

          <FormItem
            v-if="form.authType === 'cert'"
            :label="t('connection.userCertificatePath')"
            :extra="t('connection.certificateAutoDetect')"
            field="certificatePath"
          >
            <InputGroup>
              <Input v-model="form.certificatePath" :placeholder="t('connection.certificatePathPlaceholder')" style="flex: 1" />
              <Button @click="selectKeyFile('certificatePath')">{{ t('connection.selectFile') }}</Button>
            </InputGroup>
          </FormItem>
          
          <details class="advanced">
            <summary>{{ t('workbench.advanced') }}</summary>
          <FormItem :label="t('connection.group')" field="group">
            <AutoComplete v-model="form.group" :data="groupNames" :placeholder="t('connection.groupPlaceholder')" />
          </FormItem>

          <FormItem v-if="jumpHosts.length || form.jumpHostId" :label="t('connection.jumpHost')" field="jumpHostId">
            <Select v-model="form.jumpHostId" allow-clear allow-search :placeholder="t('connection.jumpDirect')">
              <Option v-for="host in jumpHosts" :key="host.id" :value="host.id">
                {{ host.name || `${host.user}@${host.host}` }}
              </Option>
            </Select>
          </FormItem>

          <FormItem :label="t('connection.autoReconnect')" field="autoReconnect" :extra="t('connection.autoReconnectHint')">
            <Switch v-model="form.autoReconnect" size="small" :aria-label="t('connection.autoReconnect')" />
          </FormItem>

          <FormItem :label="t('connection.note')" field="note">
            <Input v-model="form.note" :placeholder="t('connection.notePlaceholder')" />
          </FormItem>
          
          </details>
          <div class="form-actions">
            <Space wrap>
              <Button
                type="primary"
                :loading="formConnecting || (form.id ? pendingConnections.has(form.id) : false)"
                html-type="submit"
              >
                {{ t('common.connect') }}
              </Button>
              <Button :disabled="formConnecting" @click="saveConfig">
                {{ t('connection.saveConfig') }}
              </Button>
              <Checkbox v-if="!form.id" v-model="saveOnConnect">{{ t('connection.saveOnConnect') }}</Checkbox>
              <Button v-if="form.id" status="danger" :disabled="formConnecting" @click="deleteConfig">
                {{ t('connection.deleteConfig') }}
              </Button>
            </Space>
          </div>
        </Form>
      </TabPane>
    </Tabs>
  </Modal>
  
  <!-- 指纹确认弹窗 -->
  <Modal
    :visible="!!fingerprintPrompt"
    :title="t('connection.fingerprintTitle')"
    :width="500"
    :mask-closable="false"
    :closable="false"
    @cancel="settleFingerprint(false)"
    @open="focusFingerprintDialog"
    @close="showNextPrompt"
  >
    <div v-if="fingerprintPrompt" class="fingerprint-content">
      <strong>{{ fingerprintPrompt.config.name || fingerprintPrompt.config.host }}</strong>
      <p class="fingerprint-endpoint">
        {{ fingerprintPrompt.config.user }}@{{ fingerprintPrompt.config.host }}:{{ fingerprintPrompt.config.port }}
      </p>
      <p>{{ fingerprintPrompt.changed ? t('connection.fingerprintChangedWarning') : t('connection.fingerprintWarning') }}</p>
      <div class="fingerprint-box">
        <code>{{ fingerprintPrompt.fingerprint }}</code>
      </div>
      <Button size="small" @click="copyFingerprint">{{ t('common.copy') }}</Button>
    </div>
    
    <template #footer>
      <Space>
        <Button ref="cancelFingerprintButton" :disabled="!fingerprintPrompt" @click="settleFingerprint(false)">
          {{ t('common.cancel') }}
        </Button>
        <Button type="primary" :disabled="!fingerprintPrompt" @click="settleFingerprint(true)">
          {{ t('connection.trustAndConnect') }}
        </Button>
      </Space>
    </template>
  </Modal>

  <Modal
    :visible="!!passphrasePrompt"
    :title="t('connection.keyPassphrase')"
    :width="460"
    :mask-closable="false"
    :closable="false"
    @cancel="settlePassphrase()"
    @open="passphraseField?.focus()"
    @close="showNextPrompt"
  >
    <div v-if="passphrasePrompt" class="passphrase-content">
      <strong>{{ passphrasePrompt.config.user }}@{{ passphrasePrompt.config.host }}:{{ passphrasePrompt.config.port }}</strong>
      <p>{{ t(passphrasePrompt.incorrect ? 'connection.passphraseInvalid' : 'connection.passphraseRequired') }}</p>
      <Input
        ref="passphraseField"
        v-model="passphraseInput"
        type="password"
        autocomplete="off"
        :aria-label="t('connection.keyPassphrase')"
        @keydown.enter.prevent.stop="submitPassphrase"
      />
      <p class="fingerprint-endpoint">{{ t('connection.passphraseSessionOnly') }}</p>
    </div>
    <template #footer>
      <Space>
        <Button @click="settlePassphrase()">{{ t('common.cancel') }}</Button>
        <Button type="primary" :disabled="!passphraseInput" @click="submitPassphrase">{{ t('common.connect') }}</Button>
      </Space>
    </template>
  </Modal>
</template>

<style scoped>
.connection-list {
  max-height: 350px;
  overflow-y: auto;
}

.connection-list :deep(.arco-list-item) {
  border-radius: 8px;
  margin-bottom: 4px;
}

.connection-list :deep(.arco-list-item:hover) {
  background: rgba(var(--primary-6), 0.06);
}

@media (max-height: 740px) {
  .connection-form :deep(.arco-form-item) { margin-bottom: 10px; }
  .connection-form :deep(.arco-form-item-label-col) { margin-bottom: 4px; }
}

.advanced summary { cursor: pointer; margin-bottom: 14px; color: var(--color-text-2); }
.form-actions {
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--color-border);
}

.fingerprint-content {
  text-align: center;
}

.passphrase-content {
  display: grid;
  gap: 8px;
  overflow-wrap: anywhere;
}

.fingerprint-box {
  background: rgba(0, 0, 0, 0.04);
  border-radius: 8px;
  padding: 16px;
  margin: 16px 0;
  word-break: break-all;
}

.fingerprint-box code {
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 13px;
  color: var(--color-text-1);
}

.fingerprint-endpoint {
  margin: 4px 0 12px;
  overflow-wrap: anywhere;
  font-size: 12px;
  color: var(--color-text-3);
}
</style>
