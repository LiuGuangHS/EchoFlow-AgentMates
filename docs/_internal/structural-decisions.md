---
title: EchoFlow AgentMates 复用、删减与升级决策
nav_title: 结构决策
description: 依据真实入口和隔离实验，列出可接替的实现、分批移除条件、回合与写入治理顺序及回归样本。
order: 20
---

# EchoFlow AgentMates 复用、删减与升级决策

最先要修的是同一次操作被重复执行、记错归属或在拒绝后继续执行。启动和包体的主要收益来自推迟完整目录加载、减少全量读写和收紧生产依赖收集。内部兼容副本可以单独清理，其中登录与语音已有接替实现，旧网址、模型目录和历史绑定仍有消费者。

## 从哪里开工

基线为 `06434110111ded9bc32ee562c6ec600a8f42596f`。本页接续[全局负担与兼容层治理](structural-cost-audit.md)，补充第二轮反例、替代实验和退出条件。路径、行号与测量默认对应基线。排期先看[主线复核](#主线复核)。运行对照只改隔离副本。旧数据与行为变更按[执行与数据归属](../internals/execution-boundaries.md)及[内核任务](runtime-development-plan.md)评审。

| 顺序 | 当前代价与决策 | 交付时的判据 |
| --- | --- | --- |
| [优先修复](#先修执行写入和恢复) | 工具提交前确认模型终态，恢复前查消费记录。协作正文写入前核对保留资格，任务完成前在锁内核对依赖 | 拒绝零写入，成功一次。消费未知时能查、能恢复。关闭记录后新正文落盘为零 |
| [并行精简](#组合删减实验) | 先清 19 个占位和 5 个无引用实现。再移除 3 个空入口或工具副本。三家登录和语音各自先迁测试 | 导入、CLI、双 URL、旧模型目录、恢复及离线安装回归各自通过。逐批可回退 |
| [降低启动和读取开销](#先统一选择规则再裁剪目录) | 先统一 Agent 和技能选择、消息身份与分页合并，再做目录投影、按需历史、局部更新 | 实际执行与菜单一致。分页与整读结果相同。三端订阅时一次执行、三端各收到一次完成 |
| [分发](#七项桌面依赖先移出生产收集)与[内核升级](#执行内核和配置) | 七项构建依赖移出生产收集，Linux x64 压缩前可少收 145.90 MiB。工具迁移先完成审批写一个文件的闭环 | 离开源码目录验证目标包。新默认、旧绑定续用、旧入口退役分别决策 |

**收益的量级。** 首轮同输入下，三个目录并发读取从 1,741 个仓内模块降到 832 个，中位耗时从 2,382.5 ms 降到 1,151 ms。100 个协作成员时，普通聊天一轮触发 14 次整表序列化。桌面关闭通知后处理 50 条结果仍发出 103 个请求。先按真实入口复测这些成本，再决定缓存和拆包。样本条件见[首轮测量](structural-cost-audit.md#减重收益与阅读入口)。

### 主线复核

本地 `main` 快照 `4ebf93922b3b5ea7ca0d65d20280d630eecba443` 比基线多 50 个提交。在该快照独立重放以下样本。其余条目沿用基线证据。

| 范围 | 已有结果 | 后续处理 |
| --- | --- | --- |
| 多端工具流 | `62c0ae3f7` 已修同帧漏发。真实 Server、CLI、Write 和回环上游，双端、三端各收到一次工具参数完成、审批、工具结果与回合结束。只换回旧 handler，三端完成数为 1、0、0。再用三端和一个宠物端验证四种流，旧版四项均失败，主线 28 项断言通过 | 保留 `translateClientOutput`。优先修[结果帧和模型拒绝](#拒绝后的实际操作与多端终帧)，另验任务登记、重连和迟到写入 |
| CLI 设置与旧项目 | `68d4878a4` 后 11 个启动样本通过，覆盖 0.7.7 遗留、跨项目、占锁、写失败重试、版本 12 和并发升级 | 沿用现有迁移顺序和来源复核。保留旧字段恢复用例 |
| 迁移与删除 | 模拟 Windows 资格与占用 3 项，桌面预检 2 项、旧配置重开 4 项，以及会话删除、回滚和迟到标题 5 项通过 | 沿用停服前预检与待迁移会话排除。真实 Windows 安装升级、重复搬迁和消息级删除各自验证 |
| 模型目录与登录 | 主线委派已接 `applyAccountCatalog`。免费模型及别名等 4 项、模拟账号开通与切换 15 项、SiHub 回调 3 项通过 | 沿用账号目录与开通合流。官方账号扩展字段投影、跨进程续签和推理重试仍需单独处理 |
| 附件与门禁 | IM 同名发布、部分失败与清扫 6 项通过。PR、baseline、release 预览及损坏索引隔离 5 项通过 | 沿用 `4ebf93922`、`a81a125c9`。清空结果和引导回复归属仍需验证 |
| IM 新建会话 | 追加复验 `0c4edb8049d3164a45432d2ba529988fd2a60a15`。公共运行时 28 项、HTTP 3 项，飞书、钉钉、微信、WhatsApp 和 Telegram 入口 21 项通过 | 沿用 `createBoundSession` 和 `connectAndPublishSession`。`/new` 在连接就绪后替换绑定。结果不明时只发一次 POST，旧绑定和审批仍可用。保留当前测试覆盖的旧 store 返回 void 兼容 |
| 仍可复现 | 标准 CLI 三种模型拒绝后均能审批并写入。冷恢复 5 个收据与归属样本、4 个旧信封样本，定时任务 5 组，均重现下文的正常与异常分支 | 优先处理工具提交、超长行的消费证据和容量不足时的错误补跑 |

## 先修执行、写入和恢复

### 模型拒绝与工具提交

**已复现并做替代对照。** 基于 `src/services/api/streamRetryToolExecution.test.ts:22`，让回环服务先送完整工具参数，再分别送 OpenAI Chat 策略错误、Anthropic 策略错误、`stop_reason=refusal`。真实 `query` 和工具执行器使用测试权限回调，获准的工具向临时文件追加 20 B。逐项计数，拒绝信息仍可见。

| 每个样本 | 模型请求 | 交给执行器 | 权限检查 | 临时文件写入 | 含工具结果的请求 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 当前三种拒绝各自 | 2 | 1 | 1 | 1 | 1 |
| 副本改用中断处理后三种拒绝各自 | 1 | 0 | 0 | 0 | 0 |
| 正常完成对照 | 2 | 1 | 1 | 1 | 1 |

再走标准 `./bin/agentmates -p`、stream-json、`--tools Write --permission-prompt-tool stdio`，使用独立临时项目和真实 Write。三种模型拒绝均发出一次审批，测试端同意后写入 20 B，进程退出 0。只改下述两处再跑，非流式回退开、关两种设置下均为单请求、零审批、零写入，退出 1。两种对照都保留正常审批，用户批准时写入，用户拒绝时零写入。`--bare` 在这个样本中未声明 Write，只能验证工具帧和错误回传。

`src/services/api/claude.ts:3032、3300` 两处复用同文件 `interruptedMessages()` 和 `streamAssistantCommitBuffer.ts:43` 的 `flushWithoutToolUse()`，保留已收到的文本、用量和拒绝。原流重试 3 项、思考约束 2 项通过。正式接入时补验重复终帧、迟到块、非流分支和服务端已启动的工具。已接受的副作用按原绑定查结果。

**重试预算跟随一次实际推理。** 首轮免费代理的 503 样本在明确停止重试后从 66 次发送降至 1 次。`src/services/api/withRetry.ts:173、499` 与 `src/server/proxy/handler.ts:191` 应沿同一请求追踪物理发送，覆盖媒体、Azure、免费路由与流式降级。复用 `providerErrorHeaders()` 传递永久拒绝分类，保留免费端点的等待上限和日期解析。`resolveProcessProvider(id, capture)` 已有绑定快照，独立 CLI 与指定 Agent 还需校验重试期间配置变化，避免相同代理 URL 指向另一上游。

第二轮串起真实 SDK、进程绑定的免费代理和回环上游，压缩等待，按推理 POST 计数。9 组结果显示，错误字段位置和首个文本块都会改变重发行为。

| 模拟响应 | 当前物理发送 | 决策 |
| --- | --- | --- |
| 429，消息 Denied，配额码 `insufficient_quota` 位于前 500 字符内或之后 | 11 或 66 次 | `src/server/proxy/handler.ts:1181、1350` 先按完整结构分类，后裁剪展示文本。明确配额拒绝应只发 1 次 |
| 同一错误在 SSE 首字前或之后 | 11 或 1 次 | `echoFlowMainFreeStream.ts:75` 读取错误码，复用 `transform/openaiResponsesTerminal.ts:20`，保留终止语义 |
| 已输出 partial 后 EOF 或断连 | 各 11 次，观察到 11 段增量、10 次 stream_retry | 区分可撤回增量、已提交输出、服务端工具和本地工具状态。已提交或消费不明时停止自动重发 |
| 断流后恢复、开启非流式回退、流重试上限设 0 | 依次 2、2、1 次 | 分别验最终只见一次恢复结果、回退计入同一预算、关闭重试显示原错误 |

### 拒绝后的实际操作与多端终帧

用上述主线快照在生产模式启动真实 Server、`bin/agentmates` 与三个本地 WebSocket 客户端，分别统计带 Write 工具声明的上游请求、权限请求、工具结果、文件字节和各端事件。模型由回环服务模拟。三种模型拒绝均先发 `error`，随后才发 `permission_request`。首端核对文件尚未创建并批准一次，之后确实写入 20 B。只等首个错误就断开会漏掉这次审批。

| 输入 | 主线快照 | 隔离对照 |
| --- | --- | --- |
| 完整工具参数后模型拒绝 | 每组 2 次请求，3 端各见 1 次审批，1 次工具结果回传上游 | 只改 `claude.ts` 两处后，每组 1 次请求，零审批、零写入。各端错误条数为 1、2、2 |
| 纯文本后拒绝或策略错误 | 两组都只请求 1 次。首端报错 1 次，另外两端各追加同文的 `CLI_ERROR`。单端拒绝对照报错 1 次 | 只把 `result` 加入同帧共享翻译，两组都变为每端 1 条 |
| 正常 Write，回环流报告 `service_tier=priority` | 三端的 `fastModeStatus` 依次为 priority、缺失、缺失。单端收到 priority | 共享结果帧后三端均为 priority，1 次审批响应、1 次工具结果回传，文件内容正确 |

`src/server/ws/handler.ts:6982、6997、7016、7017` 翻译结果时会清空服务等级和错误去重记录。主线的 `translateClientOutput` 已按会话和帧对象共享流式翻译，微任务后释放。把同一 `result` 的公共部分也只计算一次。连接权限、Stop、续传和未决审批重放仍逐端处理。结果帧对照通过 10 项现有 WS 选例。异步交付或不同对象的重放需另按事件身份验证。

两处改法合用后，三种拒绝均为每端 1 条错误、1 次回合结束，审批、工具结果和写入均为零。正常批准写入 20 B，用户拒绝零写入。把关键帧回放给桌面 `chatStore`，8 组各 3 端共 24 项通过。`tool_use_complete` 表示参数已收齐，执行须查实际回执。模型拒绝时 `desktop/src/stores/chatStore.ts:1885、8126` 将无结果工具标记为 stopped。再用 jsdom 渲染 `MessageList` 共 12 项，主线纯文本拒绝实际显示 1、2、2 个错误块，组合对照三种工具拒绝均每端只显示 1 个。历史重读与系统通知另验。

### 同一条消息只能有一次提交

| 可重复的输入与当前结果 | 现有能力怎么用 | 必须通过的反例 |
| --- | --- | --- |
| Stop 通知首笔真实写入挂起超过 1 秒，第二次尝试后放行。JSONL 共 3 行，含 2 条相同通知，WS 和历史视图各见 1 条。可控时钟下 3 轮各 3 次挂起最终落 9 条，手动再试为 10 条 | `src/server/ws/handler.ts:7758、7781` 的等待超时只能结束本次等待。沿用 `sessionService.ts:6348、7551` 的取消与排空思路，按终态事件身份共享在途写入，落盘后才确认 | 迟到成功共 1 条。明确 EIO 后可重试。零保留时基线为 0 条落盘、1 次 WS。再验清空、服务重启、同名新任务 |
| CLI 恢复时，把压缩前一条记录的扩展字段撑到 8 MiB + 1 B。短收据会去重，超长的 consumed 和 queued_command 各触发 1 次请求，只有 enqueue 也触发 1 次。其他会话同 UUID 的超长 user 反而挡住合法请求 | `src/server/services/sessionMetadataReader.ts:19、166` 的预览丢失归属和投递字段。为 `src/utils/sessionStorage.ts:4541` 提取根会话、操作、来源 UUID、附件类型，交给 `sessionMessageInbox.ts:52` 判断。证据残缺时返回 unknown | 9 组合成历史经真实 CLI 冷恢复。副本中两种已消费均 0，未确认 0 且可见 unknown，异会话恢复 1 次。原 3 项通过。正常协作发送上限为 32,000 字符，此处触发条件是超长历史行 |
| 删除未刷盘的失败消息后重启，目标复活。后行工具输入内嵌同 UUID 时会误删后行，甚至根目标缺失或行损坏时也发生 | `src/utils/sessionStorage.ts:1178、1200` 先排空再只匹配根消息 UUID，副本 6 组符合预期，原 3 项通过 | 正式实现放进原 writer 串行队列，补验并发追加、替换文件、半行和写失败。保留无法判明的行 |

复测冷恢复可沿 `src/cli/print.sessionMessage.test.ts:285` 的模拟模型、临时项目和压缩边界，用 `./bin/agentmates --bare -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages --resume <id>` 注入相同协作消息。分别断言控制回执、上游请求次数和原始 JSONL 前缀。历史列表会折叠重复记录，必须同时读原件。

**旧信封需要单独判定。** `src/utils/sessionMessageInbox.ts:59` 对无 source_uuid 的旧 enqueue 从完整正文取 messageId。增加 12 组 CLI 样本，覆盖 8,192 字符正文、32,000 个需转义的字符、超出输入约束的 300,000 字符、其他会话、其他消息及侧链。长行漏判会把同一已入队消息再次送出。把所有超出 4,096 字符预览的记录标为 unknown，又会挡住合法消息。

在副本中只为恢复投递增加有界读取，先判会话、侧链，再解析完整信封。`src/server/services/boundedJsonProjection.ts:132` 原来只给 message 子树记截断标志，根 content 也需要该标志。当前会话的证据不完整时返回 unknown。最终 12 组中，待确认的 6 组均零请求，其余 6 组合法投递各 1 次。原 CLI 7 项和元数据 5 项通过。样本将正文预览上限设为 204,800 个 UTF-16 代码单元，元数据预算设为 256 KiB，覆盖转义开销，正式参数需按输入契约和峰值内存核定。

### 回合归属和禁录

- **协作 Stop 后的迟到正文。** `cleanupPeriodDays=0` 时 `shouldPersistSession()` 返回 false，协作链调用该判断 0 次。模拟宿主迟到结果令 revision 从 2 变 3，状态仍是 stopped，重建服务及新轮仍能读取。worker 的 8,000 字符可落盘，父会话等待结果带出 1,000 字符，旧消费回执还会重新带出 2,000 字符。仅给 `src/server/services/sessionCollaborationService.ts:1235` 加 stopped 判断能挡住首次写入，跨轮重放仍可把新轮置为 completed。此项验证真实服务与 wait，模拟运行时与会话，WS 上游过滤另验。
- **复用一个回合的准入结果。** 沿用 `sessionCollaborationService.ts:1205、1224、1234` 的去重、准入与停止检查，把绑定、回合代次和保留资格带到成员、消息、回执及恢复。`src/server/ws/handler.ts:5949、5993、6005` 的标题开关仅约束标题。`titleService.ts:158` 仍给本地 Trace 传会话 ID。沿用 `managedSettingsService.ts:92` 的锁内通知方式，在实际入口 `src/server/services/settingsService.ts:268、276` 成功写入后、释放锁前撤销相关回合的记录资格。`src/services/api/traceCapture.ts:3006、3013` 在队列真正写入时复核撤销代次。第 988 行的删除入口会移除历史，限于明确删除。验在途请求、侧聊、重启、再次开启与历史原件。
- **后台任务和异步交付。** 历史页先连入、控制请求后启动 CLI 时，核对 `src/server/ws/handler.ts:2775、7855、7879` 的 `bindSessionTurnObserver` 和 `forwardCliMessageToSessionClients`。任务登记由既有会话观察者负责。接收时固定订阅集合，异步落盘后复核连接和 transcript 代次。保留逐端续传、建议能力过滤、预热静默、审批重放、Stop 和退出终帧。团队缺 lead 时暂停群发，协作等待结束时复核当前可读范围和消息双方。

### 团队任务和调度

**完成任务必须按提交时的完整依赖判定。** 真实 `getTools → runToolUse → TaskUpdateTool`、权限检查和文件快照，共 96 项断言。桌面在 `src/server/services/conversationService.ts:3481` 开启任务。成员在一次请求中完成 #2 并添加未完成的 #1 作为前置，实际返回成功，revision 从 2 到 3，磁盘保留互相指向的依赖边。分两次提交则正确拒绝。另一次在完成钩子里把前置重开到 r5，后置仍提交到 r6。单改描述、lead 越过依赖、计划未批准时拒绝均有对照。团队、审批数据和重开钩子为模拟。

- 复用 `src/utils/tasks.ts:514、589、621` 的 `updateTaskAtomically`。列表锁内先合并依赖，再严格读取前置并校验，最后递增 revision。读取失败时保留上次完整状态。`readTaskListSnapshot()` 会重新取锁，且 `src/utils/tasks.ts:443、713、773` 读取失败时可能过滤坏任务或返回空表。需要锁内严格读取路径，证据不全时拒绝提交和发布新快照。`src/tools/TaskUpdateTool/TaskUpdateTool.ts:201、245、287` 只承担钩子前的快速拒绝。
- 团队列表、邮箱和花名册发布前复核锁目录及父租约。`src/utils/lockfile.ts:62、144、194` 的 `lockDirectoryGuard`、`withLease`、`replaceLockedFile` 已由 `src/server/services/scheduledTaskExecution.ts:29` 使用。验证旧持有者在下一次续约前恢复时无法改文件或释放继任者锁。
- 对定时任务复用 `cronService.snapshot()` 的到期时间、有效延期和 `notificationService` 的逐收件人回执。任务占位、会话实际忙碌、容量不足、探测失败分别处理。保留缺少 `execution` 的旧任务、手动触发冲突、已有投递结果和消费未知状态。

**按准入结果决定延期。** 在 `src/server/services/cronScheduler.ts:896、908、952`，任务 A 在容量探测前占位，B、C 随即记为会话忙。用真实 CronService、调度器、文件和模拟执行器，A、B、C 三个旧式 Cron 指向同一会话，只匹配当前分钟。重建调度器后连续推进三个不匹配的分钟，按最初的 scheduledFor 统计实际启动。

| 首次准入 | 当前写入的延期及最终启动 | 副本中等待同目标首个准入结果 |
| --- | --- | --- |
| 容量不足或探测抛错 | A 未执行，B、C 持久化延期，重启后补跑 2 次 | 两组均零延期、零启动。单任务容量不足同样为零 |
| 会话确实忙 | A、B、C 延期，空闲后各执行一次 | 三项保留 |
| 会话空闲、A 已进入执行 | A 立即执行，B、C 延期后各一次 | 三项保留 |

保留任务锁、会话锁和跨进程租约，待命任务只在确认忙碌或已有实际执行后取得补跑资格。`scheduledTaskRuntime.test.ts` 中延期 9 项及 `cronScheduler.admission.test.ts` 中 7 项通过。并发源跨进程、探测中改绑、首任务进入准备后取消仍需独立验证。

## 哪些实现可以移除

### 组合删减实验

在跟踪源码的隔离副本中同时移除下表 47 个实现文件，另去掉[首轮列出的 8 个闲置品牌函数](structural-cost-audit.md#可先清理的内部实现)，迁移测试、合并路由。表中是被移除文件的原始行数和字节数，排除测试与 fixture。产品净变化还取决于替代代码，安装包收益需在成品另测。

| 批次 | 文件 | 行 | 字节 | 处理与保留条件 |
| --- | ---: | ---: | ---: | --- |
| 无入口占位 | 19 | 646 | 26,524 | 逐项沿用[首轮路径清单](structural-cost-audit.md#可先清理的内部实现)。保留实际使用的 `src/keybindings/useKeybinding.ts` |
| 追加的无引用实现 | 5 | 57 | 4,518 | `src/utils/computerUse/` 下的 `drainRunLoop.ts`、`inputLoader.ts`、`swiftLoader.ts`，另有 `src/moreright/useMoreRight.tsx`、`src/hooks/useTimeout.ts`。候选仅限这五个文件，原生执行仍走实际平台入口 |
| 空入口和环境读取副本 | 3 | 97 | 3,362 | `src/migrations/migrateFennecToOpus.ts` 未注册。`src/plugins/bundled/index.ts` 连同 `src/main.tsx` 空调用收掉。`src/utils/productEnv.ts` 唯一消费者迁入 `src/shared/brandCompatibility.ts:282、302` |
| 三家 OAuth | 9 | 717 | 21,300 | 桌面 3 个 API、3 个 store 与服务端 3 个 handler 合并，保留两套网址和一份真实登录状态 |
| 旧 SenseVoice | 11 | 1,100 | 40,217 | 旧实现目录迁至 Sherpa，历史安装、续传及坏数据用例先迁，ID 和数据目录继续使用 |
| 合计 | **47** | **2,617** | **95,921** | 前 24 个无引用，另 23 个涉及入口核对、替代或测试迁移 |

**主线组合复验。** 这 47 个文件在 `4ebf93922` 与基线间均无内容变化。新增的 `src/migrations/runMigrations.ts` 仍未注册 Fennec 迁移。`src/main.tsx` 仍调用空的 `initBuiltinPlugins()`。在主线副本重做 47 个文件、8 个函数的删减及必要迁移，导入检查扫描 2,901 个源文件通过。CLI 身份和环境 7 项、启动迁移 5 项、品牌兼容 17 项、登录服务端 37 项、桌面 store 15 项、旧语音迁移 3 项通过。真实 CLI 获批写入后，三端各收一次完成、审批和结果。原生 Worker 跨桥冷恢复等 179 项断言通过。

**基线组合对照。** 缺失导入检查扫描 2,897 个源文件通过。CLI 身份用例 10 项、品牌 17 项、环境 4 项、桌面登录组件与 store 23 项通过。三种环境前缀依当前、中间、旧的顺序读取，未定义、空串、空格、`0`、普通值共 125 种组合与原实现一致。写入使用 `ECHOFLOW_`。真实回环 Server、WS、原生 Worker 与假模型验证跨桥冷恢复、清空、撤销授权，共 179 项断言。组合副本一次在长回复会话打开时收到 failed，沿用原时限、同一代码重跑通过，偶发原因待核。另测 `nativeAgentRuntime.crossExit.test.ts` 的 `dispatch-after-marker` 和 `turn-before-broadcast` 两处进程退出，通过。

**扫描边界。** 用 TypeScript 6.0.3 解析 Git 跟踪且位于 `native/` 以外的 7,141 个 TS/JS 系文件，解析成功的仓内引用 41,679 条，含显式类型引用 5,590 条。另有 78 处非字面量动态调用。带生成标记的脚本 108 个，另有一份同标记文本文件，合计对应首轮 109 项。无入边只用于筛选，仍要逐项查脚本、条件加载、构建资源、原生和旧数据入口。

**保留条件入口。** `bin/agentmates` 的恢复模式会选 `src/localRecoveryCli.ts`。语音线程、原生 Worker、Electron 预加载和平台专用文件也能绕开常规导入图。另一个方向上，`src/skills/bundled/claudeApiContent.ts` 导入的 26 份 Markdown 全是同样的占位内容，共 1,456 B。`src/skills/bundled/index.ts:62` 的 BUILDING_CLAUDE_APPS 未出现在常规启动和 sidecar 构建开关中。`triggerScope.test.ts:16` 仅检查描述和工具权限。若要启用，先恢复可用正文并验证实际提示。

### 登录合并后继续支持旧客户端

1. 桌面把 `desktop/src/api/` 和 `desktop/src/stores/` 中 Claude、OpenAI、Grok 三组 `echoFlow*OAuth` 的测试转到在用的 `haha*OAuth`。保留当前模型选择器和登录 UI 的调用。服务端 `src/server/router.ts:206、215` 让两套 URL 进入同一家 `echoflow-*-oauth` 或 `echoflow-oauth` handler，旧 handler 直调测试改从路由进入。
2. `src/server/serverRuntime.ts:742、756` 查同一登录会话一次，服务别名仍被消费。Claude 复用 `hahaOAuthService`，OpenAI 和 Grok 分别复用 `echoFlowOpenAIOAuthService` 和 `echoFlowGrokOAuthService`。独立替换对照中服务端 6 文件 37 项、桌面 6 个 store 15 项前后通过。另测本地状态与跨名注销 30 次、远程拒绝 90 次、回调 6 次。两组未知 state 的查询次数从 2 和 4 降到 1 和 2。
3. 令牌刷新另验退出和并发写回。可借用 `src/services/openaiAuth/storage.ts:57、162` 的文件代次和 Grok 刷新租约。多请求服务显式传递账号与路径，禁止复用 CLI 进程全局环境切换。验刷新中登出、切号、跨名撤销和迟到回调，真实厂商登录与系统密钥链留给专项。

### 语音只保留一份安装器

现行 `src/server/services/voice/defaultRegistry.ts:12` 通过 `sherpa/models.ts:98` 注册 `SENSEVOICE_MODEL`。对比五个平台和一个不支持的平台，每种三组来源，合计 18 组、84 个安装项、336 次路径与清单比较均一致。Linux x64 仍认 `sensevoice-local` 和 `sensevoice/`。在移除旧目录的副本迁入延迟选根、旧清单及 `.part` 已下载 4 B 时从偏移量 4（`bytes=4-`）续传及断电补校验。连同 provider、识别、worker、WAV 和 API 选例共 28 项通过。测试使用小文件、稀疏清单与假 worker。

**清理前补好未来版本保护。** 经 `src/server/api/voice.ts:63` 的 POST prepare、真实服务和一个 5 B 测试模型。初始 HTTP 200 仅表示开始准备，检查最终状态、原件、下载次数和磁盘字节。以下为独立的安装器实验。

| 输入 | 当前行为 | 在副本中接入现有保护后的结果 |
| --- | --- | --- |
| v2 清单、文件与当前模型相同 | 重写为 v1，丢未知字段 | 准备失败，清单和文件原样保留，下载 0 |
| v2 清单、同长不同内容 | 原文件被删，测试下载调用 1 次后失败 | 原件保留，下载 0 |
| 损坏 JSON，或重复版本键依次为 2、1 且 files 为空 | 重写为 v1 | 拒绝写回，保留原件 |
| v1 根扩展和同名条目扩展 | 补验后扩展丢失 | 保留未知字段。缺清单的完整文件可本地重验 |
| v1 混有坏条目 | 旧用例允许补验有效项。直接拒绝整份清单会令该用例失败 | 先逐字节备份，保留合法条目并补验，3 个迁移用例共 27 项断言通过 |
| 开始校验后才变成 v2 | 仅做入口预检和发布检查时，同长不同内容仍会被删 | 删除前在租约内复核清单快照，内容相同、不同两组均保留原件，下载 0 |

接入位置为 `src/server/services/voice/sherpa/install.ts:162、184、188` 及 `sherpa/manifest.ts:25、39`。复用 `src/utils/jsonRead.ts:68` 严格解析、`src/server/services/recoverableJsonFile.ts:36、62、122、149` 的租约、快照复核与条件发布。损坏备份参考 `voice/vocabulary/store.ts:280、301`。正式实现还需验证文件自身被替换、压缩包安装、跨进程并发、取消和独立卸载，持久化变更跑 `bun run check:persistence-upgrade`。

## 仓内哪些能力可以接上

### 执行内核和配置

| 已经可用的部分 | 真实入口与差距 | 下一次验收 |
| --- | --- | --- |
| H01 本机纯文本 | `src/server/serverRuntime.ts:1006` 按需注册原生 Worker，`nativeAgentRuntime.ts:74` 校验依赖及 Node ≥24.9。桌面新空会话与原绑定恢复走 `src/server/ws/handler.ts:4457`。第一次探测失败也会被缓存 | 按[现有交接](project-handoff.md#发版后内核与产品)在正式安装目录复测两轮、重启、第三轮，同一原生 ID、三次主请求。安装状态变化后重新探测，同一 Host 只注册一次 |
| 本机模型准入 | 桌面表单与聊天入口、服务端保存实测 8 组。Ollama 和 LM Studio 无密钥时保存 201、单独激活 200，可生成指纹。模拟收到 available，按钮仍禁用，发出 0 帧。带假密钥的自定义 API 对照发出 1 帧 | `desktop/src/stores/chatStore.ts:222` 及现有测试要求密钥。先决定两种本地预设是否开放。可提取 `providerService.ts:1342` 的模型槽、有效协议、目标地址校验，服务端仍复核指纹。远端空密钥、带查询串的 Anthropic、dual_dummy、Vertex、Bedrock 五项保留拒绝 |
| ACP 配置与恢复 | 本地 WS 真 handler、假 ACP、手发协议帧。活跃时三端均拒通用配置。关闭实例后桌面、配对浏览器与原生端各收到 4 次成功通知，版本 1、2、3、3，JSONL 新增 3 条。通用模型为 large，原绑定仍为 small，ACP 改模 0 次 | `src/server/ws/handler.ts:4672` 在写 `4780` 前复用 `sessionExecutionBinding.ts:29` 的 `usesRuntimeTranscript`。改模走专用校验。冷态发送当前会报不可用，实际发送 0 次。桌面显式恢复后仍用 small，发送、审批、写入各 1 次。验冷、热重连都按原绑定返回 |
| H02 审批写文件 | `harness/src/nativeWorker.js:267` 要求工具集合为空，`src/server/proxy/nativeModelRoute.ts:23` 也限制工具。`src/server/runtime/dshDriver.ts:1293` 的 beforeTool 吞错，`runtimeFileHistory.ts:427` 原件采集可失败。两者可提供观察和历史 | 按[已有 H02 设计](runtime-development-plan.md#第一项新能力是审批后修改一个文件)在同一绑定内接权限、目标身份、原件和提交回执。两个目录下各有一个同名文件，拒绝零写，批准只改一个，强退后两次恢复零重写，保护外部改动 |
| H03 至 H05 | 生产注册的 Antigravity ACP 已共用 `createAcpDriver`。`createDshDriver`、`createDshHostDriver`、`createClaudeAgentSdkDriver` 仅见定义、测试或规划。`modelConfigService.ts:65` 的内存配置未接管 `set_runtime_config`。Codex 驱动 ID 也只证明契约存在 | 保留旧 CLI 的主聊天、REPL、Agent 委派、提示优化、团队、计划任务及移动 sidecar。按[运行时对照表](runtime-parity.md)逐个迁移。每个入口都能在旧执行循环移出产物后完成、拒绝、取消和恢复，再评审退役 |

### 先统一选择规则，再裁剪目录

- **Agent。** 标准 CLI 加回环模型的 7 组样本在 `AgentTool` 实际选中后截停。用户与项目同名，重载前选项目，后选用户。增加 CLI 注入后从 CLI 变用户。全来源同名的 general-purpose 从策略变内置。删除遮蔽策略后，原 CLI 定义可能已丢失。`src/cli/print.ts:2178、3645` 与启动共用 `src/tools/AgentTool/loadAgentsDir.ts:212`，按策略、flag、项目、用户、插件、内置优先，同来源取首项，项目定义按目录距离排序。`src/cli/print.ts:4779、4790` 把 SDK 注入追加到现有数组，当前同名取已有项。保留原始注入定义与 CLI 同名优先，明确 SDK 与各来源的冲突规则，验 initialize 回包、重载、实际选择和移除回退。
- **技能。** API 菜单、Slash 和 SkillTool 对照 7 组。项目同名 simplify 显示项目，执行选内置。`user-invocable: "false"` 仍可在列表出现，执行拒绝。用 `src/utils/frontmatterParser.ts:376` 处理显式布尔值并保留缺省语义，先确定同名胜出者，再判断展示与调用。保留命令 `load()` 对象身份、Bridge 白名单及工具的动态 `isEnabled()`。
- **轻量读取。** 先投影 `src/server/remoteBrowserPolicy.ts:189` 的 `agentType`、`description`、`modelDisplay`、`color`、`source`、`isActive`，在展开 prompt、插件、记忆和编辑配置之前返回。保留手机端权限与详细编辑入口。首轮 108 个 Agent 的响应从 955,425 B 到 19,714 B。验首屏、第一次展开、无效配置和策略变更。
- **插件。** `src/utils/plugins/pluginLoader.ts:3091、3112、3144` 已计算项目生效集合。`pluginService.ts:491、554` 只在移动端修正依赖缺失后的显示。区分用户偏好与实际启用。cache-only 路径还可能解压、拉取或注册，目录读取应只消费已知元数据。
- **启动诊断。** `src/server/startupFailureMessage.ts:12` 目前只有测试调用。隔离接到 `src/server/serverRuntime.ts:465` 的绑定失败分支。Bun 1.4.3 下真实占用端口仍保留原错误并补 code、errno、syscall，模拟端口 0 失败改报系统分配端口。6 个单测与 `diagnostics-service.test.ts:1069` 双进程冲突用例通过。保留绑定完成后其他启动错误的原始原因。

### 历史和多端

**普通聊天分页要先修合并。** 真实 JSONL 读取器、桌面 store 和模拟 REST，201 条分为 200＋1。两页 `historyComplete` 都为 false，最旧页仍给 previousCursor。跨页 AskUserQuestion 的整读和团队显示 Yes，普通补页显示 fallback。再用 203 条跨页重复 UUID，整读取末位新值，受限全量保留两条，团队保留旧值，移动端新值占旧位。

1. `desktop/src/api/sessions.ts:594、605` 目前会耗尽普通游标。复用 `mobile/src/core/chat.ts:625、670` 的版本与完整性聚合，结合 `desktop/src/stores/teamStore.ts:2147` 的先合并原始记录、再映射。按 `sessionService.ts:7647` 的整读结果统一去重和值的位置。先验正常、重复、截断、坏行，保留独立尾游标、实时对象引用和过期响应保护。
2. IM 共用 `adapters/common/chat-runtime.ts:595` 前先修回复归属。模拟 CLI、ChatPort 和 Slack HTTP 的 15 组对照中，本地授权 IM 起轮时远端手机被 RUNTIME_BUSY 拦截。获准的本机桌面引导产生新 UUID，Slack 后续回复与审批丢失 thread_ts。复用飞书和钉钉的 guideId 判断，覆盖连续引导、空快照、换绑定和终态。以实际获准的入口复测。
3. `src/shared/runtimeModes.ts:25` 已给桌面和手机解码审批，IM 可复用选项、effect 和运行身份。`runtime:` 审批仍有无实例号的生产路径。`src/server/ws/resumableStreams.ts:302` 的 command_ack 只确认收到指令，业务完成另看回执。`mobile/src/core/hostLink.ts:81` 的换址自动回退限于 GET、HEAD。旧手机、H5、内联图片和配对状态保留兼容样本。
4. 继 `/new` 绑定修复后，IM 可给创建操作持久化 requestId，超时后查 `src/server/api/sessions.ts:191` 的 recover-create。选择器有效期 15 分钟，项目历史快照 5 分钟、最多 16 个。失效时重取并按稳定 ID 核对，保留项目根与 worktree 归属。以上协议建议需逐平台验证。

## 分发、预览与站点

### 七项桌面依赖先移出生产收集

复用[首轮收集方法](structural-cost-audit.md#桌面打包清单的最大候选)，同一 Linux x64 已装依赖、相同清单和锁。临时清单把指定项改放 devDependencies，使用锁定的 app-builder-lib、Bun 依赖遍历和 Linux 默认文件过滤。下面是收集阶段的普通文件。不同批次的差额有重叠，最终压缩包大小需按六目标另验。

| 生产清单 | 模块目录 | 文件 | 字节 | 比当前少 |
| --- | ---: | ---: | ---: | ---: |
| 当前 | 386 | 18,906 | 249,185,635 | 0 |
| 首轮五项 | 174 | 6,792 | 100,843,898 | 141.47 MiB |
| 再移出 `@tailwindcss/typography`、`html2canvas` | 165 | 6,429 | 96,201,261 | **145.90 MiB** |

- 首轮五项为 `mermaid`、`lucide-react`、`shiki`、`@shikijs/langs` 和 `react-shiki`。新增两项再减少 9 个模块目录、363 个文件、4,642,637 B。保留构建期依赖，核对 ASAR、unpacked 和动态语言资源，在离源码的安装目录验图表、图标、高亮、字体、预览与截图。
- `desktop/src/theme/globals.css:4` 由 Tailwind 插件参与编译。用原 CSS 生成 prose、prose-lg、prose-invert，去掉插件的对照缺少对应排版。`desktop/scripts/build-preview-agent.ts:8` 的 IIFE 参数生成单文件 236,964 B，扫描外部导入为零。预览入口与截图单测 30 项通过，其中截图用例模拟了 html2canvas。

### 可以复用的原生截图和仍在工作的旧协议

用锁定的 Electron 42.11.18、临时用户目录、真实 webview、`desktop/electron/preview-preload.ts` 和 `ElectronWorkspaceBrowserService` 装载回环测试页。对比原预览脚本与仅保留选区覆盖层、移去 JS 截图函数和 capture 监听的副本。后者 30,205 B，少 206,759 B。这个差额属于脚本本身，与上述 Node 依赖收集分别计量。

| 路径 | 运行结果 | 决策 |
| --- | --- | --- |
| `desktop/src/components/workbench/WorkspaceBrowserTab.tsx:561` 调用的宿主截图 | 两份脚本的视口均为 720×480，整页均为 714×880，直接调用及 message 转发一致。取样像素均为 RGB 13、71、129 | 复用 `desktop/electron/services/workspaceBrowser.ts:540、1061、1096`，保留尺寸限制、超时、导航取消和调试器释放 |
| 点击 H1 后确认选区 | 两份脚本都经 preload 收到一次 selection，原生截图 720×480，确认后覆盖层消失 | 保留 `workspaceBrowser.ts:987` 和 `desktop/src/preview-agent/index.ts:107` 的选择器、覆盖层和捕获 ID |
| 单独发旧 `capture kind=element` 消息 | 原脚本在简单页返回 720×896 的全页图，在带 oklch 的排版页返回颜色解析错误。移除 JS 监听后两页均在 2 秒内无回复 | `workspaceBrowser.ts:204` 只原生接管 full 和 viewport。旧消息及 `__PREVIEW_AGENT_CAPTURE__` 先核对消费者与元素语义。此阶段保留预览脚本的构建依赖 |

无头 Chromium 直接调用原脚本时，简单页元素截图为 120×80，视口和整页均成功。带排版样式的页面仍能截取指定元素，整页与视口触发 oklch 错误。上述现象只对应直接 JS 接口。真实 Electron 验证覆盖服务、webview、IPC 和脚本，父窗和页面为测试夹具，正式安装版与完整工作台交互另验。

### 发布成本与文件边界

| 范围 | 核查结果与行动 |
| --- | --- |
| 站点内部资料 | 126 页双语合成文档，独立 postbuild 两组都退出 0。检查通过的一组仍把 CSS 引用的私有 PNG 和 public 下两个私有文件复制进 dist。第二组另加 Markdown、HTML 引用，检查报 4 错，直接复制仍使私有文件增至 6 个。未引用的尺寸样本也在表中留下路径和 37×19。实测对象均为自造文件 |
| 站点接替点 | `site/scripts/check-docs.mjs:365` 的路径段排除规则可用于 `prepare-static-output.mjs:20、51、93` 和 `generate-docs-manifest.mjs:238、314`。媒体类型限制只用于图片，`docs/public` 保留 CNAME 等合法非图片文件。最终目录、清单、搜索、sitemap 和尺寸表的私有记录均应为零，保留中英文独立图片及一份共享 SVG |
| 根依赖 | 按根清单和锁文件的依赖及可选依赖追踪，mermaid 独占 125 项，桌面与站点各有声明，可独立验证移出根依赖。release-please 独占 154 项，但仍被版本覆盖和后续补丁测试调用。保留 gaxios 补丁、独立 Harness 锁、Windows 图标与独立部署检查 |
| 终端与原生工具 | 桌面 node-pty 1.1.0 的 Linux 重建输出和 macOS spawn-helper 有实际消费者。`desktop/scripts/directory-harness.mjs:59` 对另一版本的预构建过滤只能局部借用。按目标核对加载优先级，验错误架构文件与可用后备并存、首次终端打开和重启 |
| 发行流程 | 静态推算，`.github/workflows/release-desktop.yml:1273、1278` 两个签名公证的 macOS 目标都做普通和严格检查。若严格路径覆盖同输入的普通检查，可互斥运行，成功路径由 8 次变 6 次。沿用第 1277 行判定公证，未公证草稿走普通检查和告警。保留 Linux glibc 参数，Windows 签名路径两轮 NSIS，未签名路径一轮。变更需验工作流、策略及对应平台 |
| 下载资产 | 从 `desktop/scripts/verify-desktop-upgrade.ts:146、257` 提取纯文件名与通道规则，供站点镜像和云函数使用，保留安装与更新格式差异。补验标签不一致、重复通道、同一目录重跑缺少可选资产、历史发行 ID 及更新元数据逐字节相同 |

## 整体施工和退出条件

| 可并行交付的范围 | 接手位置与退出条件 |
| --- | --- |
| 模型、会话、工具 | 每次输入在现有 RuntimeHost 选唯一执行绑定。临时服务、实际 SDK、真实工具与 WS 用同一事件样本。优先处理拒绝和物理发送预算。复用主线同帧翻译，结果帧和后台任务分别补齐。`src/server/ws/handler.ts` 一人整合，保留每端审批、续传、Stop 与退出 |
| 保留、存储、索引 | 现有 writer 统一排空。跨盘迁移保留原件，按 `src/services/storageMigration.ts:3105、3135、3139` 仅重建可由 transcript 还原的投影。单独迁移 scheduled-runs-v1.sqlite 及伴随文件，保留冲突检查。先冻结 0.7.7 归属表和旧根样本，再移冗余索引。旧 profile、Windows 冷恢复、根目录身份、已消费标记及未知字段保持可读。每次重试校验附件数、写入者、原件和恢复结果 |
| 目录、历史、桌面状态 | 对同一组输入同时核对菜单、执行选择和落盘值。减少列表水合和刷新时的整表工作。Electron 的 131 个 IPC 声明中 129 个有注册，`workspaceBrowserSetBounds`、`workspaceBrowserSnapshot` 仍有桥接方法，先迁调用和契约测试。旧单页预览有独立宿主及共享 preload |
| 手机、IM、远程 | 先验证现行协议实际接受和消费，再决定废弃字段。旧 Android、IM 配对、远程能力协商、回调网址、历史工具名、旧安装目录、双 CLI 名称和旧执行绑定保留读取。旧 Python Computer Use 按平台与共享路径另做退役决策 |
| 工程与交付 | 前 24 项和环境读取可单独送审。登录、语音各迁一批。生产依赖每次按同一套收集参数重测，先核内容再核压缩后差额。公开入口、数据兼容和默认引擎切换的决策独立于内部去重 |

**验证范围。** Linux x64、Bun 1.4.3，Node 26.15.1，使用临时 HOME、临时配置、模拟账号与回环上游，运行测试的副本独立于工作树。复现计数对应给定输入，静态结论按入口标注。实际服务商、真实用户分布、系统密钥链、真机、六目标安装升级、压缩产物、完整构建与全量门禁待候选验收。更完整的边界见[首轮兼容清单](structural-cost-audit.md#兼容层去留清单)和[运行时退出评审](runtime-parity.md#切换评审时提交的结果)。
