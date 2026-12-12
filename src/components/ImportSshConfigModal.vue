<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Modal, Button, Message, Checkbox } from '@arco-design/web-vue'
import { useAppStore } from '@/stores/app'
import { readSshConfig, type SshConfigHost } from '@/api/tauri'
import { buildConnectionFromSshHost, isAlreadyImported } from '@/utils/sshImport'

const { t } = useI18n()
const store = useAppStore()

const visible = computed({
  get: () => store.showSshImport,
  set: (value: boolean) => {
    store.showSshImport = value
  },
})

const loading = ref(false)
const importing = ref(false)
const error = ref('')
const configPath = ref('')
const includesSkipped = ref(0)
const hosts = ref<SshConfigHost[]>([])
const selected = ref<Set<string>>(new Set())

const rows = computed(() =>
  hosts.value.map((host) => ({
    host,
    imported: isAlreadyImported(host, store.connections),
    label: host.user ? `${host.user}@${host.hostName || host.alias}` : host.hostName || host.alias,
  })),
)

const selectableCount = computed(() => rows.value.filter((r) => !r.imported).length)

async function load() {
  loading.value = true
  error.value = ''
  try {
    const result = await readSshConfig()
    configPath.value = result.path
    includesSkipped.value = result.includeCount
    hosts.value = result.hosts
    // 默认勾选尚未导入的
    const next = new Set<string>()
    for (const host of result.hosts) {
      if (!isAlreadyImported(host, store.connections)) next.add(host.alias)
    }
    selected.value = next
  } catch (err: any) {
    error.value = typeof err === 'string' ? err : err?.message || t('common.error')
    hosts.value = []
  } finally {
    loading.value = false
  }
}

// 复选框是受控的（只绑 model-value），点击统一由整行处理，
// 避免 label + change 同时触发导致来回抵消
function toggle(alias: string, imported = false) {
  if (imported) return
  const next = new Set(selected.value)
  if (next.has(alias)) next.delete(alias)
  else next.add(alias)
  selected.value = next
}

function selectAll() {
  selected.value = new Set(rows.value.filter((r) => !r.imported).map((r) => r.host.alias))
}

function selectNone() {
  selected.value = new Set()
}

async function handleImport() {
  const picked = rows.value.filter((r) => selected.value.has(r.host.alias) && !r.imported)
  if (picked.length === 0) {
    Message.warning(t('sshImport.nothingSelected'))
    return
  }

  importing.value = true
  try {
    for (const { host } of picked) {
      await store.saveConnection(buildConnectionFromSshHost(host, t('sshImport.importedNote')))
    }
    Message.success(t('sshImport.imported', { count: picked.length }))
    visible.value = false
  } catch {
    Message.error(t('common.error'))
  } finally {
    importing.value = false
  }
}

watch(
  () => store.showSshImport,
  (open) => {
    if (open) load()
  },
)
</script>

<template>
  <Modal
    v-model:visible="visible"
    :title="t('sshImport.title')"
    :width="560"
    :footer="false"
    unmount-on-close
  >
    <div class="ssh-import">
      <div class="ssh-import-path">
        <span class="ssh-import-path-label">{{ t('sshImport.path') }}</span>
        <code>{{ configPath || '…' }}</code>
      </div>

      <div v-if="loading" class="ssh-import-state">{{ t('common.loading') }}</div>

      <div v-else-if="error" class="ssh-import-state is-error">{{ error }}</div>

      <div v-else-if="hosts.length === 0" class="ssh-import-state">
        {{ t('sshImport.empty') }}
      </div>

      <template v-else>
        <div class="ssh-import-toolbar">
          <div class="ssh-import-count">
            {{ t('sshImport.found', { count: hosts.length }) }}
          </div>
          <div class="ssh-import-actions">
            <Button size="mini" :disabled="selectableCount === 0" @click="selectAll">
              {{ t('sshImport.selectAll') }}
            </Button>
            <Button size="mini" :disabled="selected.size === 0" @click="selectNone">
              {{ t('sshImport.selectNone') }}
            </Button>
          </div>
        </div>

        <div class="ssh-import-list">
          <div
            v-for="row in rows"
            :key="row.host.alias"
            class="ssh-import-row"
            :class="{ 'is-imported': row.imported }"
            @click="toggle(row.host.alias, row.imported)"
          >
            <Checkbox :model-value="selected.has(row.host.alias)" :disabled="row.imported" />
            <span class="ssh-import-alias">{{ row.host.alias }}</span>
            <span class="ssh-import-addr">{{ row.label }}</span>
            <span class="ssh-import-badge">
              {{ (row.host.identityFile || row.host.certificateFile) ? t('connection.certificate') : t('connection.password') }}
            </span>
            <span v-if="row.imported" class="ssh-import-tag">{{ t('sshImport.alreadyImported') }}</span>
          </div>
        </div>

        <div v-if="includesSkipped > 0" class="ssh-import-warn">
          {{ t('sshImport.includeWarning', { count: includesSkipped }) }}
        </div>
        <div class="ssh-import-warn">
          {{ t('sshImport.passwordHint') }}
        </div>
      </template>
    </div>

    <template #footer>
      <div class="ssh-import-footer">
        <Button @click="visible = false">{{ t('common.cancel') }}</Button>
        <Button
          type="primary"
          :loading="importing"
          :disabled="loading || !!error || hosts.length === 0"
          @click="handleImport"
        >
          {{ t('sshImport.import', { count: selected.size }) }}
        </Button>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.ssh-import {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ssh-import-path {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--color-text-3);
}

.ssh-import-path-label {
  flex-shrink: 0;
}

.ssh-import-path code {
  font-family: 'JetBrains Mono', 'Fira Code', monospace;
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ssh-import-state {
  padding: 28px 12px;
  text-align: center;
  font-size: 13px;
  color: var(--color-text-3);
}

.ssh-import-state.is-error {
  color: rgb(var(--danger-6));
}

.ssh-import-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ssh-import-count {
  font-size: 12px;
  color: var(--color-text-2);
}

.ssh-import-actions {
  display: flex;
  gap: 6px;
}

.ssh-import-list {
  max-height: 300px;
  overflow-y: auto;
  border: 1px solid var(--color-border-2);
  border-radius: 8px;
}

.ssh-import-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: var(--density-pad-y) 10px;
  border-bottom: 1px solid var(--color-border-2);
  cursor: pointer;
  font-size: 13px;
  user-select: none;
}

.ssh-import-row:last-child {
  border-bottom: none;
}

.ssh-import-row:hover {
  background: var(--color-fill-2);
}

.ssh-import-row.is-imported {
  opacity: 0.55;
  cursor: default;
}

.ssh-import-alias {
  font-weight: 500;
  color: var(--color-text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ssh-import-addr {
  flex: 1;
  min-width: 0;
  color: var(--color-text-3);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ssh-import-badge {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--color-text-3);
}

.ssh-import-tag {
  flex-shrink: 0;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 8px;
  background: var(--color-fill-2);
  color: var(--color-text-3);
}

.ssh-import-warn {
  font-size: 11px;
  line-height: 1.5;
  color: var(--color-text-3);
}

.ssh-import-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
