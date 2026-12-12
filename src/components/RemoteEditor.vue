<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { 
  Modal, Button, Select, Option, Message, Space, Tag, Breadcrumb, BreadcrumbItem, Textarea
} from '@arco-design/web-vue'
import { sftpWriteFile } from '@/api/tauri'
import { useAppStore, type EditorTab } from '@/stores/app'

const { t } = useI18n()
const store = useAppStore()

const props = defineProps<{ file: EditorTab }>()
const visible = computed(() => store.activeEditorId === props.file.id)
const loading = computed({
  get: () => props.file.saving,
  set: value => { props.file.saving = value },
})
const editorRef = ref<HTMLElement>()
const plainEditor = ref<InstanceType<typeof Textarea>>()
const remotePath = computed(() => props.file.path)
const originalContent = ref(props.file.content)
const editorText = ref(props.file.content)
const modified = computed(() => editorText.value !== originalContent.value)
const currentMode = ref(getModeByFilename(props.file.name))
const enhanced = ref(false)
const editorSession = computed(() => props.file.session)
const canSave = computed(() => {
  const session = editorSession.value
  return !!session && session.status === 'connected' && store.sessions.includes(session)
})

let aceEditor: import('ace-builds').Ace.Editor | null = null
let disposed = false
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
  { label: 'SCSS', value: 'scss' },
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

function initEditor(edit: typeof import('ace-builds').edit) {
  if (!editorRef.value) return
  const editor = edit(editorRef.value)
  aceEditor = editor
  editor.setTheme('ace/theme/tomorrow_night')
  editor.session.setUseWorker(false)
  editor.setOptions({ fontSize: '13px', showPrintMargin: false, wrap: true, tabSize: 2 })
  editor.on('change', () => {
    if (enhanced.value) editorText.value = editor.getValue()
  })
}

watch(modified, value => { props.file.modified = value }, { flush: 'sync' })
watch(() => props.file.closeRequested, requested => {
  if (!requested) return
  props.file.closeRequested = false
  handleClose()
})

watch(visible, async showing => {
  if (!showing) return
  await nextTick()
  aceEditor?.resize(true)
  if (aceEditor) aceEditor.focus()
  else plainEditor.value?.focus()
})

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

onMounted(async () => {
  props.file.content = ''
  if (visible.value) plainEditor.value?.focus()
  try {
    const ace = await import('@/utils/localEditor')
    if (disposed || modified.value) return
    initEditor(ace.edit)
    if (!aceEditor) return
    aceEditor.setValue(editorText.value, -1)
    aceEditor.clearSelection()
    aceEditor.session.setMode('ace/mode/' + currentMode.value)
    enhanced.value = true
    await nextTick()
    if (!disposed && visible.value) {
      aceEditor.resize(true)
      aceEditor.focus()
    }
  } catch {
    // Keep the plain text editor available if syntax highlighting fails.
  }
})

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
  } catch {
    Message.error(t('common.error'))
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
  store.closeEditor(props.file)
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

onUnmounted(() => {
  disposed = true
  aceEditor?.destroy()
  aceEditor = null
})
</script>

<template>
  <section v-show="visible" class="editor-workspace" @keydown.capture="handleEditorKeys">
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
  </section>
</template>

<style scoped>
.editor-workspace {
  position: absolute;
  inset: var(--workspace-header) 0 0;
  display: flex;
  flex-direction: column;
  background: var(--card-bg);
  z-index: 5;
  padding: 12px;
}
.editor-info { min-width: 0; overflow: auto; }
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
  flex: 1;
  min-height: 0;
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
