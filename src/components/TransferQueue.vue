<script setup lang="ts">
import { Button } from '@arco-design/web-vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { formatBytes } from '@/utils/formatBytes'
import { useSftpTransfers, type TransferTask } from '@/composables/useSftpTransfers'

defineProps<{ connected: boolean }>()
const emit = defineEmits<{ retry: [task: TransferTask] }>()
const store = useAppStore()
const { t } = useI18n()
const {
  transferTasks, transferCount, hasFinished, cancelTransfer, canRetryTransfer, clearFinishedTransfers,
  pauseTransfer, resumeTransfer,
} = useSftpTransfers()
</script>

<template>
  <div class="sftp-status-bar">
    <div class="status-header">
      <span>{{ t('transfer.tasks') }}</span>
      <span v-if="transferCount" class="status-current">{{ t('transfer.activeCount', { count: transferCount }) }}</span>
      <span v-else-if="transferTasks.length === 0" class="status-current">{{ t('transfer.idle') }}</span>
      <select v-if="connected" v-model="store.sftpConflict" class="transfer-conflict" :aria-label="t('transfer.conflict')" @change="store.saveToStorage()">
        <option value="skip">{{ t('transfer.conflictSkip') }}</option>
        <option value="keep_both">{{ t('transfer.conflictKeepBoth') }}</option>
      </select>
      <Button v-if="hasFinished" size="mini" @click="clearFinishedTransfers">{{ t('transfer.clearFinished') }}</Button>
    </div>

    <div v-if="transferTasks.length" class="transfer-task-list">
      <div v-for="task in transferTasks" :key="task.id" class="transfer-task" :data-task-id="task.id" :data-status="task.status">
        <div class="task-main">
          <span class="task-name" :title="task.destination">{{ task.name }}</span>
          <span class="task-status">{{ t(`transfer.status.${task.status}`) }}</span>
        </div>
        <progress
          v-if="['running', 'cancelling', 'pausing', 'paused', 'resuming', 'resume_pending'].includes(task.status)"
          :value="task.totalBytes || task.status === 'paused' || task.status === 'resume_pending' ? task.percent : undefined"
          :aria-label="task.name"
          max="100"
        />
        <div class="task-meta">
          <span class="task-host" :title="task.destination">{{ task.sessionLabel }} · {{ t(`transfer.${task.operation}`) }}</span>
          <span v-if="task.operation === 'delete'">{{ t('transfer.deletedItems', { count: task.transferred }) }}</span>
          <span v-else-if="task.totalBytes">{{ formatBytes(task.transferred) }} / {{ formatBytes(task.totalBytes) }}</span>
          <span v-else-if="task.transferred">{{ formatBytes(task.transferred) }}</span>
          <span v-if="task.skipped">{{ t('transfer.filesSkipped', { count: task.skipped }) }}</span>
          <Button v-if="task.operation !== 'delete' && task.status === 'running'" class="transfer-pause" size="mini" @click.stop="pauseTransfer(task.id)">
            {{ t('transfer.pause') }}
          </Button>
          <Button v-else-if="task.status === 'paused'" class="transfer-resume" size="mini" @click.stop="resumeTransfer(task.id)">
            {{ t('transfer.resume') }}
          </Button>
          <Button
            v-if="['running', 'pending', 'pausing', 'paused', 'resume_pending'].includes(task.status)"
            size="mini"
            status="danger"
            @click.stop="cancelTransfer(task.id)"
          >
            {{ t('common.cancel') }}
          </Button>
          <Button v-else-if="canRetryTransfer(task)" size="mini" @click="emit('retry', task)">
            {{ t('transfer.retry') }}
          </Button>
        </div>
        <p v-if="task.error" class="task-error">{{ task.error }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.transfer-conflict {
  margin-left: auto;
  max-width: 50%;
  border: 1px solid var(--color-border-2);
  border-radius: 4px;
  background: var(--color-bg-2);
  color: var(--color-text-2);
  font-size: 11px;
}
.sftp-status-bar {
  flex-shrink: 0;
  padding-top: var(--density-gap);
  display: flex;
  flex-direction: column;
  gap: var(--density-gap);
}


.status-header {
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--color-text-2);
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
}

.status-current {
  color: var(--color-text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 400;
  margin-inline-start: auto;
}

.transfer-task-list {
  max-height: 132px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--density-gap);
}

.transfer-task {
  padding: var(--density-pad-y) var(--density-pad-x);
  border: 1px solid var(--color-border-2);
  border-radius: 8px;
}

.task-main,
.task-meta {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
}

.task-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-1);
}

.task-status,
.task-meta {
  color: var(--color-text-3);
}

.task-meta {
  margin-top: 4px;
  align-items: center;
  gap: 6px;
}

.task-host {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-status {
  white-space: nowrap;
}

.transfer-task progress {
  display: block;
  width: 100%;
  height: 6px;
  margin-top: 4px;
  accent-color: rgb(var(--primary-6));
}

.transfer-task[data-status='failed'] .task-status,
.task-error {
  color: rgb(var(--danger-6));
}

.task-error {
  font-size: 11px;
  margin-top: 4px;
  overflow-wrap: anywhere;
}

</style>
