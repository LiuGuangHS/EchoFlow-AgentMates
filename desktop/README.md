# EchoFlow AgentMates 桌面端

基于 Electron、React 和 TypeScript 的桌面 Coding Agent 工作台。桌面端负责项目与会话界面、设置与本地持久化、WebSocket 聊天、权限交互，以及 Electron host、sidecar、终端、通知和桌面打包；模型执行与外部执行引擎通过既有 execution binding 连接，不在本目录创建第二套运行时循环。

## 边界与入口

- **renderer**：`src/`，包含 React 页面、组件、stores、i18n、主题和桌面端 API 客户端。
- **Electron host**：`electron/`，包含主进程、preload、窗口生命周期、用户数据根目录、登录、IPC、sidecar 和原生集成。
- **构建与质量脚本**：`scripts/`，包含 Electron、sidecar、node-pty、ripgrep、cloudflared、预览 agent 和打包目录检查。
- **H5 移动端导出**：`build:h5-mobile` 调用 `mobile/scripts/export-h5.ts`，产物由桌面服务端托管；它不是第二个移动原生应用。

桌面开发遵循[根规则](../AGENTS.md#桌面)；可复用组件与视觉契约见[设计规范](../DESIGN.md)。跨产品执行、持久化和信任边界见[执行、数据与信任边界](../docs/internals/execution-boundaries.md)。

配置导入的使用说明见[配置分享](../docs/desktop/config-sharing.md)，对接字段和校验规则见[深链接协议](../docs/desktop/deep-link-protocol.md)。

## 开发

分别安装根工程、`adapters/` 和 `desktop/` 的锁定依赖。renderer 与 Electron 的类型检查都会沿存储迁移代码加载 WhatsApp adapter。桌面类型检查使用根工程的 TypeScript 7.1.2。ESLint 解析器和调用旧版编译器 API 的测试使用桌面本地的 TypeScript 6.0.3。

```bash
bun install --frozen-lockfile
cd adapters
bun install --frozen-lockfile
cd ../desktop
bun install --frozen-lockfile
bun run dev
```

首次使用真实 Electron 窗口、切换架构或从旧检出升级时，先准备本机 Electron 发行包和原生依赖。Windows 和 Linux 还需在仓库根目录执行 `cargo +stable fetch --locked --manifest-path native/agent-desktop/Cargo.toml`，供后续离线编译使用。在 `desktop/` 准备两个工具，已有匹配缓存时可复用。

```bash
bun run prepare:cloudflared
bun run prepare:ripgrep
```

使用仓库隔离预览环境，在 `desktop/` 编译 sidecar 后启动窗口。旧检出的 `src-tauri/binaries/` 缓存需重建到 `resources/binaries/`。本机离线开发也可用 `PATH` 中可运行的 `rg`，发布构建使用固定版本。

```bash
bun run build:sidecars
bun run electron:dev
```

需要在浏览器中预览完整应用时使用：

```bash
bun run dev:browser
```

该命令会先启动 `127.0.0.1:3456` 本地服务并等待 `/health` 成功，再启动 `127.0.0.1:1420` 的 renderer。退出时会同时关闭两个进程。浏览器可通过 `ECHOFLOW_BROWSER_RENDERER_HOST` 指定 renderer 主机，HMR 端口为 `1421`。Electron 开发入口只使用回环地址。

真实 Electron 预览必须使用临时 HOME、配置目录和 provider fixture；不能读取或写入开发者真实用户状态，也不能通过关闭 Chromium sandbox 绕过问题。

## 构建与打包

构建会导出手机 H5，需预先准备 `mobile/` 的锁定依赖。安装移动依赖须先获授权。目录包还需 Node ≥ 24.9.0 和独立的 harness 依赖。联网准备阶段在仓库根目录运行 `npm --prefix harness ci` 和 `node desktop/node_modules/electron/install.js`，再使用下方离线目录打包入口。[依赖准备](../docs/internals/contributing.md)

`electron:dev` 和 `build` 均从 `src/preview-agent/index.ts` 生成 `resources/preview-agent.js`。原生程序的构建输入在 `resources/binaries/`，打包后使用 `app.asar.unpacked/src-tauri/binaries/`，兼容已有 CLI 脚本和 macOS helper 的进程校验。

构建目标按 `SIDECAR_TARGET_TRIPLE`、`CARGO_BUILD_TARGET`、本机架构的顺序选择。旧构建脚本请将 `TAURI_ENV_TARGET_TRIPLE` 改为 `SIDECAR_TARGET_TRIPLE`。本地 `electron:package` 和 `electron:package:dir` 仅支持本机目标。目录包使用已有缓存，完整打包先准备固定版本的 ripgrep 和 cloudflared。跨架构使用对应平台的构建脚本。

```bash
# renderer、TypeScript 和 H5
bun run build

# Electron host / preload
bun run build:electron

# 本地目录打包，不发布
bun run electron:package:dir

# 完整 Electron 构建与本地打包
bun run electron:package
```

构建与打包产物位于 `build-artifacts/` 或被 Git 忽略的构建目录。正式签名、安装、升级、公证和发布属于独立发布流程，不由本地 `build` 或目录打包单独证明。

## 验证

在 `desktop/` 分别检查 renderer 和 Electron。

```bash
bun run typecheck
bun run typecheck:electron
```

`lint` 包含 renderer 类型检查。CI 在首个桌面分片运行 `lint:source`，最后一个分片由 `build` 的 `tsc -b` 检查 renderer。Electron 继承桌面配置并使用自己的入口和 Node 类型，由原生检查调用 `typecheck:electron`。

从仓库根目录按影响面运行：

```bash
bun run check:impact
bun run check:desktop
bun run check:native
bun run check:persistence-upgrade
```

- UI、store 或 API 行为改动需要同区域 Vitest / Testing Library 回归测试。
- Electron host、sidecar、打包或 host 导入的 renderer 模块改动需要 `check:native`；`check:desktop` 单独不能证明 Electron host 编译正确。
- localStorage 或原生设置形状变化需要迁移和旧 fixture。
- 单元测试不能证明跨进程或用户可见流程时，再运行无 provider 的桌面 UI smoke 或隔离 Electron 预览，并记录实际截图/日志路径。

不要把本地 renderer 构建、mock smoke 或 Linux 目录打包结果表述成所有平台安装、签名、公证或生产发布验收。
