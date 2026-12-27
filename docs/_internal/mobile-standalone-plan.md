---
title: 手机版独立运行制作方案
nav_title: 手机独立运行
description: Android 本机执行、连接电脑双模式的开发顺序、资源交付及真机验收。
order: 0
---

# 手机版独立运行制作方案

首版目标是让用户在电脑关机时，用 Android 手机新建项目、选择在线模型、审批一次文件修改，重启后继续同一个会话。用户也可以随时选择已配对电脑，处理那台电脑上的任务。

**当前状态**　Android ARM64 独立版已在源码中接入随包桌面工作区、内置 Server 和 CLI。[Build Mobile (Dev)](../../.github/workflows/build-mobile-dev.yml) 已配置测试签名和 APK 内容校验。开发包以对应提交的 GitHub Actions 成功记录和附件为准，Android 真机待验收。下文勾选项记录已接入的代码或注明平台的历史证据。

开发前先读[移动端维护资料](mobile-maintenance.md)、[执行与数据边界](../internals/execution-boundaries.md)和[仓库规范](../../AGENTS.md)。

## 当前操作路径

:::steps
1. 全新安装默认打开「此手机」的新会话页。已有选择时恢复原设备，电脑离线也保留选择。点左上角设备名打开「切换设备」，可选「此手机」、已配对的电脑或「添加电脑」。电脑工作区顶部的手机图标可「返回本机」。
2. 点齿轮「设置」→「模型配置」分组下的「模型提供商」→「添加模型」。选预设或「自定义模型 API」，核对配置名称、接口地址、API 密钥、API 格式和「模型映射 → 主模型」。点「添加」，在服务商列表中找到这条配置，点「设为默认」。新会话缺凭据时会进入同一配置页，返回后核对草稿再发送。
3. 在本机输入框旁点「默认项目」或当前项目名，在「本机项目」中填写「项目名称」并点「选择」。留空使用默认目录，同名复用。以「把下面的会议纪要整理成待办清单，保存为 tasks.md」和一段测试文本作为首轮输入，核对审批前后的实际文件。
4. 会话顶栏的「文件」通过当前设备和会话 ID 打开原生「所有文件」。核对文件内容，有检查点时查看「已修改」。首页历史图标打开「会话」，可搜索、按项目筛选、续聊或点「新任务」。从历史返回时逐级回到原草稿。
:::

首页四格图标「手机功能，通知、文件与管理」进入[原生任务面板](../../mobile/src/ui/home/Dashboard.tsx)，保留「最近」「项目」、搜索和原生会话入口。「设置 → 手机设置」打开[原生设置](../../mobile/src/app/settings.tsx)，管理提醒、系统权限和设备。工作区的「设置 → 语言」提供简体中文、繁體中文、English、日本語、한국어，原生页面使用中文。工作区加载失败时提供「重新打开工作区」「切换设备」「打开手机任务面板」。

操作说明见[中文指南](../mobile/index.md)和[英文指南](../en/mobile/index.md)。项目、会话和模型配置归所选设备，在线模型会收到对话及相关文件内容。切换设备或进程被回收后，先核对原设备的任务和文件，再决定是否重试。

## 排期与决策点

下表保留原型阶段按一名熟悉仓库的开发者、已有 ARM64 真机和构建环境所作的初始估算。实际剩余工作以各节待验收项为准，设备准备、签名授权、外部构建排队及平台方案改选单独计算。

| 阶段 | 交付物 | 预计人日 | 通过条件 |
| --- | --- | ---: | --- |
| A 内置核心实验 | 能在手机自启动的 ARM64 实验包及测量表 | 3–5 | 应用进程能启动 Server，Server 能启动 CLI，手机独立完成一次审批写入 |
| B 设备与会话 | 本机与已配对电脑切换、恢复和停止 | 3–5 | 双设备同名会话、断线及进程回收后，审批与写入归属正确 |
| C 独立工作台 | 本机模型配置、项目、文件导入和导出 | 4–6 | 全新安装后只操作手机即可完成上述用户流程 |
| D 候选验收 | 可复现的 Android 构建、升级和回归记录 | 3–5 | 无开发服务器依赖，真机证据齐全，远程模式回归通过 |
| E 可选数据包 | 下载源选择、本地导入、续传、校验和清理 | 3–5 | 同一资料包可通过链接和本地文件安装，失败时旧版本可用 |

**首个决策点在 A 的真机验收。** 根据实测启动、审批写入和资源占用决定后续交付范围。E 可随首个实际资料包交付。端侧推理、Git 和通用命令环境分别验证后估时。

若内置核心能运行但安装增量过大，先测按处理器架构分发能节省多少空间。若仍需减小首次下载量，再评估从轻量版升级到同一应用的完整版。升级前核对包名、签名、版本及后续更新渠道，避免下一次常规更新移除现有本机能力。用户可下载或从本地选择经过验证的安装包，交由系统完成安装。是否维护两种包需结合实测数据单独决定。

### 原型记录与当前验收范围

- 研究基线为 `a46c5d4d3920` 加当时工作区改动，移动端 0.1.7、Expo 58.0.17、React Native 0.88.0、Bun 1.4.3。早期交叉编译使用官方 `bun-linux-aarch64-android.zip`，SHA-256 为 `e8848b6c67769ef1dcf932c1aabafbeaefdea0dd98f715e9455424998242deda`。含 Server 和 CLI 的 ARM64 原型为 115,152,072 字节，单文件 ZIP 为 44,140,849 字节。
- 早期 WSL 原型用模拟 Anthropic Messages 与 Chat Completions 验证待审批断线恢复，重启后恢复 10 条消息，恢复期间新增模型请求为零。后续 Linux x64 打包对照覆盖 Write 允许、拒绝、取消、冷启动恢复项目与文件、切换服务商后续聊。历史结果限于开发机、回环模型和对应版本。
- 当前[打包插件测试](../../mobile/plugins/localRuntimeBuild.test.ts)在临时目录运行 Android 配置插件，[工作流测试](../../scripts/pr/workflow-yaml.test.ts)用模拟 APK 检查缺件、残留和内容变更。实际 APK 的内容校验结果见对应提交的工作流记录。WebView 加载、Android 进程启动、16 KiB 页面、原生网络、系统回收及真实模型服务仍需真机验证。

## A　先做一台手机能跑通的实验包

### 在 GitHub Actions 构建和下载

:::steps
1. 经授权推送到 `feat/mobile-local-runtime` 会触发 `Build Mobile (Dev)`。工作流进入默认分支后，也可从 Actions 的 `Run workflow` 指定待测分支。
2. Ubuntu 构建机按锁文件安装根目录、`adapters`、`mobile` 和 `desktop` 依赖。运行定向回归与 Linux 对照后，校验 Android Bun，编译 ARM64 核心，用桌面 Vite 的 `phone-workspace` 模式生成工作区。Expo 预构建后执行 Kotlin 单测和 Gradle Release 打包，使用 Expo 模板测试签名。
3. 上传前，工作流从实际 APK 读取 `assets/workspace/`，逐文件与 Vite 输出比对路径和字节，缺失、额外、重复或内容不同均失败。另核对签名、包名、ABI、React Native JS 和 ARM64 核心。正式发布另走 `Release Mobile`。
4. 成功后从对应提交的 Artifacts 下载 `agentmates-standalone-arm64-<提交 SHA>`，保留期 7 天。解压后执行 `sha256sum -c SHA256SUMS`，核对 `runtime-manifest.json`，将 `agentmates-standalone-arm64.apk` 安装到 ARM64 测试机。记录完整提交 SHA、运行链接、产物摘要、机型、系统版本及 D 节结果。
:::

### A0　原型的会话就绪探针

在仓库根目录核对 Bun 1.4.3 和现有依赖后，运行下方命令。它让服务自己分配端口，在临时项目中创建会话，使用手机版真实的 [ApiClient](../../mobile/src/core/client.ts) 和 [SessionTransport](../../mobile/src/core/sessionTransport.ts) 等待历史与 WebSocket 状态同步。成功输出 `PASS mobile-session-ready`。这一步无需安装 Android 工具或配置模型。

该示例曾在 WSL Linux x64 原型中通过，借用 `lan` 请求头连接开发机服务，范围止于原生客户端的会话就绪。当前独立版的桌面页面经原生消息桥连接所选设备，验收路径见 A3。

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

### A1　手动构建运行核心和桌面工作区

- [x] [核心编译入口](../../scripts/build-mobile-runtime.ts) 核对 Bun 版本和输入摘要，在新目录生成 `libagentmates-sidecar.so` 和 `manifest.json`。清单记录目标、外部依赖、输入及产物摘要和字节数。[移动入口](../../scripts/mobile-runtime.ts) 按参数启动 Server 或 CLI。回环模型在独立测试进程中运行。
- [x] [配置插件](../../mobile/plugins/withLocalRuntime.js) 要求独立包同时传入运行核心和工作区的绝对路径。它检查 ARM64 核心、`index.html` 的 `<head>` 注入位置及引用的入口脚本，拒绝符号链接，复制整个 Vite 输出，包括字体、图标和 PDF 资源。预构建目标为 `app/src/main/jniLibs/arm64-v8a/libagentmates-sidecar.so` 和 `app/src/main/assets/workspace/`，包名为 `com.echoflow.agentmates.mobile.standalone`。
- [x] [Android 模块](../../mobile/modules/echoflow-local-runtime/index.ts) 分别报告核心和工作区资源是否可用。重复预构建替换原工作区。切回普通包时，移除两个环境变量后重新运行 Expo 预构建，插件会清理实验核心和工作区，保留其他资源。

**联网准备**　在隔离源码副本中核对 Bun 实际路径、版本和根目录 `package.json#packageManager`。按工作流使用 Bun 1.4.3、Node.js 22、JDK 21 及对应 Android SDK 和 NDK。在获得相应依赖安装授权后，分别在根目录、`adapters/`、`mobile/`、`desktop/` 执行 `bun install --frozen-lockfile`。

从 [Oven 的 Bun 1.4.3 官方发布](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.3) 取 `bun-linux-aarch64-android.zip`，核对上文压缩包摘要，提取 `bun-linux-aarch64-android/bun`。Bun 使用 MIT 许可，随附的 JavaScriptCore、WebKit 和链接库分别按[该版本许可和署名清单](https://github.com/oven-sh/bun/blob/bun-v1.4.3/LICENSE.md)处理。正式分发前核对依赖许可、署名和重新链接材料。

**离线复验**　在依赖已就绪的 Linux x64 隔离副本中，从仓库根目录执行。Linux 对照自行编译主机程序，在隔离目录内检查子进程、审批前后文件、模拟模型回复和进程退出。

```bash
bun --no-env-file --no-install test ./mobile/plugins/localRuntimeBuild.test.ts ./mobile/modules/echoflow-local-runtime/index.test.ts ./mobile/src/core/localRuntime.test.ts ./scripts/pr/workflow-yaml.test.ts
bun --no-env-file --no-install scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts
```

**生成独立包**　把 `ANDROID_BUN` 指向已提取的原始可执行文件绝对路径。从仓库根目录运行，使用新输出目录并保留已有原生工程。Actions 的两个目录分别是 `$RUNNER_TEMP/runtime` 和 `$RUNNER_TEMP/workspace`。在预构建和 Gradle 打包期间都需要这两个变量。首次 Gradle 解析依赖可能需要联网。

```bash
(
  set -eu
  : "${ANDROID_BUN:?请先设置 Android Bun 的绝对路径}"
  mkdir -p artifacts
  mobile_build_dir=$(mktemp -d "$PWD/artifacts/mobile-standalone.XXXXXX")
  echo "$mobile_build_dir"
  export ECHOFLOW_MOBILE_RUNTIME_DIR="$mobile_build_dir/runtime"
  export ECHOFLOW_MOBILE_WORKSPACE_DIR="$mobile_build_dir/workspace"
  export EXPO_OFFLINE=1 EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1

  bun --no-env-file --no-install scripts/build-mobile-runtime.ts "$ANDROID_BUN" "$ECHOFLOW_MOBILE_RUNTIME_DIR"
  (
    cd desktop
    bun --no-env-file --no-install run vite build --mode phone-workspace --outDir "$ECHOFLOW_MOBILE_WORKSPACE_DIR"
  )
  cd mobile
  bunx --no-install expo prebuild --platform android --no-install --template ./node_modules/expo/template.tgz
  NODE_ENV=production ./android/gradlew -p android :echoflow-local-runtime:testDebugUnitTest :app:assembleRelease \
    -PreactNativeArchitectures=arm64-v8a \
    '-Dorg.gradle.jvmargs=-Xmx4096m -XX:MaxMetaspaceSize=1536m' \
    --max-workers=4 --stacktrace
)
```

产物路径为 `mobile/android/app/build/outputs/apk/release/app-release.apk`。按工作流中的 `verify-workspace` 和签名检查步骤核对 APK，保留本次输出目录供逐文件比对。核验完成后清理本次临时目录。

**历史记录**　此前仅打包核心的实验中，ARM64 文件为 112,006,344 字节，ELF 指向 `/system/bin/linker64`，两个 LOAD 段对齐为 16 KiB、64 KiB。预构建后的文件与清单摘要一致。生成的 Gradle 配置限定 ARM64、开启原生库提取并保留核心符号。加入桌面资源后的大小和安装行为待测。

- 每个候选包都要在对应的 Actions 记录中核对 `:echoflow-local-runtime:testDebugUnitTest`、`:app:assembleRelease`、工作区全量比对、测试签名、包名、ABI、内置 JS 和 APK 内核心字节。
- [ ] 在 ARM64 真机调试原生模块并安装自带 JS 的内部测试包。核对文件路径、大小、摘要、执行权限、Android 链接器、SQLite 建库与重开。关闭电脑和调试连接后冷启动，确认 WebView 使用随包桌面资源。

### A2　启动和认证的原型问题与回归

| 原型发现 | 当前实现与回归入口 |
| --- | --- |
| 候选文件名无法触发 CLI 模式 | 在 [启动器](../../src/utils/desktopBundledCli.ts) 为受控的移动打包入口解析同一可执行文件，携带 `cli` 和应用根目录。用 [CLI 启动测试](../../src/server/services/conversationService.cliRuntime.test.ts) 核对真实命令、工作目录与退出，普通二进制和桌面启动器各跑一次回归 |
| 原局域网配对验证对本机凭据返回 401 | [手机客户端](../../mobile/src/core/client.ts) 为本机连接单独验证受认证的 `/api/status` 和启动实例。健康检查只用于等待启动，局域网与远程配对沿用原验证流程 |
| 强制认证下 CLI 首轮退出 | 在 [SDK 入口](../../src/server/serverRuntime.ts) 和 [CLI 传输](../../src/cli/remoteIO.ts) 绑定本次启动的本机身份和当前会话。仅向匹配的本机 SDK 目标发送认证信息。验证 HTTP、会话 WebSocket、内部 SDK、模型代理四条通路，旧启动实例的响应不得更新新实例 |

- [x] [Linux 打包对照](../../scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts) 使用[隔离环境](../../scripts/quality-gate/sandbox.ts)、[审批场景](../../scripts/quality-gate/mock-llm/mobileScenario.ts)、Server 和 CLI。回环模型覆盖 Write 审批、冷启动和切换服务商后续聊。当前桌面页面和 Android 原生桥需另做端到端验证。
- [ ] 在 ARM64 真机的测试构建中使用仅本机监听的模拟模型，关闭电脑和手机外网。断言首轮有流式响应，审批前文件不存在，允许后内容一致，拒绝后目标不存在。记录手机型号、系统版本、页面大小、构建摘要、进程退出原因和请求数。测试模型只进入测试构建。
- [ ] 若提取失败，检查 APK 条目、原生库打包选项与安装后路径。若进程失败，依次定位链接、Bun 初始化、SQLite、CLI 二次启动。若系统持续阻止执行，带失败证据评估进程内适配或用户另装独立运行环境。改为外部环境会改变首次使用步骤，需要单独决定。

### A3　从「此手机」到首个文件写入

独立版[首页](../../mobile/src/app/index.tsx)根据工作区资源、设备选择和本机启动结果加载 [WorkspaceHome](../../mobile/src/ui/home/WorkspaceHome.tsx) 或原生任务面板。选中「此手机」和配对电脑时都可以用随包桌面界面。实际执行端由手机的当前连接决定。

| 调用位置 | 已接入的行为 | 真机验收点 |
| --- | --- | --- |
| 进程与就绪 | [LocalRuntime](../../mobile/modules/echoflow-local-runtime/android/src/main/java/com/echoflow/code/localruntime/LocalRuntime.kt) 从应用原生库目录启动 `server --app-root … --host 127.0.0.1 --port 0 --auth-required`。[移动入口](../../scripts/mobile-runtime.ts) 原子写入协议 2 的就绪回执，包含实例 ID、实际端口和项目根目录。启动凭据由原生端单独生成 | 并发启动只产生一个服务。超时、提前退出、实例变化时回收对应资源，核对 SQLite 重开 |
| 设备和身份 | [openPhone](../../mobile/src/core/localRuntime.ts) 用本次凭据校验 `/api/status` 与实例 ID。[AppContext](../../mobile/src/state/AppContext.tsx) 将 `@phone` 与已配对电脑分开，单独保存本机选择标记 | 旧实例的凭据、回执和停止请求无法影响新实例。电脑离线或本机启动失败时由用户选择重试或切换 |
| 桌面页面 | [WorkspaceView](../../mobile/modules/echoflow-local-runtime/android/src/main/java/com/echoflow/code/localruntime/WorkspaceView.kt) 通过 [WorkspaceAssets](../../mobile/modules/echoflow-local-runtime/android/src/main/java/com/echoflow/code/localruntime/WorkspaceAssets.kt) 从 APK 打开 `workspace/index.html`。桌面 [HTML 入口](../../desktop/index.html) 和 [AppShell](../../desktop/src/components/layout/AppShell.tsx) 在独立模式跳过 `/m/` 跳转 | 关闭开发服务器冷启动。核对脚本、样式、字体、图标、首次握手、加载失败提示和重试 |
| 消息与连接 | [桌面客户端](../../desktop/src/lib/phoneWorkspace.ts) 通过消息端口交给 [Expo 消息桥](../../mobile/src/core/workspaceBridge.ts) 发起获准的相对路径请求和会话 WebSocket。连接地址与设备凭据保留在原生连接层。[共享路由](../../src/shared/phoneWorkspace.ts) 和[本机服务](../../src/server/localAccessAuth.ts) 约束可用接口 | 切换设备时释放旧请求和连接，迟到响应无法更新新页面。验证外部导航、越界请求和旧消息端口均被拒绝 |
| 新会话和设置 | [MobileShell](../../desktop/src/components/mobile/MobileShell.tsx) 直接挂载桌面 [ContentRouter](../../desktop/src/components/layout/ContentRouter.tsx)。[EmptySession](../../desktop/src/pages/EmptySession.tsx) 保留草稿，在建会话前查 `/api/providers/auth-status`。缺凭据时打开 [H5Settings](../../desktop/src/pages/settings/H5Settings.tsx) 中的 [ProviderSettings](../../desktop/src/pages/settings/ProviderSettings.tsx)，使用 `browserMode`。选择「此手机」时只列出使用 API 密钥的服务商 | 在本机添加配置，在服务商列表中设为默认，返回草稿并手动发送。切换到电脑核对模型列表与配置归属，编辑已有密钥时核对脱敏与保留行为 |
| 项目和聊天 | [PhoneProjectPicker](../../desktop/src/components/chat/PhoneProjectPicker.tsx) 选择应用私有的默认项目或一级命名项目。[会话接口](../../src/server/api/sessions.ts) 校验并创建目录。[ActiveSession](../../desktop/src/pages/ActiveSession.tsx) 展示聊天和审批，[ConversationService](../../src/server/services/conversationService.ts) 启动同一核心的 `cli` 模式 | 审批前文件不存在，允许后只写一次，拒绝后目标不存在。进程重启后从「会话」恢复，核对历史、文件和实际写入次数 |
| 历史与原生页面 | [会话浏览器](../../desktop/src/components/mobile/MobileSessionBrowser.tsx) 支持搜索、项目筛选和新任务。[顶栏](../../desktop/src/components/mobile/MobileTopBar.tsx) 打开设备菜单和任务面板，聊天页文件夹将设备和会话交给[原生文件页](../../mobile/src/app/files.tsx) | 检查系统返回键逐级返回、切换前后的设备与会话 ID、只读预览和系统分享结果 |

原型使用[原生新任务](../../mobile/src/app/new.tsx)、[首条消息交接](../../mobile/src/core/pendingTask.ts)、[原生聊天](../../mobile/src/app/chat/[id].tsx)和[原生模型页](../../mobile/src/app/models.tsx)。这些入口仍服务于原生任务面板和普通包。由工作区打开「手机设置」时，原生页隐藏重复的模型入口。普通 App 和电脑托管的 H5 保留原有接入方式。

## B　设备、实例和会话恢复

- [x] 原生启动器为子进程设置私有 `HOME`、`CLAUDE_CONFIG_DIR` 和按实例建立的 `TMPDIR`。Server 继续使用现有 RuntimeHost 和会话写入路径。运行核心和工作区分别以 `available` 和 `workspaceAvailable` 报告可用性，接口定义见[原生模块](../../mobile/modules/echoflow-local-runtime/index.ts)。
- [x] [设备菜单](../../mobile/src/app/hosts.tsx)和[欢迎页](../../mobile/src/ui/home/Welcome.tsx)共用本机启动入口。动态端口和启动凭据只在当前连接中使用，电脑配对记录沿用[原有格式](../../mobile/src/state/storage.ts)。回到前台时检查服务实例变化。
- [ ] 真机覆盖并发启动、进程中止、系统回收、重启与锁释放。验证项目、配置和历史持久化，清理失效的临时文件。版本、空间占用、诊断与手动停止入口列入后续设计。
- [ ] 验证升级时已有电脑选择、未知字段、未来版本、写入失败和重新安装。双端使用相同会话 ID，分别触发审批，覆盖切换后的迟到回执、旧通知和断线重连。对照[原生传输测试](../../mobile/src/core/sessionTransport.test.ts)、[存储测试](../../mobile/src/state/storage.test.ts)和桌面会话行为，核对执行设备和写入次数。

## C　桌面工作区与手机功能边界

- [x] 已接入桌面新会话、历史、聊天、设置和模型配置，复用 [Provider API](../../src/server/api/providers.ts) 和[模型映射](../../src/shared/providerModelSlots.ts)。设置列表保留配色、语言与 Agent 偏好。「Token 用量」仅在连接电脑时显示。桌面账号登录、接口测试、拉取模型列表和完整设置 JSON 编辑超出当前本机范围。
- [x] 已接入本机项目选择、会话文件入口、设备切换、任务面板和手机设置。服务端限定默认项目或一级子目录，拒绝路径越界、符号链接和仓库工作树参数。桌面终端、Git 工作树、定时任务、团队工作台和电脑操控仍需逐项评估。
- [ ] 以[工作区导航测试](../../desktop/src/components/mobile/MobileShell.workspace.test.tsx)和[设置测试](../../desktop/src/pages/settings/H5Settings.test.tsx)为起点，在真机核对五种语言、窄屏键盘、返回手势、草稿、会话恢复、审批、文件预览及原生设置。分别验证「此手机」和配对电脑。
- [ ] 在[供应商服务](../../src/server/services/providerService.ts)核对密钥的保存、脱敏、轮换、删除和子进程传递。系统安全存储及锁屏时的取用策略待评估。在线模型测试另需额度授权。
- [ ] 补齐系统文件选择器导入到项目的流程，明确副本位置，同名冲突、空间不足和取消时保留原件。验证[文件预览与分享](../../mobile/src/app/file.tsx)在手机上的实际导出结果。
- [ ] 在等待审批、生成中和写入已确认时分别切后台，恢复后核对状态及实际文件。通知投递、持续后台执行、端侧推理和 iOS 独立运行仍待专项验证或开发。

## D　验证升级、构建与交付

- [ ] 在正式构建中核对运行核心、清单和桌面工作区的输入与上传路径。[EAS 排除规则](../../.easignore) 会排除 desktop、adapters 和 artifacts，需单独验证正式交付链。只随 Android 构建交付相应 ABI，缺件或摘要不匹配时终止该候选。
- [ ] 核对[移动发布脚本](../../scripts/mobile-release.ts)的输入指纹，覆盖 Android 核心、桌面入口与资源、工作区构建模式、构建脚本、运行时版本、锁文件与实际传递依赖。在[发布测试](../../scripts/mobile-release.test.ts)验证仅改 CLI 或桌面工作区也会触发 Android 重建，纯文档变更仍可复用。
- [ ] 比较同版本、同配置、同 ABI 的基线包与内置核心包，记录 APK 字节数、安装后占用、冷启动至首个认证请求耗时、服务与 CLI 峰值内存。覆盖常用 ARM64 真机和 16 KiB 页面环境，分别标明真机与模拟器证据。
- [ ] 验证新装、旧版升级、已有多台电脑、空项目、服务启动失败、系统回收、取消任务和资源清理。复测 Android 的扫码与远程会话，以及 iOS 和 H5 的既有连接入口。验证数据迁移前准备可恢复的测试副本。
- [ ] 关闭电脑和开发服务器，从全新安装走完「设置模型 → 命名项目 → 输入纪要 → 审批写入 → 查看文件 → 重启续聊」。先用本机模拟模型，确定性检查通过并获得额度授权后再用专用测试账号验证在线模型，分开记录两类结果。系统导入与导出按 C 节另验。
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
