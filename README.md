# LightXTerm

轻量级跨平台 SSH 终端客户端，基于 Tauri 2.0 + xterm.js 构建。

## 下载安装

在 [GitHub Releases](https://github.com/mycve/lightxterm/releases/latest) 下载最新正式版。

| 平台 | 架构 | 安装包 |
| --- | --- | --- |
| Windows | x64 | `*-setup.exe` |
| macOS | Apple Silicon、Intel | `*_universal.dmg` |
| Linux | amd64（Debian／Ubuntu） | `*_amd64.deb` |

版本变更见 [发布说明](RELEASE.md)。客户端启动时自动检查更新，也可点击顶栏版本号手动检查。

## 功能特性

- **SSH 连接管理** - 保存服务器，按组浏览和搜索，可选用已保存的主机作为单级跳板机
- **多会话支持** - 同时连接多台服务器，标签切换
- **SFTP 文件管理** - 浏览、上传、下载、删除、重命名（支持 `F2`），可将本地文件和目录拖入当前远程目录
- **SFTP 跟随终端目录** - 远端 shell 上报 OSC 7 时，文件面板自动跟随 `cd`
- **连接与转发恢复** - 每台主机可开启断线自动重连，保留终端历史并恢复本地转发规则
- **终端仿真** - 基于 xterm.js，支持 `Ctrl+F` / `⌘F` 搜索当前终端历史
- **多编码支持** - UTF-8、GBK、Big5、Shift-JIS
- **SFTP 常用操作** - 按主机保存目录书签，在文件属性中设置八进制权限
- **本地／远程双栏** - 在 SFTP 面板展开双栏，文件和目录可双向拖拽。同步预览按路径、大小和修改时间比较两侧目录
- **文件传输队列** - 最多三个互不冲突的任务并行执行。上传和下载可暂停、继续、取消和重试，同名文件默认跳过，也可保留为带编号的副本
- **三区工作台** - 左侧常驻主机栏 + 中间终端 + 右侧可拖拽上下文面板
- **命令面板** - `⌘K`（macOS）/ `Ctrl+Shift+P`（Windows/Linux）唤起全部命令
- **信息密度** - 舒适 / 紧凑 / 极密三档
- **工作区恢复** - 记住上次打开的会话，一键恢复（不会自动重连）
- **导入 `~/.ssh/config`** - 一键导入已有主机（不展开 `Include`）

## SSH 标签的 MCP

连接 SSH 后，在当前标签的右侧 MCP 面板点击「开启 SSH MCP」和「复制 MCP 地址」。也可以通过标签右键菜单操作。在本机 AI 客户端中把该地址添加为 Streamable HTTP MCP 服务。地址包含访问凭据，请只交给你信任的本机客户端。面板按标签保留最近 100 条工具调用状态，包括传输字节数、退出码或错误。

所有标签共用本机固定端口 `47643`，每个标签的地址格式为 `http://127.0.0.1:47643/mcp/<8 位随机后缀>`。端口被占用时，面板会显示启动失败原因。

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `ssh_exec` | `command` | 合并后的标准输出和标准错误、退出码、输出是否截断 |
| `sftp_upload` | `local_path`、`remote_path` | 本地路径、远端路径和上传字节数 |
| `sftp_download` | `local_path`、`remote_path` | 本地路径、远端路径和下载字节数 |

命令和 SFTP 传输都复用标签已经认证的 SSH 连接。命令通过非交互通道执行，从远端账户的默认目录开始。文件通过独立的 SFTP 通道流式传输，`local_path` 使用 LightXTerm 所在机器上的绝对路径。目标目录须已存在，同名文件会保留。工具在传输完成后返回，传输耗时较长时可调高 AI 客户端的工具调用超时。

MCP 开启期间，SSH 网络断开会触发自动重连。同一标签的 MCP 地址会跨 SSH 重连保留。断线期间调用工具会收到暂不可用提示，重连后可在原地址发起新调用。中断的操作需要先确认远端结果，再决定是否重新调用。关闭 MCP、关闭标签或退出客户端会撤销地址，下次开启时生成新地址。

## 技术栈

- **前端**: Vue 3 + TypeScript + xterm.js
- **桌面端**: Rust + Tauri 2 + libssh2
- **跨平台**: Windows / macOS / Linux

## 开发环境

### 前置要求

1. **Node.js** 22（与发布工作流一致）
2. **Rust** 当前稳定版
3. **系统依赖**:

**macOS**:
```bash
xcode-select --install
```

**Ubuntu/Debian**:
```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

**Fedora**:
```bash
sudo dnf install webkit2gtk4.1-devel openssl-devel curl wget file libappindicator-gtk3-devel librsvg2-devel
sudo dnf group install "C Development Tools and Libraries"
```

**Windows**:
- 安装 [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)
- 安装 [WebView2](https://developer.microsoft.com/en-us/microsoft-edge/webview2/)
- 将原生 Windows Perl（例如 [Strawberry Perl](https://strawberryperl.com/)）加入 PATH。内置 OpenSSL 首次源码构建时会调用 Perl，可用 `perl -e 'print $^O'` 确认输出为 `MSWin32`。
- 也可以复用本机为 MSVC 编好的静态 OpenSSL。将下列配置写到项目根目录的 `.cargo/config.toml`，并将目录替换成包含 `include` 和 `lib` 的实际安装路径。该配置只作用于 Windows x64 MSVC 目标。

  ```toml
  [env]
  X86_64_PC_WINDOWS_MSVC_OPENSSL_NO_VENDOR = "1"
  X86_64_PC_WINDOWS_MSVC_OPENSSL_STATIC = "1"
  X86_64_PC_WINDOWS_MSVC_OPENSSL_DIR = "C:/path/to/openssl"
  ```

有 `uv` 时可运行 `uv run scripts/check-ssh-auth.py`，用回环 SSH 服务验证私钥、口令和用户证书登录。

Windows 上启动 `npm run dev` 并构建调试版 `cargo build --manifest-path src-tauri/Cargo.toml --bin lightxterm` 后，可运行 `uv run scripts/check-ssh-recovery.py`。测试会打开独立 WebView 配置，切断和恢复回环 TCP 链路，验证 SSH、转发、双栏拖拽、同步预览，以及实际上传和下载的暂停与继续。

### 安装依赖

```bash
npm ci
```

### 开发运行

```bash
npm run tauri dev
```

### 构建发布

| 平台 | 命令 | 产物 |
| --- | --- | --- |
| Windows | `npm run tauri:build:win` | NSIS 安装程序 |
| macOS | `npm run tauri:build:mac` | DMG |
| Linux | `npm run tauri:build:linux` | DEB |

发布时只编辑 [RELEASE.md](RELEASE.md) 的版本标题和正文。运行 `npm run release:sync` 同步客户端版本，提交后推送同版本的 `vX.Y.Z` 标签。GitHub Actions 会检查版本一致性，构建 Windows x64、macOS Universal 和 Linux x64，并把正文和安装包写入 Release 草稿。发布草稿前检查各平台产物，并根据发布场景完成平台签名。

### 自动更新

客户端从 GitHub Releases 查询最新正式版本。三个平台构建成功后，发布工作流会从安装包生成 `lightxterm-update.json` 并上传到草稿。客户端优先读取这份清单，避免消耗 GitHub 的匿名 API 额度。发现新版本并经用户确认后，客户端按系统和架构下载安装包，校验 SHA-256，再交给系统打开。此流程无需自建更新服务。

## 产物位置

本地构建完成后，可在 `src-tauri/target/release/bundle/` 下找到安装包。显式使用 `--target` 时，目录为 `src-tauri/target/<target>/release/bundle/`。

- **macOS**: `dmg/`
- **Windows**: `nsis/`
- **Linux**: `deb/`

## 项目结构

```
lightxterm/
├── RELEASE.md                  # 版本号与发布说明
├── src/                        # 前端 (Vue 3 + TypeScript)
│   ├── App.vue                 # 三区工作台布局
│   ├── main.ts                 # 应用入口
│   ├── api/tauri.ts            # Rust 命令的前端封装
│   ├── components/             # UI 组件
│   │   ├── HostRail.vue        # 左侧常驻主机栏
│   │   ├── ContextDock.vue     # 右侧面板 (SFTP / 转发 / MCP)
│   │   ├── CommandPalette.vue  # 命令面板
│   │   ├── TerminalPanel.vue   # 终端与会话标签
│   │   ├── SftpPanel.vue       # SFTP 文件管理
│   │   ├── SettingsModal.vue   # 设置 (主题 / 密度 / 语言 / 编码)
│   │   └── ImportSshConfigModal.vue  # ~/.ssh/config 导入
│   ├── composables/            # useTerminal / useSftp
│   ├── stores/app.ts           # Pinia 状态与持久化
│   ├── utils/                  # 平台快捷键 / OSC 7 解析 / 工作区 / 导入
│   ├── i18n/                   # 中英文文案
│   └── styles/main.css         # 主题与密度变量
├── src-tauri/                  # Rust 后端
│   ├── src/lib.rs              # SSH / SFTP / 转发 / ssh_config 解析
│   ├── src/github_update.rs    # GitHub Releases 查询与安装包选择
│   ├── src/ssh_mcp.rs          # SSH 标签的 MCP 服务
│   ├── src/task_manager.rs     # 传输任务与进度事件
│   └── build.rs                # Tauri 构建入口
└── scripts/                    # 校验脚本 (见下)
```

## 开发校验

```bash
npm run verify
```

依次执行：

| 命令 | 作用 |
| --- | --- |
| `npm run build` | `vue-tsc --noEmit` 类型检查 + `vite build` 产物构建 |
| `npm run check:i18n` | 校验中英文 key 结构一致、代码引用的 key 均已定义 |
| `npm run check:render` | 渲染冒烟：编译并渲染全部组件，含内容断言与纯逻辑断言 |
| `npm run check:rust` | `cargo test` 运行 Rust 侧单元测试（ssh_config 解析等） |

> `check:render` 用 SSR 渲染，**不覆盖** Tauri IPC 与真实视觉效果；改动布局后仍需实机确认。

## 许可证

MIT License
