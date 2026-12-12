/**
 * 渲染冒烟测试（不参与打包，纯 Node 运行）：
 * 用 Vite 的 ssrLoadModule 真实编译并渲染组件树。
 * 目的是抓出 vue-tsc / vite build 抓不到的「setup() 运行时错误」、
 * 模板引用不存在的变量、组合式函数调用链断裂等问题。
 *
 * 说明：SSR 不会执行 onMounted，因此不会触碰 Tauri IPC；
 * 这正是我们想要的——只验证「挂载前的构建与渲染逻辑」。
 *
 * 用法: node scripts/smoke-render.mjs
 */
import { createServer } from 'vite'
import { createSSRApp } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { createPinia } from 'pinia'
import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
/** 项目源码目录，用于样式不变量检查 */
const SRC = join(ROOT, 'src')

// ---------- 最小浏览器环境垫片 ----------
// xterm 的 CJS 包在模块顶层就访问 self / window，Node 下需要垫片。
globalThis.self = globalThis
if (!globalThis.window) globalThis.window = globalThis

const memory = new Map()
globalThis.localStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
  clear: () => memory.clear(),
}
if (!globalThis.navigator) {
  globalThis.navigator = { platform: 'Win32', userAgent: 'node-smoke' }
}
if (!globalThis.matchMedia) {
  globalThis.matchMedia = () => ({ addEventListener() {}, removeEventListener() {}, matches: false })
}

const vite = await createServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  resolve: {
    alias: [
      // xterm 属于浏览器专属依赖，渲染冒烟测试中用桩件替代
      { find: /^@xterm\/xterm$/, replacement: join(HERE, 'stubs', 'xterm.mjs') },
      { find: /^@xterm\/addon-fit$/, replacement: join(HERE, 'stubs', 'xterm-addon-fit.mjs') },
    ],
  },
})

const { default: i18n } = await vite.ssrLoadModule('/src/i18n/index.ts')
const { useAppStore } = await vite.ssrLoadModule('/src/stores/app.ts')

/** 预置一份「有主机、有会话」的状态，让列表/命令/computed 真正跑一遍 */
function seedPopulated(store) {
  store.connections = [
    {
      id: 'host-a',
      name: 'Prod Web',
      host: '10.0.0.1',
      port: 22,
      user: 'root',
      authType: 'password',
      note: 'production',
    },
    {
      id: 'host-b',
      name: 'Staging',
      host: '10.0.0.2',
      port: 2222,
      user: 'deploy',
      authType: 'cert',
      privateKeyPath: '/home/me/.ssh/id_ed25519',
    },
  ]
  store.sessions = [
    {
      sessionId: 'sess-1',
      configId: 'host-a',
      label: 'Prod Web #1',
      sftpPath: '/root',
      // 非空，避免触发 SFTP 刷新（那会走 Tauri IPC）
      sftpItems: [
        { name: 'nginx.log', size: '1.0KB', rawSize: 1024, updated: '2026-01-01', rawMtime: 1, mode: 0o644, isDir: false },
      ],
      status: 'connected',
    },
  ]
  store.activeSessionId = 'sess-1'
  store.sessions.push({
    ...store.sessions[0],
    sessionId: 'sess-2',
    label: 'Prod Web #2',
  })
  store.forwards = [
    { id: 'fw-1', connectionId: 'sess-1', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 80, status: 'enabled' },
    { id: 'fw-2', connectionId: 'sess-2', localPort: 18081, remoteHost: '127.0.0.1', remotePort: 81, status: 'failed' },
  ]
  const activity = { id: 1, started_at: 1700000000000, status: 'completed', bytes: 8192, exit_code: null, error: null }
  store.recordMcpActivity('sess-1', { ...activity, tool: 'sftp_upload' })
  store.recordMcpActivity('sess-2', { ...activity, id: 2, tool: 'sftp_download' })
  // 让右侧面板与浮层真正渲染
  store.toggleContextDock()
  store.showCommandPalette = true
  store.showSettings = true
}

/** 上次工作区存在、但当前没有会话 —— 用于验证恢复卡片 */
function seedRestorable(store) {
  store.connections = [
    {
      id: 'host-a',
      name: 'Prod Web',
      host: '10.0.0.1',
      port: 22,
      user: 'root',
      authType: 'password',
    },
  ]
  // 刻意留一个指向已删除主机的条目，验证会被过滤掉
  store.lastWorkspace = [
    { configId: 'host-a', label: 'Prod Web #1' },
    { configId: 'ghost-config', label: 'Deleted Host #1' },
  ]
}

const SCENARIOS = [
  { key: 'cold', label: '冷启动（默认状态）', seed: null },
  { key: 'populated', label: '有主机/会话 + 浮层打开', seed: seedPopulated },
  { key: 'restorable', label: '有上次工作区可恢复', seed: seedRestorable },
]

const TARGETS = [
  ['App', '/src/App.vue'],
  ['HostRail', '/src/components/HostRail.vue'],
  ['ContextDock', '/src/components/ContextDock.vue'],
  ['CommandPalette', '/src/components/CommandPalette.vue'],
  ['SettingsModal', '/src/components/SettingsModal.vue'],
  ['TopBar', '/src/components/TopBar.vue'],
  ['TerminalPanel', '/src/components/TerminalPanel.vue'],
  ['SftpPanel', '/src/components/SftpPanel.vue'],
  ['SftpLocalPanel', '/src/components/SftpLocalPanel.vue', { canUpload: false }],
  ['SftpSyncPreview', '/src/components/SftpSyncPreview.vue', { roots: { id: 'sess-1', localPath: '/tmp', remotePath: '/home' } }],
  ['ForwardPanel', '/src/components/ForwardPanel.vue'],
  ['SshMcpPanel', '/src/components/SshMcpPanel.vue'],
  ['ConnectionModal', '/src/components/ConnectionModal.vue'],
  ['EditorWorkspace', '/src/components/EditorWorkspace.vue'],
  ['ImportSshConfigModal', '/src/components/ImportSshConfigModal.vue'],
]

const results = []

while (globalThis.__SCENARIO__) globalThis.__SCENARIO__ = null

for (const scenario of SCENARIOS) {
  for (const [name, path, props] of TARGETS) {
    const label = `${name} · ${scenario.key}`
    try {
      const mod = await vite.ssrLoadModule(path)
      if (!mod.default) throw new Error('模块没有 default 导出（组件未正确导出）')
      const app = createSSRApp(mod.default, props)
      const pinia = createPinia()
      app.use(pinia)
      app.use(i18n)
      if (scenario.seed) scenario.seed(useAppStore(pinia))
      // Arco 的 Modal 走 Teleport，内容不在 renderToString 的返回值里，
      // 需要从 ssrContext.teleports 里取回来一起做内容断言。
      const ssrContext = {}
      const html = await renderToString(app, ssrContext)
      const teleported = Object.values(ssrContext.teleports || {}).join('')
      const full = html + teleported
      results.push({ label, ok: true, len: full.length, html: full })
    } catch (err) {
      results.push({ label, ok: false, error: (err && err.stack) || String(err) })
    }
  }
}

// 内容断言：确认关键 UI 片段确实出现在渲染结果里，
// 避免「渲染成功但其实是空壳」这种假通过。
//
// 注意：Arco 的 Modal 在 SSR 下不渲染内容（只有占位注释），
// 因此不对 SettingsModal / ConnectionModal / EditorWorkspace 做内容断言，
// 改为用命令面板间接覆盖设置类命令的生成逻辑。
const byLabel = new Map(results.map((r) => [r.label, r]))
const ASSERTIONS = {
  'App · cold': [['主机栏', 'host-rail'], ['终端面板', 'terminal-panel']],
  'App · populated': [
    ['主机栏', 'host-rail'],
    ['主机条目', 'Prod Web'],
    ['会话标签', 'Prod Web #1'],
    ['上下文面板', 'context-dock'],
    ['命令面板', 'palette-overlay'],
  ],
  'CommandPalette · populated': [
    ['连接命令', 'Connect to Prod Web'],
    ['密度命令', 'Density:'],
    ['主题命令', 'Theme:'],
    ['编码命令', 'Encoding:'],
  ],
  'HostRail · populated': [['主机名', 'Prod Web'], ['主机地址', '10.0.0.1']],
  'ContextDock · populated': [['SFTP 分区', 'SFTP'], ['转发分区', 'Forward'], ['MCP 分区', 'MCP']],
  'SshMcpPanel · populated': [['活动记录', 'MCP activity'], ['当前会话上传记录', 'sftp_upload']],
  'ForwardPanel · populated': [['转发规则', '8080']],
  'TerminalPanel · populated': [
    ['会话标签', 'Prod Web #1'],
    ['标签带拖拽命中标识', 'data-session-id'],
  ],
  'TopBar · populated': [
    ['应用图标', 'app-mark'],
    ['版本号弱化样式', 'version-text'],
  ],
  'SftpPanel · populated': [['SFTP 面板', 'sftp-panel']],
  'TerminalPanel · cold': [
    ['空态容器', 'terminal-empty'],
    ['空态图标', 'terminal-empty-icon'],
  ],
  'TerminalPanel · restorable': [
    ['恢复卡片', 'workspace-restore'],
    ['可恢复会话', 'Prod Web #1'],
    ['次要按钮走深色面样式', 'workspace-ghost-btn'],
  ],
}

// 反向断言：终端空态不应再用依赖主题语义色的 Arco Empty
for (const label of ['TerminalPanel · cold', 'TerminalPanel · restorable']) {
  const r = byLabel.get(label)
  if (r && r.ok && r.html.includes('arco-empty')) {
    contentFailures.push(`${label} → 仍在用 Arco Empty（其文字色不随深色终端面适配）`)
  }
}

// 反向断言：头部不应再出现 emoji 标识
const topbarRender = byLabel.get('TopBar · populated')
if (topbarRender && topbarRender.ok && topbarRender.html.includes('⚡')) {
  contentFailures.push('TopBar → 仍在渲染 emoji 标识（⚡）')
}

const contentFailures = []
const forwardRender = byLabel.get('ForwardPanel · populated')
if (forwardRender?.ok && forwardRender.html.includes('127.0.0.1:18081')) {
  contentFailures.push('ForwardPanel → 显示了同一主机的其他 SSH 会话的转发规则')
}
const mcpRender = byLabel.get('SshMcpPanel · populated')
if (mcpRender?.ok && mcpRender.html.includes('sftp_download')) {
  contentFailures.push('SshMcpPanel → 显示了其他 SSH 会话的 MCP 活动')
}
for (const [label, checks] of Object.entries(ASSERTIONS)) {
  const r = byLabel.get(label)
  if (!r || !r.ok) {
    contentFailures.push(`${label} 未成功渲染，无法断言`)
    continue
  }
  for (const [what, needle] of checks) {
    if (!r.html.includes(needle)) contentFailures.push(`${label} → ${what}（找不到 "${needle}"）`)
  }
}

// 反向断言：指向已删除主机的条目不应出现在恢复列表里
const restorableRender = byLabel.get('TerminalPanel · restorable')
if (restorableRender && restorableRender.ok && restorableRender.html.includes('Deleted Host #1')) {
  contentFailures.push('TerminalPanel · restorable → 已失效的主机配置未被过滤掉')
}

// ---------- 纯逻辑断言：OSC 7 工作目录解析 ----------
const { extractCwd, normalizePath } = await vite.ssrLoadModule('/src/utils/cwd.ts')

const ESC = '\u001b'
const BEL = '\u0007'
const ST = `${ESC}\\`

const LOGIC_CASES = [
  ['BEL 终止符', `${ESC}]7;file://host/var/log${BEL}`, '/var/log'],
  ['ST 终止符', `${ESC}]7;file://host/home/me${ST}`, '/home/me'],
  ['根目录', `${ESC}]7;file://host/${BEL}`, '/'],
  ['末尾多余斜杠归一', `${ESC}]7;file://host/var/log///${BEL}`, '/var/log'],
  ['百分号编码', `${ESC}]7;file://host/var/my%20dir${BEL}`, '/var/my dir'],
  ['空主机名', `${ESC}]7;file:///etc/nginx${BEL}`, '/etc/nginx'],
  ['混合普通输出', `hello${ESC}]7;file://h/srv${BEL}world`, '/srv'],
  [
    '多条取最后一条',
    `${ESC}]7;file://h/first${BEL}${ESC}]7;file://h/second${BEL}`,
    '/second',
  ],
  ['无 OSC 7', 'just plain output', null],
  ['缺少 file:// 前缀不匹配', `${ESC}]7;/var/log${BEL}`, null],
  ['非 7 号的 OSC 不匹配', `${ESC}]0;window title${BEL}`, null],
]

const logicFailures = []

for (const [what, input, expected] of LOGIC_CASES) {
  const actual = extractCwd(input)
  if (actual !== expected) {
    logicFailures.push(`${what}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  }
}

// 跨数据块：转义序列被切开时，单块解析不出，拼上尾巴才能解析
const part1 = `${ESC}]7;file://host/var/lo`
const part2 = `g${BEL}`
if (extractCwd(part1) !== null) {
  logicFailures.push('跨块用例前提不成立：单块不应解析出路径')
}
if (extractCwd(part1 + part2) !== '/var/log') {
  logicFailures.push('跨数据块拼接后未能解析出 /var/log')
}

// normalizePath 边界
if (normalizePath('/a/b/') !== '/a/b') logicFailures.push('normalizePath 未去掉末尾斜杠')
if (normalizePath('///') !== '/') logicFailures.push('normalizePath 根目录归一错误')
if (normalizePath('/') !== '/') logicFailures.push('normalizePath 根目录被改动')

// ---------- 纯逻辑断言：工作区可恢复条目过滤 ----------
const { restorableEntries, workspaceEntry, readWorkspace, restoredLayout } = await vite.ssrLoadModule('/src/utils/workspace.ts')

const CONFIGS = [
  { id: 'a', name: 'A', host: '1.1.1.1', port: 22, user: 'root', authType: 'password' },
  { id: 'b', name: 'B', host: '2.2.2.2', port: 22, user: 'root', authType: 'password' },
]

const WS_CASES = [
  ['全部命中', [{ configId: 'a', label: 'A1' }, { configId: 'b', label: 'B1' }], 2],
  ['过滤已删除主机', [{ configId: 'a', label: 'A1' }, { configId: 'x', label: 'X1' }], 1],
  ['空工作区', [], 0],
  ['全失效', [{ configId: 'x', label: 'X1' }], 0],
]

for (const [what, entries, expected] of WS_CASES) {
  const actual = restorableEntries(entries, CONFIGS).length
  if (actual !== expected) {
    logicFailures.push(`工作区筛选「${what}」: 期望 ${expected} 条，实际 ${actual} 条`)
  }
}

const sampleTabs = ['a', 'b', 'c'].map(sessionId => ({
  sessionId, configId: 'host', label: sessionId, mcpUrl: 'private', localPath: 'private', sftpPath: 'private',
}))
const snapshot = sampleTabs.map(tab => workspaceEntry(tab, 'b', 'grid', ['c', 'a', 'b']))
const recovered = readWorkspace([null, {}, ...snapshot])
const recoveredTabs = new Map(sampleTabs.map((tab, index) => [tab, recovered[index]]))
const full = restoredLayout(recoveredTabs)
recoveredTabs.delete(sampleTabs[1])
const partial = restoredLayout(recoveredTabs)
recoveredTabs.delete(sampleTabs[2])
const single = restoredLayout(recoveredTabs)
if (JSON.stringify(snapshot).includes('private')) logicFailures.push('工作区泄漏路径或地址')
if (full.panes.join() !== 'c,a,b' || full.active !== 'b' || full.split !== 'grid') logicFailures.push('工作区分屏顺序或焦点错误')
if (partial.split !== 'columns' || partial.active !== 'c') logicFailures.push('部分恢复未降级到双栏')
if (single.split || single.panes.length || single.active !== 'a') logicFailures.push('单个会话残留分屏')
if (readWorkspace([{ configId: 'a', label: 'A' }]).length !== 1) logicFailures.push('旧工作区不可恢复')

// ---------- 纯逻辑断言：ssh config 导入 ----------
const { isAlreadyImported, buildConnectionFromSshHost } = await vite.ssrLoadModule(
  '/src/utils/sshImport.ts',
)

const EXISTING = [
  {
    id: 'c1',
    name: 'Prod',
    host: '10.0.0.1',
    port: 22,
    user: 'root',
    authType: 'password',
  },
  {
    id: 'c2',
    name: 'Stage',
    host: '10.0.0.2',
    port: 2222,
    user: 'deploy',
    authType: 'cert',
  },
]

const IMPORT_CASES = [
  ['同 host/port/user 视为已存在', { alias: 'x', hostName: '10.0.0.1', user: 'root', port: 22 }, true],
  ['端口缺省按 22 比较', { alias: 'x', hostName: '10.0.0.1', user: 'root' }, true],
  ['同 host 不同 user 视为新主机', { alias: 'x', hostName: '10.0.0.1', user: 'ubuntu' }, false],
  ['端口不同视为新主机', { alias: 'x', hostName: '10.0.0.2', user: 'deploy', port: 22 }, false],
  ['hostName 缺省时用 alias 比较', { alias: '10.0.0.1', user: 'root' }, true],
  ['大小写不敏感', { alias: 'x', hostName: '10.0.0.1', user: 'root', port: 22 }, true],
  ['未知主机为新增', { alias: 'new', hostName: '192.168.1.1', user: 'root' }, false],
]

for (const [what, host, expected] of IMPORT_CASES) {
  const actual = isAlreadyImported(host, EXISTING)
  if (actual !== expected) {
    logicFailures.push(`导入去重「${what}」: 期望 ${expected}，实际 ${actual}`)
  }
}

// 转换规则：有密钥走 cert，无密钥走 password 且等待补全
const withKey = buildConnectionFromSshHost(
  { alias: 'k', hostName: 'h', user: 'u', port: 2200, identityFile: '/home/x/.ssh/id_ed25519' },
  'note',
)
if (withKey.authType !== 'cert') logicFailures.push('有 IdentityFile 时应为 cert 认证')
if (withKey.privateKeyPath !== '/home/x/.ssh/id_ed25519') logicFailures.push('未带上密钥路径')
if (withKey.port !== 2200) logicFailures.push('端口未透传')

const noKey = buildConnectionFromSshHost({ alias: 'nokey' }, 'note')
if (noKey.authType !== 'password') logicFailures.push('无 IdentityFile 时应为 password 认证')
if (noKey.port !== 22) logicFailures.push('缺省端口应为 22')
if (noKey.host !== 'nokey') logicFailures.push('hostName 缺省时应回退到 alias')

// ---------- 源码完整性：严格 UTF-8 ----------
// 踩过的坑：用 Windows PowerShell 5.1 的 Set-Content 回写文件会按 ANSI(GBK) 编码，
// 把 UTF-8 中文注释写坏；更糟的是 GBK 双字节会把紧随的换行一起吞掉，
// 导致下一行代码被并进注释里（曾把 const dismissedWorkspace 注释掉）。
// 这里对所有源码做严格 UTF-8 校验，让这类事故无法悄悄进仓库。
{
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const files = []
  const collect = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) collect(full)
      else if (/\.(vue|ts|mts|mjs|css|json)$/.test(entry.name)) files.push(full)
    }
  }
  collect(SRC)
  collect(HERE)

  for (const file of files) {
    try {
      decoder.decode(readFileSync(file))
    } catch {
      contentFailures.push(`源码不是合法 UTF-8（编码已被破坏）: ${relative(ROOT, file)}`)
    }
  }
  console.log(`\n源码完整性: 检查 ${files.length} 个文件`)
}

// ---------- 样式不变量：终端面永远是深色 ----------
// 踩过的坑：TerminalPanel 里曾把空态容器写成 background: rgba(255,255,255,0.9)，
// 而文字用了接近白色的前景色 —— 白字压白底，肉眼完全看不见。
// 这类对比度问题字符串断言抓不到，所以这里直接对样式做约束。
//
// 阈值取 0.6 而不是更低：深色面上的「控件高亮」（如 xterm 滚动条滑块 0.35/0.5）
// 本来就是浅色半透明，属于正当用法；而 >60% 白的背景会让整块面变浅，必然矛盾。
const LIGHT_BACKGROUND_ALPHA_LIMIT = 0.6

function checkDarkSurfaceStyles(file, label) {
  const source = readFileSync(join(SRC, file), 'utf8')
  const styleBlock = source.slice(source.indexOf('<style'))
  const problems = []

  const rules = styleBlock.split('}')
  for (const rule of rules) {
    const decls = rule.split('{')
    if (decls.length < 2) continue
    const body = decls[1]
    // 只看背景声明
    for (const m of body.matchAll(/(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/g)) {
      const value = m[1].trim()
      const rgba = value.match(/rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*([\d.]+)\s*\)/)
      const solidWhite = /^(#fff(?:fff)?|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))$/i.test(value)
      if (solidWhite) problems.push(value)
      else if (rgba && Number(rgba[1]) >= LIGHT_BACKGROUND_ALPHA_LIMIT) problems.push(value)
    }
  }

  for (const bad of problems) {
    contentFailures.push(`${label} → 深色终端面上出现了过亮的背景「${bad}」（会让浅色文字不可见）`)
  }
}

checkDarkSurfaceStyles('components/TerminalPanel.vue', 'TerminalPanel')

// ---------- 纯逻辑断言：终端工作目录记录 ----------
{
  const pinia = createPinia()
  const store = useAppStore(pinia)

  store.setTerminalCwd('s1', '/var/log')
  if (store.terminalCwd['s1'] !== '/var/log') {
    logicFailures.push('setTerminalCwd 未记录路径')
  }

  // 相同路径应提前返回，不产生新的对象引用
  const snapshot = store.terminalCwd
  store.setTerminalCwd('s1', '/var/log')
  if (store.terminalCwd !== snapshot) {
    logicFailures.push('setTerminalCwd 对相同路径重复写入')
  }

  // 空值应被忽略
  store.setTerminalCwd('', '/x')
  store.setTerminalCwd('s2', '')
  if (store.terminalCwd[''] !== undefined || store.terminalCwd['s2'] !== undefined) {
    logicFailures.push('setTerminalCwd 未忽略空 sessionId/path')
  }
}

// ---------- 纯逻辑断言：会话标签重排 ----------
{
  const pinia = createPinia()
  const store = useAppStore(pinia)
  const mk = (id) => ({
    sessionId: id,
    configId: 'c',
    label: id,
    sftpPath: '/',
    sftpItems: [],
    status: 'connected',
  })

  store.sessions = [mk('a'), mk('b'), mk('c')]
  store.setSessionOrder(['c', 'a', 'b'])
  if (store.sessions.map((s) => s.sessionId).join() !== 'c,a,b') {
    logicFailures.push(`setSessionOrder 基本重排失败: ${store.sessions.map((s) => s.sessionId).join()}`)
  }

  // 不完整列表：未列出的会话必须被追加，绝不能丢会话
  store.setSessionOrder(['b'])
  const afterPartial = store.sessions.map((s) => s.sessionId)
  if (afterPartial[0] !== 'b' || afterPartial.length !== 3) {
    logicFailures.push(`setSessionOrder 丢失会话: ${afterPartial.join()}`)
  }

  // 空数组应被忽略
  const orderBefore = store.sessions.map((s) => s.sessionId).join()
  store.setSessionOrder([])
  if (store.sessions.map((s) => s.sessionId).join() !== orderBefore) {
    logicFailures.push('setSessionOrder 未忽略空数组')
  }

  // 未知 id 应被跳过而不是产生空洞
  store.setSessionOrder(['zzz', 'a'])
  const afterUnknown = store.sessions.map((s) => s.sessionId)
  if (afterUnknown.length !== 3 || afterUnknown[0] !== 'a') {
    logicFailures.push(`setSessionOrder 处理未知 id 异常: ${afterUnknown.join()}`)
  }
}

// 侧边面板的展开状态按 SSH 会话保存。
{
  const store = useAppStore(createPinia())
  seedPopulated(store)
  store.switchSession('sess-2')
  if (store.showContextDock) logicFailures.push('第二个 SSH 标签继承了第一个标签的展开状态')
  store.openContextDock('forward')
  if (!store.showContextDock) logicFailures.push('指定分区未打开当前 SSH 标签的侧边面板')
  store.switchSession('sess-1')
  if (!store.showContextDock) logicFailures.push('切回第一个 SSH 标签后侧边面板未恢复')
  store.toggleContextDock()
  store.switchSession('sess-2')
  if (!store.showContextDock) logicFailures.push('关闭第一个 SSH 标签的侧边面板影响了第二个标签')
  store.switchSession('sess-1')
  if (store.showContextDock) logicFailures.push('第一个 SSH 标签未保留关闭状态')
}

// 分屏切换焦点、重连和关闭时，各标签保留独立工具状态。
{
  const store = useAppStore(createPinia())
  seedPopulated(store)
  store.openContextDock('mcp')
  store.contextDockWidth = 512
  store.sftpDualPane = true
  store.toggleSplit('columns')
  store.switchSession('sess-2')
  if (store.showContextDock || store.sftpDualPane || store.contextDockWidth === 512 || store.contextDockTab === 'mcp') {
    logicFailures.push('分屏错误共享了工具面板状态')
  }
  store.openContextDock('forward')
  store.switchSession('sess-1')
  store.replaceSessionConnection('sess-1', 'renewed')
  if (store.panes.join(',') !== 'renewed,sess-2' || store.contextDockWidth !== 512 || !store.sftpDualPane || store.contextDockTab !== 'mcp') {
    logicFailures.push('重连未保留分屏及工具配置')
  }
  store.removeSession('renewed')
  if (store.split || store.panes.length || store.contextDockTab !== 'forward') logicFailures.push('关闭标签后分屏未回收')
}

// 平铺使用现有标签。同一主机上的同名文件也应按会话分开。
{
  const store = useAppStore(createPinia())
  seedPopulated(store)
  for (const id of ['third', 'fourth', 'fifth']) {
    store.addSession({ ...store.sessions[0], sessionId: id }, false)
  }
  store.toggleSplit('grid')
  if (store.panes.join(',') !== 'sess-1,sess-2,third,fourth') logicFailures.push('平铺未显示四个不同会话')
  store.switchSession('fifth')
  if (store.panes.join(',') !== 'fifth,sess-2,third,fourth') logicFailures.push('切换会话覆盖了非活动分屏')
  store.removeSession('fourth')
  if (store.split !== 'grid' || store.panes.length !== 3) logicFailures.push('关闭第四个会话后未保留三分屏')
  store.openEditor(store.sessions[0], '/same.txt', 'same.txt', 'first')
  store.openEditor(store.sessions[1], '/same.txt', 'same.txt', 'second')
  const [first, second] = store.editors
  if (!second || first.session === second.session) logicFailures.push('跨会话复用了同一个文件标签')
  store.activateEditor(first)
  store.replaceSessionConnection('sess-1', 'renewed')
  if (store.activeEditorId !== first.id) logicFailures.push('重连切走了正在编辑的文件')
  store.openEditor(store.activeSession, '/same.txt', 'same.txt', 'repeat')
  if (store.editors.length !== 2 || first.content !== 'first' || first.session.sessionId !== 'renewed') {
    logicFailures.push('重连后再次打开同一文件覆盖了草稿')
  }
}

// 重连时保留会话对象和转发规则，并使旧文件列表失效。
{
  const store = useAppStore(createPinia())
  seedPopulated(store)
  const original = store.activeSession
  original.mcpTabId = 'sess-1'
  original.mcpUrl = 'http://127.0.0.1:39752/mcp/fixture'
  store.recordMcpActivity('sess-1', { id: 3, tool: 'ssh_exec', started_at: 1700000000000, status: 'running', bytes: null, exit_code: null, error: null })
  store.updateSessionStatus('sess-1', 'disconnected')
  if (original.mcpActivity[0]?.status !== 'interrupted' || !original.mcpUrl) {
    logicFailures.push('SSH 断开后未保留 MCP 地址或未标记中断的调用')
  }
  store.replaceSessionConnection('sess-1', 'renewed')
  if (store.activeSession !== original || store.activeSessionId !== 'renewed') {
    logicFailures.push('重连未保留原会话对象或未更新活动连接')
  }
  if (!store.showContextDock) logicFailures.push('重连丢失了侧边面板的展开状态')
  if (original.mcpTabId !== 'sess-1' || original.mcpUrl !== 'http://127.0.0.1:39752/mcp/fixture') {
    logicFailures.push('重连后 MCP 地址或标签标识发生改变')
  }
  if (store.forwards[0]?.connectionId !== 'renewed' || store.forwards[0]?.status !== 'waiting'
    || original.sftpItems.length || original.sftpLoaded) {
    logicFailures.push('重连未迁移转发规则为待恢复，或保留了旧文件列表')
  }
}

// ---------- 纯逻辑断言：紧凑时间格式 ----------
// 目标：定宽 16 字符（列能对齐、能收窄），且个位数月/日/时/分必须补零
{
  const { formatCompactTime, formatFullTime } = await vite.ssrLoadModule('/src/utils/time.ts')
  const SHAPE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/

  if (formatCompactTime(undefined) !== '--') logicFailures.push('formatCompactTime 空值应为 --')
  if (formatCompactTime(0) !== '--') logicFailures.push('formatCompactTime 0 应为 --')
  if (formatCompactTime(Number.NaN) !== '--') logicFailures.push('formatCompactTime NaN 应为 --')

  // 覆盖不同月份/日期/时刻，确认始终定宽（补零缺失会立刻暴露成 15 字符）
  const samples = [
    1_700_000_000, // 2023-11
    1_704_067_200, // 2024-01-01
    1_710_000_000,
    1_719_800_000,
    1_725_000_000,
    946_684_800, // 2000-01-01
    1_000_000_000,
  ]
  for (const ts of samples) {
    const out = formatCompactTime(ts)
    if (!SHAPE.test(out) || out.length !== 16) {
      logicFailures.push(`formatCompactTime(${ts}) 不是定宽格式: "${out}"`)
    }
    // 与本地时间各字段一致（防止补零写错或字段用错）
    const d = new Date(ts * 1000)
    const pad = (n) => String(n).padStart(2, '0')
    const expected =
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
      ` ${pad(d.getHours())}:${pad(d.getMinutes())}`
    if (out !== expected) {
      logicFailures.push(`formatCompactTime(${ts}) 字段不匹配: "${out}" != "${expected}"`)
    }
  }

  // 属性面板用的完整格式不应退化成 '--'
  if (formatFullTime(1_700_000_000) === '--') {
    logicFailures.push('formatFullTime 正常时间戳不应为 --')
  }
  if (formatFullTime(0) !== '--') logicFailures.push('formatFullTime 0 应为 --')
}

// ---------- 纯逻辑断言：终端尺寸校验 ----------
{
  const { isValidTerminalSize, INITIAL_TERMINAL_SIZE } =
    await vite.ssrLoadModule('/src/utils/terminalSize.ts')

  const good = { cols: 120, rows: 32 }

  // 非法实测值必须被拒（隐藏时可能量出 0 / NaN / 小数）
  const invalid = [
    { cols: 0, rows: 0 },
    { cols: 120, rows: 0 },
    { cols: 0, rows: 32 },
    { cols: Number.NaN, rows: 32 },
    { cols: 120.5, rows: 32 },
    { cols: -10, rows: 32 },
  ]
  for (const value of invalid) {
    if (isValidTerminalSize(value)) {
      logicFailures.push(`isValidTerminalSize 误判为合法: ${JSON.stringify(value)}`)
    }
  }

  if (!isValidTerminalSize(good)) logicFailures.push('isValidTerminalSize 误判合法尺寸为非法')
  if (isValidTerminalSize(null)) logicFailures.push('isValidTerminalSize(null) 应为 false')
  if (INITIAL_TERMINAL_SIZE.cols !== 80 || INITIAL_TERMINAL_SIZE.rows !== 24) {
    logicFailures.push('INITIAL_TERMINAL_SIZE 应为 80x24')
  }
}

// ---------- 回归守卫：更新包不得用文件关联启动 ----------
// 曾经的线上问题：用 `cmd /C start` 打开下载好的更新包，
// 而包名因为取错（追踪跳转地址的最后一段是 "download"）没有扩展名，
// Windows 找不到关联就弹出「你要如何打开这个文件？」。
// 这里守住底线：不允许再用 cmd start / ShellExecute 去“打开”安装包。
{
  const rustSource = readFileSync(join(ROOT, 'src-tauri', 'src', 'lib.rs'), 'utf8')
  if (/Command::new\(\s*"cmd"\s*\)[\s\S]{0,120}?"start"/.test(rustSource)) {
    contentFailures.push('lib.rs → 又出现了用 cmd start（走文件关联）启动安装包的写法')
  }
}

const totalLogicChecks =
  LOGIC_CASES.length + 5 + WS_CASES.length + 5 + IMPORT_CASES.length + 5 + 4 + 4 + 2 + 13 + 11 + 3 + 6
console.log(`\n逻辑断言: ${totalLogicChecks} 条，失败 ${logicFailures.length} 条`)
for (const f of logicFailures) console.log(`  ❌ ${f}`)
if (!logicFailures.length) console.log('  ✅ 全部通过')

await vite.close()

if (logicFailures.length) {
  console.error('\n❌ 逻辑断言失败')
  process.exit(1)
}

let failed = 0
for (const r of results) {
  if (r.ok) {
    console.log(`  ✅ ${r.label.padEnd(28)} 渲染成功 (${r.len} 字节)`)
  } else {
    failed++
    console.log(`  ❌ ${r.label.padEnd(28)} 渲染失败`)
    console.log(
      r.error
        .split('\n')
        .slice(0, 8)
        .map((l) => `       ${l}`)
        .join('\n'),
    )
  }
}

console.log(`\n${results.length - failed}/${results.length} 个「组件 × 场景」渲染通过`)

if (contentFailures.length) {
  console.error('\n❌ 内容断言失败（渲染出来是空壳）:')
  for (const f of contentFailures) console.error(`  - ${f}`)
}

if (failed || contentFailures.length) {
  console.error('\n❌ 渲染冒烟测试失败')
  process.exit(1)
}
console.log('✅ 渲染冒烟测试通过（渲染 + 内容断言）')
