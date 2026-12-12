<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button, Input, Modal, Table } from '@arco-design/web-vue'
import { sftpSyncPreview, type SyncChange, type SyncEntry, type SyncPreview, type SyncRoots } from '@/api/tauri'
import { getTransferError } from '@/composables/useSftpTransfers'
import { formatBytes } from '@/utils/formatBytes'
import { formatFullTime } from '@/utils/time'

const props = defineProps<{ roots: SyncRoots }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const loading = ref(false)
const error = ref('')
const preview = ref<SyncPreview>()
const filter = ref('')
let request = 0

const labels: Record<SyncChange, string> = {
  local_only: 'sftp.syncLocalOnly',
  remote_only: 'sftp.syncRemoteOnly',
  type_mismatch: 'sftp.syncTypeMismatch',
  size_mismatch: 'sftp.syncSizeMismatch',
  local_newer: 'sftp.syncLocalNewer',
  remote_newer: 'sftp.syncRemoteNewer',
  metadata_unavailable: 'sftp.syncMetadataUnavailable',
}

const differences = computed(() => {
  const query = filter.value.trim().toLowerCase()
  return (preview.value?.differences ?? []).filter(item => !query || item.path.toLowerCase().includes(query))
})
const columns = computed(() => [
  { title: t('sftp.path'), dataIndex: 'path', slotName: 'path', ellipsis: true },
  { title: t('sftp.syncDifference'), dataIndex: 'change', slotName: 'change', width: 140 },
  { title: t('sftp.localFiles'), dataIndex: 'local', slotName: 'local', width: 135 },
  { title: t('sftp.remoteFiles'), dataIndex: 'remote', slotName: 'remote', width: 135 },
])

async function scan() {
  const id = ++request
  loading.value = true
  error.value = ''
  preview.value = undefined
  try {
    const result = await sftpSyncPreview(props.roots)
    if (request === id) preview.value = result
  } catch (err) {
    if (request === id) error.value = getTransferError(err, t('sftp.syncFailed'))
  } finally {
    if (request === id) loading.value = false
  }
}

function entryText(entry: SyncEntry | null) {
  if (!entry) return '—'
  if (entry.directory) return t('sftp.folder')
  return entry.size === null ? '—' : formatBytes(entry.size)
}

onMounted(() => void scan())
onUnmounted(() => { request++ })
</script>

<template>
  <Modal :visible="true" :title="t('sftp.syncPreview')" :width="760" :footer="false" @cancel="emit('close')">
    <div class="sync-preview">
      <div class="sync-roots">
        <div><span>{{ t('sftp.localFiles') }}</span><code>{{ roots.localPath }}</code></div>
        <div><span>{{ t('sftp.remoteFiles') }}</span><code>{{ roots.remotePath }}</code></div>
      </div>
      <div class="sync-preview-toolbar">
        <span class="sync-preview-note">{{ t('sftp.syncBasis') }}</span>
        <Button size="mini" :loading="loading" @click="scan">{{ t('sftp.refresh') }}</Button>
      </div>
      <p v-if="error" class="sync-error" role="alert">{{ error }}</p>
      <p v-else-if="loading" role="status">{{ t('sftp.syncScanning') }}</p>
      <template v-else-if="preview">
        <div class="sync-results-header">
          <span>{{ t('sftp.syncSummary', { differences: preview.differences.length, matching: preview.matching, ignored: preview.ignored }) }}</span>
          <Input v-if="preview.differences.length" v-model="filter" size="small" :aria-label="t('sftp.syncFilter')" :placeholder="t('sftp.syncFilter')" allow-clear />
        </div>
        <Table
          :columns="columns"
          :data="differences"
          :pagination="differences.length > 15 ? { pageSize: 15 } : false"
          :bordered="false"
          :scroll="{ y: 360 }"
          row-key="path"
          size="small"
        >
          <template #path="{ record }"><span :title="record.path">{{ record.path }}</span></template>
          <template #change="{ record }"><span class="sync-change" :data-change="record.change">{{ t(labels[record.change as SyncChange]) }}</span></template>
          <template #local="{ record }"><span :title="formatFullTime(record.local?.modified)">{{ entryText(record.local) }}</span></template>
          <template #remote="{ record }"><span :title="formatFullTime(record.remote?.modified)">{{ entryText(record.remote) }}</span></template>
          <template #empty>{{ t(filter ? 'sftp.noMatchingFiles' : 'sftp.syncNoDifferences') }}</template>
        </Table>
      </template>
    </div>
  </Modal>
</template>

<style scoped>
.sync-preview { display: grid; gap: 10px; }
.sync-roots { display: grid; gap: 5px; }
.sync-roots div { display: grid; grid-template-columns: 62px minmax(0, 1fr); gap: 8px; }
.sync-roots span, .sync-preview-note { color: var(--color-text-2); }
.sync-roots code { overflow-wrap: anywhere; }
.sync-preview-toolbar, .sync-results-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sync-results-header :deep(.arco-input-wrapper) { max-width: 170px; }
.sync-preview-note, .sync-results-header { font-size: 12px; }
.sync-error { color: rgb(var(--danger-6)); }
</style>
