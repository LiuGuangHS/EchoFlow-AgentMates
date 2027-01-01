---
title: EchoFlow AgentMates 全局负担与兼容层治理
nav_title: 全局减负
description: 以多端消息、会话保留、迁移、启动和打包的复现结果确定改造顺序、兼容边界和验收条件。
order: 19
---

# EchoFlow AgentMates 全局负担与兼容层治理

真实 CLI 执行一次写文件操作，三个客户端同时订阅时，服务端只向其中一个发出工具完成事件。保留天数改为 0 后，历史为空的会话仍能导出新问答。慢盘、历史裁剪和多层重试也会改变恢复结果或实际发送次数。先消除这些用户影响，再减少重复读写、常驻对象和首屏依赖。

本次审计固定在 `06434110111ded9bc32ee562c6ec600a8f42596f`，Bun 1.4.3、Node 26.15.1、Linux x64。路径和行号指向该基线。**复现**使用真实入口、原函数或隔离片段配合假数据，**静态**表示调用链与触发前提已核对，**对照**表示只在临时副本或内存中调整被测路径。下文的改造和验收均为待办。实际用户发生率、各平台耗时和发布包净收益还需候选实测。

## 减重收益与阅读入口

| 当前代价 | 已复现的开销 | 对应改造 |
| --- | --- | --- |
| 同一次模型请求重复发送 | 离线模拟上游持续返回带 `x-should-retry: false` 的 503，SDK 与本地代理合计向上游发送了 66 次。传递并执行停止指令后只发 1 次 | 第 5 节，统一实际发送预算 |
| 普通会话触发全局工作 | 协作文件已有 100 个成员时，一轮普通聊天触发 14 次整表序列化。桌面通知关闭时 50 条结果仍产生 103 个请求 | 第 2、6 节，按组、版本和消费者更新 |
| 大历史恢复和搜索 | 合并 2,000 行聊天记录时匹配 2,001,000 次。对 135 份 Trace 冷搜索，限制返回 1 条仍可能触发 `HISTORY_BUSY` | 第 7、8 节，按身份定位、同版本合并读取 |
| 迁移和磁盘 | 连搬三次同一附件在新根出现 2、4、8 份。搬迁 100 个 4 KiB 文件累计写出约 23.7 MiB 事务日志 | 第 3 节，区分活动、归档和临时副本 |
| 首屏依赖 | 推迟加载后，完整 Agent 和技能目录会拉回 1,692 个仓内模块。继续精简读取，三个目录并发完成时由 1,741 降到 832 个，源码进程累计耗时中位数 2,382.5→1,151 ms | 第 15 节，以目录可用和首次打开管理页共同验收 |
| 分发与旧实现 | 桌面五项渲染依赖移出生产清单，Linux x64 压缩前少收 141.47 MiB。19 个无引用占位合计 26,524 B，与 8 个闲置品牌函数同时去除后通过定向用例 | 第 15 节和兼容清单，优先查重复分发，清占位降低维护成本 |

- 执行链见[会话事件](#1-服务端事件与活动状态)、[协作留存](#2-会话保留与协作写入)、[配置和历史](#4-cli-配置命令与工具能力)、[模型与账号](#5-模型请求回退与用量)、[任务与调度](#6-任务团队定时与通知)。
- 数据和终端见[搬迁](#3-数据搬迁日常启动与迁移证据)、[聊天](#7-桌面聊天和历史恢复)、[索引](#8-会话目录全文索引与-trace)、[工作区](#9-桌面工作区窗口与持久化)、[桌面进程](#10-electron-进程更新和本地运行时)。
- 跨端见[手机](#11-手机共享工作区与-h5)、[IM](#12-八个-im-平台)、[远程与原生操作](#13-远程连接工作区服务与原生操作)、[扩展及辅助面板](#14-扩展市场和辅助面板)。
- 工程治理见[启动对照](#服务端从启动到第一次打开输入框)、[并发目录实测](#输入框并发读取和斜杠命令的组合对照)、[桌面分发](#桌面打包清单的最大候选)、[门禁与发布](#16-质量门禁站点与发布)、[可先清理](#可先清理的内部实现)、[迁移后精简](#先把反例迁到真实入口再收掉旧副本)、[需保留或决策](#必须保留或单独决定的边界)。

## 第一批要消除的用户影响

先并行处理三处可以直接造成数据残留、丢失或重复发送的路径。每组先把同一反例固定在当前入口，再在临时数据上验证修复和恢复。

- **保留与多端**。每个运行实例只处理一次输出。协作、Trace 和提示快照沿用回合保留设置，后续请求继续保护曾禁录的内容。用允许记录、禁录、侧聊和重新启用四组输入验证文件、搜索与导出。见第 1、2 节。
- **持久化与恢复**。既有写入者按提交顺序排空，故障后区分已写、未写和结果未知。用相同历史比较 ID、选择器与文件路径恢复。迁移、配置、任务和 IM 可按各自文件并行做失败保护。见第 3、4、6、12 节。
- **发送与重放**。调用方和代理共享一个发送预算，明确的终止指令先于快速模式与模型切换。对已接受或消费未知的操作只查询原执行者。见第 5、10、13、16 节。

| 触发 | 基线行为 | 先改的归属 | 验收 |
| --- | --- | --- | --- |
| 同一会话的多个 WebSocket 客户端 | 真实 CLI 执行一次 Write，2、3 端均仅有 1 端收到工具完成。只发分片的模拟 CLI 下，多端全部漏收 | 每个 CLI 进程实例只推进一次流状态，再投影给各端 | 每个有权接收的客户端各一次，审批、结果和停止顺序正确 |
| 临时侧聊、会话保留改为 0、单独关闭 Trace | 历史为空仍能导出新问答。官方登录模式下关闭侧聊后还能导出父会话内容。单独关闭 Trace 后老进程仍写新请求 | 回合保留设置约束每个写入点，运行中收紧立即生效，恢复采集前核对上下文来源 | 禁录内容在当轮和后续导出中均不可见，临时侧聊无持久成员，交付回执可恢复 |
| Windows 主动换数据根 | 写入待处理交接后才发现平台原生停写证明未获资格，模拟连续三次启动都被阻断 | 在停任务及创建交接前检查平台能力 | 受阻平台无新请求，旧请求按消费证据恢复 |
| 配置写入失败、换项目、遇到新版本 | 写失败仍可清旧值，第二个项目可能跳过，版本 12 可被写成 11 | 目标写成功、源字段清理和版本推进由同一迁移步骤负责 | 故障可重试，未来版本停止写回，项目互相独立 |
| 同文重复、热恢复、控制请求冷启动、长工具断线 | 思考丢字、合法正文消失、任务观察遗漏、运行中被判空闲 | 回合持有身份和活动状态，页面只投影 | 网络重放去重，合法重复保留，最后一个订阅者离开后运行任务继续 |
| IM 新建失败、清空失败、并发同名附件 | 原绑定消失，清空提前报成功，两个文件引用指向同一份内容 | 会话绑定和附件发布均在确认后生效 | 原绑定可继续使用，失败有准确回执，附件逐一读回 |
| 慢速手机网络、模型持续过载 | 轮询可一直取消前一个请求，备用模型可反复切回自身 | 读取由连接实例调度，执行切换由回合控制 | 慢请求能完成，自动回退有界，已接受或结果未知的操作保持原归属 |
| 慢盘、写入失败或长历史 | B 先于 A 落盘，失败重试还可能只剩 B。按 ID 和选择器恢复会丢保留段或选错分支 | 既有写入者串行排空，分块和整行共享选择规则 | A→B 顺序正确，写入失败可恢复，三种恢复入口对同一历史结果一致 |
| 清理任务、依赖文件读取失败 | 旧快照清空刚加入的待办，前置损坏仍会自动放行 | 锁内条件清理，调度只接受完整快照 | 新增和隐藏项保留，读失败等待重查，合法删除仍解除依赖 |
| 创建、删除和批量索引交错 | 新会话短时消失，删除后子日志重新出现，搜索提前报就绪 | 路径版本、父子身份和批次水位共同判定 | 写后可见，删后不再展示，最后一个批次完成才 ready |
| 进程仅报错、更新窗口丢失、设备操作后撤权 | 旧进程仍活着就启动替代者，更新准备后服务持续不可用，已建会话被标为可重试 | 原进程实例和已接受操作共同决定恢复方向 | 确认退出再替换，结果未知禁止自动重放 |
| 换号及续签、跨请求重试、门禁预览 | 迟到续签覆盖新账号，代理丢弃停止重试指令，允许在线的 baseline 或 release 预览可进入在线执行器 | 账号版本、请求预算与准入判定分别由单一入口执行 | 旧账号无回写，终止型失败只发一次，预览执行器调用为零 |

## 共同结构与施工顺序

沿用[执行与数据归属](../internals/execution-boundaries.md)、[运行时开发计划](runtime-development-plan.md)、[运行时验收矩阵](runtime-parity.md)和[存储归并契约](storage-convergence.md)。执行前选定唯一 binding，沿用已有 RuntimeHost、ConversationService 和会话写入者。已有工具结果、审批、交付及消费凭据始终绑定原执行者。

```mermaid
flowchart LR
  clients[桌面、手机、IM、定时任务] --> admission[准入与执行绑定]
  admission --> owner[按绑定选定的运行时或旧 CLI]
  owner --> events[每个进程实例只消费一次输出]
  events --> deliver[按订阅端能力投影]
  owner --> persist[绑定对应的会话写入者]
  events --> projections[协作、摘要和索引]
  admission --> policy[保留设置与上下文来源]
  policy --> persist
  policy --> projections
  policy --> traces[Trace 和提示快照]
  events --> activity[活动与审批快照]
  persist --> reads[按身份和版本读取历史]
  projections --> reads
  reads --> clients
  activity --> clients
  deliver --> clients
```

| 顺序 | 可并行的工作 | 共享文件与交接条件 |
| --- | --- | --- |
| 先固化反例 | 服务端多连接和保留策略、Windows 交接、CLI 迁移、IM 失败和慢手机分别独立复现 | 固定本页输入和当前错误结果。真实入口用例覆盖失败、恢复与重启，保留已有旧数据回归 |
| 修复归属 | 同步推进事件消费、迁移、IM 发布和 CLI 回退。移动端先改轮询与换址 | `ws/handler.ts` 由一人整合，先单次翻译，再合入活动、回合保留、审批及旧协议。`storageMigration.ts` 由一人维护事务和清理，平台预检在既有准入入口接入 |
| 缩小读写 | 索引维护者提供带版本的摘要、活动和定位结果。桌面、移动、IM 分头接入。团队和调度复用同一份状态 | 同一执行绑定沿用原写入者。旧 CLI 在 `src/QueryEngine.ts:803、809` 自行写入与刷新，服务端按契约处理元数据和投影。`chatStore.ts` 先统一身份和生命周期，再优化缓存及视图。旧主机和未知版本有单独回归 |
| 缩小启动与产物 | 输入框使用轻量目录，工具执行与展示解耦、设置页和手机资源按入口加载、更新与构建重复工作归并 | 用相同入口、数据和参数复测。分开记录冷启动、首次使用、内存、安装内容及构建时间 |
| 退役评审 | 无生产引用的实现、只供旧测试的分支、仍有外部消费者的旧协议分别核对 | 内部死代码迁完回归后删除。公开入口、旧数据、安装交接或执行引擎退出需单独决策和验证，已接受工作继续由原执行者收尾 |

### 并行分工和验收顺序

与[内核开发计划](runtime-development-plan.md)、[模块重构计划](v0.9.0-plan.md)、[既有升级治理](v077-change-governance-plan.md)和[门禁计划](quality-gate-plan.md)共用任务归属。下列代号沿用内核计划。先在各自入口补失败反例，按文件归属合并，最后做交叉验收。

| 负责范围 | 先交付的边界 | 依赖与交叉验收 |
| --- | --- | --- |
| 内核、会话、主聊天与协作（N、S、U、A） | 一次事件消费、回合保留资格、活动与审批快照 | 由 `ws/handler.ts` 的同一维护者接入。CLI、原生、后台控制三条路径与 0、1、2、3 端连接交叉。多端读同一回合不会增加持久化次数 |
| 会话、CLI 与上下文（S、L、C） | 写入与恢复顺序，完整性、身份及版本化读取 | `sessionStorage.ts` 先修写入，再用同一批完整和截断历史测恢复。`sessionService.ts` 接入后，桌面、手机、IM 复用摘要和按需读取 |
| 模型、官方运行时与工具（P、R、T） | 请求次数、账号版本、工具能力和已接受结果 | 先测终止型错误、取消、并发换号及禁用能力，再连接第 6 节的调度和委派。以实际发送次数及最终回执验收 |
| 协作与桌面（A、W） | 任务完整性、标签和资源生命周期 | `chatStore.ts` 集中维护真实事件与历史合并。团队、待办、宠物、终端和通知读同一活动证据。测隐藏、换页、清空及崩溃 |
| 移动、远程与 IM（M、I） | 设备连接、交付锚点、换址和重试 | 可先修各端生命周期。会话精简接口上线后再降请求量。用旧 Android、旧 IM 握手、断线和结果未知验证 |
| 构建升级与桌面（G、W） | 迁移预检、进程退出、离线门禁、打包收集 | 可独立推进平台预检与 dry-run。打包先核五项依赖，再查实际产物。退役与旧格式写入另走兼容评审，测既有六目标升级链 |

### 证据范围

20 个专项覆盖 CLI、会话写入、存储、服务端、索引、调度、模型代理、账号语音、运行时、扩展、聊天、工作区、辅助面板、Electron、原生操作、远程、手机、IM、门禁和交付。5 个独立复核任务检查生产前提、旧客户端和构建消费者。另有 4 个专项验证设置首屏、代理留存、IM 空转和旧实现替代，共 29 个并行或分批执行的代理任务。重复发现按同一调用链合并。实验使用临时用户目录、模拟凭据和合成数据。长耗时、容量、线程数与次数沿用各自输入。静态路径和测试专用入口分别记录。尚待候选阶段验证的项目包括真实设备、安装升级、打包压缩、跨进程故障和实际用户分布。完整门禁及发布验证留给对应流程。

## 1. 服务端事件与活动状态

### 一份流被多个客户端重复推进

[WebSocket 处理](../../src/server/ws/handler.ts) `1273、2401、6563、6825、6843、7855、7879` 和 [CLI 输出分发](../../src/server/services/conversationService.ts) `2653、2694`。每个连接注册回调，每个回调都写同一个工具分片缓冲区。输入 JSON 被重复拼接，停止帧又会先删除共享状态。审批、工具结果、回合完成仍可能正常到达，单看最终回复会漏掉故障。

| 复现 | 基线 | 隔离对照 |
| --- | --- | --- |
| 真实 Server、`bin/agentmates`、Agent 循环与 `Write`，`NODE_ENV=production`，禁用测试回放。每组用独立工作目录和回环模拟模型。审批前核对目标不存在，首端同意后逐字读回文件 | 1、2、3 端的 `tool_use_complete` 计数依次为 `[1]`、`[0,1]`、`[0,1,0]`。接收端随连接顺序变化。每组上游只发起一次工具调用，收到一次工具结果。每端都收到审批、结果与最终回复 | 在原会话观察者中单次翻译再分发，完成事件变为 `[1]`、`[1,1]`、`[1,1,1]`。审批、工具结果和回合结束仍每端各一次，文件内容正确 |
| 扩展 [side-chat 测试](../../src/server/__tests__/e2e/side-chat.test.ts)，本地回环 Server、真实 WebSocket、仓内 `mock-sdk-cli.ts` 发一次带 JSON 参数的 Read，首端同意 | 1 端各 1 次 `tool_use_complete`，2 端和 3 端全为 0。每端的审批、结果、回合完成各 1 次 | 由已有 `bindSessionTurnObserver` 消费，复用 `forwardCliMessageToSessionClients`，1、2、3 端均各收一次完成、审批、结果、回合结束 |
| 在上述模拟 CLI 补入 `message_start` 的消息 ID、`message_delta`、`message_stop` 和同 ID 的完整 `assistant` 工具帧，模拟 `src/services/api/claude.ts:2167、3238` 的延迟提交 | 1、2、3 端合计均只收到一次完成。`src/server/ws/handler.ts:6624、6875` 的待补工具块只能被一个回调取走。多端时接收者取决于回调顺序 | 两种帧序列在单次翻译后各端均收到一次。补齐帧序列的 3 个客户端均各收两次增量、一次工具完成、一次审批、一次工具结果和一次回合结束 |
| 原函数回放，多端初始化与子 Agent 帧 | 3 端触发 3 次元数据更新及占位清理。部分工具帧仅首端成功 | 初始化各一次。嵌套流也需按 `sessionId + streamId` 独立验证 |
| 先打开历史 WS，再由控制请求启动 CLI。`src/server/api/sessions.ts:603`、`ws/handler.ts:2788、6475、6542` | 已有客户端使后台观察者跳过任务处理，先前连接又无回调。注入 `task_started` 后任务未登记 | 单一观察者下任务登记成功，已有客户端收到通知 |

用进程代际决定何时注册和解除观察者，连接只维护订阅集合。保留预热静默、Stop、上一输入归属、清空后的 transcript epoch、持久化前后订阅校验。按连接处理宠物视图、媒体引用、权限实例和回放。一个连接投递失败不得影响其他连接。复验回合中重连、无端后台任务、新旧 CLI 交替和中途审批。

### 活动状态应由真实运行任务产生

下表路径相对 `src/server/`。

| 触发与证据 | 治理及验收 |
| --- | --- |
| 复现。`ws/handler.ts:787、869、889、933、969、1623、1754、7336、7380`。伪宿主保持自主工具运行，`engineOutputs` 已有实例，通用判定仍为 idle，断线 30 秒触发关闭。断开后才来的审批沿用短计时器，断开前已有审批时为 31 分钟 | 同一运行中、等待中、终态快照服务于断线、归档、回滚、手机、待办与防休眠。运行完成才进入空闲宽限，首次未答审批建立独立上限，后续审批保持原上限 |
| 复现。`services/conversationService.ts:1858、2364` 每次查审批都扫描所有进程，`ws/handler.ts:909、958` 又逐会话调用。8、32、64 个空闲进程分别遍历 64、1,024、4,096 次 | 批量生成 lead 到 worker 的待决索引。保留父进程替换、孤立 worker、相同请求 ID 不同实例的消歧 |
| 静态。`api/sideQuestions.ts:29`、`services/sideQuestionService.ts:58、66、96、101`。纯 HTTP 旁问能独立拉起 CLI，已有 pending 登记、finally 清理和 `services/powerActivityRuntime.ts:50` 防休眠。`ws/handler.ts:787、7389` 的逐会话断线判断遗漏该状态。问题 ID 每会话限 1,000 条，外层映射还需核对释放 | 断线判定复用该会话的 pending。验证首个 idle 早于请求、断线、DELETE 先于 POST、终态清理 |
| 复现。`ws/handler.ts:2303、5945、5988、6095、6124` 只在第 1、3 轮生成标题，10 轮后仍留 10 轮素材，流式和整块回复可同时留存。`services/titleService.ts:24、102` 实际只用有限输入 | 仅对有资格的轮次采集、按身份去重并截取，最后一次采样后释放，保留异步保存和禁录期间的标题保护 |
| 复现。`ws/resumableStreams.ts:29、176、178、202、265` 用字符串长度记字节且至少留一帧。上限 4,194,304 B，仍可续传 4,500,042 B 和 9,000,042 B 的中文单帧 | 入队与 ACK 都按 UTF-8 长度记账。单帧超限实时送达同时记录缺口，断线后走已有缺口恢复。测中文、emoji、3 分钟续传及超限终止 |
| 静态。`api/conversations.ts:119、140、152` 旧 REST POST 返回 queued，stop 只重置旧标记。独立 Map 和 `ws/handler.ts:434、800、6283` 的状态可分离，宠物仍用 GET。`services/sessionTurnEvents.ts:20` 与 `services/runtimeTurnOutput.ts:92` 可为同一增量产生两类帧 | 旧状态向现有活动快照投影并随会话释放。精简冗余文本须按能力协商，旧 REST 写入口退役另议。保留 runtime 序列、WS 序列和旧 GET |
| 静态。`src/server/api/sessions.ts:1803` 完整状态已有 `init.slash_commands` 时仍先读磁盘技能目录。usage-only 已跳过。`ws/handler.ts:7797、7814` 成功通知 Promise 随会话保留，`services/sideChatRegistry.ts:164` 已关闭条目仍占完整对象 | 仅取计数的 inspection 路径在 `init.slash_commands` 缺失时才查目录。`src/server/api/sessions.ts:1659、1691` 返回完整列表时保留技能合并与描述补齐。拆开在途写入和已完成凭据，关闭侧聊只留必要的拒绝旧请求标记。复测相同通知重放及关闭后重连 |

## 2. 会话保留与协作写入

[协作宿主](../../src/server/services/sessionCollaborationHost.ts) `73、82、110、296、315` 把回合结果最多 8,000 个字符传给[协作服务](../../src/server/services/sessionCollaborationService.ts) `210、226、1046、1127、1201、1235`。独立会话也创建成员，结果随 `session-collaboration/state.json` 落盘。对照[会话记录设置](../desktop/settings.md)和 `desktop/src/i18n/locales/zh.ts:693` 的临时对话约定。

### 真实 CLI 下的四组验证

通过 `bin/agentmates` 派生 CLI，`NODE_ENV=production`，用假账号和仓内[回环模型](../../scripts/quality-gate/mock-llm/server.ts)。把唯一标记分别放入用户输入、模型回复和项目 `CLAUDE.md`。对照自定义直连服务商和官方登录模式。后者在临时目录装入模拟授权，模型流量全部发往本地模拟服务。每轮确认模型收到一次输入、客户端收到回复，再核对历史、全文搜索、协作文件、Trace 列表、原始导出与提示快照。

| 操作 | 观察结果 | 隔离对照和约束 |
| --- | --- | --- |
| 在有历史的父会话打开侧聊，回复后关闭。默认启用 Trace | 两种模式的侧聊历史都为 0 条，协作文件里仍有回复。自定义直连的侧聊未见 Trace 或提示快照。官方登录模式下，列表可见独立 CLI UUID，`GET /api/sessions/{uuid}/trace/raw` 返回 200，包含侧聊提问、回复、父会话提问和项目上下文。提示快照也有项目上下文 | 在官方登录模式跳过侧聊的持久协作登记，并显式将 Trace、快照标记设为 0。关闭后未发现该侧聊的持久成员、提示快照和列表项，导出返回 404。父会话继续完成下一轮 |
| 保留 365 天时先聊一轮，按桌面顺序预览、改为 0、执行清理，在原会话继续并另建会话 | 预览与执行各 1 个文件，0 个错误。官方登录模式下，两个新回合均无正文搜索结果，协作文件和原始 Trace 均有各自的新内容。新会话仍有项目快照。自定义直连新会话也有 Trace 与协作回复 | 临时限制协作写入，对 Trace 和快照只改启动环境。新会话的三处标记均消失，原进程仍写新 Trace。按 `src/utils/sessionStorage.ts:1275` 的禁录条件在采集与落盘前复核，等待设置生效后原进程的新标记也消失。此前允许记录的内容仍在旧 Trace 中 |
| 保留天数维持 365，只通过 `PUT /api/traces/settings` 关闭 Trace，GET 读回 false | 官方登录模式下，新会话导出 404，已运行的 CLI 下一轮仍把新提问和回复追加到原 Trace。关闭 Trace 后启动的会话仍生成提示快照 | `src/server/services/conversationService.ts:3551` 给已启动进程的开关优先于磁盘设置。在 `src/services/api/traceCapture.ts:285、292、3001` 临时复核采集及写入设置，旧内容可读，新标记消失。正式实现用设置变更通知和版本校验，避免逐帧同步读盘 |
| 在采集与写入已复核开关的副本中，原会话按 `365 → 0 → 365` 各发一轮 | 仅按当前开关检查时，第 2 轮结束后 Trace 中没有该轮标记。第 3 轮恢复采集，完整请求携带之前的上下文，第 2 轮的问答重新出现在导出中 | 临时按 CLI 会话 ID 持续停录带有禁录历史的原始请求及提示快照。第 2、3 轮标记均未进入 Trace，第 3 轮普通历史可查。另建干净会话时历史与 Trace 均正常。恢复采集以能排除禁录内容为条件，须覆盖压缩、分叉及重启 |

`src/server/api/sessions.ts:364` 提供独立的 Trace 导出。`src/utils/cleanup.ts:220、267、308` 处理主记录和指定子目录，遗漏会话目录顶层的提示快照。保留天数改为 0 后，普通搜索对旧回复的命中数由 1 变为 0，临时数据库和 WAL 仍能检出旧标记。按归属分别核对可见性与物理残留，保护已归档记录、共享目录、外部原件和交付状态。

### 写入来源和补充反例

- **侧聊删除复现**。模拟 CLI 让回复回显临时侧聊和父对话中的测试文本。首轮协作文件存入 793 个字符。侧聊关闭后仍有 856 个字符，删除父对话后仍可检出两种标记。同期侧聊消息接口为空、项目目录没有侧聊 transcript。只断言历史接口会漏检。
- **普通会话复现**。独立新会话在保留 365 天和 0 天时都落下 69 个字符的模拟结果，后者 `sessionService.shouldPersistSession()` 已返回 false。只在回合结束时检查设置的对照仍让 `0 → 365` 泄漏本轮文字。进一步让输入和终态共同约束，`365 → 365` 保留，`0 → 0`、`0 → 365`、`365 → 0` 均无该轮正文，四组均保留完成标记。临时侧聊绕开持久协作登记后，关闭前后均无侧聊成员。
- **按桌面设置的调用顺序复现**。`desktop/src/pages/settings/SessionRetentionSettings.tsx:77、87、106`、`src/server/api/settings.ts:216`。临时目录发一轮后，依次 POST `/api/settings/session-cleanup` 预览、PUT `/api/settings/user` 写入 `cleanupPeriodDays=0`、POST 执行清理。GET 读回 0，预览和清理各 1 个文件、0 个错误。旧回复仍在协作文件，下一新会话也写入新标记。临时改为检查输入与终态后，禁录新会话无正文，但旧标记仍在。另一个进行中的回合先后保存 `365 → 0 → 365`，两端点检查仍会保留本轮结果。
- **入口差异**。`src/server/services/conversationService.ts:850、1145、3477、3579、3754` 给侧聊子进程传 `--no-session-persistence` 并移除追踪变量。`src/server/services/hahaOAuthService.ts:543` 在官方登录时设 `CLAUDE_CODE_ENTRYPOINT=claude-desktop`，自定义直连只沿用桌面 transcript 标记。`src/services/api/traceCapture.ts:285、3462` 和 `src/services/api/promptSnapshot.ts:95、264、353` 仍可按 `claude-desktop` 的默认设置写入。沿用真实侧聊派生环境，在模拟 CLI 中启用相同禁录标记，调用 `src/query.ts:713、775` 使用的 fetch 包装器和快照函数。用内存响应替代网络，实读 Trace 中的测试请求及回复、快照中的上下文标记。关闭后独立 CLI UUID 下两个文件仍在。临时将 `ECHOFLOW_TRACE_API_CALLS` 与 `ECHOFLOW_PROMPT_SNAPSHOT` 显式设为 0 后，这两个文件都未出现。
- **代理复现**。`src/server/api/sideChats.ts:137` 同时有 `side-` 前缀 ID 与独立 CLI UUID。`src/services/api/client.ts:317` 的会话头使用裸 UUID。`src/server/proxy/handler.ts:300、453、454、1784、1926` 用请求头确定本地 Trace，转发时还可使用经 metadata 验证的独立网关 ID。用真实进程绑定、假账号和假上游，分别给这三个 ID 查 Trace。仅在裸 UUID 下读到测试请求和回复。沿用第三参数显式传 `null` 后，三处均无本轮正文，两次上游仍收到请求、客户端仍收到回复。这组复现从代理入口发起。静态追到 `src/server/services/promptOptimizeService.ts:205、236` 与 `src/server/services/providerTextCompletion.ts:282、448`，未启动侧聊的草稿优化经本地代理时还可用带前缀 ID 记 Trace。
- **写放大复现**。预置 100 个成员、每人 3,000 个字符，一轮普通聊天触发 6 次整表克隆、14 次整表序列化和 2 次写入，共 636,946 B。`sessionCollaborationService.ts:217、220、1157、1271` 在空操作和排队检查时也会复制。无关流式片段先进入同一条 Promise 队列，准入又等待队尾。
- **读放大复现**。`desktop/src/pages/ActiveSession.tsx:674`、`desktop/src/stores/sessionDelegationStore.ts:90`、`src/server/api/sessionCollaboration.ts:103`。100 个独立成员中查看一个，单次读取构建的快照及标题查询规模依次为 100、100、1、1。当前激活页面每 2 秒刷新。等待查询也先复制再截取。

在回合内保存已观察到的最严格保留设置，关闭时使较早的待写正文失效。给后续完整请求保留上下文来源，无法排除禁录片段时暂停整包采集。通过 `src/server/services/providerService.ts:1337、1638` 的既有进程绑定传递保留设置，辅助请求显式传入本地记录选择，发布前再次检查回合及会话身份。保留网关缓存身份和转发规则。临时会话沿用内存生命周期，普通独立会话只保存必要状态。真正的协作投递保留消费回执、三 worker 容量和 Stop 栅栏。复验已有成员、新旧回合交错、设置快速切换、迟到结果、不同 provider 和进程重启。第 8 节的索引也要识别无主 transcript 的快照文件。历史残留的清理范围和旧格式写回须单独决策。

协作宿主在入队前识别会改变状态的事件。按组和版本先筛选再投影，一次结果供状态和运行时信息共用。变更成员按需复制，空操作不触发全表比较。先保留原子替换、revision 与失败回滚，确认写入量仍高再评估存储格式。验收普通回合成本与无关成员数脱钩。

## 3. 数据搬迁、日常启动与迁移证据

[迁移服务](../../src/services/storageMigration.ts) 负责交接、复制、发布、验证和清理。本节 `storageMigration.ts` 指此文件，桌面服务路径相对 `desktop/electron/services/`。保留[安装指南](../start/install.md)中 0.7.7 直升、0.8.0 覆盖恢复、共享会话原件和旧目录保护。

### Windows 在发出交接前判定平台能力

- **复现**。`DataMigrationSettings.tsx:47、109、153` → `desktop/electron/main.ts:821、1772、1836` → `dataMigration.ts:216、227、235` → `storageMigration.ts:2588、2605`。用 [dataMigration 测试](../../desktop/electron/services/dataMigration.test.ts) 的临时目录模拟 Windows，传入完整的离线进程清单，执行真实 `assertWindowsMigrationInventory`。预览和停服已有注册进程检查（`dataMigration.ts:89、213`、`src/server/serverRuntime.ts:1087、1097`）。准备到申请重启期间，原生进程清单完整性检查次数为 0。重启后和两次普通启动都拾取同一待处理请求，目标未生成 journal，原根写入者被拒。
- **根因**。`desktopStorageStartup.ts:343、348、380` 冷启才进入 `src/server/migrationInventoryWindows.ts:136、139` 的平台资格保护。将静态平台资格检查放在预览和停止任务之前，执行时继续核实实时停写。已有请求仅在排他、原文、双方目录身份与未消费证据齐全时允许显式取消。目标离线或消费未知时保持阻断，恢复身份和消费证据后再判定。已接受事务仅续做清理。见 `storageMigration.ts:2545、4142`、`storage-convergence.md:328、329`。
- **另一条启动阻断**。模拟 Windows 有合法 Local 根，Roaming 旧目录为空能启动，只有 `Cache/data_0` 时触发 `Unproven or future storage ownership`。`desktop/build/recover-legacy-install-data.ps1:796、805` 已排除这类候选，`desktopStorageStartup.ts:277、290`、`src/services/storageStartup.ts:13、39` 和 `storageMigration.ts:741、749` 判断不同。统一候选识别。已归属 profile 内的缓存、空目录及 WAL 仍参与完整验证，未知文件保持阻断。

### 先限制新增副本，再缩小每个文件的成本

| 触发及基线 | 结构改法和验收 |
| --- | --- |
| 复现。一个附件及归属标记连续 A→B→C→D，预览文件 2→9→23，新根文件 9→23→51，同一附件副本 2→4→8。旧根已清理。`storageMigration.ts:2276、2393、3237、3866、4287` 连历史备份一起再次备份 | 清单区分活动数据、不可变历史和本次临时文件。已完成历史按原始字节迁一次，事务记录身份和摘要。活动文件保留独立恢复副本。连续搬迁只线性新增历史，迁回原目录、中断和已接受恢复均可验证 |
| 复现。`storageMigration.ts:3645、3727、3828、3869、4147、4314` 每次重试另建 UUID。同名冲突三次恢复 staging 副本 1→2→3。同名同内容成功后仍留活动、备份、暂存三份 | 提前检查可判断的冲突。按尝试和发布引用认领临时文件，排他核实无引用后再回收。中断的链接发布、首次 journal、验证目录要有独立恢复证据。禁止按前缀扫删 |
| 复现。64 KiB 模拟 IndexedDB 文件，预览要求 196,923 B。校验期间仅此文件在目标盘四份、262,144 B，结束后两份。`desktopStorageValidation.ts:632、649、682、686、694`。`desktop/electron/storageValidation.ts:65、83、107、149` 还将整个 store 和二进制数组送入 IPC | 逐个受限读取子进程回收工作副本，按阶段预估峰值。游标分批、校验数量、schema、顺序和内容，保留原事务完成证据。浏览器分区复用一次清单。内存峰值需大 Blob 实机测量 |
| 复现。每目录一文件，4、8、16 个目录触发源叶目录 realpath 44、120、368 次，目标 72、208、672 次，停写钩子 19、27、43 次。`storageMigration.ts:2417、2422、3863、3975、4253`，`src/server/migrationInventory.ts:115、163、226、303` | 按事务建立祖先身份、源路径、目标分组、SQLite 家族与账户快照索引。每项检查相关祖先，阶段边界全查。持续排他得到证明后再减少系统扫描。保留替换目录、迟到 writer、WAL 变化和并发账户修改拦截 |
| 复现。Linux 单目录 10、100 个 4 KiB 文件加归属标记，真实搬迁和逐文件读回，停写钩子只计数。两次分别发布 journal 49、319 次，累计写入 636,696、24,844,372 B，单次约 5.3、50.0 秒。`storageMigration.ts:3705、3973、4253` | 先批处理无副作用的清单准备，再评估不可变清单、增量进度和持久检查点。每个不可逆操作仍有可恢复记录，需做每阶段中断和旧格式恢复。桌面 `desktop/electron/storageBootstrap.ts:25` 有 10 分钟同步等待上限 |
| 复现。已完成的合成记录为 0、1,000、10,000 项时，`prepareHeadlessStorage` 两组各 7 次，中位数范围分别为 39–49、133–135、585–692 ms。`src/services/storageStartup.ts:83、114` | 日常准入先判定活动事务，同次准入内复用可验证的只读结果。保留 writer 注册后对旧源重建、身份和消费状态的重新核验，防止恢复已删除内容。见 `storageMigration.ts:1402、1643`、`storageMigration.test.ts:574、605`。若增设摘要，只接受可验证版本和身份，损坏、变更及未知格式走完整核验。分别量冷迁移和普通启动 |
| 复现。Windows 数据 fixture 配真实 SQLite/WAL 和模拟锁，v1 accepted 每次启动复制数据库 4 次，v2 为 0。并发 v1 一次失败，两个版本均先查安装状态。`storageMigration.ts:1773、1883、1907、2794、2936、3209`，`src/services/storageMigrationValidation.ts:67、88、137` | 保留 v1 原文，首次排他验证后保留可核验索引证明，按根串行复用检查。独立安装探针限需要判定的路径。首次验证约束句柄总量，覆盖 retained 缺失、源分叉、用户已删除会话 |
| 复现。三个隔离进程退出后票据 1→2→3，再次正常注册、释放仍有 3 个。两个已取消请求让桌面冷启和 writer 准入分别触发 10 和 6 次文件读取。`storageMigration.ts:1033、1303、1367、1404、2624`，`desktop/electron/storageBootstrapWorker.ts:14` | 协调锁内限量回收能证明已退出的同机票据，取消原文转入只读历史。存活、异机、身份或格式未知者继续保护，过期临时验证目录同样按身份处理 |

[冷恢复回归](../../desktop/electron/services/desktopStorageColdRecovery.test.ts)、[交接中断](../../src/services/storageMigration.handoff.test.ts)、[Windows 分根](../../src/services/storageMigration.windowsSplit.test.ts)和[原生验证](../../desktop/electron/services/desktopStorageValidation.test.ts)是这组改造的共同验收入口。Windows、macOS 行为仍需在对应平台复核。

## 4. CLI 配置、命令与工具能力

本节未写根目录的源码路径相对 `src/`。配置、模型和解析用例使用隔离环境，实际部署的旧值数量未知。

| 触发与定位 | 改造和验收 |
| --- | --- |
| `utils/settings/settings.ts:599、623、628` 通过返回值报告失败，`migrations/migrateAutoUpdatesToSettings.ts:30、47`、`migrateBypassPermissionsAcceptedToSettings.ts:23、30`、`migrateEnableAllProjectMcpServersToSettings.ts:89、98` 未处理。模拟两次写失败，原自动更新、项目配置仍被清除 | 逐步返回成功、无需写入、失败。写目标成功且核对来源未被并发修改后才清旧值。保留部分成功的可重试性及未知字段，测写失败、重启和重复执行 |
| `src/main.tsx:463、466、479` 以全局 `!== 11` 控制迁移，项目迁移只读取当前项目。模拟 12 被改写为 11，项目 A 完成后 B 带旧字段却被跳过 | 全局版本只向前，未来版本阻断相关写回。项目独立按字段判断。完整验证版本 10、11、12 和 A→B→A，保持共享设置无仓库全局标记 |
| `src/main.tsx:2843`、`cli/print.ts:2137` 清菜单，`src/tools.ts:292`、`QueryEngine.ts:886` 和 `tools/SkillTool/SkillTool.ts:85、427、601` 另做注册发现。禁用斜杠命令后菜单空，隔离样例仍列出 5 个技能并可读到测试技能标记 | [CLI 契约](../cli/reference.md) 要求禁用所有 Skills。由同一份最终能力控制目录、提示、调用、刷新和子代理预加载。保留使用前的权限复核和授权后目标复核 |
| `skills/loadSkillsDir.ts:483、916、945、961、1084、1171、1194`、`utils/skills/skillChangeDetector.ts:103`、`cli/print.ts:2213`、`hooks/useSkillsChange.ts:32`。连续读取匹配文件 3 次重扫 3 次，删除后仍能得到旧正文。嵌套技能限定 `docs/*.md`，读测试文件 `src/f0.ts` 也进入提示 | 磁盘来源统一注册、匹配和优先级。由 detector 失效，订阅者读取结果。动态激活仅更新派生列表，磁盘修改或删除替换对应对象。验嵌套匹配、同名来源、删除和一次激活 |
| `src/commands.ts:502`、`tools/WorkflowTool/createWorkflowCommand.ts:10、60`、`utils/processUserInput/processSlashCommand.tsx:329、414`。`--bare`、`--tools Read`、空工具列表均能注入要求使用缺席 Workflow 的提示。`constants/prompts.ts:260、275` 仅 Read 仍提示 Write，旧 REPL 环境也能压掉直接工具指导 | 先确定工具池，再决定发现、注册和可用提示，执行处复核。显式目录、插件、SDK 同名优先、deny 和正常模式共同回归 |
| `src/commands.ts:94、112、354、514、743`、`commands/torch.ts:14`。显式 TORCH 占位对象的别名查询可过滤全部工作流，FORK_SUBAGENT 也能提前撤下 `/fork` | 按现有 `__stubMissing` 与命令形状过滤，只有可用实现接管别名。默认启动没加载这些占位文件 |
| `src/main.tsx:1209` 将 `-p code` 当启动提示丢弃，无 stdin 时退出 1。`entrypoints/cli.tsx:308`、`utils/envUtils.ts:63`、`utils/cliArgs.ts:17` 的早期扫描越过 `--`，`-p -- --bare` 使工具从 20 降至 3。`src/main.tsx:1143`、`utils/debug.ts:44、73` 两种 debug 写法结果不同 | 统一解析早期参数和分隔符。打印模式忠实传文本，启动提示仅用于交互。两种过滤写法同效，弃用的 `--mcp-debug` 先明确旧脚本语义 |

### 重复计算与生命周期

- `utils/permissions/permissionSetup.ts:750、995`、`src/tools.ts:446、460`、`utils/toolPool.ts:65` 反复枚举合并。默认与显式 `--tools default` 最终均为 20 项，Workflow 能力检查 2 次和 4 次。`cli/print.ts:1586、3438、4867` 普通打印也生成 8 项 SDK 模型说明。能力或权限版本变化才重建工具快照，SDK 初始化时再建目录。
- `tools/WorkflowTool/WorkflowTool.ts:296、298` 未命中后重扫目录。`skills/loadSkillsDir.ts:433、1081` 与 `utils/attachments.ts:2727、2735` 重复发现。一次发现供注册、附件和错误列表共用，空结果避免无效刷新。
- `utils/attachments.ts:2774、2865` 的 agentId 集合缺少逐代理释放。`tools/AgentTool/AgentTool.tsx:818、834、909` 对同一个未决 Promise 多次 race，同构实验 128 轮累计 128 个回调。按代理终态释放，后台切换共用一份信号订阅，保留原 iterator、pending next、恢复去重及 [并发交接](../../src/tools/AgentTool/AgentTool.concurrency.test.ts)。
- `cli/print.ts:880` 可见 headless 每秒一次的显式 GC 定时器。先采长回合停顿和回收曲线，再决定频率。

### CLI 会话写入、压缩和恢复

[会话写入](../../src/utils/sessionStorage.ts)、[分块读取](../../src/utils/sessionStoragePortable.ts)和[已有恢复用例](../../src/utils/__tests__/sessionStorageFlush.test.ts)。下列实验都使用临时 transcript。真实恢复入口统一调用 `src/utils/conversationRecovery.ts:734、740、758` 的 `loadConversationForResume`，分别传会话 ID、选择器取到的轻量条目和 `.jsonl` 路径。直接按路径读取设 `keepAllLeaves: true`，跳过单链预剪。

| 复现输入 | 基线结果 | 对照与正式验收 |
| --- | --- | --- |
| 真实 `recordTranscript` 先写 A，在其 `appendFile` 前暂停，提交含 B 的下一批，等过 100 ms 定时周期，调用 `flushSessionStorage`。`sessionStorage.ts:822、865、1137` | A 由定时器或显式 flush 启动，两种情况下释放 A 前已读到 B，最终均为 B→A。定时器启动时第二次 flush 还提前返回 | 临时将定时器也交给既有 flush 串行处理。两种情况都等待 A，最终 A→B。落地需覆盖写失败、重入、退出、清空时停录、文件身份变更和确认回调 |
| 用真实 `recordTranscript` 提交 A，显式刷新时在打开、追加前、追加后分别注入一次 EIO，再刷新并提交 `[A,B]`。`src/utils/sessionStorage.ts:826、870、881、907、1638` | 前两组 A 始终缺失，B 的 parentUuid 仍指向 A。追加后才报错的样例中 A 已在盘上，重交后得到 A→B。队列先移出整批，失败时 UUID 仍占用。定时路径抛错还可留下 rejected Promise | 在现有写入者中保留未提交项和确认进度。明确未写才可重试，结果未知时先核对文件身份、完整记录与提交边界。按 UUID 去重，避免整批重放。验部分写入、写后关闭失败、定时器异常及禁录清空 |
| 同一含保留段的 compact boundary，以首键 parentUuid 写入。移动起点到 6 MiB 边界前 530、240、100、12、1 B 和后 100 B。`sessionStoragePortable.ts:650、689、734` | 跨块检查要求首键 type。前 240、100 B 两组按 ID 和选择器恢复均丢失 kept，其他四组正常。直接按路径六组都保留。6、12 MiB 单行模拟累计 Buffer 申请约 48、176 MiB | 临时统一跨块与整行标记检查后，三种入口六组均保留。超长行按片积累一次合并，测试 UTF-8、跨块标记、首键顺序、无换行结尾和保留段缺端点。累计申请量与实测峰值需分开记录 |
| 同一分支样例中较新叶消息时间为 09:00，物理末行 08:00，仅给无关分支增加填充。`sessionStorage.ts:4034、4083、4284、4619` | ID 和选择器在 1,042 B 时选 09:00，6,292,497 B 时选 08:00。直接按路径均选 09:00。大于 5 MiB 且预计裁掉至少一半时按物理顺序预剪 | 统一跨块检测后仍选错，关闭预裁剪对照才恢复。预筛与最终选择共享时间、稳定顺序和可恢复性规则，歧义时完整解析。验同毫秒、并行工具、sidechain 和旧 progress |
| `QueryEngine.ts:1104、1149`、`hooks/useLogMessages.ts:39、49`、`utils/sessionStorage.ts:5191`。原函数模拟 1,000 条历史追加普通消息，读取旧助手 content 4,000 次。局部压缩 6 条中从第 5 条压缩 | 打印模式 progress 重交历史，交互模式重复收集 ID。`src/screens/REPL.tsx:4688` 仅全屏从所选消息向后压缩、保留旧前缀且新数组长度不小于旧长度时，可只写摘要、遗漏边界。外部用户全屏默认关闭，见 `src/utils/fullscreen.ts:112、128` | 两端共享增量游标，显式传达历史替换。保留旧 progress 桥和工具配对。验局部压缩、打断与重启恢复 |
| `services/compact/compact.ts:1377、1388`、`utils/forkedAgent.ts:545、552`。缓存共享摘要分叉模拟 1,000 条输入提交 1,001 条侧链记录 | 只设置 skipCacheWrite，超长重试重复拷贝。`services/compact/autoCompact.ts:243、304、355` 在有效 usage、禁用或摘要分叉样例仍可序列化 106,981 字符 | 先核反馈采集 `sessionStorage.ts:5049`。临时摘要才评估复用 skipTranscript，真实子代理继续可恢复。仅门控通过且无可靠 usage 时估算，复用本轮数值 |

显式启用 AutoDream 后，`src/services/autoDream/dreamSessions.ts:157` 及 `autoDream.ts:231、249` 逐行复核全部候选，路径全部入提示。保留 10 分钟节流、归属和归档检查，加有界批次和未处理游标。该路径按可选能力估算。

## 5. 模型请求、回退与用量

### 预算要覆盖实际发送

在 [免费代理回归](../../src/server/__tests__/echoflow-main-free-proxy.test.ts) 的假账号、假上游中，使用实际进程绑定引用、SDK 流式请求、`maxRetries: 0`、[withRetry](../../src/services/api/withRetry.ts) 和 [代理处理器](../../src/server/proxy/handler.ts)。只压缩等待时间。默认 SDK 前台来源、无额外预算及订阅限制。这里每行代表一次 `withRetry` 调用，计数指模拟推理请求。

| 假上游持续返回 | 基线外层尝试 | 基线上游次数 | 只透传并执行停止重试指令、代理耗尽时通知外层的对照 |
| --- | ---: | ---: | ---: |
| 503，`x-should-retry: false`、`Retry-After: 5` | 11 | 66 | 1，两个响应头均保留 |
| 429，`insufficient_quota` | 11 | 11 | 1 |
| 普通 503 | 11 | 66 | 6 |
| 普通 503，另设 `apiAttemptBudget.remaining=1` | 1 | 6 | 6 |

`src/server/proxy/handler.ts:1200、1351、1410` 重建错误时丢失两个响应头。`echoFlowMainFreeRetry.ts:16、166` 每次最多 6 次，`src/services/api/withRetry.ts:65、495、499、1109、1130` 默认最多 11 次。SDK 自己的重试已关闭。压缩和提示优化有单独预算，最后一行说明仅修响应头仍会绕开一次尝试的调用意图。将可用次数、结束时间、取消和首个已发送输出带到发请求的位置。保留免费专用端点、原错误和等待提示。已接受或消费未知的副作用禁止自动重放。

**只透传停止指令仍有缺口**。绕过代理用真实 SDK 和假 fetch 复测 `src/services/api/withRetry.ts:600、675、688、1078、1109`，指定 `maxRetries=5`、前台来源、主备模型、开启全模型回退。带 `x-should-retry: false` 时，普通 503 发 1 次，含 `overloaded_error` 的 503 发 3 次后切换模型，快速模式 429、`Retry-After: 0` 发 6 次。无终止头的 `529 → 503 → 529 → 503 → 529` 第五次触发切换，非 529 未清零计数。临时将终止判断移到重试和切换前，遇到其他错误重置连续计数，前三组均发 1 次，混合组耗尽 6 次仍未切换。落地时保留策略拒绝、既有明确例外、用户中断和配额保护。

| 触发与定位 | 改造和验收 |
| --- | --- |
| 复现。`src/main.tsx:1511、2200` 仅比较原参数，`src/query.ts:779、802、977、1803` 在内层继续传相同 fallback。`--max-turns 1` 连续注入回退信号得到 4.8→4.7→4.7→4.7→4.7，测试主动截止。实际 `withRetry.ts:663、670` 受前台来源、过载计数和模型条件限制 | 先解析主备身份，等价时排除，单回合消费一次切换资格，备用再失败则终止。保留 [工具结果归属](../../src/query/toolOwnership.test.ts)、取消及已产生输出保护 |
| 复现。`src/server/proxy/streaming/geminiStreamToAnthropic.ts:185、369、457、509` 避免重复 token，50 个不同 token 仍生成 51 次请求，`src/server/proxy/handler.ts:1692、1724、1765` 只留首请求追踪 | 续传纳入同一时限和次数，逐次记录，首轮输入和累计输出按既有约定结算。测新 token、重复、取消和长续传 |
| 复现。`src/server/proxy/handler.ts:215、450、525、571` 普通 Chat、Responses、Anthropic 路径只接绑定取消。自动答题 15 秒超时后，上游仍可能工作。预取消可进入假 fetch。`src/server/services/autoQuestionDecisionService.ts:197、281` | 调用方和绑定方任一取消都停止媒体、发送、协商和读流。验证预取消零发送、输出后只终止 |
| 复现。`src/server/services/providerTextCompletion.ts:142、162、316、451`、`titleService.ts:158`、`autoQuestionDecisionService.ts:293` 对 400/422 盲目去 thinking。模拟模型不存在，Chat 实际发送两份相同请求体 | 协议转换后检查差异，只在明确字段不支持且变更有效时协商。图片拒绝缓存 `src/services/api/imageInputRefusals.ts:11` 拆到供应商、端点和模型。`openaiChatReasoningFieldSupport.ts:78` 区分字段与具体取值拒绝，流终态再记成功 |
| 复现。`src/services/api/claude.ts:1294、1336、1340、3752` 独立 Azure 返回绕开统一结算，模拟 1,234 输入和 1 美元回执，SDK 汇总为零且费用缺失。`src/query/requestUsage.ts:61`、`src/QueryEngine.ts:1361、1507` | 保留 [独立 Responses 路径](../cli/env.md)，统一真实响应结算。验证上下文、费用上限、历史回放不重复计费 |
| 复现。`src/server/proxy/handler.ts:256、271、2112`、`src/server/proxy/streaming/openaiChatStreamToAnthropic.ts:107、184` 在 start 中主动读取，下游不消费也读完 512 × 1 KiB | 采用有界按需拉取，转换、超时和 Trace 共享背压与取消，测暂停、慢读、断开和末帧 |
| 复现。`src/services/api/dumpPrompts.ts:139、261、290、586`、`traceCapture.ts:364、608、612` 重复解析请求。60 万字符直连可提取，代理双份历史触发字符串限额。`traceCapture.ts:58、1638、1653、3318` 仅解析 24 万字符预览，尾帧 10/64,000 的展示汇总成 0/0 | 先选规范输入，再分别裁剪原始与转换预览。统计优先读取协议回执，旧预览作兼容。测长 SSE、图片、索引重建和关闭追踪。内部用户的五份完整请求缓存已有条件保护 |

### 统一模型目录和授权快照

下表的服务文件位于 `src/server/services/`，设置存储位于 `desktop/src/stores/`。

| 触发与证据 | 改造和验收 |
| --- | --- |
| 复现。`echoFlowOpenAIOAuthService.ts:352、391` 进程内排队，CLI 使用同一文件。模拟 A 续签期间外部切换 B，迟到结果覆盖 B 和扩展字段。`echoFlowGrokOAuthService.ts:232、259` 有同类边界 | 复用 `src/services/openaiAuth/index.ts:193`、`src/services/grokAuth/refresh.ts:64` 的文件版本、租约与条件写入。覆盖并发刷新、换号、注销、未知字段、独立 CLI 存储 |
| 复现。`hahaOpenAIOAuthStore.ts:33、57、72` 每 2 秒查，服务端 5 分钟到期，假钟 6 分钟已请求 180 次且仍继续。旧 GET 能覆盖注销。`providerStore.ts:377、398、405` 第二次拖动排序成功后首次请求晚失败将界面还原 | 按连接和操作代次统一在途读取和截止时间，串行提交排序，失败刷新当前版本。保留每家回调区别、旧主机仅排序保存项和旧激活回执 |
| 复现。`providerRuntimeEnv.ts:195` 已区分持久化和运行时映射，`sessionModelCatalog.ts:34` 遍历全部扩展。现有升级 fixture 的 `keep-me` 成为模型，对象触发 `src/shared/modelReasoning.ts:183` 的 trim 异常。`deepseekAccountModelMigration.ts:8` 可能改动同值扩展 | 仅投影和迁移 `src/shared/providerModelSlots.ts` 的已知槽，其他字段按原值存回。复用 [持久化回归](../../src/server/__tests__/persistence-upgrade.test.ts) |
| 复现。`providerService.ts:784、817`、`src/server/api/models.ts:170`、`sessionModelCatalog.ts:71、85、131` 列表规则不同，授权 A、B 的福利账号普通列表可选 B，委派返回不可用。`scheduledTaskHost.ts:64` 四账号两轮解析校验共读 10 次索引、8 次账号 | 以 `src/shared/pairedProviderCatalog.ts:45` 为规则来源，按请求复用账号、授权和模型目录。保留提交前最新权限复检、别名、1M 与离线发现 |
| 静态。`settingsStore.ts:468` 并发读取模型和当前模型。`src/server/api/models.ts:392、527` 经 `openaiModelCatalog.ts:11`、`grokModelCatalog.ts:11`、`claudeModelCatalog.ts:204` 先等凭据刷新再查缓存 | 同账号、有效授权下先给本地快照，异步刷新并校验版本，手动刷新保留报错。进程内续签已有合流，重复构建不能据此推算网络次数 |
| 复现。`src/utils/model/providers.ts:18、56`、`model/model.ts:624` 与两处 Opus 迁移的第一方判定不同，自定义地址显式 pin 4.1 被解析为 4.7。`modelOptions.ts:214、527、632` 可提示 4.8 升至 4.7。`src/utils/context.ts:58、398` 将 4.6 限至 32k，`opus:1m` 生成双后缀 | 统一真实供应商、部署名、版本顺序、上下文和后缀解析。保留第三方显式 ID、未知部署名、大小写、默认别名、opt-out。测两种后缀和 4.6、4.7、4.8 |

### 语音服务

- `voice/voiceService.ts:282、585、599`、`voice/sherpa/recognizer.ts:198、229、346` 分模型保温 300 秒。手机开始录音选 A，桌面切至 B 后 A 迟到，假 worker 中 A、B 同时存活，关闭语音后仍保留。型号表的约 2.7 GB 是模型大小。仅保温当前启用项，旧队列完成即释放，保留禁用时试录、立即切换和独立卸载。
- `voice/correction/target.ts:33、44、56` 跟随默认时漏掉能做文本补全的 Grok 和福利账号。复用文本能力及本地凭据解析，覆盖退出、固定、跟随和历史选词。`voice/sherpa/manifest.ts:28、41` 可把未来清单写回 v1，安装前需阻断未知版本。旧 SenseVoice 文件退役见末节。

## 6. 任务、团队、定时与通知

### 任务状态直接决定是否能执行

| 复现与基线 | 结构改法和验收 |
| --- | --- |
| `desktop/src/stores/chatStore.ts:4978、4986` 根据旧列表判断均完成，`cliTaskStore.ts:231` 调用 `src/server/api/agents.ts:310`，`src/server/services/taskService.ts:127` 最终走 `src/utils/tasks.ts:209、237` 整表重置。临时文件中已完成 1、隐藏 `_internal` 2、读后新增 pending 3，重置后三者全空 | 自动清理在现有任务锁内核对 revision、目标 ID 和完成状态，仅处理确认的可清条目。冲突重读。显式新团队 reset 保留原语义。测并发新增、重开和隐藏任务 |
| `src/utils/tasks.ts:425、442、451、724` 将 EIO、损坏 JSON 当缺失，`teamPlanRuntime.ts:286、914、964、1936` 开始分派后续任务。两类故障都投递了依赖完成提示 | 快照携带完整性，读失败暂停自动放行，恢复后重查。合法删除解除依赖、主动唤醒和未决投递分别回归 |
| `src/server/services/cronScheduler.ts:120、702、722、904、909` 到期排序只覆盖旧 Cron。相同空闲目标，A 每分钟、B 固定 09:00。09:00 至 09:04 连续五次执行 A，交换顺序后 B 可运行。`scheduledTaskMigrations.ts:49、54` 接受 `cron: 42`，放第一位时整轮有效邻居零执行 | 新旧候选按目标和实际等待起点排序。分别保留设备时区、星期、步长、一次性消费与跨进程租约。损坏单项保留原始值并隔离，未来整文件版本继续停止写回。测混排、重启补执行与坏项位置 |
| `sessionCollaborationHost.ts:59、69、242、259、270` 和 `sessionCollaborationService.ts:166` 缓存失败 Promise。首次模拟 EIO 后三次访问均失败，恢复只执行一次，活动仍 busy | 同一持有者串行恢复，失败后释放在途标记，重读持久化证据再决定可重试阶段。测损坏记录、Stop、重启与结果未知 |
| `desktop/src/stores/cliTaskStore.ts:66、128、196`、`chatStore.ts:4519、5942`。A→B→A 复用失效请求，仅发 A、B 两次，最后 A 为空。历史先返回且无 TodoWrite 时，真实任务成功响应也会被作废 | 按连接、会话及代次合并正在进行的读取。无历史证据保留有效任务，明确清空另走生产事件。两种返回顺序、后台完成与任务重开联合回归 |

### 调度成本和桌面轮询

服务文件相对 `src/server/services/`，桌面文件相对 `desktop/src/`。

| 开销与触发条件 | 首选改法 |
| --- | --- |
| 复现。`hooks/useScheduledTaskDesktopNotifications.ts:286、387、464、486、519`、`lib/desktopNotifications.ts:289`。全局通知关闭按投递失败处理，模拟 50 条新结果一轮 51 次任务列表、50 次详情、2 次历史，跑两轮 206 次，原生发送 0 次。App 和 AppShell 前台还各每 30 秒查一次普通列表 | 关闭时暂停扫描，恢复时从原起点继续。`localIndex/scheduledRunIndex.ts:243` 扩充轻量通知投影。复用同一份列表和在途请求，保留投递前静音、名称、目标、撤销和真实失败复核 |
| 复现。`cronService.ts:182、478、491` 单任务读取也全读、迁移和重算。`scheduledTaskSchedule.ts:77、96、106` 的 128 键缓存被连续扫描击穿。UTC `0 9 * * *`，从 2026-07-07 00:00 UTC 起每分钟一个锚点。128 键第二轮时区转换 0 次、约 3 ms，129 键两轮各 300,054 次、约 1.20 和 1.28 秒，均为同一到期时间 | 单次 tick 共用文件版本和下一次到期值，按实际变化更新。验 128、129、500 项、DST 和旧设备时间。避免仅扩大固定上限 |
| 静态。`scheduledTaskHost.ts:20、92、102`、`src/server/services/cronScheduler.ts:632、962、1001、1059、1307` 常规周期 60 秒，预检时已忙则延期。仅预检通过后目标又变忙才每 250 ms 重查，`notificationService.ts:159、211、228` 每个收件人多次复核，无 IM 接收方也可走该流程。`scheduledTaskReceipts.ts:165、189` 每任务结束再扫全部回执 | 轻量身份与版本检查，空接收方短路。启动按流恢复，批量清理已完成记录，仅核验所属任务。未决、unknown 和去重回执保留。相同目标跳过运行日志重写，创建幂等保留输入等价判断 |
| 复现。`teamPlanRuntime.ts:1048、1091、2188、2262、2284` 每个启动实例独立监督。8 个空闲实例一次电源检查读配置 64 次、邮箱 8 次、任务列表 8 次。`powerActivityRuntime.ts:19、23` 又重复获取计划。`teamPlanRuntime.ts:237、261、2034` 建任务、连依赖、失败回收逐项重扫 | 每个团队实例共享一致快照，事件更新、空闲退避，电源保留严格完整性。锁内批量预分配 ID，一次构建双向依赖，核对 ID 高水位、中断及恢复 |
| 静态。`src/server/serverRuntime.ts:1061`、`teamWatcher.ts:70、166、192、270、341、368` 每 3 秒检查团队，同步读取配置、任务和收件箱后才比较。`teamPlanRuntime.ts:36、1118、1138` 另以 250 ms 监督成员，符合条件时再次枚举。原生 Swarm 在 `teamService.ts:1724、2420、2448` 比版本前已读归档 | 同一代团队复用配置、任务版本及索引。文件变化唤醒，保留低频跨进程复核。统计空闲期间打开文件次数，验依赖唤醒、删除前归档与旧版本无 revision 的记录 |
| 静态。`pages/ActiveSession.tsx:499` 和 `teamService.ts:1817、2269、3099` 普通会话首开先发现所有团队成员再筛 lead，未命中可能按团队数乘项目数探测 | 先筛 lead，再查目标成员和工作台。保留重连、负缓存、同名多代及历史修复。详情和工作台对成员过滤仍有差异 |
| 静态。`components/agentTeams/AgentTeamsPlanCard.tsx:61、78` 计划推送叠加 2 秒轮询，`teamPlanService.ts:66、74` 读路径还能恢复和写回。`pages/ActiveSession.tsx:583、595` 在隐藏页忙碌时仍每秒查任务。`features/taskInbox/useTaskInbox.ts:70、211、238、287` 逐项拉摘要，全量重算 | 恢复交给现有管理器。激活时校准，断线补偿，非活动时退避。待办批量摘要、批量核销到期提醒。`components/tasks/SessionScheduleMark.tsx:8` 改读按会话索引，`desktop/src/components/tasks/TaskRow.tsx:60` 只订阅本项 |
| 复现。`sessionCollaborationService.ts:181、228、977、1248` 的 120 个成员和 500 条已消费消息产生 60,000 次嵌套判断。无关停止唤醒 6 个等待者，0 条变化仍查 12 次标题 | 恢复时建未决目标集合，同一 revision 共用投影。保留 `src/tools/SessionCollaborationTool/SessionCollaborationTool.ts:25` 的全局版本立即返回约定。范围化等待需协议版本 |

[调度语义](../desktop/schedule.md)、[监督器反例](../../src/server/services/teamPlanRuntime.supervisor.test.ts)和[通知用例](../../desktop/src/hooks/useScheduledTaskDesktopNotifications.test.tsx)应同时覆盖自动执行、已提交回执和离线状态。CLI 项目 Cron 有独立存储及动态调用。

## 7. 桌面聊天和历史恢复

### 内容、块、投递尝试需要分别识别

下表相对 `desktop/src/`。正文可以重复，历史 UUID 可对应多个块，工具 ID 可在新尝试中复用。直播和恢复共用同一身份解析，旧事件信息不足时只做有唯一证据的匹配。

| 复现 | 改造与反例 |
| --- | --- |
| 两路真实转换器 `translateCliMessage`、`runtimeTurnOutput.consume` 生成事件接 [chatStore](../../desktop/src/stores/chatStore.ts) `7668`。`哈 + 哈` 只剩一个哈，上一轮含“先”时新轮 `先 + 检查` 只剩检查。4 个新例失败、10 个既有通过 | 临时把增量标成 `complete: false`，桌面只对其他帧做旧判断，14 项通过。正式方案还要验证线上线格式、块 ID、重放与旧宿主。`src/server/__tests__/ws-memory-events.test.ts:1440` 等固定了旧形状，不能直接替换协议 |
| 真实 `loadHistory` 配假 REST。用户行加同一助手 UUID 的 `OK → Read → OK` 冷加载 4 行，刷新后只剩 3 行，后半正文消失。`stores/chatStore.ts:2442、2478、2518、2720、3235、5779、11101` 还会给未落盘同文行借用前一 UUID | 按 UUID、块位置、回合及消费次数对账。真实重放去重，保留跨工具同文及未确认文本，确保延迟 750 ms 重试可达。回归 `stores/chatStore.test.ts:8428、8466、8506、8571、22928` |
| `stores/chatStore.ts:1821、1891、7418、7456、8126、11110`。恢复工具与回执的 issuer 不同，下一轮完成可把已完成 Agent 标 stopped，重用 ID 时旧调用可被覆盖 | 汇合 `lib/trajectory/chatTarget.ts:25` 和 `components/chat/activityGroupModel.ts:36`。跨轮同 ID、不同 issuer、旧回执歧义和冷启动联合验证 |
| `stores/chatStore.ts:6628、7071、8551、8624、8905`。生产 `session_cleared` 后仍有建议、续跑和早到事件，重新注册能回放旧流。`lib/desktopNotificationNavigation.ts:32、40` 点击已关闭侧聊通知还会新建普通持久标签 | 统一清空与生命周期重置，按代次拒绝迟到事件。侧聊通知解析父工作区和现存目标，已关闭时跳过。保留审批实例和连接复核 |
| `pages/SubagentRunPage.tsx:236、247、275、1018`、`stores/chatStore.ts:5025、5144、5171`。第二次发送“继续”，旧回显或合成 prompt 可核销新请求，失败又倒搜同文。`historyComplete:false` 空记录含摘要会覆盖旧正文 | 按发送 ID、发送基线和新增回显确认。先判断原始历史完整性，再生成展示后备行。覆盖乱序、同文和含 prompt 的空历史 |
| `pages/SubagentRunPage.tsx:241、321`、`stores/chatStore.ts:1575、1627、4244、6692`。卸载后 idle 失去目标，合成会话仍每秒写入且持续 streaming。已完成只读页也每 2 秒全读 | 最后订阅解除时释放计时器和流，父会话负责早到队列上限和销毁。只读终态停止或退避，保留可继续成员、失败恢复和草稿 |
| `lib/sessionAttention.ts:38`、`stores/sessionTabLimit.ts:23、67、78`。六个标签限五个时，列表独有的待审核 lead 可被自动关闭 | [会话保留约定](../desktop/sessions.md) 的保护条件和标签提示共用审核投影。测试待审、旧版本已处理、恢复标签及仍存活终端 |

### 读取和渲染成本

- **缓存复现**。14 个普通会话各一条约 735,000 字符的回复。真实冷加载后切走保留 11 个，`historyCacheBytes` 估算 16,178,010 B。每个会话再刷新一次则全部 14 个都在，估算 20,590,188 B，超过 16,777,216 B。`stores/chatStore.ts:4257、5708、5779` 只给 REST 新对象登记 WeakSet，合并复用旧对象后失去淘汰资格。对账时保留可重建证据，未落盘、新完成和活动会话继续保护。用真实冷开→发送→热刷→切走测试，避免手工标记掩盖问题。数字是项目估算值。
- **匹配复现**。`desktop/src/api/sessions.ts:594、605、621` 普通会话获取全部分页。`stores/chatStore.ts:2442、3261、3547、8178` 完成后再读，有 UUID 仍反复从头查。500、1,000、2,000 行分别调用谓词 125,250、500,500、2,001,000 次。按 sourceVersion 与 UUID 建有序索引，单向消费。首屏取最新区段，定位、搜索、导出和跨页工具配对按需补页，截断和超大条目保留完整性提示。
- **静态**。`stores/chatStore.ts:4542、5639、5686、10043` 已恢复会话被后台 goal/task 打断刷新，可能停在 idle，编辑和撤销不可用。`stores/sessionStore.ts:188、469、1023` 打开标签依赖每项目有限预览，挤出后失去元数据。保留已打开摘要和可用历史，失效只补读一次。验同项目七条、从通知进入、归档与历史暂时失败。
- **静态**。`stores/chatStore.ts:1808、1991、2259、4216、7625、8822` 工具碎片倒扫、50 ms 批次全表 map，隐藏进度空更新仍可能换引用。`components/layout/TabBar.tsx:251` 和 `pages/ActiveSession.tsx:409` 对纯 runtime plan 使用不同模型。按工具和变更会话累计，活动按钮与面板共用 selector。保留现有普通文本节流。
- **静态**。`components/chat/MessageList.tsx:2449、2507、2547、2907、3542` 视口变化重建 offsets，每 800 px 一个占位。`ConversationNavigator.tsx:158、168` 挂载全部轮次。缓存测量结果，滚动只更新可见切片，限制占位与导航 DOM。验缩放锚点、分块、键盘和全文查找。

## 8. 会话目录、全文索引与 Trace

服务文件相对 `src/server/services/`，索引文件相对其子目录 `localIndex/`。沿用 JSONL 和元数据的权威性，索引只做投影。共享文件发现和文件版本，分开保存主索引、全文和 Trace 的成功水位及失败状态。

### 可见性和索引完成条件

| 复现 | 最小结构改法 |
| --- | --- |
| `reconciliationWatcher.ts:293、392` 每批 25 个。新增 26 个文件，末项含目标词。`searchContentCoordinator.ts:395、419、699、773` 第一批后即 ready，正文搜索及 @ 建议均返回 0，下一批才变成 1 | 以入队快照、剩余批次及中途变化判断完成，增量维护状态计数。验 26、51 个文件和处理中增删、取消。未完成时不能给出权威空结果 |
| `src/server/api/sessions.ts:1568、1588`、`sessionService.ts:5859、5867` 正常删除父对话后，未限定项目的搜索由 owner、visible 变成 visible、agent-worker。只留 `prompt-snapshots.jsonl` 也可降级。`searchContentCoordinator.ts:121、173、486、531` 和 `searchService.ts:508、530、606、844` 归属不一。60 个较新非会话文件可挤掉真实旧会话，59 个时恢复 | 来源先分类再限量。主索引、全文、回退共用父子归属，排除已知侧车文件。父确认为已删除时隐藏其子记录，暂时不可读局部降级。原件保留策略、恢复后重新索引、合法子代理和归档过滤均需验证 |
| `sessionService.ts:1199、1262、4382、4834` 全局失效被 `coordinator.ts:1219、1241` 任意批次解除。创建 B 后列表 2 条，无关 A 完成后 1 条，B 核对完才回到 2 条。仅归档也触发全局发现 | 按根、路径和变更版本登记待确认项。列表只补读相关路径，归档独立版本。创建、改名、归档、删除与无关扫描交错时写后可见 |
| `src/services/api/traceCapture.ts:1073、2736、2842、3227` 和 `traceIndex.ts:825、832、876` 用同一投影存详情窗口和会话摘要。固定 10,837 B、3 个调用，首窗→续窗→返回，列表计数 2→1→2 | 摘要明确覆盖范围，详情只持有有界定位窗口。分批增量更新或全代完成再汇总。保留重复 ID 最后写入生效、游标过期和大文件窗口限制 |
| `src/server/api/traces.ts:132、201` 搜索一次先补全部元数据。135 份模拟日志，`q=ordinary&limit=1` 命中时查 135 次元数据、打开 271 次文件（含后台），未命中反而返回 `429 HISTORY_BUSY`。`desktop/src/pages/TraceList.tsx:34、77` 每 5 秒刷新 | 同请求复用归属验证过的文件快照，批量读元数据、限制回退并发。冷查询一条能完成，保留跨页筛选和共享目录归属校验 |

### 单次变化触发的重复读取

| 入口和压力输入 | 发现与验收 |
| --- | --- |
| 复现。`reconciliationWatcher.ts:81、238、403`、`coordinator.ts:1383`、`searchContentCoordinator.ts:696` | 写普通 `history.jsonl` 或派生文件 `agent.meta.json` 可分别触发两套全扫。按路径分类后分发给现有投影器，保留监听溢出、未知事件及低频全核。Server 已先绑定端口，后台等待主索引最长 30 秒不能计入端口启动耗时 |
| 复现。`sourceFingerprint.ts:145、246、304`、`sessionProjector.ts:1059、1093`、`searchContentProjector.ts:356` | 9 个约 110 KiB 不变文件，仅主索引就读 1,769,472 B、27 次 stat、9 次事务。单轮同句柄合并头尾和完整行重叠窗口，批量提交，保留末态检查、替换及改写识别 |
| 复现。`sessionProjector.ts:160、535、1112、1131` 的 8 槽缓存 | 9 个文件各追加 1,114 B，最早项重建读 1,031,132 B，最新项追加仍读 787,546 B。初次 50,001 行、150,003 B 文件每轮失败读 281,075 B。按文件版本留可恢复续算状态与失败原因，热缓存限字节，变更后重试 |
| 静态及复现。`sessionProjector.ts:293、444`、`transcriptReducer.ts:255、754`、`activityIndex.ts:241`、`searchContentCoordinator.ts:374、418、522` | 每 256 条或 1 MiB 复制累计账本，统计重写全源日期。全文默认 512 MiB，注入 1 B 限额后数据库与 WAL 仍从 131,512 增到 172,496 B。批内增量归并，只改受影响日期，超预算暂停新投影。保留原子失败恢复 |
| 静态及复现。`sessionService.ts:4193、4224`、`sessionIndex.ts:427`、`searchContentIndex.ts:472、495、542`、`searchService.ts:407、544、643、980` | 每 500 条重查总数和 OFFSET，1 万条需 20 次 COUNT。短中文词命中 60 份，限一条仍打开 120 次、读 486,960 B。版本内共用有序轻目录和项目分组。先聚合定位与计数，分批核实正文。保留 worktree、精确计数和回退原文校验 |
| 复现。`sessionService.ts:5100、5172`、`sessionHistoryContext.ts:96、126`、`sessionHistoryRecovery.ts:47、109` | 300 条、338,890 B 文件，取一条页面读 86,016 B，上下文另读全量。同版四个并发恢复转换了 900 条，三个成功一个 busy。共享同版本在途解析，消费者分别取消。保留半行、命令归属、截断与错误区分 |
| 静态。`desktop/src/components/activity/BackgroundTaskOutput.tsx:51、69` 仅在任务运行且查看最新页时每 2.5 秒刷新。`src/server/api/sessions.ts:500、509`、`sessionBackgroundActivity.ts:178、182`、`boundedSessionHistory.ts:601、640` | 输出刷新先查恢复历史，再流式定位原始工具结果。活动列表并发读历史页与恢复投影。保留受验证的记录位置与文件版本，历史未改时按位置读。测旧 Bash 回执、同 ID 的多次使用、换页、文件替换和权限校验 |
| 复现。`workspaceService.ts:1178`、`sessionRewindService.ts:2604、2633、2693`、`sessionService.ts:7377、7461` | 检查点加工作区冷请求 1 次消息诊断及 3 次快照扫描，热请求各 1 次。文件未变只换 provider，累计扫描 2→2→4。文件历史键去掉无关模型信息，复用定位，保留 `sessionService.ts:3882` 真正依赖模型的检查 |
| 复现与静态。`workflowTranscriptProjection.ts:36、99、170`、`subagentRunService.ts:819、847`、`trajectoryService.ts:428、485` | 4 槽缓存按序读 5 个文件，第二轮全失效。热文件追加 3 B，指标只记 3 B，含前缀核实读 105,503 B。不同 toolRef 重扫父日志。共享家庭归属和定位，轨迹按全部 scope、blob 总字节限额，计入校验开销 |
| 静态。`src/server/services/cronScheduler.ts:228、297、404、1030`、`scheduledRunReadModel.ts:233、328、384`、`scheduledRunIndex.ts:375` | 写完整 runs 后再读验证并清表重插。先淘汰过期任务，按 run ID 增量更新。保留 summary 索引与完整记录文件回退 |
| 静态。`rollingStats.ts:66、108、152`、`antigravityStats.ts:220、265`、`diagnosticsService.ts:288、317、340、970` | 活动统计每 30 秒扫父子日志，512 项 FIFO 对顺序扫描 513 个来源敏感。诊断保留、状态、事件可三读同一份。按版本共用时间桶和解析结果，保留 WAL 一致性、坏行证据。`src/utils/stats.ts:447` 超过 100 MiB 的早期统计完整性待测 |

### 命令行与 SDK 也需要同一套渐进读取语义

隔离 51 份有效历史，`src/commands/resume/resume.tsx:110、189` 的 `/resume` 只得到前 50 份，渐进接口能再读 1 份。`src/utils/conversationRecovery.ts:721` 的 `--continue` 只用一个会话却读取 51 份。`src/utils/listSessionsImpl.ts:169、243、409` 的 SDK 列表峰值并行 51 个，限两项仍读 32 份。复用 `src/screens/ResumeConversation.tsx:138、310` 的续页能力，限制批次，覆盖直接 UUID、标题、活跃后台排除和重复副本择新。

SQLite 方面，`searchContentMigrations.ts:71、74` 的 `search_documents_source_line_idx` 和 UNIQUE 自动索引三列同序。临时库删除普通索引后查询计划使用自动索引，健康探针通过，1,000 行样例少用 110,592 B 页。`migrations.ts:89` 的 `session_entries_message_idx` 没查到前导 message_id 的生产查询，样例少用 151,552 B 页，`database.test.ts:444` 仍固定该契约。前者可经派生库版本迁移删除，后者先核查询契约。实际文件回收还取决于重建。保留 Trace revision 索引、off/shadow、动态 worker 和完整重建。

## 9. 桌面工作区、窗口与持久化

下表相对 `desktop/src/`。把“标签还存在”“视图正在显示”“原生资源仍存活”作为三个独立事实。标签决定所有权，宿主报告存活状态，视图负责附着，持久化只记录恢复意图。

| 触发与证据 | 改造与验收 |
| --- | --- |
| 复现。`stores/workspaceStore.ts:236、299、344`、`workspaceContentStore.ts:394、401、432`、`lib/workspace/useWorkspaceFileWatch.ts:48、76、116`。10 张图关掉 9 张，缓存仍留 10 张，监听 ready 刷新读取 10 个文件、2 个目录和一次状态 | 关闭、替换时释放大对象，冷缓存按字节控制。重连只校准活跃资源，保留缩放、滚动、根失效及读取失败时的上一版 |
| 复现。`workspaceStore.ts:44、586、594、759、799、844` 单栏 60 只限制普通打开。撤销达到 119，移入终端 120，分组撤销 240，序列化再恢复只剩 200，满额替换占位也失败 | 创建、替换、移动和撤销一处核对净增。失败保留撤销组和反馈，超限旧布局保留可恢复信息，测重启往返 |
| 复现。`workspaceStore.ts:700、709、712、813` 只比较撤销组数，回退后重新打开混合组可复活失效审查。`lib/workspace/types.ts:53`、`workspaceReviewStore.ts:213、524、705` 将 `message:4` 和 `message` 加序号 4 映射到同一缓存 | 按成员变化提交清理，来源使用结构化身份，从 source 取序号。保留旧定位、批注和混合组中有效文件。复测 `lib/workspace/persistence.test.ts:533、539` |
| 复现。`components/workbench/WorkspaceTerminalTab.tsx:26、38`、`pages/TerminalSettings.tsx:326、345` 和 `stores/sessionTabLimit.ts:26、78`。后台 shell 已退出而标签仍 live，写失败时仍有原生句柄却丢失保护。切远程再回来，全屏终端收到一次 kill 后变 idle | runtime 统一判断，启动中、持有句柄和未确认退出继续保护。真实关闭才销毁。测本机→远程→本机 spawn 1、kill 0，关闭后 kill 1，重启恢复停止态 |
| 复现。`components/layout/ContentRouter.tsx:134、137`、`components/workbench/WorkspaceSurface.tsx:294、308、377`。切设置后浏览器事件订阅归零，后台下载完成，回来仍显示进行中。`pages/TraceList.tsx:431` 的 `__trace__S` 又可被 ID 判断为普通会话，创建空 cwd 的持久终端 | 常驻的浏览器层持有事件桥，按页面和连接路由。标签类型优先，缺类型才按旧 ID 解码。测后台弹窗、关闭后下载及 Trace 无合成工作区 |
| 复现。`lib/workspace/persistenceBridge.ts:36、48`、`lib/workspace/persistence.ts:167、461、494`。终端状态变化写 3 次相同 JSON。`stores/tabStore.ts:511、644、667` 批关 15 个标签写 15 次、累计序列化 180 项 | 只订阅持久化投影，批量提交，保留逐项活动复核、pagehide 刷新、未知字段、写失败恢复和未来版本只读 |
| 复现。`lib/persistenceMigrations.ts:87、182、192、194、518` 和 `tabStore.ts:248、284、708、748、755、794、814` 分别规范化，旧 workbench 误按 `__workbench__s` 查询普通会话摘要。找不到时过滤，若只剩该项则恢复失败待重试。仅恢复设置页也先请求 200 条，模拟失败后 activeTabId 为空 | 两入口复用纯规范化和线性去重。特殊页独立恢复，普通标签优先当前项，批量补标题，保留旧数组、来源、连接器映射、404 与重试 |

### 重复渲染与后台开销

- `stores/workspaceReviewStore.ts:213、402、507、770` 清除 12 个比较后正文归零，请求 Map 还留 12 个键。`components/workbench/WorkspaceReviewTab.tsx:255、830、1260` 和 `components/workspace/WorkspaceDiffSurface.tsx:317、349` 重复解析 patch。一个比较保留一个解析结果、请求令牌和字节预算，观察器只追踪等待加载项。保留行定位、草稿及迟到响应保护。
- `components/workspace/surfaces/CodeSurface.tsx:137、349、364` 先算 Prism，再在主线程用 Shiki。Diff 独立 Worker 也有引擎和语言缓存。复用高亮 Worker，保留失败、超长行和焦点回退。文档 Blob 现有 3 项、192 MiB 上限。
- `components/workbench/WorkspaceFileTreePane.tsx:202、408、503` 每次滚动更新 store，双栏在监听禁用判断前仍排序和筛树。`WorkspaceBrowserAddressBar.tsx:59、77` 地址建议在菜单关闭时仍可全量排序。滚动以局部引用记账，切换再存，按历史变化更新建议索引，保留六条键盘导航。
- `pages/TerminalSettings.tsx:245、311、335` 每个 PTY 都订阅两个相同频道，退出仍留监听。`pages/ActiveSession.tsx:483、1274` 隐藏底栏仍可能 resize。一个常驻订阅按 requestId、session_id 路由，确认退出后解绑，保留滚屏，隐藏时跳过 resize。
- `features/theme/ThemeRuntime.tsx:48、156、169`、`stores/themeStore.ts:162、181` 聚焦、广播和首读可重复解码全部主题。xterm、浏览器和 Docx 只观察内建偏好。共用生效配色版本和在途读取，覆盖预览、撤销、跨窗及无广播恢复。`lib/desktopHost/useRemoteHosts.ts:25、29` 多实例也可共享版本化快照。保留表单错误隔离。

## 10. Electron 进程、更新和本地运行时

路径相对 `desktop/electron/`，服务文件在 `services/`。一份进程记录持有当前代次、启动承诺、就绪探测、窗口、停止和最终退出证据。每次回调都检查身份。进程存活、传输可用和排空成功分别记录。

| 复现或静态条件 | 处置和验收 |
| --- | --- |
| 复现。`desktop/electron/services/serverRuntime.ts:265、755、778、797、805、821` 把 error 当退出。假 PID 3001 仍活着，3002 已启动，退出只清后者。`serverRuntime.test.ts:1122` 已固定直接重启 | 区分无 PID 启动失败和运行错误。有 PID 等退出或可靠终止再替换，适配器已有同类反例 `serverRuntime.test.ts:1294`。测 error→exit、仅 error、退出时崩溃和重试并发 |
| 复现。`desktop/electron/main.ts:1595、1614、2028`、`desktop/electron/services/serverRuntime.ts:395、400、417` 与 `desktop/src/stores/updateStore.ts:579、588`。更新 prepare 后渲染进程消失，再取 URL 和再次准备都失败 | 主进程持有尝试身份及准备状态。窗口失效且能确认安装未接受时撤销、恢复服务。原生安装已接受或未知时保留原事务。测崩溃、重载、迟到 IPC 和明确拒绝 |
| 复现。`desktop/electron/main.ts:690、736、1856、2215` 重启 31415→31416 仍聚焦旧窗。`deepseekHarnessRuntime.ts:134、205、209、217、259、276、287、324` 显式 restart 先清地址。前进程异常退出、地址尚存时直接 start，新进程无输出可复用旧地址。分块输出只取到前半。退出只关窗 | [独立 Harness](../desktop/deepseek-harness.md) 按代持有进程树、地址和窗口，完整行解析后校验服务就绪。重启、退出和升级统一回收。系统 Node 与托管 Node 按套验证版本和 npx，缺 npx 时继续下一候选 |
| 复现。`previewLifecycle.ts:36`、`desktop/electron/main.ts:1961、1988、1995`。外链导航被阻止前已清页、断远程和取消登录。`desktop/electron/services/terminal.ts:641、737、769` 渲染进程崩溃时两个 PTY 保留，首个 kill 抛错会跳过下一个 | 主文档提交、进程消失、销毁各自触发幂等释放。逐项容错，覆盖创建中和重载失败。被阻止导航、iframe、同文档跳转保留资源。`desktop/electron/main.ts:444、467、476` Trace 加载失败也要销毁失败窗口并允许重试 |
| 静态及复现。`desktop/electron/main.ts:2143、2150、2175` 建窗先等 health 最长 30 秒，renderer 可再触发一轮。缩短超时，进程退出后探测仍由 1 增至 4。`sidecarManager.ts:247、292、332、1009` Windows PowerShell 查进程及逐项 taskkill 同步阻塞 | 存储准入完成后并行首窗和服务，复用首次结果，停止时取消探测与计时器。异步清理共用期限，保留网络桥顺序、启动超时同 PID、父进程和安装路径过滤、进程树退出确认 |
| 复现。`desktop/electron/services/serverRuntime.ts:724、738`、`sidecarManager.ts:535、572、681`。100 个短日志块触发同步读改写 100 次和脱敏 4,860 次 | 有界串行批处理，故障及退出刷新，保留 80 条、256 KiB、旧日志重新脱敏和原子替换 |
| 复现。`desktop/electron/services/terminal.ts:266、452、493、505、645、657`。macOS 10 文件热缓存连续两轮，每轮哈希 20 次、同步 xattr 22 次。Unix 登录 shell 每次同步运行，超时 2 秒 | 合并并发准备、批量属性操作，单项异常回退。保留文件变化、重新隔离和权限恢复检查。`preparedNodePtyDirs` 空转分支可收缩 |
| 复现与静态。`updater.ts:379、713、892、953` 两个下载源失败三轮，诊断长度 3、5、7。`nodeRuntime.ts:160` 首次安装整包驻留。`desktop/scripts/prepare-cloudflared.ts:114、132、189、200` 全部拼接后重复整包校验 | 留不可变元数据和当前尝试，错误历史有界。流式写临时文件、增量校验，保留离线缓存复验、失败清理和原子替换 |
| 静态。`desktop/electron/main.ts:187、2062、2098`、`antigravityCli.ts:240、293`、`desktop/electron/services/serverRuntime.ts:506` 单实例锁前、启动 Server 和 IPC ready 多次探测 | 锁后统一发现，托管场景复用，账号 SDK 按需引入。保留非 IPC 环境、Linux 孤儿恢复和运行中安装变化 |

### 执行驱动与历史回执

以下为静态审计。`src/server/serverRuntime.ts:1005、1009` 注册 Antigravity 和延迟探测的原生驱动。DSH ACP、Host 的预览与真实测试入口不能直接计入默认桌面耗时。

- `src/server/ws/handler.ts:1823、1959` 在 Antigravity 发送前等待 `src/server/services/runtimeFileHistory.ts:262`。普通问答和 `/compact` 可进入 Git 查询和遍历，最多检查 8,192 项、采集 500 文件、32 MiB。仅能证明没有写入能力时跳过，其他回合复用可验证基线，测脏文件、Shell 改动与还原。
- `src/server/runtime/dshDriver.ts:515、851、1445、1676` 的共享连接按会话给 exited Promise 加闭包，关路由后无法撤销。stdin 错误也会提前完成 exited，`controlPlane.ts:431` 随之移除连接。连接级只注册一个退出处理器，按活跃表派发，管道故障后确认 PID 退出。验同目录千次开关、存活引用回落和回合只结算一次。
- `src/server/ws/handler.ts:1852、1868、1925、1963、2248` 每阶段持久回执，`sessionService.ts:1810、1885、6583、6614、6645` 在追加后可重复扫描和查 UUID。保留所有阶段确认，由同一写入者按已校验版本增量更新投影和精确去重索引，外部改写后重建。
- `harness/src/nativeWorker.js:43、145、168、313、334` 保留全部输入 UUID 和完整流文本。`src/server/runtime/dshNativeDriver.ts:92、104` 的单帧 4 MiB 不能约束总积压。按字节控制队列，冷恢复校验精确已投递集合，测慢磁盘、长历史及首轮 UUID 跨进程重发。原型 `harness/src/hostSessions.js:136` 单独跟踪。

## 11. 手机、共享工作区与 H5

客户端文件相对 `mobile/src/`。每个设备连接实例持有请求、订阅、失效记录和退避，换址生成新实例。活动 ID、审批与摘要目录可分别刷新。

| 触发与定位 | 最小改法与验收 |
| --- | --- |
| 复现。`core/useFocusedResource.ts:18、39` 与 `core/focusedRequests.ts:23` 每次自动刷新取消在途请求。子代理、活动、定时任务周期 2、3、5 秒。慢请求连续 6 轮均取消，持续 loading。`desktop/src/components/mobile/useLiveSessionActivity.ts:36、66` 也有同类路径 | 自动刷新完成后再排下一轮。显式刷新、失焦、换连接和写后核对单独处理。慢响应能显示，过期审批仍可识别 |
| 复现。`state/AppContext.tsx:260、457` 和 `ui/files/useWorkspaceFiles.ts:25、49、107`。同设备换址，旧请求 1 次被取消，新连接 0 次，目录仍 loading | 根、子目录、展开和搜索按连接与会话识别。测同词重搜、迟到响应和新地址恢复 |
| 复现。`core/dashboardSync.ts:41、83、116、242`、`state/DashboardContext.tsx:90`。2,001 条会话先取 5 页再取状态，末页失败时状态请求为 0。普通页完成后 3 秒又扫。轻量模式新建普通运行会话未补摘要，活动缓存返回空 | 活动与审批独立同步，目录按需分页，以活动 ID 补缺失摘要。测末页失败仍可审批、电脑新建、归档运行及旧主机 404 |
| 静态。`ui/home/Dashboard.tsx:113、145、371`、`ui/navigation.ts:82、110`、`desktop/src/components/layout/AppShell.tsx:313、326`。点击归档中的活动会话先退栈，目标工作区随后拒绝。`app/changes.tsx:212` 和 `app/workspace.tsx:137` 反复互推 | 目标接纳后退栈，已知归档走可用原生入口。按同设备同会话复用页面，验点击后归档、目标不存在、深链及来回 20 次 |
| 复现与静态。`ui/home/useBackgroundCounts.ts:23、35` 50 个同项目运行项可发 50 次。`ui/home/homeList.ts:64、118`、`ui/home/Dashboard.tsx:57、129、406、429` 默认挂载最近 5 行及项目 6 行，收起后只剩最近 5 行。`app/files.tsx:120、195`、`ui/results/hooks.ts:30、60` 打开所有文件可额外取检查点及 12 个 diff | 计数绑定实际展示行，限制并发。改动页打开再取差异，沿用已有缓存。完整活动页和所有待审批行继续展示 |
| 复现。`ui/compose/RunSheet.tsx:335、464`、`ui/RuntimePicker.tsx:85、319`、`core/runtimeCatalog.ts:263、280`。假目录零保存项和 10 个缺目录保存项分别单次 7、17 个请求，两层 14、34 个 | 同次打开共用当前来源及目录，其他来源按需读取。关闭重开、凭据轮换和换来源重新核对 |
| 复现。`state/PushRegistrationContext.tsx:51、258` 每台电脑调用连接恢复。具备工作区存储能力时，`state/workspaceStorage.ts:145、369、428、461` 在原生草稿为空仍读清单和另外四类各一份附件 | 分离凭据恢复、草稿索引和附件按需读取。未选设备附件读取为零，保留缺件、凭据重验、首发未决和失败恢复。核对 [手机版说明](../mobile/index.md) 与[维护说明](mobile-maintenance.md) 对 Android 条件持久化的口径 |
| 复现。`desktop/src/pages/EmptySession.tsx:1528`、`desktop/src/lib/phoneWorkspace.ts:707` 与 `state/workspaceStorage.ts:291`。三次独立文字提交写三次整设备清单，未变化附件已有复用。`core/sessionStale.ts:25、100、135` 原生无桥编辑再删除 100 个会话，记录达到 200 个 mutations、100 个 stale，H5 留 100 个 stale | 短批量写，发送、换页和退后台前刷新，保留原子替换和附件确认顺序。按桥能力和连接生命周期回收已消费、删除及移除设备记录，保留桥启动失败补投 |
| 静态。`core/historyCache.ts:8` 限六会话，`core/sessionTransport.ts:503、1355` 每补页重新规范化全部已读消息。Android 共享工作区沿桌面全量读取，`core/workspaceBridge.ts:587、598` 与 `desktop/src/api/client.ts:214、261、417` 多次编码和解码 | 共用第 7、8 节的分页、版本和完整性约定，按页与字节缓存。桥内复用已解析结果，保留 HTTP 错误、回执、导出和重连语义 |
| 静态。`core/dashboard.ts:29`、`ui/home/Dashboard.tsx:103、375` 再次拼接排序，项目头、散项和待审等全量挂载，项目内只取有限行。多个运行行各自计时。`app/_layout.tsx:42、71` 等字体才挂导航与通知 | 单次派生、聚焦时钟、长列表只挂可见行。字体失败时导航、通知冷启动和首个任务可用 |
| 静态及复现。`desktop/index.html:110`、`desktop/src/main.tsx:59、95`、`AppShell.tsx:115、190、417` 首次扫码等路径可先恢复完整桌面再跳 `/m/`，交接探测缺独立期限。仅设旧 `EXPO_PUBLIC_ECHOFLOW_H5=1` 时，`mobile/app.config.ts:69` 选择 `/m` 而 `state/h5.ts:8` 判 false | 配对后优先判去向，探测有截止。构建与运行期统一前缀优先级。正式导出已设置新名，保留缺包、子路径、受限存储、旧深链、`/member` 与 `/models` |

### 旧手机的真实边界

对照 `v0.8.0` 的 Android 0.1.7 和 [手机版说明](../mobile/index.md)。保留 `codemobile`、`com.echoflow.agentmates.mobile`、同签升级、v1 配对登记、旧凭据键、offset 列表、mobile-status、summary、无 requestId 创建和无 requestInstanceId 审批的受控适配、schema 1 更新清单与历史下载入口。独立本机版用单独身份。

0.1.7 早于当前工作区桥。`core/workspaceBridge.ts:317、628、675`、`desktop/src/lib/phoneWorkspace.ts:257、555、691`、`ChatInput.tsx:1631、2024` 的单槽草稿、可选 origin 及同步发送仍有消费。集中到桥的解码和迁移层，覆盖纯附件、项目优先、明确拒绝、发送结果未知及中断恢复。

## 12. 八个 IM 平台

平台路径相对 `adapters/`。QQ、Slack、企业微信已走 `ImChatRuntime`。其余五个平台复用现有 `ChatPort`、`SessionStore`、`WsBridge` 的会话切换、命令确认和资源释放，保留各自的卡片、分片、编辑、扫码和平台 SDK。未配置的平台按现有流程不会全部启动。

### 会话、交付及附件

| 触发与证据 | 改造和验收 |
| --- | --- |
| 复现公共入口，逐平台追踪。`common/chat-runtime.ts:832、877、886`、`telegram/runtime.ts:541`、`wechat/runtime.ts:848`、`whatsapp/runtime.ts:475`、`feishu/runtime.ts:820`、`dingtalk/runtime.ts:496`。`/new` 先删绑定，创建失败原记录变 null | `common/session-recovery.ts:69、72` 亦先写后连接。复用 `common/session-selection.ts:59、68、80` 的连接就绪后条件替换。验无默认目录时取消选择、失败、超时、并发恢复、已接受但回包缺失及飞书卡片入口 |
| 复现。`common/chat-runtime.ts:484、490`、`common/ws-bridge.ts:503` 和五平台各自 `/clear` 在写入确认前清本地状态并报成功，随后收到失败 | 关联 `src/server/ws/handler.ts:3189、3199、3219` 的写入结果、请求和连接。旧主机仅提示已发送。测其他端同时清空、断线和写失败 |
| 复现。`feishu/extract-payload.ts:84`、`feishu/media.ts:100、135`、`common/attachment/attachment-store.ts:64、80、113、127`。两个同名 report.pdf 输入 A、B，路径相同，两个引用均读到 B。普通 `archive.part` 11 分钟后被清扫 | 展示名与唯一物理身份分离，独占暂存、原子发布、失败只清本次临时项。专用临时命名，按数据根统一可停止清扫或各平台只扫自身。验同毫秒并发、普通 .part、持续运行和中断 |
| 复现。`wecom/runtime.ts:94、133、175、237` 首次普通消息只到终态 Markdown。消息 B 后紧跟 /help C，流式回复用了 C 的 req_id。`common/chat-runtime.ts:951、1017、1021` 旧 A 迟到收尾可提前关闭新 B，影响 QQ、Slack、企业微信 | 提交回合时绑定回复锚点，捕获本代 buffer、response 和连接，异步返回只关闭原实例。保留同平台重复事件、恢复和重连处理 |
| 复现。`common/message-buffer.ts:34、75、83、101`。发送 A 期间 B 达到阈值，A 完成后五个刷新窗口仍看不到 B，直到 complete。企业微信 quiesce 返回后仍调用 replyStream | 一个串行发送队列同时处理刷新和完成，关停取消未提交定时器并等待在途发送。验无后续 delta、reset、取待发、终态一次、关停返回后零调用 |
| 复现。`wecom/runtime.ts:140、144` 末帧 ACK 丢失后再次主动发全文。`slack/runtime.ts:111、134、138` 首段 250 字成功，末尾编辑 429 后丢尾文 | 复用 `qq/runtime.ts:125、157` 的明确拒绝、已提交、结果未知语义。只给明确拒绝的未发尾文有限补送。未知时保留诊断和原锚点 |
| 复现及静态。`telegram/commands.ts:300、304、498` 五个 void 回调令慢模型切换提前释放队列。`feishu/runtime.ts:907、1242` 保存关闭流式仍可预建流式卡片。`whatsapp/runtime.ts:212、517、528` “清空”被送模型，`/news` 可被误认 `/new` | 返回命令 Promise，等待模型变更和关停。设置控制普通回复，审批卡独立。帮助和命令共享完整边界及平台能力 |
| 复现。`whatsapp/runtime.ts:204、424` 已调用格式转换，`whatsapp/format.ts:23` 分片前再次格式化，特定代码围栏内的表格可被第二次转换 | 统一在分片前处理一次。对照代码围栏、表格、长段、跨回合提示和停止 |
| 复现。`common/attachment/image-block-watcher.ts:47、66、84` 4,500 B 内联图整块 1 张，第 5,000 个字符切开时 0 张。`common/message-dedup.ts:33、48` 过期后续记 A 未更新淘汰顺序，容量 3 时新 A 再次放行 | 有界增量解析，去掉未消费的全文副本。续期先删再插，先排过期再按容量淘汰。微信生产收件进度另行持久化 |
| 静态。`qq/media.ts:73`、`wecom/media.ts:95`、`whatsapp/media.ts:82` 整包下载落盘后才判断，`slack/api.ts:165` 整包入内存后检查 | 复用 `common/transport.ts:6、29` 的取消和有界读取。限制并发，验 10 MiB 图片、30 MiB 文件、未知长度和中途超限 |

### 启动、恢复及长期运行

- `src/server/api/adapters.ts:30、31、182、730` 与 `whatsapp/session.ts:19` 使第一次普通配置 GET 也加载 WhatsApp SDK。隔离缺 Baileys 时 API 导入失败，假 SDK 下 GET 成功且加载一次。只延迟 session 或 `whatsapp/protocol.ts:11` 任一路仍然加载 SDK。把目录检查独立为轻量读取、两路均延迟后，缺 SDK 的两次配置 GET 均返回 200。验启动清扫、扫码、解绑和目录锁。`desktop/src/stores/adapterStore.ts:79、259、387` 和 `desktop/electron/services/serverRuntime.ts:634、646` 按配置差值重启，发码复用实时配置，保留撤销和显式平台选择语义。
- `common/session-selection.ts:134、159、239、293` 展示 8 条，模拟 1 万条仅一条可见仍请求 100 次。按项目和 worktree 下推分页。`common/http-client.ts:201、213` 预检取正文。模拟 413 时，`common/session-selection.ts:45、49` 阻断手选历史，`common/session-recovery.ts:191、196、210、226、235` 自动恢复在目录允许时仍尝试连接。`src/server/services/sessionService.ts:1038、5003、5166、5761` 的摘要只查文件，保留期为 0 的内存会话需能单独确认存活。先按当前权限探测，区分已删除、内存会话、无权访问与旧主机缺路由，保留旧版历史页回退。
- `common/session-store.ts:50、137、209` 和四个平台运行时可每帧同步读整份绑定。按文件版本复用只读快照，写前重查。`wechat/inbox.ts:56、87、94` 反复重写至多 5,000 项，保留副作用前 started 的持久性和游标顺序。
- `whatsapp/protocol.ts:47、131、246` 和 `qq/qr-auth.ts:55、134` 的扫码过期依赖下一次请求。模拟超过 2 分钟仍开 WhatsApp socket，10 分钟后 QQ 仍未 dispose。尝试到期主动释放，旧代只清自己的临时数据。
- `common/standalone-worker.ts:11`、`src/server/services/standaloneIm.ts:55、75、109`。模拟排空失败退出 1 仍报 connecting，终止未确认也能正常 close。与第 10 节共用退出、排空、终止未确认的判定，显示部分平台失败。

## 13. 远程连接、工作区服务与原生操作

### 远程读写与浏览器

下表相对 `src/server/`，桌面桥相对 `desktop/electron/services/`。

| 触发与定位 | 改造和验收 |
| --- | --- |
| 复现。`p2p/mux.ts:105、177、288、394` 仅 HTTP 等空间。暂停 ctl，发送 1,000 条 1 KiB 消息，关流后仍积压 1,000 帧，恢复首轮继续发 249 帧 | 按流限制队列字节，关闭即清本流，超限走现有断线续接。测最后订阅者退出、背压和三分钟恢复 |
| 复现。`services/browserMcpBridge.ts:19、96`、`browserUseService.ts:150、207`、`browserPage.ts:195` 和 `browserSessions.ts:244、257` 共享事件但分别淘汰。四个并存的活跃回合各有多帧，每轮累计 8 × 1,048,576 个 Base64 字符。去重后仍引用 32 × 1,048,576 字符，全局表的上限为 24 × 1,048,576 字符。某会话事件全部淘汰后 `ws/handler.ts:3401` 重连摘要为空。单桥换轮会释放前一轮 | 图片预算统一，活跃页面索引独立。保留终态回放。`api/sessionWorkspaceBrowser.ts:85、154` 的内层测试回放改测实际外层后可收缩 |
| 复现。`remoteHostManager.ts:702`、`services/remoteHostWorkspace.ts:26、38` 与 `workspaceGit.ts:53、65`。模拟 12 个仓库手动刷新调用 Git 84 次 | 合并分支及状态查询，保留前后身份复核。分支中途切换不能混合报告。`workspaceService.ts:431、1883` 只接收未跟踪文件的逐项分支可收缩 |
| 静态。`services/remoteHostSync.ts:138` 每页重建目录，`remoteSkillTransfer.ts:120、129` 重传预览首片，`services/remoteHostSkillSync.ts:181、252、506、541` 双层 Base64，覆盖时每片重扫旧目录。七片中断可留 5.25 MiB 至授权结束 | 版本化目录、元数据预检、按需取片，暂存按上传身份和期限收回。保留提交前复核、续传、回滚及旧单次导出 |
| 静态。`src/server/serverRuntime.ts:596`、`api/h5-access.ts:47` 和 `services/managedSettingsService.ts:46` 本机 H5 配置 GET 可读三次设置。`src/server/router.ts:123` 和 `src/server/publicAccess.ts:694` 两次投影 | 请求内复用快照和结果，下次请求仍读新版本。保留注入处理器和公网输出契约 |
| 静态。`src/server/api/sessions.ts:1077`、`api/workspaceSearch.ts:13` 未传取消，连续搜索每次可跑两次 Git。`services/workspaceService.ts:824、848` 各订阅独立监听、250 ms 扫描 | 透传取消，按目录合并 watcher，末订阅释放。`src/server/api/filesystem.ts:270、367、415` 的回退仅在确认实际入口和迁移 `src/server/__tests__/filesystem.test.ts:318` 后精简 |
| 静态。`services/workspaceService.ts:540、581、701` 整图转 dataUrl，20 MiB 下载分块后再拼接，`src/server/api/filesystem.ts:157` 可同步读 50 MiB。`src/server/api/sessions.ts:1543` Diff 克隆后反解 | 按需读取、限制总量，下载预分配并检测增长。序列化前判错。保留旧 dataUrl、HTTP 状态、`api/previewFs.ts:224、244` 的 Range 及 HTML 改写 |

### Computer Use

执行前沿用设置中的一次全局同意、全局禁用、OS 权限、目标和进程有效性检查。下列为宿主代码、模拟 runner 或静态分析，设备操作和原生时延待平台实测。

| 触发与证据 | 改造和验收 |
| --- | --- |
| `src/utils/computerUse/agentDesktopBridge.ts:95、234、287、325`。显式 session start 成功后、光标初始化前撤权，模拟返回 not_delivered/safe，重试新增第二个会话 | 创建结果和光标初始化分开记录，保留已创建 ID。已接受或结果未知禁止重放。测初始化中取消、显式关闭及 shutdown 清理 |
| `agentDesktopArguments.ts:54、95`、`agentDesktopResult.ts:102、105` 和 `agentDesktopBridge.ts:327`。Windows/Linux 假 runner 的失败截图留下文件。`src/vendor/computer-use-mcp/agentDesktopDispatch.ts:28`、`src/vendor/computer-use-mcp/mcpServer.ts:449` 队尾 Promise 还保留最后一次成功结果 | 本次临时图片在 finally 逐项清，用户 trace 或 debug 导出保留。队尾转成只表示完成的 Promise。六次模拟图片后最后一张仍存活，追加无图命令后均释放。测失败续队、批次超限和回收 |
| 静态。`native/cu-helper/Sources/cu-helper/WindowCaptureStream.swift:237、250、386、598、711` 配置上限 60 帧/秒，队深 5。2048 × 768 BGRA 每帧约 6 MiB。`Daemon.swift:610` 生产只查尺寸和水位，截图另取 | 用帧时间、尺寸、代次和有效性代替常驻整帧像素副本，保留动作后新帧、遮挡、静止和换窗判定。帧率上限不能当作实际复制速率 |
| `src/cli/print.ts:2415`、`src/cli/computerUseMcpRefresh.ts:70、114`、`src/utils/computerUse/cuHelperInstall.ts:205、288、419`。开启后安装版模拟每轮读 6 份签名文件、同步调用 codesign 9 次 | 分离工具注册和实际启动准备，合并同一次替换的验证，真实启动前完整验签。覆盖同进程目标被替换 |
| `src/utils/computerUse/mcpServer.ts:27、32、67` 首连枚举并生成应用图标，等待最多一秒，`src/vendor/computer-use-mcp/tools.ts:88` 忽略名称。`src/server/api/computer-use.ts:740` 的旧单次枚举还会被 Swift 入口拒绝 | 移除启动枚举和失效回退，显式请求仍可列应用。`agentDesktopBridge.ts:206、301` 光标配置持续失败时 5 条命令额外启用 5 次，按回合退避，保留显式启停、提示和下轮恢复 |

## 14. 扩展、市场和辅助面板

### 扩展加载与数据归属

- **复现**。假 LSP 通过 `src/services/lsp/passiveFeedback.ts:117、191` 和 `LSPDiagnosticRegistry.ts:73、206` 连续向同一 URI 发送 1,000 次，再发空诊断。修好后仍有 1,000 条待处理记录，下一轮交付 10 条旧错误。按服务与规范路径只留最新集合，空集合撤销，保留跨轮去重和总量限制。
- **静态**。`src/server/services/expertMarket/installService.ts:338、465、518、567` 共享技能引用在升级移除技能时可遗留，失败还会整表回滚。按技能串行提交新旧差集，只撤销本次变更，测两位专家共用、交错失败及最后引用释放。
- **静态**。`desktop/src/stores/mcpStore.ts:121` 逐项目并发读全表，`src/services/mcp/config.ts:1368` 和 `src/utils/plugins/pluginLoader.ts:1987、3057、3112` 缓存与安装目录缺项目区分。`src/server/services/pluginService.ts:270、390、504、698` 列表、详情均可构建全量，空解析还会重复尝试。复用项目能力目录，按需加载描述，测两个项目同名异版、切换目录、损坏 LSP 配置只报一次。
- **静态**。`src/server/api/mcp.ts:377、830、839` 手动重连时发现后清缓存再连接，可能两次启动 stdio。`src/server/services/mainStationExtensions/connectors.ts:297、361、381、391` 重复检查命令。一次操作复用发现结果，保留每个匹配会话的独立重连、缺命令和冲突复核。
- **静态**。`desktop/src/pages/Connectors.tsx:114` 操作中每 1.5 秒读列表，`src/server/services/connectorService.ts:62、100` 对闲置已安装项逐个重读状态，空表和新增自定义 ID 可能未同步。请求内读一份快照，合并在途操作，测双实例新增、删除和撤销。
- **静态**。`src/server/api/skills.ts:32`、`src/server/services/market/catalog/catalog.ts:25、76` 启动建立 398 项本地目录。`market/marketService.ts:219、421、441` 默认一页 24 项，先映射全部命中，再检查已有目录。延后目录加载，无安装或其他全量筛选需要时先分页，保留筛选满页和离线首页。

### 桌面辅助面板

以下静态路径相对 `desktop/src/`。

| 入口 | 影响和处理 |
| --- | --- |
| `features/pets/PetApp.tsx:219、310、339、364`、`src/server/serverRuntime.ts:566`、`src/server/api/sessions.ts:694` | 每 5 秒读列表、每 2 秒逐项状态，九项可再查列表九次。最近九条限制使测试里的第十条审批无法到达。提供同权限范围内的活动投影，审批按最新实例复核，验证第十条及失败状态 |
| `features/pets/PetApp.tsx:133、247、265`、`desktop/electron/services/pets.ts:121、1454` | 内置角色也每 30 秒重读、编码自定义图库。按选中角色加载，设置页才读全库，保留切换、缺包及图集。原生隐藏已销毁窗口 |
| `stores/sessionStore.ts:188、197、407`、`components/layout/useSessionPins.ts:46、68` | 超出项目预览的未打开置顶记录可能反复被移除、隐藏和补读。纳入打开标签的摘要保留规则，测置顶第七条、归档、撤销及换主机 |
| `pages/EmptySession.tsx:394、404、526`、`src/server/services/capabilityMentionService.ts:102、126` | 打开及关闭 +、@、/ 菜单重复发现技能、插件和图像能力，旧请求可回写。只在需要时按项目、来源和模式刷新，校验代次，保留同名个人 imagegen 回退 |
| `stores/voiceInputStore.ts:113、154、163`、`src/server/services/voice/voiceService.ts:205` | 纠错模型设置后重读整个目录，迟到 A 可覆盖 B。复用保存回执的当前解析结果，旧主机补读时校验版本，保留下载进度 |
| `pages/ActivitySettings.tsx:169、175`、`src/utils/statsCache.ts:451` | 桌面用本地日期，统计按 UTC 分桶。跨 UTC 午夜时图表和累计可差一天。共用 generatedAt 的日历窗口，验证 90 天、热力图和分享图 |
| `pages/TraceList.tsx:72、151`、`pages/TraceSession.tsx:145、166、210` | 每 5 秒重拉所有已加载页，加载 250 条后每轮至少两遍候选。探测一次超时可能持续走 1.5 秒完整快照。按第 8 节的查询版本增量更新，确认旧接口缺失才降级，瞬时失败退避恢复 |

## 15. 源码增长、启动依赖与分发体积

### 先看用户实际走的入口

| 范围与方法 | 基线和隔离对照 | 结论及复测方法 |
| --- | --- | --- |
| Git 树 `v0.7.7` → 本次基线。按文件名识别测试与 fixture，排除声明文件 | 文件 10,000→11,275，总字节折算 194.90→208.44 MiB。JS/TS 测试和样例 20.45→38.29 MiB，其他脚本 48.41→54.25 MiB | 脚本净增约 75% 来自测试和夹具。保留回归覆盖，运行成本按导入、调用和分发单独核算 |
| 隔离 Bun 新进程，preload 后导入 `src/server/index.ts`，关闭转译缓存，监听前取差 | 四次 2,122、2,044、2,364、2,789 ms，中位约 2.24 秒。RSS 增量 186、182、181、186 MiB，中位 184 MiB。仓内模块缓存 1,704 项，含 180 个工具、102 个命令、118 个组件。单独存储入口 44 项、183–232 ms、38–39 MiB | 这是源码导入阶段。打包版首窗、服务就绪、首请求和模型首输出要另计。使用同一沙盒和入口比对，避免把差额全算作可省开销 |
| CLI 帮助与版本 | `src/entrypoints/cli.tsx:62、320`。`--version` 在 src 内载入 1 项，`--help` 载入 1,416 项，含 178 个工具、105 个命令、125 个组件、10 个迁移 | 分离帮助元数据与 action，按子命令加载工具和实现。保持帮助输出、启动前配置、显式恢复和隐藏参数语义 |
| 静态图 | 用 Bun.Transpiler 扫描 7,132 个脚本，只计解析到仓内脚本的静态 import，排除动态导入、require 与外部包。`desktop/src/components/markdown/MarkdownHtml.tsx` 只扫描文件开头的 8 条导入声明。`src/server/serverRuntime.ts` 可达 1,697，`src/main.tsx` 可达 1,381，重合 1,314。`src/tools.ts`、`src/utils/messages.ts`、`src/commands.ts`、`src/utils/api.ts` 同处 309 节点强连通分量。约 1,300 个 src 测试中 550 个静态可达该循环 | 直接静态路径形成多个入口。只延迟 agents API 仅推后约 4 项。动态调用、编译裁剪和测试 mock 需按入口验证，模块数不可换算为 CPU |
| 独立索引对照 | 把只读类型守卫、消息常量放进现有轻模块，统计与 reducer 改从轻模块读。单独导入 `localIndex/coordinator.ts` 从 1,280 项降到 256，RSS 增量 153–154→55 MiB，耗时 2.73–2.96→0.83–1.01 秒 | 同样改动放回完整 Server 仍为 **1,704→1,704**。必须同时处理其他静态入口。保留独立索引测量作局部回归，以真实 Server 复测作为合并条件 |

### 服务端从启动到第一次打开输入框

从 `src/server/serverRuntime.ts` 出发，走到 309 个模块组成的循环就停。39 个循环外文件有 82 条直接进入该循环的静态引用。只处理 `src/server/api/agents.ts` 或索引的单个导入，其他路径仍会拉起工具、消息和命令。组合对照按以下顺序改动临时副本。

1. 将 `src/server/router.ts:17、23、37、185` 等处 Agent、插件、技能、市场、专家市场、MCP、主站扩展、Doctor、活动统计和工作流十组接口推迟到首次请求。会话和设置的公共处理仍保留，分别延迟技能列表、分支、回滚、工作流、历史清理及输出样式。子代理工作流和后台任务临时目录也在使用点取。单独做这一组，实际导入 **1,704→1,665**，仍加载 102 个命令模块。
2. 将中断常量、消息类型判断、路径展开、项目目录身份、标题文本和本地 token 估算从重实现中取出，保留原函数内容。文件历史写入、编辑器通知、附件规范化及 worktree 操作按需取用。见 `src/utils/permissions/pathValidation.ts:80`、`src/services/mcp/config.ts:212`、`src/utils/sessionTitle.ts:35`、`src/services/tokenEstimation.ts:351`、`src/utils/fileHistory.ts:24、33`、`src/server/services/repositoryLaunchService.ts:11`。
3. `src/server/router.ts:185` 的 `/api/tasks` 与 `/api/agents` 共用入口。组合后第一次只查任务就从 715 回到 1,670 个模块。将 `src/server/api/agents.ts:300` 的任务处理连同原错误映射独立加载，按 ID、按列表、查全部三个入口均返回成功，模块数为 717。`desktop/src/pages/ActiveSession.tsx:593` 打开会话就有该请求。

**四组配对实验**。同一临时源码树，基线与上述三项合并的副本按 AB、BA、BA、AB 顺序交替。每次在独立用户目录启动新的 Bun 进程，禁用转译缓存。加载 preload 后开始计时，导入 `src/server/index.ts`，监听回环随机端口。并发调用 `desktop/src/stores/settingsStore.ts:468` 对应七个接口，再依次列会话、建空会话、取消息、查该会话任务、查 Agent 和技能。统计仓内模块数、从起点累计耗时和 RSS 增量的中位数。每次均使用同样的模拟环境。另用组合副本通过 `src/server/__tests__/e2e/side-chat.test.ts` 的首个 WebSocket 侧聊流程。

| 到达阶段 | 仓内模块，基线→对照 | 累计耗时中位数，ms | RSS 增量中位数，MiB |
| --- | ---: | ---: | ---: |
| 导入结束 | 1,704 → 715 | 2,271.5 → 769.5 | 179 → 105.5 |
| 开始监听 | 1,704 → 715 | 2,380 → 920 | 181 → 106 |
| 七个设置相关请求完成 | 1,704 → 715 | 2,695.5 → 1,082 | 155.5 → 111 |
| 列表、创建、消息完成 | 1,704 → 715 | 2,875.5 → 1,217.5 | 161 → 117.5 |
| 任务查询完成 | 1,704 → 717 | 2,880.5 → 1,222.5 | 161 → 118 |
| Agent 目录完成 | 1,721 → 1,690 | 2,933.5 → 1,754.5 | 165 → 169 |
| 技能目录完成 | 1,721 → 1,692 | 2,946.5 → 1,824 | 166 → 170.5 |

导入耗时范围为基线 1,657–2,773 ms、对照 608–931 ms。首次 Agent 请求单步中位数 **61→532 ms**。独立新进程从 715 个模块直接请求技能列表升到 1,667 个，请求普通会话斜杠命令升到 1,687 个。`desktop/src/pages/EmptySession.tsx:524、558` 挂载即取技能和 Agent，`desktop/src/components/chat/ChatInput.tsx:938` 在普通非成员、非原生会话也取 Agent，`desktop/src/stores/chatStore.ts:4800` 可触发命令请求。上述计时使用固定顺序的真实 HTTP 请求。下组再加入 `@` 候选和并发请求。打包版首窗、首次有内容的会话及长驻内存需独立复测。

**正式改造从输入框需要的数据开始**。保留完整 Agent 设置和技能管理接口。输入框按需取得当前绑定可用的命令、Agent 和引用候选。管理页需要时再取工具选项与完整版目录。`src/server/api/sessions.ts:1691` 的 CLI 命令、旧自定义命令和项目技能仍需合并，`src/server/api/skills.ts:482、577` 的首次发现、lean 过滤和热刷新分别回归。把 715 当成导入阶段的实验读数，同时验收首个输入框、目录可用、首次工具调用和再次打开的耗时及内存。临时副本用按调用取模块的方式验证依赖关系，落地复用现有模块边界、共享实现与正式类型检查。

- `src/server/api/agents.ts:60、278` 为目录读取 `getAllBaseTools`，沿工具实现可达 Ink。轻量目录复用现有注册信息，执行及真实权限判定仍走既有实现。
- `src/server/ws/handler.ts:89` 只取两条中断消息，`localIndex/transcriptReducer.ts`、`rollingStats.ts` 和 `src/utils/stats.ts` 同类依赖下沉到 `src/constants/messages.ts`、`src/utils/sessionStoragePortable.ts`。去除只读投影到写入者的反向依赖。
- `src/server/services/expertMarket/installService.ts:8` 只为清缓存载入全部命令，`src/utils/managedEnv.ts:8` 经 `src/server/proxy/standaloneProviderProxy.ts:1` 引入完整代理。把失效操作交给持有缓存的模块，代理在首次实际请求加载。保留同步获得监听端口及真实首请求时延测试。

### 输入框并发读取和斜杠命令的组合对照

`desktop/src/pages/EmptySession.tsx:397、524、558` 挂载时会取得 `/api/skills/mentions`、`/api/skills` 和 `/api/agents`。`desktop/src/components/chat/ChatInput.tsx:576、938` 在普通会话里也有两处读取。菜单开关会再次请求候选，见 `src/server/services/capabilityMentionService.ts:90、102` 中的插件与技能缓存失效。

在上一轮临时副本上增加以下修改。仍用同一个 Agent、技能及命令加载器计算可用性。

1. 让 `src/server/api/agents.ts:156、277、414、906` 在取得有效 Agent 后直接投影 `agentType`、`description`、`modelDisplay`、`source`，对应 `desktop/src/components/chat/composerUtils.ts:236`。完整管理接口再枚举工具、展开提示和读取可编辑目标。新客户端也要能从旧主机的完整响应读取这四个字段。
2. 把目录扫描用到的工具清单解析、路径展开、粗略计数和项目目录定位从执行代码中提取。复用 `src/utils/permissions/permissionSetup.ts:905` 的纯解析、`src/utils/sessionStoragePortable.ts:427` 的只读定位。让 `src/utils/plugins/marketplaceManager.ts:60`、`pluginInstallationHelpers.ts:20` 在实际变更时才加载全局失效代码。技能的 Shell 展开、会话记忆和消息处理在执行时取。
3. 捆绑技能注册与权限校验共用 `src/utils/permissions/filesystem.ts:333、360` 的临时根与随机目录。将这两个函数和原缓存一起放进轻量模块。两个入口读取同一个目录的断言通过。
4. `src/server/api/skills.ts:577` 仍调用 `src/commands.ts:377` 的编译内置表。推迟命令执行、模型校验、沙箱详情及策略请求的重试依赖后，斜杠请求仍加载到 1,693 个模块。进一步定位到 `src/commands.ts:449` 顶层 require 经工作流发现进入 `src/utils/workflows/paths.ts:9`，只为读项目路径却引入完整会话写入者。改用现有只读定位后降到 961 个。此前的静态 import 图未统计这条 require。

**同一组非空数据的四次配对**。A 为基线，B 为对照，顺序为 AB、BA、BA、AB。每次使用独立目录和全新进程，沿用测试沙盒的 `NODE_ENV=test`。用模拟凭据，创建用户与项目同名 Agent、普通和分叉技能、隐藏技能、`.agents` 技能和旧命令。计时同上一表，剔除准备数据的时间。从任务查询完成起并发取三个目录，重复一次，再依次取 lean 候选、无 CLI 快照的会话斜杠命令和完整 Agent 管理目录。数值为各阶段中位数，代表服务端源码进程。

| 阶段 | 仓内模块，基线→对照 | 累计耗时，ms | 本步耗时，ms | RSS 增量，MiB |
| --- | ---: | ---: | ---: | ---: |
| 任务查询 | 1,704 → 717 | 2,292.5 → 1,030.5 | 5.5 → 6 | 160.5 → 113.5 |
| 首次并发目录 | 1,741 → 832 | 2,382.5 → 1,151 | 105 → 111 | 167.5 → 130 |
| 再次并发目录 | 1,741 → 832 | 2,414 → 1,172 | 32 → 18 | 169.5 → 131.5 |
| lean 候选 | 1,741 → 832 | 2,426.5 → 1,185.5 | 14.5 → 12.5 | 171 → 131 |
| 会话斜杠命令 | 1,742 → 961 | 2,440.5 → 1,211 | 15.5 → 24.5 | 172.5 → 135 |
| 完整 Agent 管理目录 | 1,742 → 1,712 | 2,458 → 2,010 | 20 → 813 | 173.5 → 169 |

首次目录完成范围为基线 1,933–4,530 ms、对照 1,116–1,177 ms。首次目录请求本身多 6 ms，主要收益来自少加载执行代码。进入管理页时，完整工具表会重新引入大部分依赖。把管理页首开等待和取消纳入验收，避免在登录或普通输入时用后台全量预热抵消收益。

**返回内容**。8 个有效 Agent 的输入框字段、5 项技能、7 项普通候选、6 项 lean 候选、21 项会话命令、14 个可用工具、4 项 lean 命令及完整管理响应，归一临时根与随机目录后各组摘要一致。Agent 目录 JSON 由 54,625 B 降至 2,755 B。另做一次无凭据对照，双方均有 9 条会话命令，保留捆绑技能和旧命令。临时副本定向通过 `src/server/__tests__/skills.test.ts` 9 项、`src/server/__tests__/agents-api.test.ts` 5 项，覆盖跨项目插件、重载、服务商、移动目录、lean、YAML 及编辑边界。再把目录改动、第 1 节单次分发和末节 19 个占位、8 个闲置函数的清理合在一个临时副本，真实 CLI 的 1、2、3 端 `Write` 均通过。

**大目录单次对照**。另加 100 个各带 4,096 字符正文的项目 Agent。按加号菜单的需求再返回 `isActive` 和 `color`，保留手机编辑授权字段，本组仅测桌面响应，见 `desktop/src/components/chat/useCapabilityMenu.ts:243`、`capabilityMenuModel.ts:419`。108 个有效 Agent 的目录 JSON 从 955,425 B 降为 19,714 B。每次刷新进入 `src/server/services/agentService.ts:96` 的编辑目标读取从 205 次降为 0，管理页仍读 205 次。两次并发刷新后，两边累计均清插件安装缓存 4 次、技能缓存 2 次。后续按项目、配置版本和服务商合并同一时刻的查询，保留外部开关变更、首次发现及权限复核。

**管理页与编辑表单的后续对照**。`desktop/src/components/settings/AgentManager.tsx:210、618、645` 在进页时取完整目录，首次消费工具名列表是在创建或编辑表单初始化时。临时按需读取工具名，在同一请求内复用相同来源、名称、文件和目录的有效 Agent。上述大目录的编辑目标读取从 205 次降至 103 次。管理与工具结果合并后和旧入口响应一致。写入时仍要重查目标和权限。

用 8 个 Agent 和模拟凭据在 `NODE_ENV=production` 下再做四次配对。输入框目录完成时仓内模块仍为 1,741→832，累计耗时中位数 2,388→1,519.5 ms。随后取斜杠命令和管理列表，对照均停在 961 个模块。管理列表请求为 20→24.5 ms，首次进入编辑时对照另花 667.5 ms 取工具名，模块升至 1,712 个。基线已在列表中返回工具名。正式实现若拆分，要在区分内置和自定义工具前取得同一项目的有效工具清单。继续保留旧接口和未知工具。此副本通过技能、Agent 各 9 项定向回归。

### 桌面首窗与设置页

普通主窗 `desktop/src/App.tsx` 静态可达 817 个本地脚本。聊天 store 所在循环涉及 11 个模块，设置与 i18n、Computer Use 审批与 WS 也有反向依赖。用锁定版 Vite `transformRequest` 和 React 离线挂载复核。下表是同一主窗静态依赖的累计差额，脚本源码字节和生产传输量应分开测。

| 按需加载范围 | 可推后的本地脚本 | 对应源码 |
| --- | ---: | ---: |
| `desktop/src/components/layout/ContentRouter.tsx:8、71、152` 的 Settings | 103 | 1,254 KiB |
| 同时处理 `desktop/src/components/remote/RemoteHostBoundary.tsx:8、80` 的 RemoteHostSettings | 108 | 1,336 KiB |
| 再同时处理 ContentRouter 和 `desktop/src/App.tsx:18、29` 的 TraceSession | 127 | 1,517 KiB |

- `desktop/src/pages/settings/PublicAccessSettings.tsx:2` 引入 qrcode，两处设置入口都需延迟。Trace 只切其中一处收益为零。只在页面区域使用 Suspense，保留常驻草稿、会话、浏览器和终端。恢复时激活的设置页按路由直接加载。`MermaidRenderer.tsx:3` 静态引入 Mermaid，`desktop/vite.config.ts:21` 忽略无效动态导入警告，主题运行时经 `features/theme/themePack.ts:1` 引入 ZIP 工具。核对普通主窗与自动宠物窗的实际分块。
- `desktop/src/main.tsx:40、90` 串行加载工作区恢复桥，静态可达 128 项，与 App 重合 126 项。独立 Trace 窗也初始化写入桥。复用 `desktop/src/App.tsx:26` 的完整参数判定，隔离挂载中该窗口写入桥初始化 1→0。保留主题、访问控制及残缺参数回主窗。
- `desktop/src/components/layout/AppShell.tsx:190` 等待 `desktop/src/stores/settingsStore.ts:468` 七个读取。隔离挂载时 H5 或 Trace 任一挂起就停在启动页，`desktop/src/api/client.ts:21` 默认超时 120 秒。主窗先等权限、模型列表、当前模型、effort 和用户设置，H5 与 Trace 由使用方按需读取。保留完整 fetchAll、手机工作区的跳过逻辑和连接换代保护。
- `desktop/src/pages/Settings.tsx:115、168` 初次挂载先打开旧页。从 providers 直达 H5 多发 providers、Magpie 两个请求，首渲染采用合法待选页后为 0 个。`desktop/src/pages/settings/H5Settings.tsx:73`、`desktop/src/pages/settings/ProviderSettings.tsx:436` 直达服务商时重复拉表，父页仅列表态取数后 2→1。

### 桌面打包清单的最大候选

[桌面配置](../../desktop/package.json) 第 25、42、149、175 行和[打包钩子](../../desktop/scripts/package-binaries.mjs)。在 Linux x64 上使用仓库同版锁及已装依赖，临时清单链接同一份 node_modules，调用锁定 app-builder-lib 的 `getNodeModuleFileMatcher` 与 `computeNodeModuleFileSets`，使用 Bun 依赖遍历和 Linux 默认过滤。本次复用 Linux 已安装目录，对照生产依赖收集阶段的普通文件。`.github/workflows/release-desktop.yml:644` 使用 `--cpu="*"`，六个目标的结果须分别核算。计入渲染器已由 Vite 处理、同时可能作为 Node 依赖再收的文件。

| 临时清单 | 模块目录 | 普通文件 | 收集字节 | 与基线差额 |
| --- | ---: | ---: | ---: | ---: |
| 当前清单 | 386 | 18,906 | 249,185,635 | — |
| 只把 `mermaid`、`lucide-react`、`shiki`、`@shikijs/langs`、`react-shiki` 改为构建依赖 | 174 | 6,792 | 100,843,898 | **148,341,737 B，141.47 MiB** |
| 探索边界，仅保留 node-pty、baileys-core、builder-util-runtime、electron-updater、semver、sharp 六项直接生产依赖 | 26 | 513 | 46,570,834 | 202,614,801 B，193.23 MiB |

第一组差额包括 Mermaid 74,598,537 B、Lucide 23,757,946 B、Shiki 语言包 8,067,083 B 和其余独占依赖。优先核实这五项，保留 Vite 入口、动态语言、字体、Worker、许可证和构建安装。第三行仅探测上限，两行差额相互包含。正式候选须更新相应锁，按发行参数核对各目标的 ASAR、unpacked、sharp 可选依赖和压缩后体积。在脱离源码的安装目录验图表、图标、代码块、Diff、更新、终端、媒体及 IM。`desktop/src/components/chat/CodeViewer.tsx:113、121、231` 可回退 Prism，`desktop/src/components/workspace/workspaceDiffHighlighter.ts:348、601` 可回退纯文本，须确认 Shiki 引擎、动态语言块、WASM 和 Worker 真正成功。该实验只测收集阶段。

| 独立候选 | 实测口径和保留边界 |
| --- | --- |
| Electron 主进程翻译 | `desktop/electron/services/idlePowerHost.ts:2` 为 10 个键引入五份完整词典。按 `build:electron` 的 main 参数内存编译，临时只载这些键后 CJS 11,425,331→9,100,523 B，差 **2,324,808 B**。gzip 1,753,672→1,149,340 B。由现有翻译源生成必要子集，覆五语、插值与英文后备 |
| 打进手机应用的工作区 | `.github/workflows/build-mobile-dev.yml:90、125`、`mobile/plugins/withLocalRuntime.js:8` 复制 phone-workspace。四张宠物图集和两张指南 6,573,903 B。`desktop/scripts/vite-pdfjs-assets.ts:75` 真实 generateBundle 发射 198 项、3,050,547 B。`desktop/public/fonts/material-symbols-outlined.woff2` 无引用，1,109,584 B。合计候选 **10,734,034 B，10.24 MiB**。从设置、入口、插件一起控制。先检查所有手机预览入口，保留桌面宠物及 PDF，核对 APK 资源表 |
| 桌面图标 | `desktop/package.json:55` 收入移动图标 35 个、532,805 B。收窄运行时清单，保留品牌源文件、各平台构建图标、托盘高分屏及 Windows 外置 ICO |
| Windows 安装前恢复程序 | `desktop/package.json:89` 安装后常驻，`desktop/build/installer.nsh:469` 又独立嵌入。签名和 smoke 仍消费常驻件。改为验真实嵌入与解出件后才移除常驻副本，保留安装前恢复、双架构和旧目录验证 |
| 目录包 Harness | `desktop/scripts/package-electron-directory.ts:116` → `directory-harness.mjs:46`。Linux x64 静态闭包比原生入口多 32 个包，含 ACP、调度、hooks。保留动态插件，离源码实测两轮和重启第三轮。正式发行 `desktop/scripts/package-binaries.mjs:54` 白名单未含该 Worker，`src/server/services/nativeAgentRuntime.ts:77` 缺件跳过注册。目录包差额只适用于该入口，正式分发遵循 `runtime-development-plan.md:33` |
| 源图 | `src/` 发现 542 份内联 source map 行共 11,689,472 B，均带 sourcesContent。93 份 mappings 行数超过当前源码行数，如 `src/screens/REPL.tsx` 5,005 对 4,734。按来源、许可和调试定位核查，改由构建生成。体积归于仓库，sidecar 已设置 sourcemap none |

本节涉及的源码字节、进程 RSS、Node 依赖文件和安装包大小按各自入口核算。部分候选包含相同文件，评估总收益时以最终产物实测为准。

## 16. 质量门禁、站点与发布

### 先使预览可预测

在临时 Git 仓库中使用现有 `scripts/quality-gate/index.ts`，预先将 baseline、provider-smoke、desktop-smoke 三种执行器替换为只计数的假函数。`scripts/quality-gate/modes.ts:251、266、280` 的 baseline 和 release 才定义在线项，其中 desktop-smoke 仅在 baseline。带 `--allow-live` 的预览会进入这些执行器。下表只统计假执行器入口，所有用例都使用离线数据。

| 输入 | 基线 | 隔离对照 |
| --- | --- | --- |
| `package.json:64` 的 baseline smoke 等价参数加 `--dry-run`，其中已带 `--allow-live` | provider 和 desktop 两个执行器各进入一次，报告 passed 2 | 统一在分发前判断 dryRun，执行 0、skipped 2 |
| 同两参数，仅选一项 baseline | baseline 执行器进入 1 次，报告 passed 1 | 执行 0、skipped 1 |
| PR 预览只选 impact-report，未提供模型，临时 providers.json 损坏 | 在 `providerTargets.ts:136、176` 抛错，尚未选检 | 延后读取索引，进入预览并跳过命令 |

`scripts/quality-gate/runner.ts:204、245、283、306、654` 原来只有 command 检查 dryRun，`scripts/pr/wsl-heavy.ts:113` 预览还绕过重型锁。`scripts/quality-gate/index.ts:71` 在选检前读取 provider 索引，损坏还会阻断普通离线 PR。统一入口先决定可否执行，再按需载入在线执行器与目标，保持真正的线下检查、授权门槛、失败回执和报告校验。预览以任意执行器调用为零验收。

### 选检与重复工作

以下数值来自脚本路径和清单交集。每类检查仍需给出可核对的通过证据。

| 路径 | 静态问题及改法 |
| --- | --- |
| `scripts/pr/change-policy.ts:686、700`、`.github/workflows/pr-quality.yml:538`、`desktop/package.json:154、165`、`mobile/package.json:55` | 单改 prepare-node-pty 能选 native，但该命令未覆盖相应测试。桌面 scripts 共 23 个测试文件，native 显式及补测清单覆盖 10 个。移动 scripts 还有 3 个 fixture 测试未进默认目录。用每个文件反验实际执行，补齐路由和发现，保留原生打包 |
| `scripts/pr/run-mobile-checks.ts:24、38`、`desktop/package.json:146、162`、`desktop/scripts/package-electron-directory.ts:110`、`.github/workflows/release-desktop.yml:484、549、761` | 同改桌面和移动清单，PR 成功路径 H5 可导出 3 次，手动全量 2 次，桌面验证和六目标发行合计 8 次。只有候选、锁、补丁、工具链、有效环境和平台等价才复用。Vite 清目录后再装配，`scripts/quality-gate/package-smoke/index.ts:1178、1338、1532` 目前仅 macOS 核对手机入口和 marker。复用前为 Windows、Linux 补同等检查，逐包验证 `/m/` 与实际资源清单。Node 22、24 切换需单独处理 |
| `scripts/pr/selection-regressions.test.ts:304、315`、`scripts/pr/module-graph.ts:153、214`、`.github/workflows/pr-quality.yml:127、132、198` | 普通文档 PR 的 9 个真实图回归加规划至少建图 10 次。同一不可变候选共用图，删改、改名按基线补边，保留降级与完整树反例 |
| `scripts/pr/run-server-tests.ts:14、115`、`scripts/pr/run-provider-contract-tests.ts:12`、`scripts/quality-gate/persistence-upgrade.ts:485、690` | provider 45 文件中 44 个也属根测试，Linux 默认持久化 43 组、170 个不同文件中 115 个也属根测试。同文件还要比对测试名、次数、过滤、环境与隔离，完全等价才共用 JUnit。磁盘敏感组串行，独立服务正确性和单进程覆盖率均保留 |
| `scripts/quality-gate/coverage.ts:135、306、350、387、1035、1048` | 同份根 LCOV 正常路径解析 9 次，单次构建记录和可用性索引，区域统计共用。验增量行、缺记录、进程 signal 和相同失败结果 |
| `scripts/mobile-release.ts:73、95、121、144` | 模拟只改 `phoneScreen.ts`、`fakeRtc.ts` 或 Android 测试源集中的 `WorkspaceStateTest.kt` 就可能触发两端同版输入变更。按实际生产可达性整理测试目录，保留生产输入升版判定 |

### 发布版本与下载来源

| 触发与证据 | 结构处理和保留边界 |
| --- | --- |
| 静态。`site/cloud-functions/update-metadata.js:15` 按固定标签取元数据，`desktop/electron/services/updateFeed.ts:3、95` 安装源走 latest，`updater.ts:712、911` 重查不一致会拒绝。`.github/workflows/release-please.yml:353、372` 旧版补发即使 make_latest=false 仍触发 `.github/workflows/deploy-docs.yml:73、89` 的 GitHub Pages 镜像同步。生产 EdgeOne 由 `site/cloud-functions/update-metadata.js:16` 单独指定标签 | 下载绑定已选择的版本及指纹。补发旧版和切正式通道分开。验镜像 A、最新 B、同版重发、自定义源及指纹保护 |
| 离线模拟。`scripts/site-release-manifest.ts:145` 仅对显式 v0.7.7、原发行 ID 447165522、公开稳定版放行旧名，`site/cloud-functions/download-manifest.js:28` 对该样例返回 502。两者都能接受 v0.9.1 标签下的 0.9.0 文件。`site/src/lib/releaseDownload.js:235、259` 将 404 统一回退 | 共用版本、架构、上传状态和原发行例外校验。区分 `site/cloud-functions/download-manifest.js:93、95` 的 `release_unavailable` 与普通缺端点 404。前者须核验是否撤回，后者保留 `site/src/lib/releaseDownload.test.js:330` 所需回退 |
| 离线模拟。`.github/workflows/release-desktop.yml:1701` unsigned macOS 移除 latest-mac.yml，`site/cloud-functions/update-metadata.js:52` 把 404 转 502，`updater.ts:726、731` 保留错误 | 对无该通道保留缺失语义，真实上游故障继续报错。验 unsigned 双源缺失及 signed 两架构，迁移 `site/src/lib/updateMetadata.test.js:155` 的反例 |
| 复现源码入口。`preload.ts:1` 只读 ECHOFLOW_LOCAL_VERSION，注入 APP_VERSION=0.9.1 两个 bin 和 sidecar 源码仍输出 999.0.0-local。`deploy/standalone/Dockerfile:22`、`deploy/standalone/run.sh:35` 未注入时 `src/server/api/remoteHost.ts:32` 也会使用占位 | 发行与独立部署注入同一版本，开发占位保留。验实际发行 CLI、应用和远程握手都为确切候选版本 |
| 静态。`scripts/release.ts:22` 的版本准备和 `.github/workflows/release-please.yml:90` 的 manifest 判定分离。根 `release-please` 只见旧生成器测试直接导入，独占 TypeScript 4.9.5 本地目录约 63.8 MiB | 让准备脚本和门禁使用一致的桌面版本与 manifest，迁移旧脚本测试后再评估裁剪开发依赖。保留现行手动工作流、发布恢复和候选版本核对 |

站点 `site/package.json:9、11` 的 prebuild、`site/vite.config.js:20` 的 buildStart、`site/scripts/prepare-static-output.mjs:224` 的 postbuild 都生成文档 manifest，另跑 check:docs 又生成一次。让同一构建复用同输入的生成结果，保留单独校验入口。`site/src/content/docs.js:76` 与 `site/scripts/prepare-static-output.mjs:204` 统一使用旧路由表，覆盖双语跳转、锚点、静态文件和内部资料排除。

## 兼容层去留清单

先看每项还能被谁调用、能处理哪类旧数据、可用哪条现行路径接替。下列“候选”指该基线内已核对的删除范围。清理时保留现有测试中的行为反例。

### 可先清理的内部实现

| 对象 | 依据及清理边界 |
| --- | --- |
| 19 个生成占位文件 | 从 109 个生成占位中筛出下列 19 个，合计 646 行、26,524 B。仓内导入图和文本复核均未定位有效消费者。在临时副本排除这 19 项后，`desktop/scripts/scan-missing-imports.ts --check` 扫描 2,923 个源文件通过。单独排除这 19 项后，真实 CLI 在 1、2、3 个客户端订阅时均完成审批、写文件和回传结果，第 1 节的漏事件仍能复现。保留导入检查、同名真实实现和有引用的开关占位 |
| CLI 空入口 | `src/migrations/migrateFennecToOpus.ts:18` 没有注册，`src/skills/loadSkillsDir.ts:953` 的 `getCommandDirCommands`、`clearCommandCaches` 无引用。`TungstenLiveMonitor.tsx:3`、`TungstenTool.ts:41、43` 和 `src/commands/clear/caches.ts:96` 成对清理空组件及空调用，保留工具注册 |
| 内部工具和服务包装 | `src/utils/plugins/installedPluginsManager.ts:776` 的 removeInstalledPlugin，`pluginInstallationHelpers.ts:167、192` 的 registerPluginInstallation、parsePluginId，`src/services/mcp/config.ts:987` 的 getProjectMcpConfigsFromCwd，`src/server/services/providerService.ts:1664` 的 getActiveProviderForProxy，`src/server/api/conversations.ts:157` 的 getSessionChatState。保留按范围卸载、插件 V1/V2 与旧 REST 路由 |
| 品牌兼容中的闲置函数 | `src/shared/brandCompatibility.ts:203、216、295、321、345、350、355、375` 的 legacySidecarFileNames、legacyComputerUseHelperRelPaths、readLegacyEnv、setEnvWithLegacyCleanup、envWithCurrentPrefix、isLegacyEnvKey、migrateLegacyEnvRecord、copyLegacyStorageValue 均只找到定义。`src/utils/productEnv.ts:13` 和 `brandCompatibility.ts:282` 的实际读取逻辑可合并，保留新、中间、旧前缀顺序和空值行为 |
| 桌面包装和无用显示状态 | `desktop/src/stores/taskStore.ts:21、127` 的 recentRuns、fetchRecentRuns，`api/cliTasks.ts:10、20、30` 的 listTaskLists、getTask、listAll。保留 getTasksForList、resetTaskList 和服务端接口。`pages/TerminalSettings.tsx:72、707` 的 onOpenInTab 按钮无传入，`features/pets/petSessionModel.ts:37、77` 的未消费预览及相同结果分支可去掉 |
| 手机内部实现 | `mobile/src/ui/newtask/parts.tsx` 六个导出无有效入口。`ui/Approval.tsx:27` 的 PlanPreview 已由 PlanDecision 接替。`ui/chat/StepGroup.tsx:402` 空转 onReveal 连同三处传参、`ui/SessionChangesCard.tsx:18` 未读参数、`ui/home/homeModel.ts:288` 的 hostStateName 可清。复测实际展开、审批和变更卡 |
| 飞书身份查询 | `adapters/feishu/runtime.ts:131、1036、1071、1340、1377、1386` 的 botOpenId 只用于日志与未调用的 isBotMentioned。隔离 `adapters/feishu/index.ts` 用假 SDK 启动，成功查 1 次，异常查 3 次并退避 2+4 秒，去掉 resolveBotOpenId 后为 0 次。WS 正常启动，忽略群聊 @，单聊去 mention 后 `/help` 回复一次，未授权卡片拒绝。保留 SDK 鉴权，补验首次 REST 取 token |
| WhatsApp 思考全文和预览 | `adapters/whatsapp/runtime.ts:101、374、395、424`、`adapters/whatsapp/format.ts:9`。64 段各 1,024 字符再加完整帧，构造未发送的预览 65 次、累计 131,072 字符。隔离替换后均为 0，短提示及最终正文一致 |
| 其他可省操作 | `adapters/common/pairing.ts:88` 的 generatePairingCode、`chat-runtime.ts:325` 的 configuredWorkDir、`ws-bridge.ts:156` 只写未读的 platform。`src/server/services/cronScheduler.ts:1951、1987` 对完整记录调用只能返回 null 的投影。`sessionService.ts:7461` 文件历史键中的 provider/env 依赖。`desktop/scripts/build-sidecars.ts:108` 两个已在 cloudflared 准备阶段拒绝的 musl 目标映射，保留 GNU 目标使用的静态 ripgrep |

**合并清理对照**。临时副本同时去掉上述 19 个占位和 8 个闲置品牌函数。`src/shared/brandCompatibility.test.ts` 的 17 项路径与存储键用例、`src/entrypoints/cli.identity.test.ts` 的 `--version`、`--help`、`mcp add --help` 三项均通过。再用生产环境标志复跑第 1 节真实 CLI 的 1、2、3 端 `Write`，三组都得到正确文件和一次上游工具结果，事件计数与基线一致。仍需用构建产物复核各平台入口。

```text
src/cli/handlers/ant.ts
src/commands/clear/clear/caches.ts
src/commands/clear/clear/conversation.ts
src/components/AntModelSwitchCallout.ts
src/components/FeedbackSurvey/useFrustrationDetection.ts
src/components/UndercoverAutoCallout.ts
src/components/ui/option.ts
src/hooks/notifs/useAntOrgWarningNotification.ts
src/hooks/useKeybinding.ts
src/proactive/useProactive.ts
src/services/compact/cachedMCConfig.ts
src/services/skillSearch/signals.ts
src/tools/TerminalCaptureTool/prompt.ts
src/tools/VerifyPlanExecutionTool/constants.ts
src/utils/attributionTrailer.ts
src/utils/ccshareResume.ts
src/utils/eventLoopStallDetector.ts
src/utils/sdkHeapDumpMonitor.ts
src/utils/sessionDataUploader.ts
```

`src/hooks/useKeybinding.ts` 是占位，实际入口 `src/keybindings/useKeybinding.ts:33` 仍在使用。另有 `src/hooks/useTaskListWatcher.ts:34`、`src/components/SkillImprovementSurvey.tsx:17`、`src/hooks/useSkillImprovementSurvey.ts:21` 未发现生产调用。前者有自动认领任务语义，后两者涉及 `src/utils/backgroundHousekeeping.ts:33` 仍调用的初始化逻辑，后端注册受 `src/utils/hooks/skillImprovement.ts:177` 的构建开关和实验开关同时约束。须单独核对可选能力。`mobile/src/core/androidUpdate.ts` 有 `mobile/modules/echoflow-android-update/index.ts:4` 的实际消费者。

### 先把反例迁到真实入口，再收掉旧副本

| 候选 | 接替者和验收 |
| --- | --- |
| SenseVoice 11 个旧实现文件，1,100 行 | `src/server/services/voice/sensevoice/` 中 install、manifest 已转发 Sherpa，wav 转换异常类型。`src/server/router.ts:281`、`src/server/api/voice.ts:38`、`desktop/scripts/build-sidecars.ts:65`、`desktop/sidecars/agentmates-sidecar.ts:50` 走现行注册表或 Sherpa。先迁 layout、install、manifest 测试里的延迟选根、旧 `.part` 续传、断电免重下、损坏和缺失阻断。`src/server/services/voice/sherpa/wav.test.ts:13`、`src/server/services/voice/sherpa/worker.test.ts:328` 已覆盖坏音频。保留旧模型 ID、目录、已装识别与独立卸载 |
| 三家 OAuth 的 6 对实现、3 对测试 | `desktop/src/api/` 和 `desktop/src/stores/` 的 Claude、OpenAI、Grok 对应文件将名字归一后六对实现相同。以 `echoFlow` 开头的文件共 672 行，其中实现占 416 行。`desktop/src/components/controls/ModelSelector.tsx:63`、`desktop/src/components/settings/GrokOfficialLogin.tsx:31` 使用 Haha。迁移差异断言后可合并到 Haha 侧。`src/server/router.ts:206、215` 当前分发六个 handler，先把 `src/server/__tests__/echoFlow-grok-oauth-api.test.ts:38` 等改测双 URL。保留 `src/server/services/remoteHostLogin.ts:13`、`sessionModelCatalog.ts:4` 的服务别名和各自实际单例。去掉 `src/server/serverRuntime.ts:742、756` 重复查询。验跨名注销、回调单次消费、未知 state、Grok 成功页和公网限制 |
| 旧 profile 两文件约 127 行，另有暖恢复 | `desktop/electron/services/legacyStorageMigration.ts` 和 `profileConflictRecovery.ts` 仅见旧测试。`dataMigration.ts:61、257、273` 的专用状态和暖恢复、`dataMigrationLegacyRecovery.ts:103、235` 的旧写回和类、`src/services/storageMigration.ts:142` 的 homeDir 分支及第 167、208、215 行旧函数先迁反例。保留同一 `dataMigrationLegacyRecovery.ts:143、156、217` 的生产冷读和清理、`desktop/sidecars/installerStorageRecovery.ts:33`、`desktopStorageStartup.ts:193、215、410`、scanMigrationFiles、v1 清单、目录身份和已消费保护。`echoFlowDataRoot.test.ts:327` 和 `scripts/quality-gate/persistence-upgrade.ts:159` 的构建及升级验证随反例迁移 |
| 聊天、工作区、任务旧入口 | `desktop/src/stores/chatStore.ts:3707、4476、6628` 的 markHistoryRowsDurable、clearMessages 改测真实恢复与清空。`cliTaskStore.ts:19、218` 的完成隐藏状态仍由 `chatStore.ts:1744、3657、7558` 保存、恢复和回滚，`desktop/src/components/activity/sessionActivityModel.ts:1425` 仅据此失效缓存。先保留完成行可见与任务回滚，再去掉冗余失效，见 `desktop/src/components/activity/sessionActivityModel.test.ts:2860、3117`。`WorkspaceTreeView.mode` 去默认值，保留旧对象夹带字段。`components/workspace/WorkspaceCodeSurface.tsx` 纯转发改直接引用并验语言、主题和阈值 |
| 普通历史手动翻页 | `desktop/src/api/sessions.ts:595、625` 当前成功时已耗尽普通 cursor。第 7、8 节改为分段后保留一条通用分页契约，再删重复 controller。`desktop/src/stores/chatStore.ts:7233` 冷恢复 `not_sent` 草稿独立读取最新页。保留 UUID、截断和连接身份校验，见 `chatStore.test.ts:521、555`。覆盖团队成员、跳转、搜索、全文导出和超大条目 |
| 测试专用列表、历史及 Trace | `src/tools.ts:480` 的 getMergedTools 迁到 assembleToolPool。`sessionService.ts:5197、5281` 的 getSessionHistory、getSubagentTranscriptMessages 以及 `src/services/api/traceCapture.ts:773、3062` 全快照链、`localIndex/traceIndex.ts:902、909、916、964、978` 单条与全量入口，迁到真实分页、overview、原始导出和并发合流回归。`sessionService.ts:5202、5218` 目前仅旧入口合流，分页在 `boundedSessionHistory.ts:254` 独立开文件。先支持同版本同参数合流和独立取消，再迁 `src/server/__tests__/sessions.test.ts:1991` |
| 手机历史展示 | `mobile/src/ui/chat/changes.ts:6`、`core/operations.ts:214、310、326` 的 activityFromEvent、latestRuns、scheduleLabel 和 `core/newTask.ts:146` 的 branchChoices。迁到活动归属、schedulesView、results、whereModel 及 gitOptions，保留审批 fileDiff |
| IM 旧注入与兼容入口 | `adapters/common/attachment/safe-remote-image.ts` 只有同名测试，保留 outbound-image 的拒绝路径及 Baileys 补丁依赖。`project-selection-router.ts:5、199` 的无 picker 注入、`session-recovery.ts:193` 的旧 exists 注入、`session-store.ts:147` 对 set 返回 void 的适配，迁到生产形状。保留 `adapters/common/session-selection.ts:45、308` 使用的 sessionExists 及 `adapters/feishu/runtime.ts:1322` 使用的 listRecentProjects。微信 `adapters/wechat/index.ts:7` 动态加载 `adapters/wechat/runtime.ts:94、1038、1296`，正式收件绕开旧去重，但构造时仍按 `adapters/common/message-dedup.ts:10、20` 启动每分钟计时器。隔离启动时两批共四条同 ID 消息只回复一次，游标推进，旧去重调用为 0。按需构造使清扫计时器 1→0。直接调用 routeUserMessage 仍需去重，彻删会重复回复。保留兼容路径与 destroy |
| 站点与开发兼容 | `site/src/pages/home/HomePage.tsx:24` 已用 AmbientScene。ForestScene.jsx 与 scenePlayback.js、`site/src/components/react-bits/AnimatedContent.jsx`、旧 guideContent.js 先迁截图及暂停动效断言，再评估移除 three、gsap，核对署名和许可。`test-preload.ts:11` 的 Bun 1.3.14 绑定重试已失去 preload 接线，先在锁定 Bun 验瞬时绑定和真实端口冲突 |
| 打包和更新参数 | `desktop/electron/services/updater.ts:257、265、500` 的旧 feed 参数及单值字段、`updateFeed.ts:108` 的测试扁平入口，迁到现行配置。`desktop/electron/main.ts:986` 更新 smoke 仍传 `feedUrls: []`。先迁该入口，验证 `updater.ts:502、672` 无配置时的单源行为。`desktop/scripts/scan-missing-imports.ts:148、181` 的无参数写占位模式仅历史恢复和测试，单独核定恢复入口。保留构建的只读 --check |

### 必须保留或单独决定的边界

| 边界 | 当前消费者及处理 |
| --- | --- |
| 执行和恢复 | `src/server/services/sessionExecutionBinding.ts:78、93、117` 的 legacy-echoflow-runtime 仍承接 bundled、installed。dsh-acp、dsh-host 仍有旧绑定冷读。`src/server/services/cronScheduler.ts:594、780、1490、1498` 用单独的 SessionService 创建并删占位文件。`sessionService.ts:993、996` 的锁和失效已共享，但 `sessionService.ts:5166、5763、6317` 的创建凭据属实例。直接合并会把无文件历史从 404 变成空成功并改变 `src/server/ws/handler.ts:6392` 错误分类。先隔离可见性，验启动失败、零保留和已有历史 |
| 客户端和数据 | 保留 Android 0.1.7、旧审批镜像、旧标签和草稿、IM 配对与旧电源租约、Cron V1/V2 和旧进程模式、JSONL、Trace、自定义目录、旧品牌 marker、旧附件定位与 Windows 分根。回收只处理可证明归属且可再生的临时数据 |
| 旧 Python Computer Use | Windows/Linux 现行 `src/utils/computerUse/common.ts:80` 选择 agent-desktop，`src/server/api/computer-use.ts:574` 已停止安装。`runtime/win_helper.py`、`runtime/win_cursor_badge.py`、pip、旧像素分发可作整链退役评审。先分离 macOS 共用 getRuntimePaths，保留旧配置、历史工具名与迁移识别，复测无 Python 的原生派发 |
| 单页预览和终端提升 | `desktop/electron/ipc/channels.ts:93、148、158` 定义单页预览 7 个调用、1 个事件、1 个共享内部通道。`desktop/src/lib/desktopHost/electronHost.ts:276` 仍订阅事件。`desktop/electron/main.ts:1026、1331、1692` 还提供宿主契约，现行工作区用多页 browser。先核对支持范围，保留共享脚本、消息与截图。旧终端提升 ID 和旧启动参数分别评审 |
| 分发和命名 | 旧域 /oauth、/update、Linux 旧包名和启动链接、双 CLI 名称、src-tauri/binaries 均有实际消费者。`bin/agentmates` 和 `bin/echoflow-code` 可共用正文。旧 claude-sidecar 启动回退、旧 REST 写入口、0.8.0 专属同版修复入口退役须明确决策。保留进程清理、安装前恢复、历史证据和通用升级 |
| 工具、控制与跨包常量 | 保留 Task、KillShell 历史规则和 hooks、REPL 历史展示、子进程动态 argv、独立语音和浏览器 worker、通知专用配置与 H5 回退。`src/server/services/claudeModelCatalog.ts` 与 `desktop/src/constants/modelCatalog.ts` 的 10 个内置模型、两端 browserSafePort 和 urlBoundary 先共享契约用例，沿用各自构建边界 |
