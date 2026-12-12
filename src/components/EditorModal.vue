<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { 
  Modal, Button, Select, Option, Message, Space, Tag, Breadcrumb, BreadcrumbItem, Textarea
} from '@arco-design/web-vue'
import { sftpWriteFile } from '@/api/tauri'
import { useAppStore, type Session } from '@/stores/app'

const { t } = useI18n()
const store = useAppStore()

const visible = ref(false)
const loading = ref(false)
const editorRef = ref<HTMLElement>()
const plainEditor = ref<InstanceType<typeof Textarea>>()
const remotePath = ref('')
const originalContent = ref('')
const editorText = ref('')
const modified = computed(() => editorText.value !== originalContent.value)
const currentMode = ref('text')
const enhanced = ref(false)
const editorSession = ref<Session>()
const canSave = computed(() => {
  const session = editorSession.value
  return !!session && session.status === 'connected' && store.sessions.includes(session)
})

let aceEditor: any = null
let aceLoadPromise: Promise<void> | null = null
let generation = 0
let confirmingClose = false

// 语法模式选项
const modeOptions = [
  { label: 'Plain Text', value: 'text' },
  { label: 'JavaScript', value: 'javascript' },
  { label: 'TypeScript', value: 'typescript' },
  { label: 'Python', value: 'python' },
  { label: 'Rust', value: 'rust' },
  { label: 'Go', value: 'golang' },
  { label: 'Java', value: 'java' },
  { label: 'C/C++', value: 'c_cpp' },
  { label: 'HTML', value: 'html' },
  { label: 'CSS', value: 'css' },
  { label: 'JSON', value: 'json' },
  { label: 'XML', value: 'xml' },
  { label: 'YAML', value: 'yaml' },
  { label: 'Markdown', value: 'markdown' },
  { label: 'Shell', value: 'sh' },
  { label: 'SQL', value: 'sql' },
]

// 路径面包屑
const pathItems = computed(() => {
  const parts = remotePath.value.split('/').filter(Boolean)
  return parts.map((part, index) => ({
    name: part,
    path: '/' + parts.slice(0, index + 1).join('/'),
  }))
})

// 状态
const statusColor = computed(() => {
  if (loading.value) return 'orange'
  if (modified.value) return 'red'
  return 'green'
})

const statusText = computed(() => {
  if (loading.value) return t('editor.saving')
  if (modified.value) return t('editor.modified')
  return t('editor.saved')
})

// 初始化 ACE 编辑器
function loadAce() {
  if ((window as any).ace) return Promise.resolve()
  if (aceLoadPromise) return aceLoadPromise

  aceLoadPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/ace/1.32.6/ace.min.js'
    script.async = true
    const timeout = window.setTimeout(() => {
      script.remove()
      reject(new Error('ACE editor load timed out'))
    }, 5000)
    script.onload = () => {
      window.clearTimeout(timeout)
      resolve()
    }
    script.onerror = () => {
      window.clearTimeout(timeout)
      script.remove()
      reject(new Error('ACE editor load failed'))
    }
    document.head.appendChild(script)
  }).catch(error => {
    aceLoadPromise = null
    throw error
  })

  return aceLoadPromise
}

function initEditor() {
  if (!editorRef.value) return
  if (aceEditor) return

  const ace = (window as any).ace
  
  aceEditor = ace.edit(editorRef.value)
  aceEditor.setTheme('ace/theme/tomorrow')
  aceEditor.setOptions({
    fontSize: '13px',
    showPrintMargin: false,
    wrap: true,
    tabSize: 2,
    useSoftTabs: true,
  })
  
  aceEditor.on('change', () => {
    if (enhanced.value) editorText.value = aceEditor.getValue()
  })
}

// 根据文件名获取模式
function getModeByFilename(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() || ''
  const modeMap: Record<string, string> = {
    js: 'javascript', mjs: 'javascript', ts: 'typescript', tsx: 'typescript',
    py: 'python', rs: 'rust', go: 'golang', java: 'java',
    c: 'c_cpp', cpp: 'c_cpp', h: 'c_cpp',
    html: 'html', htm: 'html', css: 'css', scss: 'scss',
    json: 'json', xml: 'xml', yml: 'yaml', yaml: 'yaml',
    md: 'markdown', sh: 'sh', bash: 'sh', sql: 'sql',
    vue: 'html', svelte: 'html',
  }
  return modeMap[ext] || 'text'
}

// 打开编辑器
async function openEditor(data: { sessionId: string; path: string; name: string; content: string }) {
  if (visible.value) return
  editorSession.value = store.sessions.find(session => session.sessionId === data.sessionId)
  if (!editorSession.value) return
  const request = ++generation
  remotePath.value = data.path
  originalContent.value = data.content
  editorText.value = data.content
  currentMode.value = getModeByFilename(data.name)
  visible.value = true
  
  await nextTick()
  plainEditor.value?.focus()
  try {
    await loadAce()
    if (request !== generation || !visible.value || modified.value) return
    const focus = (plainEditor.value?.$el as HTMLElement | undefined)?.contains(document.activeElement)
    initEditor()
    if (!aceEditor) return
    aceEditor.setValue(editorText.value, -1)
    aceEditor.clearSelection()
    aceEditor.session.setMode(`ace/mode/${currentMode.value}`)
    enhanced.value = true
    await nextTick()
    if (request !== generation) return
    aceEditor.resize(true)
    if (focus) aceEditor.focus()
  } catch {
    // The plain text editor remains available when syntax highlighting cannot load.
  }
}

// 切换模式
function handleModeChange(mode: string) {
  if (aceEditor) {
    aceEditor.session.setMode(`ace/mode/${mode}`)
  }
}

// 保存
async function handleSave() {
  const session = editorSession.value
  if (!canSave.value || !session || loading.value) return
  
  loading.value = true
  try {
    const draft = editorText.value
    const content = !enhanced.value && originalContent.value.includes('\r\n')
      ? draft.replace(/\r?\n/g, '\r\n')
      : draft
    await sftpWriteFile(session.sessionId, remotePath.value, content)
    originalContent.value = content
    if (editorText.value === draft) editorText.value = content
    Message.success(t('message.fileSaved'))
  } catch (error) {
    Message.error(typeof error === 'string' ? error : (error as Error)?.message || t('common.error'))
  } finally {
    loading.value = false
  }
}

// 关闭
function handleClose() {
  if (loading.value || confirmingClose) return
  if (modified.value) {
    confirmingClose = true
    Modal.confirm({
      title: t('common.confirm'),
      content: t('editor.unsavedPrompt'),
      okText: t('common.confirm'),
      cancelText: t('common.cancel'),
      onOk: closeEditor,
      onClose: () => { confirmingClose = false },
    })
  } else {
    closeEditor()
  }
}

function closeEditor() {
  generation++
  visible.value = false
  enhanced.value = false
  aceEditor?.destroy?.()
  aceEditor = null
}

function handleEditorKeys(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    event.stopPropagation()
    void handleSave()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    handleClose()
  }
}

// 监听打开事件
function handleOpenEvent(e: CustomEvent) {
  openEditor(e.detail)
}

onMounted(() => {
  window.addEventListener('open-editor-modal', handleOpenEvent as EventListener)
})

onUnmounted(() => {
  window.removeEventListener('open-editor-modal', handleOpenEvent as EventListener)
  closeEditor()
})
</script>

<template>
  <Modal
    v-model:visible="visible"
    :title="t('editor.title')"
    width="min(900px, calc(100vw - 24px))"
    :footer="false"
    :mask-closable="false"
    :closable="false"
    :esc-to-close="false"
  >
    <div @keydown.capture="handleEditorKeys">
    <!-- 头部 -->
    <div class="editor-header">
      <div class="editor-info">
        <Tag v-if="editorSession" size="small">{{ editorSession.label }}</Tag>
        <Breadcrumb>
          <BreadcrumbItem>/</BreadcrumbItem>
          <BreadcrumbItem v-for="item in pathItems" :key="item.path">
            {{ item.name }}
          </BreadcrumbItem>
        </Breadcrumb>
      </div>
      
      <Space>
        <Select 
          v-if="enhanced"
          v-model="currentMode" 
          size="small" 
          style="width: 130px" 
          @change="handleModeChange"
        >
          <Option v-for="opt in modeOptions" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </Option>
        </Select>
        <Tag v-else size="small">{{ t('editor.plainText') }}</Tag>
        <Button size="small" :aria-label="t('common.close')" @click="handleClose">×</Button>
      </Space>
    </div>
    
    <!-- 编辑器 -->
    <div v-show="enhanced" ref="editorRef" class="editor-container"></div>
    <Textarea
      v-if="!enhanced"
      ref="plainEditor"
      v-model="editorText"
      :aria-label="t('editor.title')"
      class="editor-plain"
      spellcheck="false"
    />
    
    <!-- 底部 -->
    <div class="editor-footer">
      <Tag :color="canSave ? statusColor : 'orange'" size="small">
        {{ canSave ? statusText : t('editor.sessionUnavailable') }}
      </Tag>
      
      <Space>
        <Button @click="handleClose">{{ t('editor.cancel') }}</Button>
        <Button type="primary" :loading="loading" :disabled="!canSave" @click="handleSave">
          {{ t('editor.save') }}
        </Button>
      </Space>
    </div>
    </div>
  </Modal>
</template>

<style scoped>
.editor-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--color-border);
}

.editor-info {
  display: flex;
  align-items: center;
  gap: 12px;
}

.editor-container,
.editor-plain {
  width: 100%;
  height: min(500px, 58vh);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  overflow: hidden;
}

.editor-plain :deep(textarea) {
  min-height: 100%;
  resize: none;
  font-family: 'JetBrains Mono', 'Cascadia Mono', monospace;
}

.editor-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--color-border);
}
</style>
