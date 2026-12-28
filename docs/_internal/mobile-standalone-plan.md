---
title: 手机版独立运行制作方案
nav_title: 手机独立运行
description: Android 本机执行、连接电脑双模式的开发顺序、资源交付及真机验收。
order: 0
---

# 手机版独立运行制作方案

首版目标是让用户在电脑关机时，用 Android 手机新建项目、选择在线模型、审批一次文件修改，重启后继续同一个会话。用户也可以随时选择已配对电脑，处理那台电脑上的任务。

**当前状态**　Android ARM64 独立开发包由 [Build Mobile (Dev)](../../.github/workflows/build-mobile-dev.yml) 构建并核对包内的桌面工作区与 ARM64 核心。Expo 选定设备并持有连接，包内的 [AppShell](../../desktop/src/components/layout/AppShell.tsx) 复用桌面侧栏、标签栏与内容路由。本机任务由随包的 Server 和 CLI 执行，配对任务由所选电脑执行。开发包以对应提交的 GitHub Actions 成功记录和附件为准，Android 真机待验收。下文勾选项记录已接入的代码或注明平台的历史证据。

开发前先读[移动端维护资料](mobile-maintenance.md)、[执行与数据边界](../internals/execution-boundaries.md)和[仓库规范](../../AGENTS.md)。

## 当前操作路径

包含桌面工作区的构建从[新会话](../../desktop/src/pages/EmptySession.tsx)进入。本机和已配对电脑共用桌面[设置](../../desktop/src/pages/Settings.tsx)的分组、搜索、[通用](../../desktop/src/pages/settings/GeneralSettings.tsx)和[模型配置](../../desktop/src/pages/settings/ProviderSettings.tsx)。窄屏将同一导航栏排成横向。原生扫码、通知、文件选择、返回键及换址由同一 Expo 应用承接。

从四格按钮进入手机任务面板，分别点设置、模型和思考强度，验证[导航](../../mobile/src/ui/navigation.ts)复用当前设备已就绪的工作区。缺模型时配置后重新打开面板，确认草稿、引用和项目都在，手动发送前没有创建会话。切换设备和重建工作区后，验证旧连接收不到设置事件。其他设备、旧包及恢复流程使用原生入口。

### 手机任务面板与旧版入口

:::steps
1. 全新安装默认启动「此手机」。已有选择时恢复原设备，电脑离线也保留选择。本机启动成功且没有任务时，首页直接显示[新任务输入框](../../mobile/src/ui/newtask/NewTask.tsx)。已有任务时，首页显示「最近」和「项目」，点底部「想在本机做什么」或项目行右侧的新任务按钮即可新建任务。
2. 在首页点右上角「设置 → 模型配置」。工作区内点「添加模型」，保存后设为默认。旧版首次添加服务商时选择 OpenAI Chat、Responses 或 Anthropic，填写服务地址、模型 ID 和 API 密钥，点「保存并使用」。
3. 在「本机项目」中直接填写名称，留空使用默认项目，同名复用。输入「把下面的会议纪要整理成待办清单，保存为 tasks.md」和一段测试文本。发送时若缺少凭据，App 打开同一模型配置页，保存后返回核对草稿并手动发送。
4. 在会话中核对审批前后的实际文件。点右上角「…」打开「会话操作」，选「文件」进入「所有文件」，选「更改」查看最近一轮检查点的「已修改」文件。冷启动后从「最近」或「项目」继续原会话，也可用顶栏搜索任务或项目。
5. 点首页顶栏的设备名打开「切换设备」，选择已配对电脑，或点「添加电脑」扫码。验证成功并完成所需授权后直接进入该电脑的原生工作区。点顶栏「返回本机」或在设备列表中选「此手机」即可切回。
:::

[手机设置](../../mobile/src/app/settings.tsx)提供提醒、系统权限、设备管理和更新。首次启动本机失败时，[欢迎页](../../mobile/src/ui/home/Welcome.tsx)可点「在本机使用」重试，也可「扫码连接」或「手动输入地址」。已进入本机首页后若服务断开，可点「重新连接本机」。

操作说明见[中文指南](../mobile/index.md)和[英文指南](../en/mobile/index.md)。项目、会话和模型配置归所选设备，在线模型会收到对话及相关文件内容。切换设备或进程被回收后，先核对原设备的任务和文件，再决定是否重试。

## 排期与决策点

下表保留原型阶段按一名熟悉仓库的开发者、已有 ARM64 真机和构建环境所作的初始估算。实际剩余工作以各节待验收项为准，设备准备、签名授权、外部构建排队及平台方案改选单独计算。

| 阶段 | 交付物 | 预计人日 | 通过条件 |
| --- | --- | ---: | --- |
| A 内置核心实验 | 能在手机自启动的 ARM64 实验包及测量表 | 3–5 | 应用进程能启动 Server，Server 能启动 CLI，手机独立完成一次审批写入 |
| B 设备与会话 | 本机与已配对电脑切换、恢复和停止 | 3–5 | 双设备同名会话、断线及进程回收后，审批与写入归属正确 |
| C 原生工作区 | 本机模型配置、项目、会话、文件预览与分享 | 4–6 | 从新任务输入框发起任务并审批写入，从「最近」或「项目」恢复会话。系统文件导入另验 |
| D 候选验收 | 可复现的 Android 构建、升级和回归记录 | 3–5 | 无开发服务器依赖，真机证据齐全，远程模式回归通过 |
| E 可选数据包 | 下载源选择、本地导入、续传、校验和清理 | 3–5 | 同一资料包可通过链接和本地文件安装，失败时旧版本可用 |

**首个决策点在 A 的真机验收。** 根据实测启动、审批写入和资源占用决定后续交付范围。E 可随首个实际资料包交付。端侧推理、Git 和通用命令环境分别验证后估时。

若内置核心能运行但安装增量过大，先测按处理器架构分发能节省多少空间。若仍需减小首次下载量，再评估从轻量版升级到同一应用的完整版。升级前核对包名、签名、版本及后续更新渠道，避免下一次常规更新移除现有本机能力。用户可下载或从本地选择经过验证的安装包，交由系统完成安装。是否维护两种包需结合实测数据单独决定。

### 原型记录与当前验收范围

- 研究基线为 `a46c5d4d3920` 加当时工作区改动，移动端 0.1.7、Expo 58.0.17、React Native 0.88.0、Bun 1.4.3。早期交叉编译使用官方 `bun-linux-aarch64-android.zip`，SHA-256 为 `e8848b6c67769ef1dcf932c1aabafbeaefdea0dd98f715e9455424998242deda`。含 Server 和 CLI 的 ARM64 原型为 115,152,072 字节，单文件 ZIP 为 44,140,849 字节。
- 早期 WSL 原型用模拟 Anthropic Messages 与 Chat Completions 验证待审批断线恢复，重启后恢复 10 条消息，恢复期间新增模型请求为零。后续 Linux x64 打包对照覆盖 Write 允许、拒绝、取消、冷启动恢复项目与文件、切换服务商后续聊。历史结果限于开发机、回环模型和对应版本。
- [原生首页测试](../../mobile/src/ui/home/Welcome.test.ts)和[设备选择测试](../../mobile/src/state/AppContext.test.ts)用模拟连接、存储和任务快照覆盖首次启动、配对后的设备选择、返回本机及启动失败。
- [打包插件测试](../../mobile/plugins/localRuntimeBuild.test.ts)在临时目录校验核心和旧资源清理，[工作流测试](../../scripts/pr/workflow-yaml.test.ts)用模拟 APK 验证残留资源会阻断上传。实际 APK 的签名与内容校验以对应提交的工作流记录为准。
- Android 冷启动、原生界面操作、扫码配对、16 KiB 页面兼容、系统回收和真实模型调用仍待真机验收。分别记录模拟模型、已授权在线模型和不同平台的结果。

## A　先做一台手机能跑通的实验包

### 在 GitHub Actions 构建和下载

:::steps
1. 经授权推送到 `feat/mobile-local-runtime` 会触发 `Build Mobile (Dev)`。工作流进入默认分支后，也可从 Actions 的 `Run workflow` 指定待测分支。
2. Ubuntu 构建机按锁文件安装根目录、`adapters` 和 `mobile` 依赖。运行定向回归与 Linux 对照后，校验 Android Bun，编译 ARM64 核心。Expo 预构建后执行 Kotlin 单测和 Gradle Release 打包，使用 Expo 模板测试签名。
3. 上传前检查实际 APK，发现旧版内嵌页面的 `assets/workspace` 目录或其中任何条目即失败。另核对签名、包名、ABI、React Native JS 包和 ARM64 核心。正式发布另走 `Release Mobile`。
4. 成功后从对应提交的 Artifacts 下载 `agentmates-standalone-arm64-<提交 SHA>`，保留期 7 天。解压后执行 `sha256sum -c SHA256SUMS`，核对 `runtime-manifest.json`，将 `agentmates-standalone-arm64.apk` 安装到 ARM64 测试机。记录完整提交 SHA、运行链接、产物摘要、机型、系统版本及 D 节结果。
:::

### A0　原型的会话就绪探针

在仓库根目录核对 Bun 1.4.3 和现有依赖后，运行下方命令。它让服务自己分配端口，在临时项目中创建会话，使用手机版真实的 [ApiClient](../../mobile/src/core/client.ts) 和 [SessionTransport](../../mobile/src/core/sessionTransport.ts) 等待历史与 WebSocket 状态同步。成功输出 `PASS mobile-session-ready`。这一步无需安装 Android 工具或配置模型。

该示例曾在 WSL Linux x64 原型中通过，借用 `lan` 请求头连接开发机服务，范围止于原生客户端的会话就绪。内置核心的编译、认证、首轮审批与冷启动回归见 A1–A2，真机操作见 A3。

<details>
<summary>在仓库根目录运行的隔离示例</summary>

```bash
bun --no-env-file --no-install - <<'TS'
import assert from 'node:assert/strict'
import { createQualityGateSandbox, realUserConfigDir } from './scripts/quality-gate/sandbox'

const box = createQualityGateSandbox({
  label: 'mobile-start',
  source: { PATH: process.env.PATH },
  sourceConfigDir: realUserConfigDir(),
  envOverrides: {
    PROBE_ROOT: process.cwd(),
    ECHOFLOW_LOCAL_ACCESS_TOKEN: crypto.randomUUID(),
    SERVER_AUTH_REQUIRED: '1',
    ECHOFLOW_SKIP_DOTENV: '1',
    NODE_ENV: 'test',
  },
})
try {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
    import assert from 'node:assert/strict'
    import { mkdirSync } from 'node:fs'
    const root = process.env.PROBE_ROOT
    await import(root + '/preload.ts')
    const { startServer } = await import(root + '/src/server/index.ts')
    const { ApiClient } = await import(root + '/mobile/src/core/client.ts')
    const { SessionTransport } = await import(root + '/mobile/src/core/sessionTransport.ts')
    const { newStreamId } = await import(root + '/mobile/src/core/resumableStream.ts')
    const credential = process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
    let transport
    const server = startServer(0, '127.0.0.1')
    try {
      const url = 'http://127.0.0.1:' + server.port
      const host = { id: 'probe', name: '手机测试', url, auth: 'lan' }
      const client = new ApiClient(host, credential)
      assert.equal((await client.get('/api/status')).status, 'ok')
      const workDir = process.cwd() + '/project'
      mkdirSync(workDir)
      const { sessionId } = await client.createSession({ workDir })
      assert.ok(sessionId)
      const { sessions } = await client.listSessions()
      assert.ok(sessions.some(session => session.id === sessionId))
      await new Promise((resolve, reject) => {
        transport = new SessionTransport({
          client, credential, sessionId, platform: 'native',
          socketFactory: ({ url, headers }) => new WebSocket(url, { headers }),
          newStreamId: () => newStreamId(crypto),
          onState() {},
          onConnection(state) {
            if (state === 'ready') resolve()
            if (state === 'pairing_required') reject(Error('意外进入电脑配对'))
          },
          onError: reject,
        })
        transport.start()
      })
      console.log('PASS mobile-session-ready')
    } finally {
      transport?.dispose()
      process.kill(process.pid, 'SIGTERM')
    }
  `], { cwd: box.home, env: box.env, timeout: 30_000 })
  if (!result.success) throw Error(result.stderr.toString() || '启动测试未完成')
  assert.match(result.stdout.toString(), /PASS mobile-session-ready/)
} finally {
  const changes = box.detectUserStateMutations()
  box.cleanup()
  assert.deepEqual(changes, [])
}
console.log('PASS mobile-session-ready')
TS
```

</details>

如果状态请求失败，先看启动时的实际端口和凭据是否属于同一个进程。能列出会话却一直无法进入 `ready` 时，分别核对历史请求、WebSocket 连接、会话快照和审批快照。若只在发送首条消息后失败，优先查 CLI 路径、工作目录和 SDK 连接。

### A1　手动构建运行核心和原生 APK

- [x] [核心编译入口](../../scripts/build-mobile-runtime.ts) 核对 Bun 版本和输入摘要，在新目录生成 `libagentmates-sidecar.so` 和 `manifest.json`。清单记录目标、外部依赖、输入及产物摘要和字节数。[移动入口](../../scripts/mobile-runtime.ts) 按参数启动 Server 或 CLI。回环模型在独立测试进程中运行。
- [x] [应用配置](../../mobile/app.config.ts)用 `ECHOFLOW_MOBILE_RUNTIME_DIR` 的绝对路径启用独立包，包名为 `com.echoflow.agentmates.mobile.standalone`。[配置插件](../../mobile/plugins/withLocalRuntime.js)校验核心的架构、清单、大小和摘要，写入 `app/src/main/jniLibs/arm64-v8a/libagentmates-sidecar.so`。
- [x] 独立包和普通包预构建都会清理旧版 `app/src/main/assets/workspace/`，保留其他资源。切回普通包时移除 `ECHOFLOW_MOBILE_RUNTIME_DIR` 并重新预构建，插件会移除实验核心。

**联网准备**　在隔离源码副本中核对 Bun 实际路径、版本和根目录 `package.json#packageManager`。按工作流使用 Bun 1.4.3、Node.js 22、JDK 21 及对应 Android SDK 和 NDK。在获得相应依赖安装授权后，分别在根目录、`adapters/` 和 `mobile/` 执行 `bun install --frozen-lockfile`。

从 [Oven 的 Bun 1.4.3 官方发布](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.3) 取 `bun-linux-aarch64-android.zip`，核对上文压缩包摘要，提取 `bun-linux-aarch64-android/bun`。Bun 使用 MIT 许可，随附的 JavaScriptCore、WebKit 和链接库分别按[该版本许可和署名清单](https://github.com/oven-sh/bun/blob/bun-v1.4.3/LICENSE.md)处理。正式分发前核对依赖许可、署名和重新链接材料。

**离线复验**　在依赖已就绪的 Linux x64 隔离副本中，从仓库根目录执行。Linux 对照自行编译主机程序，在隔离目录内检查子进程、审批前后文件、模拟模型回复和进程退出。

```bash
bun --no-env-file --no-install test ./mobile/plugins/localRuntimeBuild.test.ts ./mobile/modules/echoflow-local-runtime/index.test.ts ./mobile/src/core/localRuntime.test.ts ./scripts/quality-gate/mock-llm/mobileScenario.test.ts ./mobile/src/ui/home/Welcome.test.ts ./scripts/pr/workflow-yaml.test.ts
bun --no-env-file --no-install scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts
```

**生成独立包**　把 `ANDROID_BUN` 指向已提取的原始可执行文件绝对路径。从仓库根目录运行，使用新输出目录并保留已有原生工程。预构建和 Gradle 打包均使用同一个 `ECHOFLOW_MOBILE_RUNTIME_DIR`，Actions 中为 `$RUNNER_TEMP/runtime`。首次 Gradle 解析依赖可能需要联网。

```bash
(
  set -eu
  : "${ANDROID_BUN:?请先设置 Android Bun 的绝对路径}"
  mkdir -p artifacts
  mobile_build_dir=$(mktemp -d "$PWD/artifacts/mobile-standalone.XXXXXX")
  echo "$mobile_build_dir"
  export ECHOFLOW_MOBILE_RUNTIME_DIR="$mobile_build_dir/runtime"
  export EXPO_OFFLINE=1 EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1

  bun --no-env-file --no-install scripts/build-mobile-runtime.ts "$ANDROID_BUN" "$ECHOFLOW_MOBILE_RUNTIME_DIR"
  cd mobile
  bunx --no-install expo prebuild --platform android --no-install --template ./node_modules/expo/template.tgz
  NODE_ENV=production ./android/gradlew -p android :echoflow-local-runtime:testDebugUnitTest :app:assembleRelease \
    -PreactNativeArchitectures=arm64-v8a \
    '-Dorg.gradle.jvmargs=-Xmx4096m -XX:MaxMetaspaceSize=1536m' \
    --max-workers=4 --stacktrace
)
```

产物路径为 `mobile/android/app/build/outputs/apk/release/app-release.apk`。按工作流核对旧资源清理、测试签名、包名、ABI 和 `assets/index.android.bundle`，比对 APK 内 `lib/arm64-v8a/libagentmates-sidecar.so` 与本次编译产物的字节。核验完成后清理本次临时目录。

**历史记录**　此前仅打包核心的实验中，ARM64 文件为 112,006,344 字节，ELF 指向 `/system/bin/linker64`，两个 LOAD 段对齐为 16 KiB、64 KiB。预构建后的文件与清单摘要一致。生成的 Gradle 配置限定 ARM64、开启原生库提取并保留核心符号。候选包的大小、安装占用和运行行为需重新实测。

- [ ] 在对应提交的 Actions 记录中核对 `:echoflow-local-runtime:testDebugUnitTest`、`:app:assembleRelease` 和 APK 校验结果。
- [ ] 在 ARM64 真机上用 development build 调试原生模块，再安装自带 JS 的内部测试包。核对文件路径、大小、摘要、执行权限、Android 链接器、SQLite 建库与重开。关闭电脑和开发服务器，断开调试连接后冷启动，确认安装包能启动本机服务并进入原生首页。

### A2　启动、认证与会话持久化回归

| 原型发现 | 当前实现与回归入口 |
| --- | --- |
| 候选文件名无法触发 CLI 模式 | 在 [启动器](../../src/utils/desktopBundledCli.ts) 为受控的移动打包入口解析同一可执行文件，携带 `cli` 和应用根目录。用 [CLI 启动测试](../../src/server/services/conversationService.cliRuntime.test.ts) 核对真实命令、工作目录与退出，普通二进制和桌面启动器各跑一次回归 |
| 原局域网配对验证对本机凭据返回 401 | [手机客户端](../../mobile/src/core/client.ts) 为本机连接单独验证受认证的 `/api/status` 和启动实例。健康检查只用于等待启动，局域网与远程配对沿用原验证流程 |
| 强制认证下 CLI 首轮退出 | 在 [SDK 入口](../../src/server/serverRuntime.ts) 和 [CLI 传输](../../src/cli/remoteIO.ts) 绑定本次启动的本机身份和当前会话。仅向匹配的本机 SDK 目标发送认证信息。验证 HTTP、会话 WebSocket、内部 SDK、模型代理四条通路，旧启动实例的响应不得更新新实例 |
| 测试环境的 `NODE_ENV` 被编入 CLI，导致重启后缺少对话内容 | [核心编译入口](../../scripts/build-mobile-runtime.ts)在编译时将 `process.env.NODE_ENV` 固定为 `production`。冷启动回归须读回原用户消息和助手回复的正文，仅有会话条目或非空历史不足以通过 |

- [x] [Linux 打包对照](../../scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts)在[隔离环境](../../scripts/quality-gate/sandbox.ts)中运行真实 Server 和 CLI，调用移动端的连接与会话模块，通过回环模拟模型完成[审批场景](../../scripts/quality-gate/mock-llm/mobileScenario.ts)。覆盖允许、拒绝和待审批时退出，核对进程清理。随后用原目录和新实例冷启动，核对服务商、项目、用户消息、助手回复和 `tasks.md`，切换模拟服务商后在原会话续聊。该对照在 Linux x64 上执行，Android 进程和 React Native 界面按 A3 另验。
- [ ] 在 ARM64 测试机上另行准备只监听手机回环地址的模拟模型服务，关闭电脑和手机外网。通过原生「模型配置」接入该服务。断言首轮有流式响应，审批前文件不存在，允许后内容一致，拒绝后目标不存在。记录手机型号、系统版本、页面大小、构建摘要、进程退出原因和请求数。常规开发 APK 需要用户自行配置模型服务。
- [ ] 若提取失败，检查 APK 条目、原生库打包选项与安装后路径。若进程失败，依次定位链接、Bun 初始化、SQLite、CLI 二次启动。若系统持续阻止执行，带失败证据评估进程内适配或用户另装独立运行环境。改为外部环境会改变首次使用步骤，需要单独决定。

### A3　从「此手机」到首个文件写入

[扫码连接](../../mobile/src/app/connect.tsx)验证并保存电脑后返回[首页路由](../../mobile/src/app/index.tsx)。包含桌面工作区的独立版通过 [WorkspaceHome](../../mobile/src/ui/home/WorkspaceHome.tsx) 加载包内的桌面程序，所选设备提供项目、模型配置和会话。原生 [Dashboard](../../mobile/src/ui/home/Dashboard.tsx) 用于手机任务面板、旧版入口及连接恢复。

桌面工作区用 [EmptySession](../../desktop/src/pages/EmptySession.tsx) 创建会话，经 [chatStore](../../desktop/src/stores/chatStore.ts) 连接、发送和接收审批。[ActiveSession](../../desktop/src/pages/ActiveSession.tsx) 负责续聊。[原生连接](../../mobile/src/core/workspaceBridge.ts) 将请求交给当前设备。验收时在「设置 → 模型配置」添加并选定来源，复核模型选择与实际请求，在等待写入审批时重开原会话，核对首发、审批和文件各一次。

下表前两行适用于独立版所有入口，后四行记录原生面板与旧版的交接路径。

| 调用位置 | 已接入的行为 | 真机验收点 |
| --- | --- | --- |
| 进程与就绪 | [LocalRuntime](../../mobile/modules/echoflow-local-runtime/android/src/main/java/com/echoflow/code/localruntime/LocalRuntime.kt) 从应用原生库目录启动 `server --app-root … --host 127.0.0.1 --port 0 --auth-required`。[移动入口](../../scripts/mobile-runtime.ts) 原子写入协议 2 的就绪回执，包含实例 ID、实际端口和项目根目录。启动凭据由原生端单独生成 | 并发启动只产生一个服务。超时、提前退出、实例变化时回收对应资源，核对 SQLite 重开 |
| 设备和身份 | [openPhone](../../mobile/src/core/localRuntime.ts) 用本次凭据校验 `/api/status` 与实例 ID。[AppContext](../../mobile/src/state/AppContext.tsx) 将 `@phone` 与已配对电脑分开，单独保存本机选择标记 | 旧实例的凭据、回执和停止请求无法影响新实例。电脑离线或本机启动失败时由用户选择重试或切换 |
| 首页与新任务 | 本机连接就绪且任务列表为空时，首页直接渲染 [NewTask](../../mobile/src/ui/newtask/NewTask.tsx)。有历史时展示「最近」和「项目」，底部或项目行通过[新任务页](../../mobile/src/app/new.tsx)复用同一输入框 | 首次进入可直接输入，首轮提交期间保留输入框。已有任务可搜索、续聊，也可从项目行新建任务并核对预填的项目名 |
| 模型配置 | 独立版从[桌面设置](../../desktop/src/pages/Settings.tsx)添加模型。任务面板在创建本机会话前检查 `/api/providers/auth-status`，缺凭据时打开当前工作区的模型配置。旧版从[原生配置页](../../mobile/src/app/models.tsx)调用 [savePhoneModel](../../mobile/src/core/runtimeCatalog.ts) | 缺凭据时尚未创建会话。保存后返回核对草稿，由用户再次发送。更换服务地址或协议须重新输入密钥，核对切换设备后显示的默认模型 |
| 创建会话 | [会话接口](../../src/server/api/sessions.ts)校验并创建应用私有项目目录。[首条消息交接](../../mobile/src/core/pendingTask.ts)按设备 ID 和会话 ID 暂存首条消息、附件和模型选择 | 同名项目复用目录，新任务各有自己的会话。创建结果不明时回原设备核对「最近」，检查会话数和首条消息发送次数 |
| 聊天与审批 | [原生聊天页](../../mobile/src/app/chat/[id].tsx)等待 [SessionTransport](../../mobile/src/core/sessionTransport.ts) 就绪，按需确认模型切换后发送首条消息。[ConversationService](../../src/server/services/conversationService.ts)在本机启动同一核心的 `cli` 模式 | 审批前文件不存在，允许后只写一次，拒绝后目标不存在。用[文件页](../../mobile/src/app/files.tsx)核对项目内容，重启后读回用户消息和助手回复并继续会话 |

## B　设备、实例和会话恢复

- [x] 原生启动器为子进程设置私有 `HOME`、`CLAUDE_CONFIG_DIR` 和按实例建立的 `TMPDIR`。Server 继续使用现有 RuntimeHost 和会话写入路径。[原生模块](../../mobile/modules/echoflow-local-runtime/index.ts)用 `available` 报告内置核心是否存在，启动后返回实例 ID、端口、凭据与项目根目录。
- [x] [设备菜单](../../mobile/src/app/hosts.tsx)和[欢迎页](../../mobile/src/ui/home/Welcome.tsx)共用本机启动入口。动态端口和启动凭据只在当前连接中使用，电脑配对记录沿用[原有格式](../../mobile/src/state/storage.ts)。回到前台时检查服务实例变化。
- [ ] 真机覆盖并发启动、进程中止、系统回收、重启与锁释放。验证项目、配置和历史持久化，清理失效的临时文件。版本、空间占用、诊断与手动停止入口列入后续设计。
- [ ] 验证升级时已有电脑选择、未知字段、未来版本、写入失败和重新安装。双端使用相同会话 ID，分别触发审批，覆盖切换后的迟到回执、旧通知和断线重连。对照[原生传输测试](../../mobile/src/core/sessionTransport.test.ts)、[存储测试](../../mobile/src/state/storage.test.ts)和桌面会话行为，核对执行设备和写入次数。

## C　桌面工作区、原生面板与本机能力边界

- [x] 独立版用桌面 [Settings](../../desktop/src/pages/Settings.tsx)、[ProviderSettings](../../desktop/src/pages/settings/ProviderSettings.tsx) 和 [ModelSelector](../../desktop/src/components/controls/ModelSelector.tsx) 管理模型。手机原生面板与桌面工作区共用[代答设置](../../src/shared/autoQuestionSettings.ts)和[定时任务绑定](../../src/shared/taskSchedule.ts)。配对电脑沿用桌面电脑操作设置及全局授权对话框。

- [x] 旧版和恢复流程使用[原生模型配置](../../mobile/src/app/models.tsx)、[模型选择器](../../mobile/src/ui/RuntimePicker.tsx)，与工作区共用 [Provider API](../../src/server/api/providers.ts) 和[模型映射](../../src/shared/providerModelSlots.ts)。本机支持添加、改名、编辑和确认删除非默认服务商，配对电脑可选择该电脑已配置的服务商和模型。[旧服务商入口](../../mobile/src/app/providers.tsx)转到原生模型配置页。
- [x] [手机任务面板](../../mobile/src/ui/home/Dashboard.tsx)下拉刷新模型，项目名展开会话，文件夹打开项目文件。首次发送附件时，生成标题前先从附件引用中还原正文或文件名。
- [x] [定时任务](../../mobile/src/ui/schedules/ScheduleList.tsx)复用现有调度器、会话和执行回执。新会话使用创建计划时选定的本机模型与执行时的默认权限。已有会话沿用原绑定。应用重启后检查到期任务。
- [x] [活动面板](../../mobile/src/ui/activity/ActivitySheet.tsx)接入团队时间线、归档记录与成员输出。服务端复用已有的计划审阅、分配和控制接口。
- [x] [文件预览](../../mobile/src/app/file.tsx)支持 Android 系统文件夹另存，自动处理同名文件，保留系统分享。
- [x] 本机项目限定为默认目录或一级子目录。服务端拒绝路径越界、符号链接和仓库工作树参数。系统文件作为聊天附件发送与导入项目目录是两个操作，导入流程待补齐。
- [ ] 对照[首页导航](../../mobile/src/ui/home/Welcome.test.ts)、[本机连接与配置](../../mobile/src/core/localRuntime.test.ts)和[首条消息交接](../../mobile/src/core/pendingTask.test.ts)回归，在真机分别验证「此手机」与配对电脑的窄屏键盘、返回手势、搜索、新任务、草稿、审批、停止、文件预览和设置。另测配对电脑的定时任务、团队、通知及后台活动。本机终端、Git 工作树、定时任务、团队和电脑操控需按执行端能力另验。
- [ ] 在[供应商服务](../../src/server/services/providerService.ts)核对密钥的保存、脱敏、轮换、删除和子进程传递。系统安全存储及锁屏时的取用策略待评估。在线模型测试另需额度授权。
- [ ] 补齐系统文件选择器导入到项目的流程，明确副本位置，同名冲突、空间不足和取消时保留原件。用 Android 实体设备验证不同文档提供方下的导入和另存。
- [ ] 在等待审批、生成中和写入已确认时分别切后台，恢复后核对状态及实际文件。通知投递、持续后台执行、端侧推理和 iOS 独立运行仍待专项验证或开发。

## D　验证升级、构建与交付

- [ ] 当前[应用配置](../../mobile/app.config.ts)限制独立包在 EAS 之外构建，[EAS 排除规则](../../.easignore)排除 `desktop/`、`adapters/` 和 `artifacts/`。正式交付前单独验证核心、清单与原生应用的构建和上传路径。只随 Android 构建交付相应 ABI，缺件或摘要不匹配时终止该候选。
- [ ] 核对[移动发布脚本](../../scripts/mobile-release.ts)的输入指纹，覆盖 Android 核心、原生应用、构建脚本、运行时版本、锁文件与实际传递依赖。在[发布测试](../../scripts/mobile-release.test.ts)验证仅改 CLI 也会触发含该核心的 Android 包重建，纯文档变更仍可复用。
- [ ] 比较同版本、同配置、同 ABI 的基线包与内置核心包，记录 APK 字节数、安装后占用、冷启动至首个认证请求耗时、服务与 CLI 峰值内存。覆盖常用 ARM64 真机和 16 KiB 页面环境，分别标明真机与模拟器证据。
- [ ] 验证新装、同包名且签名兼容的旧版升级、已有多台电脑、服务启动失败、系统回收、取消任务和资源清理。独立包与普通包的包名不同，应用数据各自保存。升级测试前准备可恢复的测试副本，核对本机项目、模型配置、历史和上次所选设备。
- [ ] 关闭电脑和开发服务器，从全新安装走完「本机新任务输入框 → 设置模型 → 命名项目 → 输入纪要 → 审批写入 → 查看文件 → 冷启动 → 最近或项目 → 续聊」。核对重启前后同一会话的用户消息、助手回复和文件内容，确认恢复过程没有重发任务。先用手机回环模拟模型，确定性检查通过并获得额度授权后再用专用测试账号验证在线模型。分开记录两类结果及 C 节的导入与导出结果。
- [ ] 开启电脑连接，从「添加电脑」完成扫码和验证，核对直接进入该电脑的原生首页。测试电脑端新任务、续聊与审批，通过顶栏切回「此手机」并重新选中电脑，核对任务、草稿和文件的设备归属。复测普通 App 的扫码和手动连接，以及 iOS 和 H5 的既有入口。
- [ ] 按变更运行 `bun run check:impact`、`check:mobile`、`check:provider-contract`、`check:agent-e2e` 和 `check:persistence-upgrade`。触及桌面 sidecar 或打包时补 `check:native`，调整工作流时补 `check:policy` 和可用的 actionlint。分别记录通过、失败、阻塞和未运行项。
- [ ] 交付时同步中英文移动指南、使用限制、相关首页和安装入口。实验包与正式版本分别记录证据，发布沿用单一 Expo 应用和原有移动发布流程。若须撤回本机功能，停止新任务并保留本机项目、记录、导出入口和原有电脑连接。

## E　后续可选的数据包下载与本地导入

拟在「运行环境」提供「官方下载」「自定义 HTTPS 链接」「从本地文件导入」。下载前显示用途、版本、下载量、所需空间和设备兼容性。首批数据包可选项目模板或离线资料，模型权重在端侧推理引擎可用后开放。

- [ ] 复用 [APK 下载器](../../mobile/src/core/androidUpdateDownload.ts) 的流式写入、Range 校验和中断处理。APK 发布源仍走专用校验。资源包单独使用可信清单，按资源 ID、版本、兼容范围、字节数、摘要和来源许可核对数据。自定义镜像和本地导入走同一校验。
- [ ] 下载写入临时文件。恢复时核对版本和偏移，服务端忽略 Range 时从头写入。校验完整后再切换生效版本。中断、文件损坏、空间不足时保留原版本，并提供重试、取消或清理。删除资源只清理对应资源目录。
- [ ] 用相同测试包覆盖三条入口、离线导入、后台中断、校验失败、取消和重装。工作区下载器有 20 MiB 内存上限，大资源使用独立的流式路径。
- [ ] Android 对应用可写目录中的原生程序有执行限制。Bun 与必需执行组件优先随安装包交付。Git、Python、Node.js、Bash 分别验证适配和分发方式。端侧模型另测飞行模式生成、内存峰值、取消、发热以及工具调用能力。

## 开工条件与待定决策

| 时点 | 建议默认方案 | 需要决定的情形 |
| --- | --- | --- |
| 首轮验证 | GitHub Actions 构建实验 APK，一台 ARM64 测试机验收 | 按仓库规范确认分支、提交、推送、移动依赖安装和测试签名授权 |
| A 完成 | 按真机结果选择内置核心，并保留远程入口 | 若必须另装执行环境、替换执行引擎或改变支持设备范围，先列出影响和选项 |
| D 完成 | 按实测体积和兼容结果决定是否默认开启 | 在线模型额度、签名、提交、推送及正式发布均按单独授权执行 |
| 后续版本 | 优先补实际用户需要的资源包 | 完全离线模型、完整开发工具链和 iOS 独立运行分别立项，以各自设备证据确定范围 |
