---
title: EchoFlow AgentMates 桌面端 Tauri 移除计划
nav_title: Tauri 移除
description: 退役历史桌面宿主，迁移 Electron 使用的图标、预览脚本和原生程序，验证六个安装目标与旧版升级。
order: 19
---

# EchoFlow AgentMates 桌面端 Tauri 移除计划

EchoFlow AgentMates 已在 v0.4.0 切换到 Electron。建议在 v0.8.1 发布工作结束后独立移除 Tauri 遗留工程。先退役历史宿主和依赖更新任务，再清理前端入口、迁移静态资源，最后切换原生程序路径。这样可以先结束 Tauri 依赖维护，单独验收和撤回安装包路径变更。[迁移记录](../../release-notes/v0.5.1.md) · [当前发布计划](v0.8.1-release-plan.md)

**状态**　提案，待确认退役范围。规划基线为 2026-12-29 的 `288a315ada18d216250b4e3f14cd31e6f895d4e8`。文件计数来自该提交，选检和目录包观察来自当时工作区。实施时重核基线、并行变更及上一稳定安装包。

## 需要决定的两件事

1. **是否结束主线内的 Tauri 源码回退。** 建议同意。现有文档仍把历史代码列为回退选项。退役后，维护者可从退役前的 Git 提交取回源码，候选故障按批撤回到已验证的 Electron 构建。旧壳的可构建性和新版数据兼容性均缺少验证。[桌面架构](../internals/desktop.md) · [现行回退说明](../internals/index.md)
2. **手动升级后，是否要求首次启动桌面前即可使用已安装的 CLI。** Unix 和 Windows 启动脚本都写入 sidecar 绝对路径，正常服务启动会异步刷新，迁移维护期间会跳过。建议以首次正常启动完成同步后自动恢复为验收点，在升级说明中写明手动升级后先启动桌面。若要求升级后立即可用，前三批可独立交付，第四批保留原包内路径，直到旧脚本在首次启动前也能运行。两个时点都要实测。[启动脚本](../../src/server/services/desktopCliLauncherService.ts) · [同步入口](../../src/server/serverRuntime.ts)

## 移除边界

[桌面构建清单](../../desktop/package.json)使用 Electron 和 electron-builder。[宿主选择](../../desktop/src/lib/desktopHost/index.ts)读取 `window.desktopHost`，缺省走浏览器。仓库的 Bun 依赖清单和锁文件未检出 `@tauri-apps`。Tauri 依赖集中在独立的旧 Cargo 工程。

`desktop/src-tauri/` 下有 76 个 Git 跟踪文件。目录外还有 85 个跟踪文本文件提到 `src-tauri`，其中含测试、文档和外部项目来源。按用途处理如下。

| 基线内容 | 推荐去向 | 交付条件 |
| --- | --- | --- |
| 15 个旧宿主文件 | 从主线退役，历史由 Git 保存 | 解除身份校验、旧配置测试、适配器对照和 Dependabot 对它们的依赖 |
| 60 个图标及源图 | `desktop/resources/app-icon*` 与 `desktop/resources/icons/**` | 首次迁移逐文件比对字节，保留托盘、平台尺寸、Android 和 iOS 衍生图及生成契约 |
| 1 个 `resources/preview-agent.js` | 从 `desktop/src/preview-agent/index.ts` 构建至 `desktop/resources/preview-agent.js` | 开发和打包入口均自动生成，ASAR 内可读取，临时输出和生成文件由忽略规则覆盖 |
| Git 忽略的 `binaries/` | 由各平台脚本生成到 `desktop/resources/binaries/` | 包内为 `app.asar.unpacked/resources/binaries/`，沿用现有层级与可执行权限，隔离旧缓存 |

沿用[产品身份](../../brand/product.json)、现有更新通道、数据根目录、`app-mode.json` 迁移、`desktop-server-state.json` 和固定端口规则。保留 [CC Switch 导入](../../src/server/services/ccSwitchImport.ts)对外部 `app_paths.json` 的读取、上游代码出处、历史记录和拒绝旧 Tauri 来源的鉴权测试。Windows、Linux 继续使用独立的 [agent-desktop Rust 工程](../../native/agent-desktop/Cargo.toml)，macOS 继续使用 Swift helper。

## 已核实的基线和反例

- **包布局。** 本地标签 v0.7.7 和 v0.8.0 的 Electron 清单都从旧目录打包。本地已有的 Linux x64 v0.8.1 目录包中，图标和预览脚本在 `app.asar` 内，sidecar、`rg`、`cloudflared`、原生 CLI 和剪贴板进程在 `app.asar.unpacked` 下。
- **预览脚本。** Bun 1.4.3 从源码生成的脚本、跟踪文件与该包内文件的 SHA-256 均为 `2adbf476235d12d42a263b1a0960eeb76c5b9e89358cb2cab24ac0b9a14d8251`。`electron:dev` 当前只调用 `build:electron` 后启动，取消跟踪脚本时须补生成步骤。
- **身份校验。** 在临时目录给 `scripts/generate-product-identity.ts` 的 `check()` 提供现有输入，检查通过。去掉旧工程后恰好报两处缺失，分别是 `tauri.conf.json` 和 `Cargo.toml`。
- **CLI。** Linux 隔离测试调用现有 `ensureDesktopCliLauncherInstalled()`，以模拟 sidecar 验证生成的真实启动脚本。原布局、移动文件后、同步后、再次同步后的退出码依次为 `0 → 127 → 0 → 0`。参数分隔、自选配置目录和单份 PATH 配置通过检查。真实安装包升级及其他系统仍待验证。

## 实施顺序

每批先复放旧行为，再验证新入口和失败分支。按实际差异运行 `bun run check:impact --json` 选检。使用临时用户目录、假凭据、隔离工程和本机回环服务。依赖准备与离线验收分开，WSL 按[贡献指南](../internals/contributing.md)运行定向回归和规定专项，全量交给 CI。

### 第一批　退役旧宿主和 Cargo 依赖

- [ ] 记录退役前完整 SHA 与旧包清单。将 `desktop/src-tauri/src/lib.rs` 的命令表和 `webview_panel.rs` 的预览接口逐项对照 Electron preload 的实际调用。`webview_panel.rs` 用 `include_str!` 嵌入预览脚本，因此静态资源迁移排在本批之后。现用能力出现缺口时先补对应行为和回归。
- [ ] 在 `desktop/index-html.test.ts` 验证现行 CSP 允许两个回环地址加载图标。用 `desktop/electron/services/{dialogs,updater}.test.ts` 和 `desktop/src/lib/desktopHost/electronHost.test.ts` 验证打开、保存、取消与代理切换。实际窗口验证确认框、通知点击、终端和预览。重放缺少图标来源、错误代理和取消选择的反例后，退役 `tauri-config.test.ts` 与目录外的 `desktop/src/__tests__/tauriCapabilities.test.ts`。
- [ ] `desktop/electron/services/sidecarManager.test.ts` 解除对 Rust 源码的读取。保留 `ADAPTER_FLAGS` 与 `desktop/sidecars/agentmates-sidecar.ts` 的对照，使用 `serverRuntime.test.ts` 逐平台断言每次只启动一个目标适配器。漏一个标志时回归须失败。
- [ ] 同步修改 `scripts/generate-product-identity.ts` 及其测试、`scripts/pr/brand-policy-audit.ts`。删除旧 JSON、Cargo 字段检查和 Rust 文件例外。用缺失清单、错误桌面 appId、错误协议与移动包名复验身份检查。
- [ ] 按跟踪清单退役 `Cargo.toml`、`Cargo.lock`、`build.rs`、`Info.plist`、`src/` 下四个文件、`capabilities/default.json`、四份 `tauri*.json`、旧配置测试及 `windows-installer-hooks.nsh`。现行安装入口为 [installer.nsh](../../desktop/build/installer.nsh)。移除 `.github/dependabot.yml` 中针对 `/desktop/src-tauri` 的唯一任务，届时若仍只有此项则移除该文件。原生 Rust 工作区和 CI 工具链按原契约执行。
- [ ] 同步 `docs/internals/` 与 `docs/en/internals/` 下 `index.md`、`desktop.md`、`structure.md` 的宿主和回退说明。运行 `bun run brand:check`、身份与适配器定向测试。旧目录只含剩余 61 个跟踪资源时，开发、构建及策略检查均应通过。

**撤回**　按同一批恢复旧宿主、校验与依赖配置。用已验证 Electron 构建复测，旧壳源码仅用于历史追溯。

### 第二批　收拢前端入口和构建参数

- [ ] `desktop/index.html` 的手机跳转只采用工作区模式、现行宿主和已验证的同源 H5 连接。回归覆盖窄屏 Electron、回访手机、首次扫码、带查询参数的链接和仅注入旧全局变量的页面。`TerminalSettings.tsx` 用终端能力命名，调用仍由 `terminalApi.isAvailable()` 决定。
- [ ] 将 `EmptySession`、`WindowControls`、`updateStore` 等测试中的旧插件 mock 和全局标志换成现有 Electron、浏览器宿主 fixture。断言文件选择、拖放、窗口按钮、更新取消和事件解绑。保留 `h5-access-auth.test.ts`、`h5-access-policy.test.ts` 和 `cors.test.ts` 中旧来源被拒的反例。
- [ ] 核对外部构建调用后，迁移 `TAURI_DEV_HOST` 至已有浏览器开发入口或 Vite 显式 host，复验 1420 端口和自定义 HMR。保留 Safari 15、主题及触屏 H5 兼容。[桌面设计约定](../../DESIGN.md)
- [ ] `build-sidecars.ts`、`prepare-cloudflared.ts` 和 `package-electron-directory.ts` 统一目标解析，依次取非空 `SIDECAR_TARGET_TRIPLE`、`CARGO_BUILD_TARGET`、本机架构。`TAURI_ENV_TARGET_TRIPLE` 退出目标选择，若只传旧变量则在构建前报错并提示改用 `SIDECAR_TARGET_TRIPLE`。补测空串、相互冲突、仅旧变量和跨架构输入，验证目录包在清理输出前拒绝跨目标。
- [ ] 运行 `desktop/src/lib/desktopHost/contract.test.ts`、`desktop/src/lib/desktopRuntime.test.ts`、受影响的组件测试及 `desktop/scripts/package-electron-directory.test.ts`。在隔离 Electron 和 H5 入口分别复验主窗口、终端、文件选择、手机跳转和连接鉴权。

**撤回**　按第二批恢复开发参数和宿主检测。继续使用上一批通过验证的打包布局。

### 第三批　先补选检，再迁移图标和预览

- [ ] 把下面的反例加入 `scripts/pr/change-policy.test.ts`。本次用单文件输入实测旧图标命中 `desktopNative`，拟议新图标和预览源码均漏选。先观察新路径断言失败，再在 [change-policy.ts](../../scripts/pr/change-policy.ts) 加入资源目录和预览源码入口，保留旧目录路由直到第四批。同步 `impact-report.ts` 和 `pr-triage.yml` 的提示。

  ```ts
  test.each([
    'desktop/resources/icons/icon.ico',
    'desktop/src/preview-agent/index.ts',
  ])('routes desktop package input %s to native checks', file => {
    expect(evaluateChangePolicy([file]).checks.desktopNative).toBe(true)
  })
  ```

- [ ] 一次迁移 60 个图标文件，同步 `scripts/{generate-brand-assets,check-brand-assets}.ts`、`desktop/icon-assets.test.ts`、`desktop/package.json`、`appIdentity.ts`、`tray.ts`、`native/cu-helper/build.sh`、Windows 图标断言和 package-smoke。核对 Windows 的外置 `resources/app-icon.ico`、macOS ICNS、Linux 32 至 512 像素图标和托盘双倍图。
- [ ] 修改 `desktop/scripts/build-preview-agent.ts` 与 `desktop/electron/main.ts` 的 `previewAgentPath()`。保留构建入口的预览生成步骤，在 `electron:dev` 启动前也运行 `build:preview-agent`。沿用临时文件比对和原子替换，失败清除本次临时文件。`build.files` 精确收录脚本和图标。同步忽略规则、Vite 监听、ESLint、品牌检查和行数统计。
- [ ] 在隔离检出准备好 sidecar，分别从缺少预览脚本的状态验证 `electron:dev` 与目录包。打开本机页面，选取元素、确认编辑、关闭再打开，确认选取结果只回传一次。运行 `bun run brand:check`、`bun run check:policy`、`actionlint`（已安装时）及 `bun run check:native`，核实新路径单改也会触发原生检查。

**撤回**　整体还原资源位置、生成入口、打包清单和读取端。此时 sidecar 的磁盘路径仍沿用基线。

### 第四批　原生程序路径一次切换

先在隔离检出构造“只有新路径”“只有旧缓存”“目标架构错误”三种输入。第一种须启动，后两种须阻止产出错误候选。以下生产端、消费端、校验和测试放在同一个可回退变更中。

| 环节 | 同步修改 | 必须观察到的结果 |
| --- | --- | --- |
| 生成和打包 | `desktop/scripts/` 中的 `build-sidecars.ts`、`prepare-ripgrep.ts`、`prepare-cloudflared.ts`、`native-agent-desktop.ts`、三平台构建脚本、`directory-harness.mjs`，以及 `desktop/package.json` 的 `files`、`asarUnpack`、`win.extraResources` | 从干净输入构建，按架构带齐程序、清单、许可证。目录包的 `harness/` 与 sidecar 相邻。正式安装包另验实际能力 |
| Electron 和 Server | `sidecarManager.ts`、`cloudflareTunnel.ts`、`src/utils/computerUse/{agentDesktopBinary,cuHelperBridge}.ts`、`scripts/quality-gate/mock-llm/computerUseAgentDesktop.ts` | `--app-root` 仍指向 `app.asar`，程序走新解包目录。验证 `/health`、IM 重连、`rg` 搜索、`sharp` 解图、隧道程序定位、CLI 参数和退出清理 |
| CLI 升级 | `src/server/__tests__/desktop-cli-launcher.test.ts` 和现有启动同步入口 | 固定旧版生成的 Unix 与 Windows 启动脚本，模拟原地替换和迁移维护。分别记录首次启动前、正常启动同步后、重启后的命令结果、参数、配置根和退出码。模拟脚本被占用，核实同步失败可见、释放后重试恢复、PATH 无重复项 |
| Windows | `desktop/build/installer.nsh`、`windows-installer-artifacts.ps1`、`release-desktop.yml` 和 `scripts/pr/windows-installer-*.test.ts` | `resources/installer-recovery/` 仅有一份相符架构的恢复程序，解包目录零副本，NSIS 输入与包内 SHA-256 一致。验证旧进程占用、双安装目录、普通用户、中断恢复及其他安装实例不受影响 |
| macOS | [Swift 进程校验](../../native/cu-helper/Sources/cu-helper/ClientAttestation.swift)、对应 Swift 测试、`cuHelperInstall.test.ts`、`computer-use-signed-chain.ts` 和发布检查 | 精确校验新路径、架构、签名身份及父进程链。旧路径、错误签名和错误父进程被拒。验证已安装独立 helper 更新和授权延续。未签名包按原限制验收 |
| Linux | `build-linux.sh`、`build-linux.test.ts`、`scripts/quality-gate/package-smoke/index.ts` 及测试 | `agent-desktop-linux-clipboard-owner` 与 CLI 同目录且可执行。验证 AppImage 更新重启、旧挂载退出，以及 deb、rpm 手动升级 |

- [ ] 同步 `pr-quality.yml` 的 cloudflared 缓存路径和键、`release-desktop.yml` 的签名及恢复输入、`scripts/pr/release-workflow.test.ts`、跨平台 smoke 与安装脚本 fixture。`.gitignore` 和 `.easignore` 覆盖新产物，继续隔离旧检出可能遗留的本地缓存。从干净输入重建，核对 `desktop/scripts/image-processor-packaging.test.ts` 仍能在中文和含空格的安装路径加载包内 `sharp`。
- [ ] 清理旧检查路径、模块图豁免、失效注释和测试替身。同步中英文 `internals/{desktop,structure,computer-use,index}.md`、[维护者实机清单](computer-use-native-manual-qa.md)与 `native/agent-desktop/PATCHES.md` 的本仓装配路径，保留来源和许可。[原生模块适用范围](agent-desktop-development.zh.md)
- [ ] 执行 `bun run check:policy`、`actionlint`（已安装时）、`bun run check:native` 和 `bun run check:persistence-upgrade`。macOS 另查 `bun run check:swift` 实际执行结果和 `bun run check:computer-use-signed-chain` 的隔离签名证据。对正式签名包补真实使用验收。

**撤回**　发现启动、签名链、安装恢复或历史读取故障，停止放行，整体撤回第四批并重新打包。复测旧路径 CLI 和 helper。前面已退役的 Tauri 工程无需参与回退。已公开版本按发布流程另出修复版，保护用户原件及当前数据版本。

## 完成条件

- [ ] 干净检出中 `git ls-files -- desktop/src-tauri` 为空。新包的 ASAR 文件表、解包目录和启动日志中均无旧资源路径。逐条复核 `git grep -nI -E 'src-tauri|@tauri-apps|__TAURI|TAURI_(DEV_HOST|ENV_TARGET_TRIPLE)|cargo tauri'` 的命中，列明历史、外部兼容、旧输入报错、忽略规则和反例测试。
- [ ] 同一候选在 Windows、macOS、Linux 的 x64 和 arm64 共六个目标完成新装、上一稳定版直升、重启两次与中断重试。Windows 另验 v0.7.7 历史样本。核对设置、自定义目录、旧会话 ID、消息及附件，用离线模型续聊，核对只有一次执行。未来版本数据零写回。旧 Tauri 数据用来源可追溯的 fixture 独立验证。
- [ ] 汇总每个目标的候选 SHA、包摘要、签名模式、升级来源、实际执行结果、失败及跳过项。目录包、正式安装包和线上升级分别留证。检查中英文文档链接及内部文档排除结果。发布和线上验证按[发布验收](../internals/contributing.md)另行授权。
