import { computed, reactive, ref } from 'vue'
import { Message } from '@arco-design/web-vue'
import { useI18n } from 'vue-i18n'
import { onTaskProgress, onTaskError, onTaskPaused, taskCancel, taskSetPaused } from '@/api/tauri'
import { useAppStore, type Session } from '@/stores/app'
import { normalizePath } from '@/utils/cwd'

type TransferOperation = 'upload' | 'download' | 'delete'
type TransferOutcome =
  | { status: 'completed'; skipped: number }
  | { status: 'cancelled' }
  | { status: 'failed'; error: string }

export interface TransferJob {
  session: Session
  operation: TransferOperation
  name: string
  destination: string
  remotePath?: string
  remoteDirectory?: string
  start: (sessionId: string, taskId: string) => Promise<void>
}

export interface TransferTask {
  id: string
  sessionId: string
  sessionLabel: string
  operation: TransferOperation
  name: string
  destination: string
  remoteDirectory?: string
  status: 'pending' | 'running' | 'pausing' | 'paused' | 'resume_pending' | 'resuming' | 'cancelling' | TransferOutcome['status']
  transferred: number
  totalBytes: number
  percent: number
  skipped: number
  error?: string
}

interface QueuedTransfer {
  task: TransferTask
  job: TransferJob
  canStart: () => boolean
  finish: (task: TransferTask) => void
  resources: Array<{ scope: string; path: string; write: boolean }>
  unavailable: string
  failed: string
  resumeFailed: string
}

interface ActiveTransfer {
  entry: QueuedTransfer
  task: TransferTask
  launch: Promise<void>
  nativeStarted: boolean
  holdsSlot: boolean
  complete: (outcome: TransferOutcome) => void
}

const tasks = ref<TransferTask[]>([])
const queue: QueuedTransfer[] = []
const retryJobs = new Map<string, TransferJob>()
let listenerReady: Promise<void> | undefined
const activeTransfers = new Map<string, ActiveTransfer>()
const MAX_PARALLEL_TRANSFERS = 3

export function getTransferError(error: unknown, fallback: string) {
  if (typeof error === 'string' && error) return error
  if (error && typeof error === 'object' && 'message' in error) {
    const message = error.message
    if (typeof message === 'string' && message) return message
  }
  return fallback
}

function isFinished(task: TransferTask) {
  return task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled'
}

async function listenForTransfers() {
  const unlistenProgress = await onTaskProgress(event => {
    const active = activeTransfers.get(event.id)
    if (!active || event.kind !== active.task.operation) return
    active.task.transferred = event.transferred
    active.task.totalBytes = event.total
    active.task.percent = Math.max(0, Math.min(99, event.percent))
    if (event.message === 'completed') active.complete({ status: 'completed', skipped: event.skipped ?? 0 })
  })
  let unlistenError: (() => void) | undefined
  try {
    unlistenError = await onTaskError(event => {
      const active = activeTransfers.get(event.id)
      if (!active || event.kind !== active.task.operation) return
      active.complete(/^(?:transfer|task) cancelled$/i.test(event.error)
        ? { status: 'cancelled' }
        : { status: 'failed', error: event.error })
    })
    await onTaskPaused(id => {
      const active = activeTransfers.get(id)
      if (!active || (active.task.status !== 'pausing' && active.task.status !== 'cancelling')) return
      if (active.task.status === 'pausing') active.task.status = 'paused'
      active.holdsSlot = false
      pumpQueue()
    })
  } catch (error) {
    unlistenProgress()
    unlistenError?.()
    throw error
  }
}

function ensureListeners() {
  listenerReady ??= listenForTransfers().catch(error => {
    listenerReady = undefined
    throw error
  })
  return listenerReady
}

function forgetTask(id: string) {
  retryJobs.delete(id)
  tasks.value = tasks.value.filter(task => task.id !== id)
}

function finishTask(item: QueuedTransfer, outcome: TransferOutcome) {
  const task = item.task
  task.status = outcome.status
  if (outcome.status === 'completed') {
    task.percent = 100
    task.skipped = outcome.skipped
  }
  if (outcome.status === 'failed') task.error = outcome.error
  if (outcome.status !== 'completed' && task.operation !== 'delete') retryJobs.set(task.id, item.job)

  const finished = tasks.value.filter(isFinished)
  for (const old of finished.slice(0, Math.max(0, finished.length - 100))) forgetTask(old.id)
  item.finish(task)
}

function transfersOverlap(a: QueuedTransfer, b: QueuedTransfer): boolean {
  return a.resources.some(x => b.resources.some(y => x.scope === y.scope && (x.write || y.write)
    && (x.path === y.path || x.path.startsWith(y.path + '/') || y.path.startsWith(x.path + '/'))))
}

async function runTransfer(entry: QueuedTransfer) {
  const { task, job } = entry
  task.status = 'running'
  let complete!: (outcome: TransferOutcome) => void
  const done = new Promise<TransferOutcome>(resolve => { complete = resolve })
  const active: ActiveTransfer = {
    entry,
    task,
    complete,
    nativeStarted: false,
    holdsSlot: true,
    launch: Promise.resolve().then(async () => {
      await ensureListeners()
      if (task.status === 'cancelling') {
        complete({ status: 'cancelled' })
        return
      }
      if (!entry.canStart()) throw new Error(entry.unavailable)
      task.sessionId = job.session.sessionId
      active.nativeStarted = true
      await job.start(task.sessionId, task.id)
    }),
  }
  activeTransfers.set(task.id, active)
  try {
    await active.launch
    finishTask(entry, await done)
  } catch (error) {
    finishTask(entry, { status: 'failed', error: getTransferError(error, entry.failed) })
  } finally {
    activeTransfers.delete(task.id)
    pumpQueue()
  }
}

async function startResume(active: ActiveTransfer) {
  const { task } = active
  active.holdsSlot = true
  task.status = 'resuming'
  try {
    await taskSetPaused(task.id, false)
    if (activeTransfers.get(task.id) === active && task.status === 'resuming') task.status = 'running'
  } catch (error) {
    if (activeTransfers.get(task.id) !== active || task.status !== 'resuming') return
    task.status = 'paused'
    active.holdsSlot = false
    const detail = getTransferError(error, active.entry.resumeFailed)
    if (detail !== 'Task does not exist') Message.error(detail)
    pumpQueue()
  }
}

function pumpQueue() {
  while ([...activeTransfers.values()].filter(task => task.holdsSlot).length < MAX_PARALLEL_TRANSFERS) {
    const waitingToResume = [...activeTransfers.values()].find(active => active.task.status === 'resume_pending')
    if (waitingToResume) {
      void startResume(waitingToResume)
      continue
    }
    const index = queue.findIndex((entry, position) =>
      [...activeTransfers.values()].every(active => !transfersOverlap(active.entry, entry))
      && queue.slice(0, position).every(older => !transfersOverlap(older, entry)))
    if (index < 0) return
    const [entry] = queue.splice(index, 1)
    void runTransfer(entry)
  }
}

export function useSftpTransfers() {
  const store = useAppStore()
  const { t } = useI18n()
  const transferTasks = computed(() => {
    const active = tasks.value.filter(task => task.status !== 'pending' && !isFinished(task))
    return [...active, ...tasks.value.filter(task => task.status === 'pending'), ...tasks.value.filter(isFinished).reverse()]
  })
  const transferCount = computed(() => tasks.value.filter(task => !isFinished(task)).length)
  const hasFinished = computed(() => tasks.value.some(isFinished))

  function canUseSession(session: Session) {
    return session.status === 'connected' && store.sessions.includes(session)
  }

  function transferResources(job: TransferJob): QueuedTransfer['resources'] {
    const config = store.connections.find(item => item.id === job.session.configId)
    const endpoint = config ? JSON.stringify([config.jumpHostId, config.host.toLowerCase(), config.port]) : job.session.configId
    const normalize = (path: string) => normalizePath(path).replace(/\/$/, '')
    if (job.operation !== 'download') {
      return [{ scope: endpoint, path: normalize(job.destination), write: true }]
    }
    const windows = /win/i.test(globalThis.navigator?.platform ?? '')
    const local = windows ? job.destination.replace(/\\/g, '/').toLowerCase() : job.destination
    return [
      { scope: 'local', path: normalize(local), write: true },
      { scope: endpoint, path: normalize(job.remotePath ?? '/'), write: false },
    ]
  }

  async function submitTransfers(jobs: TransferJob[]) {
    const results = jobs.map(job => new Promise<TransferTask>(finish => {
      const task = reactive<TransferTask>({
        id: crypto.randomUUID(),
        sessionId: job.session.sessionId,
        sessionLabel: job.session.label,
        operation: job.operation,
        name: job.name,
        destination: job.destination,
        remoteDirectory: job.remoteDirectory,
        status: 'pending',
        transferred: 0,
        totalBytes: 0,
        percent: 0,
        skipped: 0,
      })
      tasks.value.push(task)
      queue.push({
        task, job, finish, canStart: () => canUseSession(job.session), resources: transferResources(job),
        unavailable: t('transfer.sessionUnavailable'), failed: t('transfer.failed'), resumeFailed: t('transfer.resumeFailed'),
      })
    }))
    pumpQueue()
    const settled = await Promise.all(results)
    const completed = settled.filter(task => task.status === 'completed').length
    const failed = settled.filter(task => task.status === 'failed').length
    const cancelled = settled.length - completed - failed
    if (settled.length) {
      const message = t('transfer.batchResult', { completed, failed, cancelled })
      if (failed || cancelled) Message.warning(message)
      else Message.success(message)
    }
    return settled
  }

  async function cancelTransfer(id: string) {
    const index = queue.findIndex(item => item.task.id === id)
    if (index >= 0) {
      const [entry] = queue.splice(index, 1)
      finishTask(entry, { status: 'cancelled' })
      pumpQueue()
      return
    }

    const active = activeTransfers.get(id)
    if (!active || !['running', 'pausing', 'paused', 'resume_pending'].includes(active.task.status)) return
    const previousStatus = active.task.status
    active.task.status = 'cancelling'
    try {
      await active.launch
    } catch {
      return
    }
    if (activeTransfers.get(id) !== active || !active.nativeStarted) return
    try {
      await taskCancel(id)
    } catch (error) {
      if (activeTransfers.get(id) === active && !isFinished(active.task)) {
        const message = getTransferError(error, t('transfer.cancelFailed'))
        if (message.endsWith('Task does not exist')) return
        active.task.status = !active.holdsSlot && previousStatus === 'pausing' ? 'paused' : previousStatus
        Message.error(message)
        pumpQueue()
      }
    }
  }

  async function pauseTransfer(id: string) {
    const active = activeTransfers.get(id)
    if (!active || active.task.status !== 'running' || active.task.operation === 'delete') return
    active.task.status = 'pausing'
    try {
      await active.launch
      if (activeTransfers.get(id) !== active || active.task.status !== 'pausing' || !active.nativeStarted) return
      await taskSetPaused(id, true)
    } catch (error) {
      if (activeTransfers.get(id) !== active || active.task.status !== 'pausing') return
      active.task.status = 'running'
      const detail = getTransferError(error, t('transfer.pauseFailed'))
      if (detail !== 'Task does not exist') Message.error(detail)
    }
  }

  function resumeTransfer(id: string) {
    const active = activeTransfers.get(id)
    if (!active || active.task.status !== 'paused') return
    active.task.status = 'resume_pending'
    pumpQueue()
  }

  function canRetryTransfer(task: TransferTask) {
    const job = retryJobs.get(task.id)
    return !!job && canUseSession(job.session)
  }

  async function retryTransfer(id: string) {
    const job = retryJobs.get(id)
    if (!job || !canUseSession(job.session)) return
    forgetTask(id)
    const [task] = await submitTransfers([job])
    return task
  }

  function clearFinishedTransfers() {
    for (const task of tasks.value.filter(isFinished)) forgetTask(task.id)
  }

  return {
    transferTasks,
    transferCount,
    hasFinished,
    submitTransfers,
    cancelTransfer,
    pauseTransfer,
    resumeTransfer,
    canRetryTransfer,
    retryTransfer,
    clearFinishedTransfers,
  }
}
