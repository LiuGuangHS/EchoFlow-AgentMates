---
title: EchoFlow AgentMates 产品功能差距与验收
nav_title: 产品差距
description: 按用户操作记录参照依据、已复现的差距、开发范围、负责人和验收结果。
order: 12
---

# EchoFlow AgentMates 产品功能差距与验收

## 当前开发清单

2026-12-31 按本地基线 `24bf13e6d` 回查。`505f5e600` 保留的 22 项中，原 E「已完成计划的未发提醒恢复」已有按收件人恢复的入口。第二稿（基线 `79abe6bf8`）增加「后台记忆保存和结果提示」「关闭通知与更换主机」，共 24 项（C 18、D 5、G 1）。增量稿（基线 `c82aea881`）再加 15 项，共 39 项（C 36、E 2、G 1）。后续已补齐两项 E（#2238 图片链接、#2298 身份提示）。#2273 已在四档宽度复验输入区，#2267 已补两组新建页回归。候选环境和复验结果见[验收记录](backlog-delivery.md#增量回查)。

下表沿用 39 项增量稿的行序。原清单 #1～#50、实施任务 T1～T49 和参照项目的问题号各自保留编号。

| 行序 | 当前入口与行为 | 在库回归或专项归属 |
| --- | --- | --- |
| 1、25 | #2238 [MCP 工具结果](../../desktop/src/components/chat/ToolResultImages.tsx)和独立历史仅对成功结果提供外链预览。用户确认后无凭据读取合规 HTTPS 图片，与内嵌图片共用 6 张、单张 8 MiB、合计 24 MiB 上限。手机工作区和公开访问禁用外链加载。失败正文按调用保留。 | `ToolResultBlock.images.test.tsx`、`mcpImages.test.ts`、`client.progress.test.ts` |
| 2、3 | #2298 [服务商设置](../../desktop/src/pages/settings/ProviderSettings.tsx)允许自选的 Anthropic 兼容、Chat 或 Responses 服务商显式省略客户端身份提示（`requestCompatibility.omitClientIdentity`）。主请求和辅助请求按[实际模型路由](../../src/utils/model/providers.ts)判断，默认、官方账号和不支持的协议保留前缀。并发保存和远程导入在写入前重查授权与目标。 | `ProviderSettings.test.tsx`、`providerRequestCompatibility.test.ts`、`claudeRequestIdentity.test.ts`、`providers.test.ts` |
| 4、7、11、17、22 | T18 回滚复核文件和历史，等待旧 CLI 排空，恢复行保留原附件与引用。跨主机迟到结果失效。#2290 分叉只在来源标签的同一次访问中打开。T17 侧聊按创建时的副本发首问。T1 过期引用提示用 `@` 重选。 | `sessions.rewind.test.ts`、`useUserMessageEditResend.test.tsx`、`MessageList.test.tsx`、`side-chat.test.ts`、`sessionReferencesPersistence.test.ts` |
| 5、6、26 | #40 项目记忆按物理根和检出身份隔离，旧笔记可[手动恢复](../../src/commands/memory/recovery.tsx)。关闭提取或整理会中止旧任务，快速重开也不能继续写入。时间线逐文件显示已确认的保存和失败。 | `memorySettings.test.tsx`、`extractMemories.test.ts`、`autoDream.test.ts`、`ToolCallGroup.test.tsx` |
| 8、27、28、34、35 | #2287 回切沿用已确认模型。#2300 有明确路由组窗口时优先按组计算占用，按响应模型计费。#38 按请求归并用量，分列缓存命中和写入，区分实报、估算、未知和零金额，按币种展示。分享图默认隐藏费用。 | `sessionRuntimeNavigation.test.ts`、`modelContextWindows.test.ts`、`requestUsage.test.ts`、`shareImage.test.ts`。真实余额、账单和网关窗口归账号与服务商专项。 |
| 9、20、24、30 | #7 / T9 技能先分页预览目录，再读取所选内容。安装版本和来源按作者、实例及内容核对。T10 远程新增 MCP 可在原进程、原授权及 15 分钟窗口内核对版本后撤销。 | `Market.ownership.test.tsx`、`SkillList.test.tsx`、`remoteHostManager.test.ts`、`remoteHostMcpSync.test.ts` |
| 10、12、13 | T41 钉钉按绑定和有序回合恢复未提交正文。飞书换回合时结束旧卡。QQ 流式回复丢回执时保留原目标，结果未知的正文由用户回查。 | `dingtalk-runtime.test.ts`、`feishu-runtime.test.ts`、`platform-runtime.test.ts`。各平台实收归 IM 专项。 |
| 14、36、37 | 降低标签上限和 #2274 关闭空闲标签均逐项复核活动、草稿及依赖。#2267 方向键翻阅默认开启，关闭时取消未完成的历史读取。 | `sessionTabLimit.test.ts`、`TabBar.test.tsx`、`useComposerDraftActions.test.tsx`。新建页回归见[验收记录](backlog-delivery.md#增量回查)。 |
| 15、23、39 | #2259 大历史按预算投影，#2279 定位工作目录时核对文件身份和尾记录。后台输出分页遇历史替换返回 `409 HISTORY_CHANGED`。 | `sessions.checkpointBudget.test.ts`、`sessionService.metadata.test.ts`、`background-task-output-route.test.ts` |
| 16 | #2294 交互终端、无头 CLI 和 SDK 按当前连接替换工具目录。刷新失败保留旧值，有效空列表清除旧工具，同名替换同步更新搜索和模型请求。 | `client.initialToolUpdates.test.tsx`、`headlessMcp.test.ts`、`print.mcpReconnect.test.ts`、`print.mcpToolUpdates.test.ts` |
| 18、19、21、29 | 计划历史按受理快照还原，只补确定未提交的提醒。#2286 自动计划按观察到的忙碌时间顺延，手动忙碌仍拒绝。桌面关闭通知或换连接时作废待发请求，旧连接的通知点击失效。 | `scheduledTaskRuntime.test.ts`、`cronScheduler.ownership.test.ts`、`useScheduledTaskDesktopNotifications.test.tsx`、`desktopNotifications.test.ts` |
| 31、32、33、38 | #2288 远程文件菜单仅复制已确认路径。#2277 失焦滚动交给浏览器。#2269 仅 macOS 单目录选择允许创建目录。#2273 已联验模型、附件、权限菜单和模拟录音。 | `AssistantMessage.filepaths.test.tsx`、`TerminalSettings.test.tsx`、`dialogs.test.ts`、`ComposerToolbar.test.tsx`。窄屏回归见 `EmptySession.test.tsx`，实机录音归桌面与移动专项。 |

## 2026-12-29 开发清单与分工快照

2026-12-29 以 `origin/main` `288a315ada18d216250b4e3f14cd31e6f895d4e8` 为开发基线，较交接 `7463aee69` 多 10 次提交。[公开版 v0.8.0](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases/tag/v0.8.0) 对应 `ccbbca5c8`。桌面 v0.8.1 与移动 0.1.8 处于准备阶段。

按一次用户操作及其恢复结果去重。A 已入主线且表述范围内的行为通过验证，B 已有实现但缺指定环境验收，C 本地已实现待集成，D 部分实现，E 确认缺失，F 产品不采用，G 其他对话负责。以下 22 项中 C 有 11 项，D 有 10 项，E 有 1 项。尚需开发 11 项，含 10 项增强和 1 项新增恢复能力。市场同名作者的本地卸载和远端核对共用一项，连接切换的扩展验证也只计一项。

首批优先处理并发保存服务商、回滚与编辑重发、项目记忆隔离。三者分别会导致已保存配置消失、人工修改被覆盖和不同项目串用记忆。后续按已复现影响和文件交接状态推进。C 的证据限于下面列明的本地入口，主线、CI、签名制品、真机和正式发布各有独立结论。

表中「本地」表示在 EchoFlow AgentMates 独立复现，参照项目是否解决此问题没有结论。# 编号指下方 cc-haha 增量记录。负责列的「产品」指本次产品功能工作线。「协调」表示已核对到另线正在修改同一入口，由产品线保留问题，在该文件交接后实施。

| 独立操作 | 优先级 / 状态 / 负责 | 现状、可复现的影响及依据 | 入口、方案与验收 |
| --- | --- | --- | --- |
| 并发保存服务商 | P0 · C · 产品 | 本地。设置与远程同步均能单独保存，同时新增与编辑另一项时 5/5 丢编辑，删除项也会复活。 | [设置](../../src/server/api/providers.ts) → [配置事务](../../src/server/services/providerService.ts)覆盖增删改、导入和官方映射。4 进程同时新增 15 项和编辑 1 项，冷读 16 项且默认值正确。激活失败有条件回补，队列保留各自租约。远程同步上层取消见交接。 |
| 确认回滚与编辑重发 | P0 · D · 产品 | 本地。已有预览，确认前等长改写或重建文件仍被覆盖或删除，历史同时裁剪。 | [确认入口](../../desktop/src/components/chat/turnRewind.ts) → [回滚](../../src/server/services/sessionRewindService.ts)在预览和落盘时复查文件、父目录、历史与目标。重放陈旧快照、并发追加、取消和部分失败，保留原件及草稿。剩余退注册进程退出和手机主聊天确认。 |
| 项目记忆隔离 | P0 · D · 产品 | 本地。设置和 CLI 都按有损路径存储，独立仓库 `甲方` 和 `乙方`、`demo-a` 和 `demo_a` 会读写对方的记忆。 | [CLI](../../src/memdir/paths.ts) 与[设置](../../src/server/api/memory.ts)共用物理根。已复现旧日志首尾一致、中段冲突及占位会话误判。取消推断授权，保留手选，明确恢复。须复核新旧目录权限、同仓工作树共享、重启和异仓同址。 |
| 从指定消息分叉 | P0 · C · 产品 | #2290。普通历史可分叉，随后发生分支或压缩时目标失效或带入未来摘要，损坏父链也可能成功。 | [分叉 API](../../src/server/api/sessions.ts) → [历史截点](../../src/utils/sessionBranching.ts)。按追加顺序重建祖先，拒绝坏链。撤权、取消、写入失败和并发回滚均未留下可见子会话。重开、再次分叉、CLI 最新叶及 ACP 独立身份通过。 |
| 侧栏回切沿用已确认模型 | P0 · C · 产品 | #2287。确认前有保护，确认后 A→B→A 会在下一条消息前发出旧账号和模型配置。 | [侧栏](../../desktop/src/stores/sessionStore.ts)保留已确认选择，重新读取的服务端配置可更新。A→B→A 后旧配置出站 0 次，覆盖拒绝、已受理回合、重连与重新加载分页。 |
| 市场同名技能归属 | P0 · D · 产品协调 | 本地。按作者下载后只保留来源与 slug，卸载 B 会删 A，远端重装 B 后仍报与 A 匹配。 | [市场](../../desktop/src/pages/Market.tsx) → [安装服务](../../src/server/services/market/installService.ts)。按作者、安装实例和内容核对，保留旧来源标记和手动管理。远端重装及列表归属仍须协同，错作者不得卸载、覆盖或报告一致。 |
| 钉钉卡片结束时的重复回复 | P0 · C · 产品 | 本地。逐段文本已有确认，卡片最终正文已接收但应答超时仍再发完整 Markdown。 | [卡片](../../adapters/dingtalk/ai-card.ts) → [消息处理](../../adapters/dingtalk/runtime.ts)。区分明确拒绝与结果未知，后者保留回执状态供 /status 查询。重复完成、断线和重启下均无自动补发，明确拒绝仍可降级。 |
| 打开、导出大文件编辑历史 | P1 · C · 产品 | #2259。原始会话有完整文件，展示也反复传输。34 次小改约 35.7 MB，非 Git 历史出现 413，导出可漏消息。 | [读取](../../src/server/services/boundedSessionHistory.ts) → [恢复](../../src/server/services/sessionHistoryRecovery.ts)。按工具结构省去重复原文。35,697,037 字节原件保持一致，70 条消息在手机 3 页、桌面 1 次取齐。超预算时报告缺失范围。 |
| MCP 工具变更后继续对话 | P1 · D · 产品协调 | #2294。交互式连接有监听，桌面使用的 CLI 收到通知后目录未变，手动重连后仍向模型发送已删除工具和旧参数。 | `main.tsx`、`cli/print.ts`、`toolPool.ts`。按活动连接替换工具，验证实际 stdio、状态与模型实收一致，迟到响应不能覆盖新连接。 |
| 侧聊首问跨父会话压缩 | P1 · D · 产品协调 | 本地。已发过消息的侧聊可追加，打开后暂缓首问，父会话压缩后提示找不到恢复消息。 | `sideChats.ts`、`conversationRecovery.ts`。复用分叉的历史截点读取，首问能恢复原范围，不带入父会话后文。 |
| 计划改绑后的运行历史 | P1 · D · 产品协调 | 本地。A 被受理后改绑 B，重启的历史显示 B 指令和名称，实际运行在 A。 | `cronScheduler.ts`、`scheduledTaskReceipts.ts`。按已受理记录展示历史，改绑仅影响后续计划，重启两次仍对应原会话。 |
| 已完成计划的未发提醒恢复 | P1 · E · 产品协调 | 本地。终态已保存而写日志失败，重启补齐日志，模拟 IM 收到 0 次提醒。 | `cronScheduler.ts`、`notificationService.ts`。落盘区分尚未提交、已提交未知与已确认，恢复只补确定未发项，多次重启最多投递一次。 |
| 大批技能的同步预览 | P1 · D · 产品协调 | 本地。31 个 512 KiB 技能正常，32 个超过 16 MiB 时整页候选消失且误报协议不兼容。 | `remoteHostSync.ts`、`remoteHostConnection.ts`。先分页传目录，再读取选中内容。高于边界仍可选单项，断线及版本漂移能重新核对。 |
| 后台等待期间的定时消息 | P2 · D · 产品协调 | #2286。新会话正常，同会话后台 Shell 等待期间准入返回 409，需等 CLI 空闲。 | `cronScheduler.ts`、`scheduledTaskHost.ts`。按现有排队能力明确顺延原因，前台忙碌不可抢占，空闲只执行一次，取消生效。 |
| 历史统计保留缓存写入量 | P2 · C · 产品 | 本地。服务商合计 300，空时长分桶归一化为 0 后文件、SQLite 和滚动统计把 420 个 token 算成 120。 | [请求合计](../../src/query/requestUsage.ts) → [计量](../../src/utils/usageAccounting.ts) → [索引](../../src/server/services/localIndex/sessionProjector.ts)。先按请求归一，再聚合。文件缓存 11、投影 18 触发重算。420 恢复正确，按时长分桶与辅助模型冷读都与实时一致。 |
| 会话详情费用来源 | P2 · D · 产品 | 本地。活动统计能识别未知价格，桌面与手机仍展示后备费率金额。兼容转换未保留模拟的费用字段。 | [桌面](../../desktop/src/components/chat/ContextUsageIndicator.tsx)与[手机](../../mobile/src/ui/chat/contextUsage.ts)隐藏未知后备金额，标识估算和部分计价，保留 ACP 返回的币种及零金额。兼容代理仍须核实原币种、费用口径和 /cost 入口，禁止自建第二套费率。 |
| 撤销远程新增的 MCP | P2 · C · 产品 | 本地。覆盖已有项可撤销，新增后重连没有撤销回执。 | [设置](../../desktop/src/pages/settings/RemoteHostSettings.tsx) → [远端](../../src/server/services/remoteHostMcpSync.ts)。能力协商后在原进程、原授权下 15 分钟内可找回和撤销。回环配对与重连通过，撤权、重启、版本漂移不得误删。 |
| 大历史中定位工作目录 | P3 · C · 产品 | #2279。SQLite 已就绪，首次仍读 8,403,848 字节共 129 次，追加后又全扫。 | [工作区](../../src/server/services/sessionService.ts) → [索引](../../src/server/services/localIndex/sessionIndex.ts)。核对文件身份和末尾记录，存在歧义时回落原投影。8 MiB 样本并发读取低于 256 KiB，重复读取正文 0 字节，替换、追加和同名占位已验。 |
| 定位或复制不支持预览的文件 | P2 · C · 产品 | #2288。原先对助手回复中的不支持预览格式只能看到提示。 | [消息菜单](../../desktop/src/components/chat/assistantFileMenu.ts)核对文件元数据，支持右键和键盘，远程浏览器只复制已确认路径。临时文件验证复制和定位各一次，正文读取与程序启动均为零。 |
| 窄窗口使用输入工具栏 | P2 · D · 产品协调 | #2273。长模型名遮挡附件按钮，400 px 窗口权限菜单左侧超出，530 px 长分支配合语音仍溢出。 | [模型选择器](../../desktop/src/components/controls/ModelSelector.tsx)按可用宽度收缩。真实浏览器附件有效点击宽度 7 → 28 px。剩余权限菜单和长分支组合由窄屏入口合并后复验。 |
| 失焦时滚动终端 | P2 · C · 产品 | #2277。已有终端，失焦时同一滚轮事件由浏览器和手动逻辑各滚动一次。 | [终端](../../desktop/src/pages/TerminalSettings.tsx)失焦交给浏览器，聚焦交给 xterm。实测单次 48 px 恢复为 48 px，连续开关 3 次后资源回收。 |
| 换主机后继续新建会话 | P0 · C · 产品 | 本地。桌面切换主机再切回，先前的创建成功响应仍会把旧主机会话加入新列表。分叉与回滚也会接收前一连接的结果。 | [会话请求](../../desktop/src/api/sessions.ts)绑定连接，返回前复核有效性。[四条切换回归](../../desktop/src/api/sessions.test.ts)先失败后通过，断开时取消、迟到结果失效，单次提交且新请求成功。 |

### 与并行工作的接口

- **服务商**。治理专项也在改 `providerService.ts`、`recoverableJsonFile.ts`。集成需同时保留完整读改写事务、租约、文件替换检查、未来版本保护和激活失败回补。远程导入由 `remoteHostSync.ts` 把设备取消信号传入保存动作，再验排队期间撤权。
- **历史与工具**。执行治理与类型专项在改 `conversationService.ts`、`conversationRecovery.ts`、`sessionStorage.ts`。普通停止和服务商撤销后，退注册进程的输出仍可能未排空。须用同一进程的退出证据再准许回滚。侧聊首次恢复须绑定创建时的父上下文。MCP 目录更新涉及 `main.tsx` 与 `print.ts` 的真实工具出站。
- **旧记忆**。碰撞目录无法靠会话采样判定作者，即使只有空占位记录也可能误认。类型专项正在改 `utils/permissions/filesystem.ts`，需让旧 `memory/` 走记忆授权，保留历史会话文件和用户明确授权的读取。手机专项的 `api/memory.ts`、`MemorySettings.tsx` 需衔接当前工作目录及人工选择。
- **跨端交互**。手机专项在改 `MessageList.tsx`、`turnRewind.ts`、编辑重发与手机主聊天页。保留旧协议可用性，确认提交携带预览凭据，失效后保留草稿且不自动发送。模型、权限菜单和长工作树名称需在同一版本联测。主工作区也在改终端回归与钉钉卡片，须保留两边的断言。
- **市场与同步**。类型专项维护 `marketService.ts`，治理专项维护远端同步。作者、来源、内容版本和安装实例共同决定归属。大批候选需要按实际编码后的字节数分页，同时兼容旧的未知回执摘要。

## 入口复核与专项归属

| 业务模块 | 基线核对与证据 | 仍需的环境或独立负责人 |
| --- | --- | --- |
| 模型、服务商与用量 | A。预设、模型能力、键盘选择、额度切换、请求去重已走协议和设置入口。见 `provider-presets.test.ts`、`providerQuota.test.ts`、`usageAccounting.test.ts`。 | B。实际余额与账单需对应厂商账号及额度授权。官方登录与 SiHub 属账号专项。 |
| 聊天、附件、历史 | A。普通附件、消息恢复及编辑入口可达。回滚和大历史边界见开发清单。 | B。真实模型的附件能力依赖所选驱动和模型。 |
| 会话协作、侧聊与 Fork | A。引用只读，普通侧聊可追加，工具结果和旧 progress 链有回归。见 `sessionCollaborationService.test.ts`、`sessionBranching.test.ts`。 | 分叉和首问分别按用户操作验收。 |
| 团队、子任务与工作流 | A。连续交办、审批、停止后恢复、普通工作流已验证。原 G 项中父子同提示的冷恢复已按执行尝试隔离，见 `e1a625a49` 和[嵌套恢复回归](../../src/tools/WorkflowTool/launchWorkflow.owner.test.ts)。 | 归属不明的旧日志停止恢复，避免串用结果或重跑。#2299 队长请求失败与主动停止分别见 `team-power-activity.test.ts`。 |
| 计划、后台、通知 | A。已受理一次性任务在中断后只投递一次，见 G47.10。 | B。平台实际收到提醒需 IM 账号。终态提醒与计划改绑见开发清单。 |
| 项目、Git、工作树、PR、CI 与文件 | A。分组、检查详情和迟到结果失效可达。回滚需另验文件内容。 | B。远端真实工作流结果取决于目标仓库授权与运行。 |
| 浏览器与电脑操作 | A。内置及系统切换、撤权、释放、全局授权和投递未知的桥接回归通过。 | B。真实键鼠、系统权限与窗口恢复需 macOS、Windows。 |
| 技能、插件、MCP、扩展与市场 | A。技能发现、插件卸载保留数据、连接器取消、MCP 导入冲突回读已有回归。 | B。真实第三方授权需相应服务。市场作者与工具刷新分别列项。 |
| 微信、飞书、钉钉与 QQ | A。微信补发和去重、飞书复用消息、钉钉分段确认、QQ 私聊与就绪事件经过模拟平台。 | B。租户投递和真实平台重连需四个平台账号。 |
| 远程主机、独立服务与配对 | A。回环授权、换址审批隔离、隐藏技能回读已验证。 | B。容器、systemd 与公开 HTTPS 需主机、证书及真实服务管理环境。 |
| 手机独立工作区、配对、审批与 H5 | A。配对协议、H5 操作、移动审批、首稿及换址信号经过隔离验证。 | G。Android 独立运行时与移动发版属移动专项。B。系统杀进程后的通知、弱网换址和安装需 Android 真机。 |
| 记忆、搜索、索引和数据恢复 | A。索引恢复、内容搜索与记忆文件冲突检查已验证。 | 目录碰撞与首次定位分别按正确性、性能处理。 |
| 桌面设置、主题与交互 | A。主题编辑、多窗口草稿、设置终端已有定向验证。 | G。整体视觉、组件体系由桌面专项负责。窄行、终端滚动和窗口高度见增量审查。 |
| 安装、升级与兼容 | A。CLI 安装失败保护已入主线。 | B。#45 Windows ARM64 升级恢复与 #46 六目标正式升级为 2 项验收，发版专项核对同批制品、实际签名模式及原生结果。 |

安装升级共 2 项 B，其他环境边界详见上表。授权回调归账号专项，工程治理、类型与 CI 归质量专项，164 条架构工作分解归运行时专项。产品规则共 4 条，F 指规则明确排除的行为。原 T1～T49、F01～F06 沿用[开发与验收记录](backlog-delivery.md)。G47.1～10 的六个提交 `12da1a3b3`、`d3a698ae7`、`2df3e42bf`、`a44ee2285`、`3bbf94b56`、`4be369934` 均为基线祖先，逐项范围见[项目交接](project-handoff.md)。

## 参照项目增量

分别核对 [cc-haha v0.9.6](https://github.com/NanmiCoder/cc-haha/releases/tag/v0.9.6) 的发布说明、标签解引用提交 `34e79af4036fe6c433a342b66017fdcacaafdd37` 和主线 `69e5ea751dd589154f06b943449e364c99a132ca`。正式版之后 62 个提交中，前 49 个按[历史 T31](backlog-implementation-plan.md#t31-正式版之后的主线核对)回看实际入口，后 13 个按用户动作归并如下。需求线索来自公开说明、问题和行为记录，代码及回归在本仓独立设计。

| 行为依据 | EchoFlow AgentMates 的复核与处理 |
| --- | --- |
| [#2273](https://github.com/NanmiCoder/cc-haha/pull/2273) `d1de5a4d` 长模型名与附件入口 | 真实选择器和窄行布局复现。附件按钮已恢复，长分支组合与权限菜单纳入同一条工具栏验收。 |
| [#2259](https://github.com/NanmiCoder/cc-haha/pull/2259) `f00a0dea` 历史文件重复传输 | 对应大文件编辑历史。 |
| [#2284](https://github.com/NanmiCoder/cc-haha/pull/2284) `5bb5bef7` 团队连续交办 | A。主线 `52bad8d58` 已处理队列未空时的状态。 |
| [#2277](https://github.com/NanmiCoder/cc-haha/pull/2277) `d63e663a` 未聚焦终端滚动、还原窗口高度 | 终端单滚轮与聚焦消费已用真实浏览器复验。窗口高度归 B，需 Windows 桌面原生还原与多屏缩放环境。 |
| [#2286](https://github.com/NanmiCoder/cc-haha/pull/2286) `3c0242e0` 后台等待与定时消息 | 对应定时准入。 |
| [#2287](https://github.com/NanmiCoder/cc-haha/pull/2287) `41e3f2ef` 侧栏回切 | 已重现确认后的旧配置出站。 |
| [#2288](https://github.com/NanmiCoder/cc-haha/pull/2288) `877daa50` 文件右键操作 | 对应无预览格式定位和复制。 |
| [#2279](https://github.com/NanmiCoder/cc-haha/issues/2279) `4d8109e3` 索引已命中仍扫描 | 对应工作目录定位。 |
| [#2282](https://github.com/NanmiCoder/cc-haha/pull/2282) `7b9393fe`、[#2297](https://github.com/NanmiCoder/cc-haha/pull/2297) `e40803ca` 本机双栈与关闭回调 | G。`24bf13e6d` 的 `wireHeaders.test.ts` 覆盖指定 IPv4 的重复回调。`50b8a8b95` 已验证 `localhost` 双栈、单栈、重复回调及取消重开。真实系统浏览器和在线授权另验。 |
| [#2294](https://github.com/NanmiCoder/cc-haha/issues/2294) `2df19724` 动态工具目录 | 对应 MCP 继续对话，实测通知和手动重连两条路径。 |
| [#2290](https://github.com/NanmiCoder/cc-haha/issues/2290) `0f804e01` 历史分叉 | 对应指定消息分叉，另验隐藏尾记录、缺失父节点与旧记录。 |
| [#2295](https://github.com/NanmiCoder/cc-haha/pull/2295) `69e5ea75` 目标评估超时 | A。现有 `/goal` 45 秒总预算、保留目标、停止与替换释放均有回归。只在能证明评估可单独重试时考虑重试。 |

## 原始 50 项的历史范围

截至 `288a315ad`，#1～44 均有可达入口。下表保留当时的 A 30 项、B 8 项、D 4 项、G 2 项。四项 D（#7、#21、#22、#38）的后续实现和 #40 的项目隔离增强见[当前开发清单](#当前开发清单)。原 G 项 #24 见[入口复核与专项归属](#入口复核与专项归属)，#42 仍归移动专项。原始拆分见[历史实施清单](backlog-implementation-plan.md)和[验收记录](backlog-delivery.md)。

| 原编号 | 用户能力与入口 | 状态 | 已有证据与范围 |
| --- | --- | --- | --- |
| 1 | [无显示器 Linux 服务入口](../../src/server/standalone.ts) | A | 命令、独立数据目录和本机认证网关已连通。 |
| 2 | [服务器配对命令](../../src/server/standalone.test.ts) | A | 配对、批准、撤销、轮换及回执丢失后查询均有回归。 |
| 3 | [服务器部署方案](../../deploy/standalone/README.md) | B | 已验安装脚本、Compose 解析和回环，实际容器、systemd 升级与回退需部署环境。 |
| 4 | [HTTPS 反向代理模板](../../scripts/standalone-deploy.test.ts) | B | 已有 Caddy 和 Nginx 模板与静态检查，真实域名、证书与网络须在部署环境复验。 |
| 5 | [无头服务器模型登录](../../src/server/services/remoteHostLogin.ts) | B | 手动回调与 SSH 转发指引已接入，真实令牌交换需要对应服务商账号。 |
| 6 | [服务商设置页远程登录入口](../../desktop/src/components/remote/RemoteProviderLogins.tsx) | A | 远端管理与模型配置复用设备登录授权和同一登录面板。 |
| 7 | [完整技能同步](../../src/server/services/remoteHostSkillSync.ts) | D | 目录传输、断点续传和覆盖回滚可用。批量预览、同名作者的来源核对见开发清单。 |
| 8 | [受限 MCP 配置同步](../../src/server/services/remoteHostMcpSync.ts) | A | 仅同步允许的配置，敏感设置在目标主机完成。 |
| 9 | [远程 MCP 连接预检](../../desktop/electron/services/remoteMcpTransfer.ts) | A | 预检命令与连接，覆盖时先核对变化。新增项的撤销见开发清单。 |
| 10 | [远程 IM 管理](../../src/server/services/remoteHostIm.ts) | A | 已接独立服务与按平台重连，真实租户投递另验。 |
| 11 | [外部 Chrome CDP 连接](../../src/server/services/systemBrowser.ts) | A | 支持指定实例，按协议验证标签归属与资源释放。 |
| 12 | [远程浏览器设置](../../src/server/api/sessionWorkspaceBrowser.ts) | A | 受设备授权和主机能力约束，保留电脑操作边界。 |
| 13 | [独立浏览器实况窗口](../../desktop/src/components/workspace/BrowserWindow.tsx) | A | 独立窗口、画面失效和释放有回归，原生多屏另验。 |
| 14 | [手机自动找回主机新地址](../../src/server/services/mobilePushService.ts) | B | 协议已验地址证明和恢复，系统杀进程、真实推送和弱网换址需 Android 真机。 |
| 15 | [远程主机入口整合](../../desktop/src/pages/settings/RemoteHostSettings.tsx) | A | 主机列表、共享本机、配对链接和二维码可达。 |
| 16 | [会话引用读写权限分离](../../src/server/services/sessionCollaborationService.test.ts) | A | 只读引用已在主线，执行仍需独立权限。 |
| 17 | [完整协作权限矩阵](../../src/server/services/sessionCollaborationService.ts) | A | 覆盖发送、停止、等待、撤销及目标身份。 |
| 18 | [Antigravity 附件能力](../../src/server/runtime/dshDriver.ts) | B | 按驱动能力处理附件并保留回合信息，外部引擎和真实模型需单独验收。 |
| 19 | [Antigravity 延迟技能](../../src/server/services/antigravityTurnTools.ts) | A | 按本轮工作目录发现并按需读取技能。 |
| 20 | [Antigravity 执行中提问与引导](../../src/server/runtime/acpElicitation.ts) | A | 模拟驱动覆盖逐题附件、执行中补充、取消和已结束回合。 |
| 21 | [完整侧聊与 Fork](../../src/server/api/sideChats.ts) | D | 普通侧聊、分叉均可达。延迟首问的边界和指定消息的本地修复见开发清单。 |
| 22 | [文件写前写后快照](../../src/server/services/runtimeFileHistory.ts) | D | 保留已有 Git 与非 Git 快照。回滚确认、旧快照及并发保护见开发清单。 |
| 23 | [团队锁与异常恢复](../../src/utils/swarm/teamLockLifecycle.test.ts) | A | 失锁、中断、重新获取、旧指令和重复执行有回归。 |
| 24 | [Native Swarm 与 Workflow 历史](../../src/server/services/workflowTranscriptProjection.ts) | G | 团队及工作流历史已可读，嵌套任务冷恢复由类型专项跟进。 |
| 25 | [Git/PR/CI 工作台收尾](../../src/server/services/gitPrStatusService.ts) | A | 侧栏和详情按需查询，保留分支、提交和检查明细的关联。 |
| 26 | [系统浏览器驱动](../../src/server/services/browserUseService.ts) | A | 按标签接管和释放，内置与系统驱动可切换。 |
| 27 | [浏览器操作轨迹与回放](../../desktop/src/components/workspace/BrowserActivityCard.tsx) | A | 关键帧、操作轨迹和失效状态可用，旧画面限制操作。 |
| 28 | [跨端项目与 Git 展示](../../mobile/src/core/chatGit.ts) | A | 手机能看提交检查明细、打开日志和复制排查信息。 |
| 29 | [微信 `/send` 文件发送](../../adapters/wechat/file-command.ts) | A | 有大小限制、取消及回执核对，真实账号另验。 |
| 30 | [微信 `/transcode` 媒体转码](../../adapters/wechat/media-tools.ts) | A | 有依赖检测和失败处理。早期验收含本机 FFmpeg。 |
| 31 | [微信视频分析](../../adapters/wechat/video-analysis.ts) | B | 抽帧与有声、无声样本有证据。真实转写需要授权服务。 |
| 32 | [微信语音回复](../../adapters/wechat/speech.ts) | B | 合成和回复命令已接入，平台实际播放与系统语音依赖设备。 |
| 33 | [微信通道状态面板](../../desktop/src/pages/AdapterSettings.tsx) | A | 连接状态与单通道重连已接入。 |
| 34 | [IM 项目范围提示](../../adapters/common/project-selection-router.ts) | A | 主线区分空列表、同名、隐藏和非法路径。 |
| 35 | [模型选择器完整键盘导航](../../desktop/src/components/controls/ModelSelector.test.tsx) | A | 列表、滚动、输入法和焦点有回归。窄窗口布局见开发清单。 |
| 36 | [模型能力与不可用原因展示](../../desktop/src/components/controls/ModelSelector.tsx) | A | 可查看来源、能力与不可选原因。 |
| 37 | [Fable 5.2 服务端支持](../../src/utils/model/configs.ts) | A | 模型注册、限制与本地估算已入主线。 |
| 38 | [未知模型计量降级](../../src/utils/usageAccounting.ts) | D | 活动统计与聊天详情的计价口径见开发清单。 |
| 39 | [OpenRouter 等服务商预设](../../desktop/src/config/providerPresets.ts) | A | 直接使用官方入口，保留用户选择。 |
| 40 | [Memory 外部修改刷新](../../desktop/src/pages/MemorySettings.tsx) | A | 外部修改与草稿冲突有回归。跨项目隔离见开发清单。 |
| 41 | [自定义主题工坊](../../desktop/src/pages/settings/ThemeSettings.tsx) | A | 有预览、导入、撤销、独立窗口与关闭清理。 |
| 42 | [手机端完整工作台](../mobile/index.md) | G | 已配对工作台具备 Git、审批、浏览器与技能入口。独立 Android 运行时归移动专项。 |
| 43 | [Android 应用内更新](../../mobile/src/state/androidUpdates.ts) | B | 下载、校验与恢复有回归，实际安装与升级需要 Android 设备和制品。 |
| 44 | [`mcp.json` 导入预览](../../desktop/src/pages/mcp/McpImportDialog.tsx) | A | 冲突预览、部分应用及回读有回归。 |

### 安装与升级验收

- **#45 Windows ARM64** 属 B。发版专项用对应硬件、旧版数据和同批签名制品核对普通用户原生安装、升级与失败恢复。签名要求与本版说明的差异见[专项分工](backlog-delivery.md#待专项验收)。
- **#46 六平台升级** 属 B。发版专项按 Windows、macOS、Linux 两种架构验证全新安装、旧版升级、数据保留和正式更新源。见[升级准备](backlog-delivery.md#t28准备-windows-升级测试)。

### 已确定的四条产品规则

- **#47 远程授权**在服务重启后重新授予。跨重启自动沿用归 F。
- **#48 主机切换**保留本机后台任务。切换时自动停止任务归 F。
- **#49 远程主机配对**要求 HTTPS。放宽至明文直连归 F。手机已有局域网连接按原契约处理。
- **#50 第三方服务商**允许非赞助官方接入，由用户选择。推广、返佣、邀请链接和自动切换默认服务商归 F。

## 增量审查与开发（历史分工）

下表保留早期分工。「后续开发或验证」指当时的计划，不是当前待办；现状与 F01～F06 见[本地开发与验收清单](backlog-delivery.md)。

不把故障恢复、回归检查和产品决策简单相加为功能数量。以下编号对应[实施清单](backlog-implementation-plan.md)的 T29–T49，包含按十个正式版的发布说明补查的任务。

| 模块 | 本次独立树已补 | 后续开发或验证 |
| --- | --- | --- |
| 消息和文件 | T32 长文本分段；T33 Telegram 回复中断清理 | T37 微信收到消息后异常退出的恢复；T41 钉钉逐段确认和补发 |
| 远程和手机 | T34 隧道运行中检测不可达、连续失败恢复 | T14 通知手机新地址；T40 后台暂停、回前台直连、Android 弱网和查新 |
| 历史与团队 | T35 空会话读取；T36 工作流列表隔离损坏记录；T43 完整读取批量续页、切换主机取消和旧任务通知 | T38 中断团队恢复；T39 结束失败重试；T43 列表摘要复用；T45 委派时复用已有工作树 |
| 模型和桌面 | 原 T2 的 Fable 5.2 本地估算与型号识别 | T29 首字等待和生成速度；T42 设置定位、键盘焦点与额度展示；T46 按比例自动压缩；T47 不同模型请求的上下文隔离；T48 文件链接默认操作；T49 输出截断后的重试设置 |
| 扩展和自动化 | 复用已有连接器、回放与授权机制 | T30 敏感配置保护；T44 普通业务接口工具、扩展统一管理和电脑操作状态检查 |
| 版本回归 | T31 归类正式版后 49 次主线变更 | 对照各模块实际入口验证；不引入上游专属品牌、许可或 CI 策略 |
