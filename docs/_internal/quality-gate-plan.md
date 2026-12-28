---
title: 质量门禁改进计划
nav_title: 质量门禁计划
description: 按代码和故障记录安排类型修复、产品回归、门禁精简、集成验证与发布验收。
order: 1
---

# 质量门禁改进计划

EchoFlow AgentMates 先修复会导致错发、重复执行、旧安装丢失的路径，同时从消息类型源头消除连锁诊断。每项以旧代码触发反例、修复后从同一入口通过、选检实际执行该用例为完成条件。下文勾选项只表示所列版本和范围的实测结果。

## 开工顺序与分工

| 批次 | 负责人和并行范围 | 交接条件 |
| --- | --- | --- |
| 先定基线 | 集成负责 G36、G39，门禁负责 G37、G45.1 | 明确候选、文件归属和可重复的诊断输入。各区可并行写反例 |
| 第一批 | 类型负责 G45.2，服务端负责 G45.4。微信、团队、移动、CLI 分别做 G47.1～4 | 四条高风险路径各自验收。消息类型改动与业务修复分批核对 |
| 第二批 | 类型先做 G45.8，再按 G45.3、G45.5～7 推进。团队、移动、远程、微信做 G47.5～9。门禁做 G46、G48～54 | 同一模块先合前一项再重放后一项。每批都走 G38、G40 |
| 发布与长期治理 | 专线与发布各自执行 G55～58。门禁从首批收集 G59 数据，再据 G60 精简 | 离线回归随代码交付，外部结论按同一候选逐项留证 |

- [x] **G36 固定本批候选。** 基线 `18e411ea9a27b8a3df23582e399ec9b95918b342`，首轮 104 文件 `90af36010777d9aabce5deadf88a511be4ff952e`，修复重连与统计后的 111 文件 `ddea5a8c1049e67c4d6b9dd33bc6617930f284d4`。后者两份隔离副本 SHA 一致，新增 4 个文件，增加 3,565 行、删除 1,185 行，锁文件差异 0。验收记录见 G38 和 G40。交付基线前进时重新选检。
- [x] **G39 协调写入。** 质量线负责这批门禁、类型与 G47.1～4，后续 G47.5～9 已交接。三个共享文件按差异块核对。`publicAccess.test.ts` 取类型与夹具，`nightly-quality.yml` 取诊断报告，`package-smoke/index.ts` 取 `Dirent` 类型。集成负责人串行运行完整检查。
- [ ] **G54 每次交接复用同一条记录。** 交接人填写「任务号 · 基线和候选 · 文件与行为 · 反例及复验命令 · 首败和最终结果 · 证据位置 · 下一位写入者」。接手人比对文件、后台任务和外部动作后接管。多人修改同一文件时按差异块验收，避免整文件覆盖。

## 代码质量与类型修复

根项目按 TypeScript 5.9.3 与同一基线比较，两轮输入均为 4,094 → 4,098，移除 0 个。诊断 2,248 → 1,636，消除 612 条、新增 0 条。首轮独立运行 `tsc --noEmit` 退出 2，556 个文件有诊断，其中 TS2339 共 537 条，TS2614 共 248 条。

- [x] **G45 增量比较入口。** `scripts/pr/type-diagnostics.ts` 以相对路径、代码、消息、源码行和高亮内容计数。`type-diagnostics.test.ts` 已覆盖换目录、挪行、重复错误、调用方受影响及损坏基线。`check:policy` 执行该脚本的测试，根项目比较由 `check:types` 显式启动。
- [x] **G45.1 让比较可复验。** v2 临时基线记录来源提交、工程、编译器版本、解析后的选项和输入文件。来源、工程或选项不符时拒绝比较。范围变化报告新增和移除的文件，单独指出被配置排除的现存文件。v1 临时基线按下方命令重建。
  - 8 项隔离工程回归覆盖换目录、错配、收窄 include、等量替换、重复错误和空白。指纹保留字符串、模板和正则内的空白。另用 Git fixture 执行全量工作流里的 shell，验证对照第一父提交、报告新增错误及清理工作树。报告先供观察，依据误报和资源数据决定是否纳入必需检查。
- [x] **G45.2 恢复消息类型。** `src/types/message.ts` 按消息构造、归一化与落盘路径恢复可判别联合，指向该模块的 415 条 TS2614 清零。修复回放系统重试时误读助手 usage，以及伴侣观察器取错消息层级。`messages.test.ts`、历史留存与并发追加、VCR、聊天和 21 个回放通过。
- [ ] **G45.3 恢复相邻契约。** 先按 `src/Tool.ts` 和 `src/query.ts` 核对 `src/types/tools.ts`、`src/constants/querySource.ts`。再按刷新与换号路径核对 `src/services/oauth/types.ts` 和 `src/server/services/hahaOAuthService.ts`。最后对照 `src/entrypoints/agentSdkTypes.ts` 与 `src/entrypoints/sdk/` 的真实导出补 SDK 类型。每组分别检查命令行输出、工具调用、登录续期及 SDK 调用方，复跑 provider、agent-flow 与 harness。占位模块的运行时行为单独核实，保留现有构建边界。
- [x] **G45.4 服务端输入与夹具。** `voice.ts` 解析可选 language、source 和 dismiss，覆盖省略、合法输入与非法输入返回 400。`agentService.ts` 明确 YAML 映射与文件统计类型。MCP、公共访问和团队计划测试按真实签名构造请求、草稿和快照。以上文件诊断为 0，整个 `src/server/` 由 164 条降到 130 条。
- [ ] **G45.5 修复测试替身。** 对照 `src/services/openaiAuth/`、`src/services/grokAuth/` 的 fetch 和模型目录注入点，给替身补齐实际依赖的调用契约，检查 Bun 的 `preconnect` 类型。按 `src/Tool.ts` 补齐 `TeamPlanTool.test.ts` 的调用参数，按创建结果收窄 `harness/test/host-client.test.ts` 的 host。断言拒绝、取消、刷新和清理行为，禁用真实网络。
- [ ] **G45.6 校准独立工程。** `src/ink/components/App.tsx` 的 53 条含 48 条 `props` 错误，先追踪 `PureComponent` 实际解析到的 React 声明，再验终端渲染与卸载。对 `desktop/sidecars/agentmates-sidecar.ts` 的 14 条 TS5097、技能 Markdown 导入、两条 benchmark fixture 诊断、11 条依赖声明和 7 条 vendor 诊断，逐项查导入链、构建加载器与所属类型工程。用实际打包和 fixture 任务保住原语义，依赖问题在声明来源或锁定版本解决。
- [ ] **G45.7 逐批收尾。** 每批重算「路径、诊断码、来源、重复数」，把剩余项依次归给 CLI 与工具、终端组件、服务与存储、其他工程负责人。对 `unknown` 校验外来值，对 `never` 复核状态分支。按诊断逐条消除，目标为负责范围清零、仓库新增 0，最终根项目和各独立工程分别干净。禁止批量断言、补空导出、缩小检查范围或用候选覆盖基线。

### 编译器升级顺序

- [ ] **G45.8 在下一批类型清理前单独迁移编译器。** 根工程和桌面实际安装 5.9.3，移动端 6.0.3，站点 7.0.2。先移除根和桌面 `baseUrl`，将桌面 `@/*` 映射写为 `./src/*`，再迁移 `scripts/pr/type-diagnostics.ts` 和 8 个调用旧接口的测试。根项目、桌面 renderer 与 Electron 分开验收。用目标版本重建基线和候选报告，严格模式单独评估。
  - 在首轮 104 文件副本同时替换 7.1.2 编译器与 npm 包。原配置报 TS5102、TS5090。调整路径后，renderer 38 条，其中两个 AST 测试 36 条，`MockIntersectionObserver.scrollMargin` 2 条。Electron 5 个转译测试共 11 条。根项目新版默认值 6,267 条，在试验中沿用原 `strict` 和 `noUncheckedSideEffectImports` 设置为 1,661 条。跨版本差值只用于估算迁移成本。
  - 旧门禁在读取项目配置时失败，REPL 和窗口测试在加载时失败。7.1.2 的配置、AST、转译和 TS2322 探针在 Node 26.15.1 下使用 `typescript/sync`、`typescript/async` 均通过。Bun 1.4.3 下同步接口读取 `stdout._handle.fd` 失败，异步接口通过。迁移时先验证 Node 门禁与 Bun 异步调用，逐一复跑原有断言。

`a44ee2285` 对 `f5846f2c7` 实测输入从 4,096 增至 4,107，诊断从 2,246 降至 1,636，新增 0。基线依赖目录指向候选的软链接曾使 12 条依赖声明诊断被重复计入。`33224e5df` 在夜间检查复制同一份锁定依赖。用依赖和业务各一条诊断的样本复验，仅新增的业务错误被拦截。

比较命令在两个隔离目录依次执行。本批使用 Bun 1.4.3、Node 26.15.1、TypeScript 5.9.3 和同一套锁定依赖。`BASE_SHA` 为基线完整提交，`CANDIDATE` 为候选根目录，`TYPE_BASELINE` 为同一个原先不存在的绝对路径。

```bash
# 在基线目录执行
export PR_BASE_REF="$BASE_SHA"
node --max-old-space-size=6144 "$CANDIDATE/scripts/pr/type-diagnostics.ts" --write-baseline "$TYPE_BASELINE"
# 在候选目录执行
bun run check:types --baseline "$TYPE_BASELINE"
```

## 历史故障与产品回归

`58c7c212c` 的隔离审查复现十个场景。`12da1a3b3`、`d3a698ae7`、`2df3e42bf` 与 `a44ee2285` 接收了前九项及其交叉回归，`3bbf94b56` 已处理第十项。勾选记录代码和离线回归。Android 后台与冷启动、微信账号和公网连接仍需环境验证。下列次数均按实际外发、进程启动、持久化结果或退出码计。

- [x] **G47.1 微信普通回复附件。** 首次外发前为混合批次逐个记录原件摘要，发起上传时复读并核对，向服务申请凭证前落盘。旧记录缺摘要时要求确认，已提交而回执未知时先核对。临时读取失败保留人工重试资格，等待期间复核配对和项目权限。
  - `delivery-runtime.test.ts` 覆盖进程中断、等长替换、撤权、发送中查询及 `/send` 对照。换件和撤权后新增提交 0 次，原件确认未提交后可手动补发一次。适配器 90 文件、1,331 项通过。
- [x] **G47.2 团队停止后重启。** `teamService.ts` 在受理时分配信封身份。`teamPlanRuntime.ts` 按团队代次、计划、成员会话保存停止边界，包含已受理待写的消息。进程退出后补写，`waitForTeamWorkersStopped` 等待本次写入结束。旧数据、损坏邮箱和投递不确定时保留人工恢复路径。
  - 主管和电源回归覆盖同毫秒新旧信封、迟到的队长通知、预留中断、写锁失败与退出后立即读盘。停止后在独立进程连续读计划 3 次，启动 0 次、保留未读 1 条。新的用户指令只唤醒目标一次。
- [x] **G47.3 手机切网与首条草稿。** `networkWatcher.ts` 立即通知聊天页撤销首次自动发送资格，探活保留防抖。真实 watcher 与假时钟联测历史 503、断网、迟到响应和初始网络快照。切网后自动发送 0 次，草稿可编辑并能手动发送一次。移动端 1,852 项、类型、lint 与 H5 导出通过。
- [x] **G47.4 CLI 安装失败。** `checkInstall(true)` 显式验证启动器，致命错误在旧包和别名清理前中止。`installHandler` 读取结构化退出码，卸载面板时取消计时器。面板和子进程实测失败退出 1、清理 0 次，单纯 PATH 提示允许成功，成功重试只清理一次。
- [x] **G47.5 旧窗口停止新成员。** `src/server/ws/events.ts` 的 `StopTarget` 区分会话和回合，`src/shared/stopTarget.ts` 的 `TeamStopTarget` 记录团队代次与批准快照。桌面和手机携带目标，服务端在接受与执行时核对。旧客户端仍可停止单会话和初始团队，增员获批后缺失目标的旧指令须刷新。
  - `backgroundTaskCleanup.test.ts` 暂扣旧 stop，批准增员再投递，应返回 `STOP_TARGET_CHANGED`，新成员继续运行。刷新后主动停止有效。
- [x] **G47.6 Android 换址通知。** `AppContext.tsx` 与 `NotificationBridge.tsx` 区分已验证、明确失效和可重试。前两类按设备及地址证明确认，第三类在设备列表恢复后重试。应用退到后台时保留换址前的绑定，系统终止进程后的交接需真机复验。
  - `AppContext.test.ts` 和 `NotificationBridge.test.ts` 覆盖读失败时确认 0 次，恢复后确认一次，迟到确认保留新通知。用 `DutyStore.kt` 的原生队列核对冷启动。
- [x] **G47.7 桌面异址配对。** `remoteHostManager.ts` 按连接代次和目标地址处理断开，`RemoteHostBoundary.tsx` 与 `useRemoteHosts.ts` 同步轮询条件。已开始的异址配对可独立完成。
  - `remoteHostManager.test.ts` 注入 A 迟到的 403 和 503，B 均可独立获批，只使用 B 的凭据。主动取消、同址撤权、过期后的迟到批准无效。
- [x] **G47.8 微信审批重复通知。** 切换聊天时解除活跃绑定，按账号、聊天、会话、请求 ID 保存人工确认，审批结束后再清理。
  - `delivery-runtime.test.ts` 走 `mark received`、`/new`、`/sessions`、`/resume` 和重启。同一待审批通知累计一次，新请求可通知，跨账号或会话不可见。
- [x] **G47.9 隐藏技能同步。** 对照 `src/server/services/remoteHostSync.ts` 的目标安装结果，在原授权范围内核对安装记录与内容版本。输入框候选仍按可见性过滤。
  - 服务端回归和 `remoteHostManager.test.ts` 同步可见与隐藏技能后重连，两者均显示已添加，隐藏项保持隐藏。删除后可重选，同名异内容报冲突，缺回执保持未知。
- [x] **G47.10 一次性计划。** `3bbf94b56` 在 `executeSessionTask` 写入手动运行后复核执行状态，并由 `releaseUnstartedRun` 按原任务版本恢复。`06b2cc158` 上 `cronScheduler.admission.test.ts` 同区 62 项通过。写入期间停止返回 503，投递 0 次，两次恢复后到点只投递一次。调度和任务存储变更时重放该反例。

### 端到端验收边界

沿用[执行边界](../internals/execution-boundaries.md)和[运行时保留矩阵](runtime-parity.md)。产品层保存会话、任务和审批状态，单个 `RuntimeHost` 在提交前确定执行绑定，原会话写入者落盘。未接受、已接受和结果未知分别断言可恢复、只执行一次和等待核对。按[运行时开发计划](runtime-development-plan.md)把聊天重启、工具副作用、多端回归分别带入 H01、H02、H03。H04 按驱动验收，H05 用同一矩阵评审切换与退役。

微信跑 `check:adapters`，团队和 CLI 跑相关 server 分片，移动跑 `check:mobile`，远程和停止协议覆盖 `check:desktop`、`check:native` 及真实 WebSocket。修改持久化形状时保留未知字段、旧 fixture 和未来版本写保护，跑 `check:persistence-upgrade`。每个故障保留最小回归，跨端问题同时核对发起端和最终消费端。

## 门禁缺口与精简

### 已有执行证据

- [x] **G41、G49 共用检查入口。** `scripts/pr/local-checks.ts` 的 `routedCommand` 和 `scripts/quality-gate/modes.ts` 共用 15 项命令。PR 模式、发布模式及主线执行产品标识、品牌策略、上游内容、发布门面四项固定检查。`check:pr` 沿用选检并排除 coverage。
- [x] **G42 专项执行证据。** `scripts/pr/contract-tests.ts` 的 `contractSuites` 登记 provider 44 文件、18 个关键行为，聊天 7 文件、14 个关键行为。入口校验文件集合，结束核对本次 JUnit。漏文件、漏报告、全跳过、跳过关键用例均报错。基线导出旧版 `verifyContractPlan` 时可核对文件，导出注册表后同时核对行为。
- [x] **G43 审批输入。** `.github/workflows/pr-quality.yml` 的两个入口共用审批校验。null、对象、非法元素、重复及未知标签均拒绝。主线 push 验证元数据，PR 根据真实审批判断放行。
- [x] **G44 本地报告复用。** `scripts/quality-gate/runner.ts` 的 `localReuse`、`canReuseLocalReport` 对照候选、参数、运行环境、外部输入、检查范围、日志和附件。仅复用通过的本地离线 PR 报告。回归覆盖候选漂移、报告损坏、必需检查缺失和附件替换。

### 下一批可执行改动

- [x] **G37 清除临时目录串扰。** `run-server-tests.ts` 用 `createServerTestSandbox` 在创建测试目录前解析真实路径，沿用产品的 Git 祖先判断。跳过工作树、只读和不存在的目录。候选耗尽时报告原因。Unix 默认先尝试 `/var/tmp`，避开其他任务会短暂创建 `.git` 的 `/tmp`。
  - 原 `sessions.test.ts` 的 5 个失败在第 3 分片复验通过。111 文件候选的三片分别通过 4,428、4,193、4,323 项，共 1,061 个不同文件、12,944 项，首跑失败 0 个。`test-environment.test.ts` 覆盖普通目录、Git 指针、真实祖先、不可写与清理。
- [ ] **G46 稳定时序和资源释放。** 沿用 `scripts/quality-gate/agent-flow/live.ts` 的中断校验、`scripts/quality-gate/desktop-smoke/execute.ts` 双端口检查和 `scripts/quality-gate/mock-llm/scenarios.ts` 的项目隔离。分别注入端口占用、服务迟到、子进程提前退出、取消后才到达的成功事件。等待实际 ready、退出或有界超时，检查子进程、监听器、临时目录和环境恢复。`server-test-flakes.ts` 保留第一次失败，单跑转绿只用于定位。
- [x] **G46.1 接入索引回归。** `0c3f16dbc` 让 `check:policy` 覆盖轻量语料，`change-policy.ts` 对索引实现、语料、基准和验收脚本选取独立进程的万会话测试。单独文档变更跳过该专项。`33224e5df` 在夜间作业直接执行既有测试文件，兼容缺少 `check:local-index` 快捷命令的旧候选。合成后 12 项断言通过。
- [x] **G46.2 处理回放差异。** 实跑 21 个场景，`drift.md` 的 63 处工具清单差异均为新增 `CreateSessions`、`ListSessionModels`、`ScheduledTask`。其中 30 处涉及 33 次调用，移除工具 0 个。`replay.test.ts` 用已有录制验证缺少实际调用的 `Grep` 或结果 ID 错配返回 400。仅替换未调用的 `Glob` 可回放，报告列出增删项与实际调用。
- [x] **G48 验证选检能落到用例。** `selection-regressions.test.ts` 逐项核对共享执行器、独立专项入口、移动测试、文档、跨区改名、删除和隔离测试。验证 `selectedBy`、实际参数及缺少必测行为的 JUnit 回执。单改共享契约选择 policy、provider 和 chat。在新旧样本重放中，候选同时删除专项规则与断言时，由基线样本拒绝。
- [x] **G50 精简 CI。** 复用 `pr-quality.yml` 中记录 Bun 版本、缓存下载和根目录冻结安装的三个锚点。共去掉 10 处重复定义。归并前后解析得到的 19 个作业、145 个步骤及全部表达式逐项一致。桌面、手机、适配器和原生工具链继续按各作业准备。
- [x] **G51 精简规范。** [仓库规则](../../AGENTS.md)保留授权、执行边界、数据保护与区域入口。[贡献指南](../internals/contributing.md)与[英文版](../en/internals/contributing.md)对照日常选检、外部贡献、维护者直推和发版候选。命令映射引用 `local-checks.ts` 与包脚本，界面验收沿用 [DESIGN.md](../../DESIGN.md)。
- [x] **G52 标示历史适用范围。** [工作区集成账本](workspace-integration.md)保留 Bun 1.3.14 等当时的环境与缺口，[本地交付清单](backlog-delivery.md)保留各候选测试范围。[现行入口](README.md)指向 `packageManager`、实际选检和接手任务。提交时按 [PR 模板](../../.github/pull_request_template.md)附当次证据。
- [x] **G53 用行为替换文案断言。** 两个必需作业核对依赖和表达式。技术判定与审批回查分别重放覆盖缺席、等待中、成功、失败、取消和跳过。普通注释可以提及覆盖，新增等待或让覆盖结果干预必需判定时测试失败。继续拒绝非法选择标志。

## 集成与交付验收

`967d064e3` 的覆盖统计以最外层 Bun 最终摘要核对文件数，`79200f09c` 让服务端分片复用同一解析。纯类型文件按对应提交或工作区的实际编译结果另列。枚举、值导入、条件分支及无效源码缺失 LCOV 时仍会失败。覆盖脚本 68 项、CLI 安装 35 项、Azure 协议 24 项通过。

- [x] **G38 覆盖与测试结果逐项对账。** `b590d9b76` 到 `06b2cc158` 的增量为 20,111 / 20,904 行，根进程退出 1。涉及的 `nativeAgentRuntime.crossExit`、`projectDirectories.ioStall`、`scheduledTaskFileLock`、`sessionService.runtimeSelection`、`traceCapture.bounds` 在首轮候选逐个及同进程均通过 87 项，退出 0，同进程峰值 RSS 365,836 KiB。
  - 首轮采集根进程退出 1，无信号，5 项失败、2 个测试间错误。重连的 2 项收到多余的旧配置确认。新增用例复现服务商已删除、异步读取期间切换两种情况，`syncCliRuntime` 在确认前检查服务商、选择和连接状态。另 3 项来自 `sideQuestion.integration` 和 `ultracode` 超时，按原时限单跑和合跑都通过 14 项。
  - 服务端和覆盖率共用 Bun 最终摘要解析。首轮重放识别全部 1,061 个文件，保留退出码 1，增量 350 / 354。缺少 LCOV 时，按差异目标读取 `.ts` 源码，仅将转译后无输出的文件单列。值导入、枚举、死分支、读取或转译失败仍要求覆盖证据。
  - 最终采集 1,061 个文件，根进程退出 0，无信号，12,976 项通过、80 项跳过、0 项失败。与分片相差的 32 项用 7 个文件复验，`TRANSCRIPT_CLASSIFIER` 关闭时通过 11 项、开启时通过 43 项，两次均发现 48 项。
- [x] **G40 首批集成验收。** 用 `PR_BASE_REF="$BASE_SHA" bun run check:impact --json` 选出 14 项。104、106、109、111 文件候选的选择一致，PR 模式要求 CLI core 维护者批准和标签。下批在基线、依赖或输入变化时重新选检并复核差异。
  - 111 文件候选运行 `COVERAGE_BASE_REF="$BASE_SHA" bun run check:coverage`，五组通过，耗时 1,930 秒，峰值 RSS 4,324,716 KiB。24 个文件的增量可执行行命中 370 / 370，未测 0，`src/types/message.ts` 仅含类型。`src/tools/` 和 `src/utils/` 的整体行覆盖率分别为 43.60%、47.78%，低于 60% 目标，共 5 项指标差距。
  - 策略 1,357 项通过、12 项 Windows 用例跳过，隔离清单为空。复用本批相同输入的微信等适配器 1,331 项、移动 1,852 项及 H5 导出、桌面 13,538 项及生产构建、持久化 36 组、harness 99 项及必需审计、万会话 12 个断言。桌面 39 项跳过。
  - 重连修复后 provider 44 文件、聊天 4 组通过。agent-flow 9 项、mock 32 项、回放 21 项通过，1 项平台跳过。WSL 首次打包缺少动态库，指定本机配套库目录后 Linux 原生检查、目录包静态检查通过，Electron 1,821 项通过、34 项跳过。Swift 仅适用 macOS。品牌、上游内容、发布门面、站点构建和 207 项站点检查通过。本机缺少 `actionlint`。
  - 主线前进后，用 `baec7cba6a706dcdbff4ad634baa05c08b002966` 做隔离试合并，候选 `286ee877761110b7b39250f5e7715a33b56283b2`。主线已含 `Dirent` 修正，差异为 110 个文件。保留主线的必测行为导出，合入重复文件检测与基线重放。复验 14 项选检结果、基线行为和策略检查，1,437 项通过、12 项跳过。重建类型基线，输入 4,096 → 4,100，移除 0 个，诊断 2,246 → 1,636，新增 0 条。覆盖率数据对应上方 111 文件候选。
  - 交付时核对 `git diff --check`、暂存和未暂存差异、新文件与实际测试 SHA。已授权直推时核对远端 SHA 和后台 CI，指定 PR 时核对 head、base、测试 SHA、审核和门禁。

集成线在 `6dac0f612` 逐个复跑上述五文件，再以同一进程隔离合跑，两次各通过 87 项。较早的 35 文件批次没有增量可执行行。首轮独立候选的策略检查通过 1,342 项，12 项 Windows 专属跳过。

合并候选 `4be369934` 相对 `baec7cba6` 选中 15 类检查。与 G36 独立候选的范围分别记录。每次按推送起点用 `COVERAGE_BASE_REF="$BASE_SHA" bun run check:coverage` 核对首败、文件数、未测行、退出码、信号和资源数据。主线 CI 核对三个服务端分片、五组覆盖和实际运行的 Swift 作业。正式安装升级另取同批制品验收。

合并后的完整覆盖重跑记录如下。

- `75891bcca` 首次采集时，桌面代理在监听端收到连接前就开始关闭，客户端等待超时。团队请求模块已有发送测试，根进程的 LCOV 行命中为 0。单文件复现两项问题后，`89cdc0f7b` 等待回环服务端接收连接，并通过回显确认已接通的取消场景。在原时限下重复关闭 40 次、取消 20 次，全部通过。
- `e3160aacb` 在手机端完成草稿和附件解码后再启用连接。原有启动代码在四个异常样本中均未按约定拒绝。使用隔离 Chromium 复验两种截断数据，每次原生桥只收到一次启动失败，保留原草稿，业务读取 0 次。正常启动后验证设置搜索、会话切换及打开文件。
- `08b8e6f89105425be773f104e9c0c75befa829ec` 补齐团队请求恢复、手机标签和项目命令的回归。按 `baec7cba6` 运行五组覆盖，103 个文件命中 2,426 / 2,450 行（99.02%）。同一份 LCOV 从 `18e411ea9` 累计计算，114 个文件命中 2,794 / 2,818 行（99.15%）。根测试 13,051 项通过、81 项跳过，适配器 1,341 项通过，桌面 13,812 项通过、39 项跳过，三个进程均正常退出。工具与通用模块整体行覆盖分别为 43.60% 和 47.84%，仍有五项指标低于 60% 的长期目标。

## 专线与真实环境

专线登录曾按旧的四项权限发起授权，测试也照着这四项模拟成功，后台却要求六项。#63 已修正请求，并用独立的后台配置快照核对桌面实际打开的授权地址。

- [x] 在 `b590d9b76` 加当时改动的隔离副本运行策略、provider 和聊天专项，5 项 Windows 安装器用例按环境跳过。只跳过专线授权检查、其余 55 项通过时，门禁准确指出缺失用例。
- [x] 将新请求退回旧四项，保留六项独立预期，授权地址检查失败。恢复后新登录和旧账号续用通过。单改聊天执行器触发聊天专项，单改共享执行器触发两项。专线改动仅搭配快照或无关团队测试会提示缺少相关回归。
- [ ] **G55 专线负责人核对注册变更。** 从后台取得脱敏配置，与 `src/server/__tests__/fixtures/echoflowsihub-oauth-app.json` 比较应用标识、回调地址和权限。另查后台启用状态、启动地址、分组与自动建 Key。快照中的必需权限为 `profile`、`email`、`channel:read`、`usage:read`、`balance:read`、`offline_access`，关闭 `models:read` 和 `inference:invoke`。以后台为准独立更新快照，`src/server/services/echoFlowSiHubOAuthConfig.ts` 和 `echoFlowSiHubOAuthService.ts` 的 `start` 负责构造请求。
  - `echoflowsihub-app-oauth.test.ts` 捕获 Electron 打开的网址，重放旧四项、缺一项、多一项、单次换码、旧账号续期和重启后取渠道。获准测试账号核对真实登录、渠道、模型和计费页，保存配置日期及脱敏结果。
- [ ] **G58 发布负责人关联回执。** 先用离线 fixture 复验 `desktop/scripts/verify-desktop-upgrade.ts` 的 `freezeUpgradeRelease`、`verifySmokeReports` 和 `release-desktop.yml` 的草稿回执。按候选与工作流 SHA、run、attempt、上一正式版、目标、包名和摘要关联。混入旧 attempt、同名换包、缺目标、重复附件或摘要不符应阻断。按[版本治理清单](v077-change-governance-plan.md) T14～T19、T21～T24 复用现有校验器与证据。
- [ ] **G56 Windows 原生验收。** 同批真包和授权环境就绪后按 T22 先 ARM64 再 x64，以普通用户覆盖双目录、共存、旧端占用、迁移中断和重启恢复，补跑 PowerShell 用例。核对原数据、历史会话及 `result.json`、`inventory.json`、`upgrade.json`。
- [ ] **G57 六目标升级。** 复用 G56 的两行，补齐 macOS 与 Linux 各 x64、arm64。按 T23 逐项核对新装、升级、中断恢复、重启、历史与签名策略。用 G58 校验六份 smoke 与实机回执，换包重验受影响目标和整批一致性。公开附件与更新源按发布授权及真实发布结果核对。

## 按效果取舍

- [ ] **G59 从现有报告取数。** 用 `report.json`、`flaky.json`、JUnit、覆盖报告和故障记录，按候选、检查、执行环境汇总首败、复跑、跳过、漏检、误报与耗时。相同输入重复执行单独计数，人工复核首败原因。缺数据标未知，区分总墙钟耗时和各检查耗时之和。
- [ ] **G60 用同一批变更验证精简。** 选纯文档、专线、共享执行器、索引、跨端协议各一个差异，固定依赖和环境，对比精简前后的选检、故障拦截、重复次数及耗时。先在隔离副本移除成本最高且覆盖完全重叠的步骤。出现漏检、证据缺失或阻断语义改变时撤回该项精简。
