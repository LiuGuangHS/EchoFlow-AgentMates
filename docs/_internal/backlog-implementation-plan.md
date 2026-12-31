---
title: 未实现功能分析与任务清单
nav_title: 实施规划
description: 基于 origin/main 独立复核的未实现功能优先级、证据、任务拆分与验证矩阵。
order: 13
---

# 未实现功能分析与任务清单

本文保留 2026-12-25 的实施计划、原编号和当时的判断。接手先看[当前产品差距与验收](unimplemented-features-backlog.md)。原 D1～D4 已有产品规则，T1、T24 已入主线，早期各批证据见[开发与验收记录](backlog-delivery.md)。

2026-12-31 回查 `24bf13e6d`。#1～#50 沿用下方映射，D1～D4 对应[已确定的 #47～#50](unimplemented-features-backlog.md#已确定的四条产品规则)。T1～T49 的入口按[原清单的本地实现](backlog-delivery.md#原清单的本地实现)、[T28 升级准备](backlog-delivery.md#t28准备-windows-升级测试)和[T31 回归范围](#t31-正式版之后的主线核对)追溯。

- T1 的过期引用重选沿用只读权限。T9、T10 的分批预览与撤销沿用原设备授权。T17 的侧聊首问、分叉导航和 T18 的回滚重发分别核对创建截点、来源标签和预览凭据。T19、T36 的嵌套恢复已按执行尝试核对归属。
- T47 的请求身份隔离与 #2298 的兼容提示开关分别验收。后者只影响自动注入的身份前缀，T26 / D4 仍由用户选择服务商。T14、T22、T40 的真机验收和 T28 的制品要求见[专项分工](backlog-delivery.md#待专项验收)。

核对基线：`origin/main` `4768f6b9fcc984f218c8094d4ea8bc700f9d5414`（2026-12-25 同步）。本文记录差距分析、实施计划和已开始的本地验证；不复制上游源码、测试、文案或配置。

## 一、复核方法与结论可信度

- 逐条打开清单条目对应的源码、调用方与测试，确认"未实现"是否仍成立。
- 清单中有条目已经实现或部分实现，下文标注为「清单偏旧」，避免重复投入。
- 优先级判断依据：安全/数据正确性 > 已有用户可见缺陷 > 可独立交付且验证成本可控 > 需要产品决策或跨端大改。

## 上游 v0.7.8–v0.9.6 增量审查

截至本次核对，`NanmiCoder/cc-haha` 最新**正式版**为 `v0.9.6`（`34e79af4036fe6c433a342b66017fdcacaafdd37`，2026-12-14）；最新**主线**为 `849dd3885844a1dfce00202fad15dc408d8dbb63`（2026-12-23）。用 GitHub 最新发布跳转、标签及 `ls-remote` 分开确认。原始 50 项是 EchoFlow AgentMates 的工作拆分，不是上游功能总数。下表及原表按本仓 `4768f6b9` 判断；未发布的主线改动另列。

| 上游增量 | EchoFlow AgentMates 现状 | 处理 |
| --- | --- | --- |
| Fable 5.2 的配置、两套计费表和环境提示 | 默认 runtime、上下文窗口和显示名已有；`ALL_MODEL_CONFIGS`、`MODEL_COSTS`、活动统计费率和最新模型提示仍缺 5.2 | 纳入 T2，本轮直接实现 |
| 请求级 TTFT、流式 token 速率与失败重试统计 | `QueryEngine`、WebSocket、桌面 Context 面板和移动端已有累计指标；没有上游同等的进行中样本、失败流回退清理和专门的重试回归 | 新增 T29，先补失败/取消/重试边界，不重复实现已有指标 |
| 浏览器实况和回放 | `browserSessions.ts` 与 `BrowserActivityCard.tsx` 已有关键帧、操作、光标和播放，旧帧禁止操作 | T13 补独立小窗、首帧超时、断流重订阅和手机取消；重启不保留截图 |
| Git / PR / CI 工作台 | `gitPrStatusService.ts` 已查询汇总、合并并发查询并复核分支；桌面与手机有入口 | T20/T22 补检查明细、侧栏和取消释放 |
| 插件中心、市场和自定义连接器 | 插件、连接器、OAuth/API key 基础入口已有；远程 OAuth 失败回收、连接身份隔离、敏感配置同步和资源释放需合并验收 | 新增 T30，先做协议/错误矩阵审查 |
| Antigravity 提示词优化、下一条建议、附件/提问/权限切换 | 提示词建议和部分权限/提问路径已有；移动端完整提示词优化和执行中附件/引导未形成同一恢复契约 | T16/T22 补跨端取消、迟到响应和重启恢复 |
| 手机 Workflow、Browser、Git/PR/CI、切后台恢复 | 移动端已有各入口和增量同步基础；主机地址迁移、切后台恢复和多主机迟到响应仍未闭环 | T14/T22 保留为跨端任务 |
| 团队暂停/恢复、锁丢失、成员身份与历史重建 | 已有锁续期测试、团队恢复和 Workflow API；仍需真实生产路径核对“停写—重获锁—核对已接受操作”的顺序 | T19 保留，不能只以单测标完成 |
| 正式版之后的会话收尾、子进程回收、删除成员同步和路径大小写 | 这些属于可靠性修复，不是新界面 | T31 分类见下节；`print.transcriptWrites.test.ts` 已覆盖最后一轮写入 |

新增 T29–T49，含开发、修复和回归检查，不与原表直接相加。已实现表示有代码和相应回归入口，不代表全部在真机上验收。

### 按正式版本补查

对照 v0.9.6 发布树中 v0.7.8–v0.9.6 的十版说明及 EchoFlow AgentMates 的入口。按[整版升级计划](v0.9.0-plan.md)回看旧版，本文编号只对应本清单，不直接套用整版计划的模块号。发布说明只提供线索，未列出的行为不据此判定已经追平。

| 正式版及提交 | 本仓已有入口 | 还要做什么 |
| --- | --- | --- |
| 0.7.8 `98c9c08c` | 连接管理、微信发件记录、模型目录和 Memory 重读已有 | T2、T14、T23、T37、T40。CLI 未覆盖时的 `fable` 仍按原设置指向 Fable 5，桌面官方默认是 5.2；不擅自替用户切模型。 |
| 0.7.9 `abdcff54` | `sessionMarkdown` 支持复制和导出，历史不完整时拒绝导出；输出截断后已有条件重试 | T19、T38、T39、T42、T43、T49；服务商的固定输出上限不等于自动升级选项。 |
| 0.8.0 `686f02f7` | `useComposerDraftActions` 接入提示词历史，手机有 `screenAwake`；`execPromptHook` 已由执行器管理超时 | T16、T22、T33、T40；保持 EchoFlow AgentMates 的六个主题，不替换成其他品牌的界面。 |
| 0.9.0 `a091cc8e` | 内置浏览器、移动端工作流、Android 下载和模型用量面板 | T13、T22、T29、T40、T42；多协议代理用请求样本检查流式终止、工具参数和上下文上限，不按协议名字计数。 |
| 0.9.1 `329ac585` | `TabBar` 支持中键关闭和拖动，工作流和团队已有入口 | T36、T38、T44、T45；新建隔离目录不等于复用已有工作树。 |
| 0.9.2 `b374c9ef` | `AntigravityControls` 能检查、更新、登录和退出 | T16 补 Windows 取消探测时子进程回收、切换账户后丢弃旧目录；不能把所有登录都算成 T8。 |
| 0.9.3 `35ab7b5d` | 主题包、`WorkbenchSettings` 开机自启和隐藏窗口、`TabBar` 滚动已有 | T1、T14、T16–T18、T27；唤醒后立即检测不同于定时检查。不引入上游品牌和皮肤。 |
| 0.9.4 `b99ac357` | 侧栏左右切换、步骤详略、完成音、会话置顶和工作区媒体预览已有 | T3、T5、T7、T13、T14、T25、T34、T46–T48。 |
| 0.9.5 `2dab9848` | Git 检查汇总、连接器、设置搜索和首字统计已有 | T1、T13、T20、T22、T29、T30、T42、T44；重点是持续可用与跨端一致，而非照搬界面。 |
| 0.9.6 `34e79af4` | `memoryFiles` 及路由用例已覆盖目录链接、越界拒绝和缺失返回 404；用量已有分叉记录去重 | T19、T38、T39、T43；补团队等待时接收通知、超长结果预览、冷启动偏好恢复和索引失效的回归。 |

## 当前实施设计：Fable 5.2 计量闭环

- **目标**：让官方 runtime 已经实际使用的 `claude-fable-5-2` 在模型注册、标准/快速模式计费、活动统计和环境提示中保持同一身份；未知第三方模型仍然不被静默按 Claude 费率计算。
- **接口**：在 `ALL_MODEL_CONFIGS` 注册五种 provider ID；在 `MODEL_COSTS`、`usageAccounting` 和 `getModelCosts` 注册同一标准费率及快速模式费率；环境提示显示 Fable 5.2，并使用官方当前公开的 `June 2026` 可靠知识截止日期。
- **失败恢复**：缺少模型价格时保留现有 fallback 与 `hasUnknownModelCost` 标记；活动索引器继续返回 `null` 成本；快速模式未匹配时回退标准费率；不改写已有会话记录和旧模型别名。
- **兼容策略**：保留 CLI 的 `fable` 别名、旧型号和请求原名。按[官方型号表](https://platform.claude.com/docs/en/models/overview)及[官方定价](https://platform.claude.com/docs/en/about-claude/pricing)估算，不替代服务商账单。当前 transcript 只有合计缓存写入量时按 5 分钟估算，1 小时缓存精度另列任务。仅更新可重建的统计缓存版本和索引解析版本，沿用现有重算、未来版本保护及请求去重，不写回会话，不新增请求或后台任务。
- **验收点**：五种 provider ID 可解析；标准和快速模式两套计费结果与活动统计一致；会话统计不再把 Fable 5.2 标成未知价格；提示词显示 Fable 5.2 和正确 cutoff；未知模型和旧别名回归测试继续通过。

## T32 长消息分段设计

- 目标：微信等按字符分段的消息与企业微信按字节分段的消息都不切断表情或生僻字。
- 接口：保留 `adapters/common/format.ts` 两个分段函数及原有分隔优先级；不改平台协议、日志或投递记录。
- 失败恢复：预算不足一个字符时只让该完整字符单独成段，避免无限循环。分段不读写外部状态，取消、超时和重连仍由原发送流程处理；相同输入重试产生相同结果，不重发既有消息。
- 兼容和验收：维持普通中文、英文、换行及旧消息行为；在微信真实文本生成入口和公共函数验证长度边界、连续表情、往返编码、重试和极小预算。

## 两项恢复设计

- **Telegram（T33）**：在 `handleServerMessage` 和现有 `stream-delivery` 内按聊天及本轮状态区分编辑任务。正常结束保留最终回复，错误、停止、切换、销毁时清掉旧定时器、占位和累计文本。旧请求即使晚于新一轮返回也不能再改当前状态。不新增持久化，重启不重发未确认消息。用假平台延迟返回、拒绝和交错两轮验证。
- **公网隧道（T34）**：只在现有管理器拥有的隧道上线后，串行调用本机受保护的 `/verify`，不公开新接口。限制验证时长；连续失败复用原有关闭、恢复和退避，用户停用优先，关闭失败禁止重复启动。停止、替换和销毁取消检查并丢弃迟到结果；重启沿用原启用设置重新验证。用模拟隧道验证短暂断网、持续不可达、重启、取消与旧响应，不改变设备配对或远程权限。

## T35 空会话历史设计

- 目标与接口：`GET /api/sessions/:id/messages` 遇到零字节会话返回完整空页。在 `readHistoryContexts` 内沿用文件身份和版本校验，空文件没有所有权记录，跳过 SQLite 临时索引。
- 失败恢复与兼容：已取消请求立即结束，过期文件或空文件上的非空偏移仍返回 409。无持久化变更或后台任务；后续追加、替换、重启按实际版本正常建索引，沿用原并发共享与取消机制。
- 验收：并发首读限时完成，重读不扫描，清空后无残留，追加首条可见；保留原有其他读者取消、改写和临时目录回收测试。

## T36 工作流历史隔离设计

- 目标：一份损坏、超限或只写了一半的会话记录，不应让整个工作流列表无法打开。
- 接口与兼容：仅 `GET /api/workflows/runs` 复用摘要现有的 `unknown` 状态，保留脚本、排序、结果计数与限制；同会话的多条记录共享证据，不能凭不完整的历史猜测哪条已成功。详情和执行恢复仍严格校验。
- 失败恢复：只对明确的历史不完整错误降级，不吞掉权限、取消或服务繁忙错误。列表读取限时 30 秒；并发读取共享扫描，单个请求取消只让该读者退出，最后一人离开才中止扫描。文件补全或重启后以磁盘为准，绝不重跑任务。
- 验收：两个会话并列、半行追加后重试、损坏记录、单会话筛选、取消和严格详情接口均从工作流路由验证。

## T43 长会话续页设计

- 目标：桌面聊天和导出读取超出首次完整响应上限的会话时，减少网络往返。不改变普通翻页、移动端、媒体引用、权限和历史文件。
- 接口与兼容：保留首次 `mode=full`；只在续页时给 `GET /api/sessions/:id/messages` 的原游标附加 `batch=1`。服务端复用现有分页上限（1000 条、2 MiB、2000 行，单条大记录沿用原规则），不接收任意预算。旧服务端忽略新参数，新服务端默认仍返回小页。
- 失败恢复：沿用现有 HTTP 超时、用户取消与连接生命周期；换主机、换授权、文件改写、重复游标或中途失败时不交付半份历史。重新打开或重启从最新页读起；并发读取不共享临时结果，不写盘或后台重试。
- 旧数据：分页、完整读取和索引定位复用 `LEGACY_TASK_NOTIFICATION_ENTRY_TYPES`，保留原有通知归属和去重规则；不改变写入格式，不重写历史。
- 验收：用真实路由比较同一游标普通/批量响应及连续顺序、预算和版本校验；桌面模拟迟到响应、取消、失败后重试及不支持批量的旧服务端。列表摘要复用独立处理。

## 二、原清单复核结果（远端基线，独立树实施结果另列）

| 清单条目 | 复核结论 | 证据 |
| --- | --- | --- |
| 会话引用读写权限分离 | **成立，且是安全缺陷** | `src/server/services/sessionCollaborationService.ts:638` 的 `accessibleSessionIds()` 把 `referencedSessionIds` 并入可达集合；`authorizeTarget()`（:671）读写共用；`send()`（:840）只过 `authorizeTarget` |
| Fable 5.2 服务端支持 | **成立** | `desktop/src/constants/modelCatalog.ts:7` 与 `src/server/services/claudeOfficialRuntime.ts:4` 已把 5.2 作为默认 fable；但 `src/utils/modelCost.ts:187` 的 `MODEL_COSTS`、`src/utils/usageAccounting.ts:127` 的 `MODEL_TIERS`、`src/constants/prompts.ts:123` 别名与 `:738` 知识截止日期均无 5.2 |
| 模型选择器完整键盘导航 | **成立** | `desktop/src/components/controls/ModelSelector.tsx:934` 未向 `SearchField` 传 `onNavigate`/`controlsId`/`activeDescendantId`；组件文件内无任何 `ArrowUp`/`ArrowDown`/`keydown` 处理 |
| 未知模型计量降级 | **清单偏旧（已实现）** | `src/utils/usageAccounting.ts:436` `estimateCostUSD` 对未知模型返回 `null`；`src/server/services/sessionService.ts:3718` 用 `hasUnknownModelCost` 标记并随统计输出 |
| `mcp.json` 导入预览 | **清单偏旧（已实现）** | `src/server/api/mcpImport.ts:43` 支持 `preview`/`apply` 并区分 `add`/`conflict`/`invalid`；`desktop/src/pages/mcp/McpImportDialog.tsx` 有逐项勾选、取消与部分成功回读 |
| Memory 外部修改刷新 | **清单偏旧（已实现）** | `MemorySettings.tsx:145` 的 `handleFileOpen` 无条件调 `openFile`，`memoryStore.ts:159` 的 `openFile` 无同路径短路 → 重选同一文件会重读；`handleRefresh`（:124）同样重读 |
| 微信 `/send`、`/transcode`、语音、通道状态面板 | **成立** | `adapters/wechat/` 无任何 `/send`、`/transcode`、`/voice`、`ffmpeg` 命中；`getChannelStatus`/`reconnectChannel` 全仓无命中 |
| 无显示器 Linux 服务入口 / 配对命令 / 部署产物 | **成立** | `src/server/` 无 standalone 入口；`src/main.tsx:4066` 的 `server` 命令在 `feature('DIRECT_CONNECT')` 内且启动的是另一套会话服务；无 `deploy/` 目录 |
| Android 应用内更新 | **部分实现** | `AndroidUpdateScreen.tsx` 进入页面时检查，`androidUpdateDownload.ts` 已处理校验、续传和安装；还缺启动时自动检查及与手动检查去重 |
| 自定义主题工坊 | **部分实现** | `GeneralSettings.tsx` 已嵌入 `ThemeSettings`，支持预览、对话、导入导出；T27 只补编辑恢复和独立窗口 |
| IM 项目范围提示 | **部分实现** | `project-selection-router.ts` 能区分无项目、全部或部分过滤、编号和同名歧义，缺细分错误路径；`session-selection.ts` 已在翻页时附加范围提示 |
| 无头服务器模型登录（手动粘贴回调） | **部分实现** | `src/server/services/remoteHostLogin.ts` 已支持开始、完成和取消登录；还缺无头部署下由用户手动粘贴回调的入口。 |
| 外部 Chrome CDP 连接 | **成立** | `src/server/services/systemBrowser.ts:113` 的 `createSystemBrowserDriver` 只接受 `executable`/`headless`，走 `--remote-debugging-pipe`（:122），不接受外部 CDP 地址 |
| 独立浏览器实况窗口 / 浏览器操作轨迹与回放 | **部分实现** | `BrowserActivityCard.tsx` 支持逐帧回放；`sessionWorkspaceBrowser.ts` 提供接管、交还、输入，不提供手机 `canCancel` 所需的操作 |
| 完整技能同步 / 受限 MCP 配置同步 / 远程 MCP 预检 | **成立** | `remoteHostSync.ts:94` 把含脚本的技能包降级为"手动设置"；`:28` 明确 headers/代理凭据不传、`:53` 拒绝自由命令行；`preflight` 在 `src/server/api/mcp.ts` 与 `router.ts` 零命中 |
| 手机自动找回主机新地址 | **部分实现** | `NotificationBridge.tsx` 与 `hostAddress.ts` 已接收、校验并拒绝过期通知；`serverRuntime.ts` 尚未把验证后的地址变化发给设备 |
| 远程主机入口整合 | **部分实现** | `PublicAccessSettings.tsx` 已生成配对链接和二维码，缺远程主机页直接入口 |
| 模型能力与不可用原因展示 | **成立** | `unavailableReason`/`disabledReason`/`capability` 在 `ModelSelector.tsx` 与 `types/settings.ts` 零命中；模型行只渲染 `name`/`description`/`badge` |
| OpenRouter 等服务商预设 | 已接入 | 与 DeepSeek 共用预设目录，用户按需选择 |
| 系统浏览器驱动 / 逐标签接管 | **部分实现** | `browserUseService.ts` 已支持逐标签接管，`systemBrowser.ts` 未接用户指定实例 |
| 文件写前写后快照 | **部分实现** | `runtimeFileHistory.ts` 和 `runtimeFileHistory.review.test.ts` 已覆盖非 Git、忽略文件及重读；外部原生会话明确拒绝回退，不能从可查看推断可恢复 |
| 团队锁与异常恢复 | **部分实现** | `teamHelpers.ts` 和 `permissionSync.ts` 使用 `withLease`；`teamLockLifecycle.test.ts` 已覆盖续期失败、提交前失锁与重新取得锁后的回执检查，仍需联测进程重启和跨端终态 |
| Antigravity 附件 / 延迟技能 / 执行中提问 | **部分实现** | `dshDriver.ts` 按握手能力接收图片，支持表单和执行中引导；继续检查非图片、逐题附件、技能及中断恢复 |
| 远程授权持久化、局域网直连、切换远程主机后的本地后台策略 | **需产品决策** | `src/server/publicAccess.ts` 强制 HTTPS、grants 仅内存 |

## 二之二、清单 50 条全量映射

保留原 50 项的编号以便交接，后续增加的任务在第四节单列，不把已有基础、验收工作和需决策项计为同一种缺失。`dc96aba7`（引用只读）和 `327c47ef`（项目路径提示）在另一份本地代码中，均不属于远端 `4768f6b9`；T1、T24 由原负责人保留，整合后复验，不在此树重写。

| # | 分类 | 条目 | 状态 | 任务号 |
| --- | --- | --- | --- | --- |
| 1 | 独立服务器与远程主机 | 无显示器 Linux 服务入口 | 待实施 | T5 |
| 2 | | 服务器配对命令 | 待实施 | T5 |
| 3 | | 服务器部署方案 | 待实施 | T7 |
| 4 | | HTTPS 反向代理模板 | 待实施 | T7 |
| 5 | | 无头服务器模型登录 | 部分实现 | T8 |
| 6 | | 服务商设置页远程登录入口 | 待实施 | T8 |
| 7 | | 完整技能同步 | 待实施 | T9 |
| 8 | | 受限 MCP 配置同步 | 待实施 | T10 |
| 9 | | 远程 MCP 连接预检 | 待实施 | T10 |
| 10 | | 远程 IM 管理 | 部分实现 | T11 |
| 11 | | 外部 Chrome CDP 连接 | 待实施 | T12 |
| 12 | | 远程浏览器设置 | 待实施 | T12 |
| 13 | | 独立浏览器实况窗口 | 待实施 | T13 |
| 14 | | 手机自动找回主机新地址 | 部分实现 | T14 |
| 15 | | 远程主机入口整合 | 部分实现 | T15 |
| 16 | 会话协作与执行 | 会话引用读写权限分离 | 本地另有修复，远端未含 | **T1** |
| 17 | | 完整协作权限矩阵 | 待实施（随 T1） | **T1** |
| 18 | | Antigravity 附件能力 | 部分实现 | T16 |
| 19 | | Antigravity 延迟技能 | 待实施 | T16 |
| 20 | | Antigravity 执行中提问与引导 | 部分实现 | T16 |
| 21 | | 完整侧聊与 Fork | 部分实现 | T17 |
| 22 | | 文件写前写后快照 | 部分实现 | T18 |
| 23 | | 团队锁与异常恢复 | 部分实现 | T19 |
| 24 | | Native Swarm 与 Workflow 历史 | 部分实现 | T19 |
| 25 | 项目、Git 与浏览器 | Git/PR/CI 工作台收尾 | 部分实现 | T20 |
| 26 | | 系统浏览器驱动 | 部分实现 | T21 |
| 27 | | 浏览器操作轨迹与回放 | 部分实现 | T13 |
| 28 | | 跨端项目与 Git 展示 | 部分实现 | T22 |
| 29 | 微信与其他 IM | 微信 `/send` 文件发送 | 待实施 | T4 |
| 30 | | 微信 `/transcode` 媒体转码 | 待实施 | T4 |
| 31 | | 微信视频分析 | 待实施 | T6 |
| 32 | | 微信语音回复 | 待实施 | T6 |
| 33 | | 微信通道状态面板 | 部分实现 | T23 |
| 34 | | IM 项目范围提示 | 本地另有修复，远端未含 | T24 |
| 35 | 模型与服务商 | 模型选择器完整键盘导航 | 部分实现 | **T3** |
| 36 | | 模型能力与不可用原因展示 | 待实施 | T25 |
| 37 | | Fable 5.2 服务端支持 | 本树已补，未发布 | **T2** |
| 38 | | 未知模型计量降级 | **已实现** | — |
| 39 | | OpenRouter 等服务商预设 | 已接入 | T26 |
| 40 | 桌面、手机与扩展 | Memory 外部修改刷新 | **已实现** | — |
| 41 | | 自定义主题工坊 | 部分实现 | T27 |
| 42 | | 手机端完整工作台 | 部分实现 | T22 |
| 43 | | Android 应用内更新 | 部分实现 | T40 |
| 44 | | `mcp.json` 导入预览 | **已实现** | — |
| 45 | | Windows ARM64 安装与升级 | 部分实现 | T28 |
| 46 | | 六平台正式升级验收 | 部分实现 | T28 |
| 47 | 需要产品决策 | 远程授权是否持久化 | 需决策 | D1 |
| 48 | | 切换远程主机后的本地后台策略 | 需决策 | D2 |
| 49 | | 局域网或 Tailscale 直连 | 需决策 | D3 |
| 50 | | 第三方内置服务商范围 | 非赞助可接入 | D4 |

## 三、优先实施的 3 项及理由

### 第 1 项：会话引用读写权限分离（P0，安全）

- **为什么最优先**：`@` 引用在提示词里被明确声明为"只读"（`src/server/services/sessionReferenceContext.ts:41`：*"Reading a reference does not authorize sending it a message or starting it."*），但代码把引用会话放进了读写共用的可达集合。模型只要拿到一个 `SendSessionMessage` 就能向用户仅引用过的会话发消息并触发其运行，这是越权写操作，且提示词与实现各说一套会持续误导模型。
- **影响面可控**：改动集中在 `sessionCollaborationService.ts` 的授权计算与两个调用点，配套 `sessionCollaborationService.test.ts`（740 行）与 `src/server/api/sessionCollaboration.test.ts` 已有可复用的 fixture 模式。
- **可验证性强**：403/200 边界可完全离线断言，不需要真实模型额度或公网。

### 第 2 项：Fable 5.2 服务端计量与提示词补齐（P1，数据正确性）

- **为什么优先**：桌面官方 runtime 的默认 fable 已是 5.2（`claudeOfficialRuntime.ts:4`），但 `MODEL_COSTS` 无该键。`sessionService.ts:3718` 会把它判为未知模型并置 `hasUnknownModelCost`；`calculateUSDCost` 经 `getModelCosts`（`modelCost.ts:254`）回退到 `getDefaultMainLoopModelSetting()`（主循环默认模型）的费率，并触发 `trackUnknownModelCost` 打点。**用户看到的是按别的模型费率算出的估算金额，同时 UI 显示"未知费用"警告**。
- **本地估算依据**：按上文官方定价页，标准档每百万 token 输入/输出/5 分钟缓存写/缓存读分别为 $8/$40/$10/$0.20，快速档为 $16/$80/$20/$0.40。已有记录不能区分缓存时长时，按 5 分钟估算，不是服务商账单。
- **顺带修正**：
  - 5.2 的可靠知识截止日期为 2026 年 6 月，避免继承 5.0 的 2026 年 1 月。
  - 环境提示词里的"最新模型"文案（`prompts.ts:716` 与 `:123`）仍写 `Fable 5.1`，与官方默认 5.2 不一致，改为 5.2（仅影响提示词文案，不改 CLI `fable` 别名默认值）。

### 第 3 项：模型选择器完整键盘导航（P2，可达性）

- **为什么优先**：纯键盘用户目前无法在选择器内移动选项——搜索框没有任何方向键处理，且无 `role="combobox"`/`aria-activedescendant`。共享组件 `desktop/src/components/ui/SearchField.tsx:31` 已内置 `onNavigate`、`controlsId`、`activeDescendantId`，属于"接线"而非新建。
- **注意**：主工作树当前正在修改 `ModelSelector.tsx`（相对 `origin/main` +42/−6，新增免费额度 Badge），实施前需与该在途改动对齐，避免同一文件冲突。

## 四、任务清单

### T1 会话引用读写权限分离（早期方案，整合时复验已有本地修复）

**已确认的产品语义（选法 A）**：用户 `@` 引用会话 B = 只允许 AI 看 B 的内容，**不允许** AI 向 B 发消息或借发消息把 B 跑起来。

#### 代码勘察结论（基线 `e5a3f212`）

1. **生产环境走的是 `transcriptReferenceIds` 兜底，不是 `referencedSessionIds` 依赖**：`sessionCollaborationHost.ts` 的 `sessions` 对象（:85 起）**没有注入 `referencedSessionIds`**，所以 `accessibleSessionIds()`（`sessionCollaborationService.ts:647-651`）在生产上总是走 `else` 分支调用 `transcriptReferenceIds`（:656-669），读最近 100 条历史用户消息里的 `sessionReferences` 和 `message.collaboration.sourceSessionId`（`sessionService.ts:2282-2287` 从协作信封解析）。**注意**：只有最近 100 条消息窗口内的引用会被算进去，超过 100 条更早的引用会失效（对读权限是安全方向的收敛，不放大权限）。
2. **读、写、列、等共用一套集合**：`accessibleSessionIds()`（:638）被 4 处调用——`list()`（:618）、`authorizeTarget()`（:673）、`wait()`（:889）。`authorizeTarget` 又被 `read()`（:699）和 `send()`（:840）调用。
3. **`ensureMember` 会把可达目标变成"成员"**：`send()` 在 `mutate` 里执行 `this.ensureMember(targetSessionId)`（:845），成员默认 `rootSessionId = sessionId`（:282），不会并入调用者的根组，所以下一次 `accessibleSessionIds` 不会因 `ensureMember` 而把对方算进同根组——可写性只来自 `store.messages` 里新追加的那条消息。**因此只要拦住 `send` 落盘，就不会自我授权**。
4. **自我增强风险已确认**：一旦 `send` 成功一条，双方就进入"已有消息往来"集合（:644-645），后续 `send` 永久合法。所以**必须在第一次写入前拦截**。
5. **系统内部回消息不走 `send` 的 scope**：成员完成回报走 `onSessionState` → `this.append(...)`（:1131），不经 `send()`；`pump`/`dispatch`（:1163-1190）直接调度已入队消息，不重新鉴权。因此把写权限收窄到 `send()` 不会打断系统内部回报或队列重试。
6. **工具侧会丢掉 `FORBIDDEN` 的 message**：`bridge.ts`（`callSessionBridge`）的 `expected` 白名单（约 :29）只有 `['BAD_REQUEST', 'NOT_FOUND', 'CONFLICT', 'WAIT_INTERRUPTED']`，不含 `FORBIDDEN`。服务端返回 403 `{error:'FORBIDDEN', message}` 时，模型只会看到 `Session collaboration send failed (403)`，没有原因说明。**这是必须顺手修的兼容点**，否则模型会盲目重试。
7. **跨主机 ID 碰撞面**：`transcriptReferenceIds` 和 `store.messages` 都以 `sessionId` 字符串判等；`sessionReferenceContext.ts:35` 校验 ID 正则 `^[a-zA-Z0-9_-]{1,200}$`。本项保持会话 ID 语义不变，不引入跨主机寻址重构。

#### 具体改法

**改动 1：`sessionCollaborationService.ts`（核心）**

- 把 `accessibleSessionIds(scope)` 拆成两个方法：
  - `readableSessionIds(scope)`：保留现有逻辑不变 = 同根组成员 ∪ `store.messages` 双向对端 ∪ 引用集合（`deps.sessions.referencedSessionIds` 或 `transcriptReferenceIds`）。
  - `writableSessionIds(scope)`：同根组成员 ∪ `store.messages` 双向对端（**不调用**引用来源，因此零额外 IO）。
  - 抽一个私有 helper `groupAndPeerIds(scope)` 供两者复用，避免同组/往来规则在两处漂移。
- `authorizeTarget(sessionId, scope)` 增加第三个参数或拆成 `authorizeReadTarget` / `authorizeWriteTarget`：
  - 保留 `!scope || sessionId === scope.callerSessionId` 短路（无 scope 的 UI/内部调用行为不变）。
  - `read()`（:699）改用读鉴权。
  - `send()`（:840）改用写鉴权，403 错误 message 区分原因：目标在 `readableSessionIds` 但不在 `writableSessionIds` 时，message 写明 `Referenced sessions are read-only; the user must explicitly add this session to collaboration before messaging it.`；完全不可达时保持现有 `'Session outside the current collaboration scope'`。两者 `code` 均为 `'FORBIDDEN'`、`status` 均为 403。
- `list()`（:618）与 `wait()`（:889）保持使用 `readableSessionIds`（只读操作）。
- **并发与 TOCTOU**：`send()` 当前先 `await authorizeTarget` 再 `await this.mutate(...)`（:840-843）。授权判断不依赖易变外部状态（同组/往来均在 `this.store` 内，引用不参与写权限），因此把写权限判断放进 `mutate()` 内的同一事务检查（在 `ensureMember(targetSessionId)` 之前 throw），可避免并发入队窗口。`deps.sessions.exists` 检查保留在 `mutate` 外（只读 IO）。`mutate` 自带失败回滚（:275 `this.store = previous`），throw 后不会写盘、不会触发 `listeners`。
- **重放/重试语义**：已存在的 `messageId` 若指向不同内容，`append` 抛 409（:289），该行为在写鉴权之后执行——对仅引用会话，重试旧 messageId 也一律 403，符合选法 A。

**改动 2：`src/tools/SessionCollaborationTool/SessionCollaborationTool.ts:24`**

- `SendSessionMessage` 的 `description` 删去 `a session the user explicitly referenced,`，改为明确写出 `a member of your delegated group or a session you already exchanged messages with. Explicit @ references are read-only: use ReadSession on them and never send messages to them.`
- `ReadSession`（:22）与 `ListSessions`（:21）的 `description` 同步澄清：`ListSessions` 里 `sessions the user explicitly referenced with @` 保留（列出可读项是对的），补一句 `Referenced sessions can be read with ReadSession but not messaged with SendSessionMessage.`。

**改动 3：`src/tools/SessionCollaborationTool/bridge.ts`**

- 在 `expected` 数组里加入 `'FORBIDDEN'`，让 403 的 `message` 透传给模型（截断 1000 字符的现有保护保留）。⚠️ 主工作树改过 `bridge.ts`（品牌相关），实施时只改这一行数组，不覆盖其他改动。

**不修改的文件**：`sessionCollaborationAuth.ts`（只管身份认证与 action 白名单，不含目标鉴权）、`sessionReferenceContext.ts`（提示词原文已经与选法 A 一致）、`sessionCollaborationHost.ts`（不需注入 `referencedSessionIds`）。

#### 回归测试计划

**1. `src/server/services/sessionCollaborationService.test.ts`（service 层）**

- **修改现有测试（必须先确认失败）**：现有测试 `tool API scope: explicit references and established message relations allow cross-group access`（:59）不直接断言 `send` 到 `refd`，但需检查全文件是否还有隐含的引用可写假设。新增测试先跑一次确认**在改代码前失败**（证明复现了缺陷）。
- 新增 `read-only @ reference` 用例组，覆盖权限矩阵：

| 调用者目标关系 | list 可见 | read | wait | send | create 子会话后目标入组 |
| --- | --- | --- | --- | --- | --- |
| 仅 `@` 引用（`sessionReferences` 或 `referencedSessionIds` 依赖） | 可见 | 200/成功 | 成功 | **403 FORBIDDEN** | 不涉及（create 只建子会话） |
| 同根组成员（父子/兄弟） | 可见 | 成功 | 成功 | 成功 | 成功 |
| 已有往来对端（对方先发过 `send(..., undefined)` 或本组发过） | 可见 | 成功 | 成功 | 成功 | 成功 |
| 无关会话（`stranger`） | 不可见 | 403 | 403 | 403 | — |

- 副作用断言：对仅引用会话 `send` 被拒后，`store.messages` 数量不变、`started`/`injected` 为空、目标未出现在 `status().members`（未被 `ensureMember` 创建）、`state.json` 未新增消息记录。
- 防止自我授权：仅引用会话 `send` 失败 → 紧接着第二次 `send` 仍 403（不会因为第一次建立了往来关系而放行）。
- 生产兜底路径：不注入 `referencedSessionIds`（默认 fixture 状态），`deps.sessions.read` 返回带 `sessionReferences` 的 user 消息 → `read('refd')` 成功、`send('refd')` 403。
- `collaboration.sourceSessionId` 来源：user 消息带 `collaboration: { sourceSessionId: 'peer', messageId: 'm1' }` 时，`peer` 属于可写集合（`send` 成功）。
- 错误文案区分：仅引用目标 `send` 的 error message 含 `read-only`，无关目标含 `outside the current collaboration scope`。
- 重启恢复：用同一 `statePath` 新建 `SessionCollaborationService` 实例 → 仅引用目标仍 403；同组关系仍可读可写。
- 并发：同一 caller 并发发起 5 个 `send` 到同一仅引用目标，全部 403，`store.messages` 无新增；并发向同组成员 `send` 全部成功。
- 向后兼容：`scope === undefined` 的内部/兼容调用行为不变；`callerSessionId === targetSessionId` 仍返回 400。

**2. `src/server/api/sessionCollaboration.test.ts`（HTTP handler 层）**

- 现有 :36 用 stub 抛 403；补一条用**真实 `SessionCollaborationService`** 走 `handleSessionCollaborationApi` 的测试：`action='send'` 到仅引用会话返回 HTTP 403、`body.error === 'FORBIDDEN'`、`body.message` 非空；`action='read'` 到同一会话返回 200。

**3. `src/tools/SessionCollaborationTool/bridge.test.ts`**

- 新增回环 server 返回 `{ error: 'FORBIDDEN', message: 'Referenced sessions are read-only...' }`（status 403）→ `callSessionBridge` reject 且错误文本包含 `Referenced sessions are read-only`。
- 非 JSON 的 403（如代理页）仍只抛 `Session collaboration ... failed (403)`，不泄露 body 原文（现有 :40-46 测试保持通过）。

**4. `src/tools/SessionCollaborationTool/SessionCollaborationTool.test.ts`**

- 断言 `SendSessionMessage` 的 description 不再把 `explicitly referenced` 列为可发送目标，且包含只读提示（与 `sessionReferenceContext.ts` 提示词语义一致）。

#### T1 执行顺序与验证命令

1. 先写失败测试（步骤 1-4 的新用例），运行确认按预期失败（证明抓到真 bug）。
2. 改 `sessionCollaborationService.ts` → `bridge.ts` → `SessionCollaborationTool.ts`。
3. 跑定向测试：
   ```bash
   bun test src/server/services/sessionCollaborationService.test.ts \
     src/server/services/sessionCollaborationService.delegation.test.ts \
     src/server/services/sessionCollaborationHost.test.ts \
     src/server/api/sessionCollaboration.test.ts \
     src/server/sessionCollaborationAuth.test.ts \
     src/server/services/sessionReferenceContext.test.ts \
     src/tools/SessionCollaborationTool/
   ```
4. 跑 `bun run check:impact --files src/server/services/sessionCollaborationService.ts,src/tools/SessionCollaborationTool/SessionCollaborationTool.ts,src/tools/SessionCollaborationTool/bridge.ts`（⚠️ `src/tools/` 命中 `cliCorePrefixes`，PR 门禁会要求 `allow-cli-core-change` label，交付说明中写明）。
5. 预期路由：`check:server`、`check:agent-flow`/`check:agent-e2e`（按 impact 输出执行）。

---

### T2 Fable 5.2 计量与提示词补齐

本树已实现，见前文设计。依据模型提供商的公开资料和 EchoFlow AgentMates 的既有模型目录，不接管账单；快速模式以该请求记录的 `speed` 判定，不读当前全局开关。未改变 CLI 默认别名和请求模型名。已存在 1M 上下文与 128K 输出上限。

- 入口：`src/utils/model/configs.ts`、`src/utils/modelCost.ts`、`src/utils/usageAccounting.ts`、`src/constants/prompts.ts`。
- 历史：统计缓存 v9 → v10，活动索引解析版本 15 → 16。用旧会话重算并重开，保留扩展字段和原始记录，拒绝覆盖未来缓存。
- 回归：`fable.test.ts`、`modelCost.test.ts`、`modelCostParity.test.ts`、`usageAccounting.test.ts`、`statsCache.test.ts`、`sessions.test.ts`；最后一项用回环 HTTP 读取标准及快速模式会话详情。

### T3 模型选择器完整键盘导航（早期方案，与 T25 一并实施）

#### 代码勘察结论（基线 `e5a3f212`）

1. **`SearchField` 已支持大半 ARIA 属性，但 `onKeyDown` 有顺序细节**：`SearchField.tsx:81` 先拦截 `ArrowDown`/`ArrowUp`（`preventDefault` + 调 `onNavigate`），**随后仍调用传入的 `onKeyDown`**（:86）。所以 `Home`/`End`/`Enter`/`Esc` 通过 `SearchField` 透传的 `onKeyDown` 处理即可，不碰共享组件；`ArrowUp`/`ArrowDown` 用 `onNavigate`。注意 IME 组合键期间 `SearchField` 的 `ArrowDown` 拦截**没有检查 `event.nativeEvent.isComposing`**——若输入法候选框用方向键，会被误触发，这是共享组件的一个边界缺口，需在 `onNavigate` 内无法拦截（已 preventDefault）或在 `SearchField.tsx` 加 `!event.nativeEvent.isComposing` 判断（一处小改，带测试）。
2. **弹窗内选项当前全是 `<button>`，共 81 处测试用 `getByRole('button')` 查模型项**（`ModelSelector.test.tsx` 约 27 处 scoped 到 dropdown）。DESIGN.md（:126）规定 `listbox` 内放 `option` 不放 `button`。**折中且合规的做法**：保留 `<button>` 元素（保留原生焦点/点击行为，不破坏触屏），显式加 `role="option"`、`aria-selected={isSelected}`、`tabIndex={-1}`、`id={optionDomId}`——显式 `role` 会覆盖隐式 button role，因此 `ModelSelector.test.tsx` 中针对模型选项的 `getByRole('button')` 要改为 `getByRole('option')`（触发器、Effort 按钮、Configure provider 按钮保持 `button` 不动）。这样不引入额外焦点停靠点（aria-activedescendant 模式下输入框保持焦点，符合 ARIA 1.2 combobox 契约）。
3. **两种渲染分支都要覆盖**：`isRuntimeScoped`（:973-1070，按 `filteredProviderChoices` 分组，模型行在 `choice.models` 里，`onClick` 调 `handleRuntimeSelect` 并计算 `nextEffort`）与非 runtime（:1074-1104，扁平 `filteredAvailableModels`，`onClick` 调 `onChange`/`setModel` 并 `setOpen(false)`）。键盘 Enter 选中**必须复用同一个 `selectModelRow` 函数**，不能写两套选择逻辑导致推理档位或 fast mode 丢失。
4. **Escape 焦点归还现状缺失**：`useDismissable`（:505-511）的 `onDismiss: closeSelector` 只 `setOpen(false)`，焦点还留在即将卸载的 `<SearchField>` 里 → 关闭后焦点掉到 `document.body`。触发器主按钮当前没有独立 ref（外层容器 `ref` 是 `<div>`，`dropdownRef` 是面板）。需给触发器 `<button>`（:1175）加 `triggerButtonRef`，`closeSelector` 在关闭时把焦点还给 `triggerButtonRef.current`（除非关闭是因为切换到 Effort 弹层——`setEffortOpen(!effortOpen)` 那条路径要排除，否则抢 Effort 按钮的焦点）。
5. **底部 `MobileBottomSheet` 也渲染同一个 `searchField` 和 `dropdownContent`**（:1110-1122）：改动会同时作用于桌面弹层与手机底部面板，不重复写逻辑。窄屏 `overflow-y-auto` 容器内的选项用 `scrollIntoView?.({ block: 'nearest' })`（可选调用，jsdom 无此方法，参考 `Dropdown.tsx:145`）。
6. **可复用参考实现**：`desktop/src/components/ui/Dropdown.tsx:140-202` 已有 `activeIndex`、`step(delta)` 跳过禁用项、`Home`/`End`、`scrollIntoView?.` 的成熟写法，按其思路实现（不复用组件本身，因 ModelSelector 是分组模型列表而非扁平 `DropdownItem[]`）。
7. **无"禁用模型"数据字段**：当前 `ModelInfo` 行没有 `disabled` 属性（`ModelSelector.tsx:101` 的 `disabled` 是整个选择器的 prop），所以 T3 阶段跳过逻辑主要针对"空列表"与"分组标题"（分组标题本就不是可选项，不进扁平索引）。"不可用原因/禁用项"归 T25。
8. **主工作树冲突提醒**：`ModelSelector.tsx` 在主工作树有 +42/−6 的在途改动（加免费额度 `Badge`），只改了 `buildProviderModels`、`modelMatchesSearch`（搜索词多查 `badge`）和两处 JSX 行渲染，**不触碰键盘状态或 `searchField`**。实施时以包含 Badge 改动的版本为基线即可，两者逻辑正交。

#### 具体改法

**改动 1：`desktop/src/components/ui/SearchField.tsx`（仅 1 行防误伤）**

- `handleKeyDown`（:81）条件改为 `if (onNavigate && !event.nativeEvent.isComposing && (event.key === 'ArrowDown' || event.key === 'ArrowUp'))`。
- 同步更新 `desktop/src/components/ui/` 下 `SearchField` 的测试文件（先 `rg --files desktop/src | rg -i 'SearchField'` 定位），补 `isComposing: true` 时不触发 `onNavigate` 的用例。

**改动 2：`desktop/src/components/controls/ModelSelector.tsx`**

- 新增 `useId()` 派生的 `listboxId` 与选项 DOM id 生成函数 `optionId(index: number) => `${listboxId}-${index}``。
- 新增 `triggerButtonRef = useRef<HTMLButtonElement>(null)` 挂到主触发 `<button>`（:1175）。
- 新增扁平可选项索引（`useMemo`）：
  - runtime 分支：`flatMap((choice) => choice.models.map(model => ({ key: `${choice.providerId ?? 'official'}:${model.id}`, model, choice, onSelect: () => selectModelRow(choice, model) })))`（过滤后列表 `filteredProviderChoices` 顺序即扁平顺序，与视觉顺序一致）。
  - 非 runtime 分支：`filteredAvailableModels.map(model => ({ key: model.id, model, onSelect: ... }))`。
- 状态：`const [activeIndex, setActiveIndex] = useState(-1)`。
  - `useEffect(() => setActiveIndex(-1), [searchQuery, open])`：搜索词变化或重新打开时重置高亮；`open` 变 false 时也重置，下次打开无残留。
  - 滚动副作用（照 `Dropdown.tsx:141`）：`useEffect(() => { if (!open || activeIndex < 0) return; listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[activeIndex]?.scrollIntoView?.({ block: 'nearest' }) }, [open, activeIndex])`（`listRef` 挂到包两组列表的外层滚动容器 :969）。
  - 越界保护：`activeIndex >= flatOptions.length` 时按 `-1` 处理（过滤后列表变短不会指向越界项）。
- 选择动作抽取：把 runtime 选项 `onClick` 里的 effort 归一化逻辑（:995-1035）抽成 `selectRuntimeModel(choice, model)`，把非 runtime 的选择抽成 `selectAvailableModel(model)`；点击 `onClick` 与键盘 Enter 都调用它们，保证行为完全一致。
- 键盘处理函数 `handleSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>)`：
  - `if (event.nativeEvent.isComposing) return`（IME 组字期间 `Enter` 是确认候选词，绝不能选中模型）。
  - `ArrowDown`/`ArrowUp` 由 `SearchField` 的 `onNavigate` 走 `moveActive('down' | 'up')`：`flatOptions.length === 0` 时不动作；`activeIndex < 0` 时 `'down'` → 0、`'up'` → `length - 1`（首项向下进、向上跳到末项，符合 `Dropdown.tsx` 的循环惯例）；之后 `(current + delta + length) % length` 循环。
  - `Home`：`preventDefault`（阻止光标跳输入框开头）→ `setActiveIndex(0)`。
  - `End`：`preventDefault` → `setActiveIndex(flatOptions.length - 1)`。
  - `Enter`：`preventDefault`（阻止触发表单提交）→ `flatOptions[activeIndex]?.onSelect()`（无高亮时不动作，仅搜索不过滤选中）。
  - `Escape`：不在这里处理（交给 `useDismissable` 统一关两层），但 `useDismissable` 的 `onDismiss` 改为 `handleDismiss`：先 `setOpen(false)`，再用 `queueMicrotask` 或 `requestAnimationFrame` 检查 `document.activeElement` 已不在可见弹层内时执行 `triggerButtonRef.current?.focus()`（避免与 Effort 弹层切换冲突）。更稳妥的简单做法：`closeSelector` 中若关闭原因是 Esc/外部点击/选中项（用 `lastCloseReasonRef` 区分，默认 `'dismiss'`），则在 `setOpen(false)` 后聚焦 `triggerButtonRef.current`；Effort 切换分支不调用 `closeSelector`（它直接 `setOpen(false)`），天然不触发焦点归还。
- `SearchField` 调用（:934）增加：
  ```tsx
  onNavigate={moveActive}
  onKeyDown={handleSearchKeyDown}
  controlsId={listboxId}
  activeDescendantId={validActiveIndex >= 0 ? optionId(validActiveIndex) : undefined}
  ```
- 列表容器：runtime 与非 runtime 两个分支的外层容器加 `role="listbox"`、`id={listboxId}`、`aria-label={t('model.configuration')}`（复用已有词条，无需新增 i18n key；若要专门"可选模型列表"词条再补五语言）。每个模型 `<button>` 加 `role="option"`、`id={optionId(index)}`、`aria-selected={isSelected}`、`tabIndex={-1}`（保留原 `onClick` 与 `aria-current`，`isSelected` 高亮样式不变）。注意 `aria-activedescendant` 指向的选项需要有清晰的视觉高亮：在 `className` 中当 `index === validActiveIndex` 时叠加 `bg-[var(--color-surface-hover)]`（或现有 token），**不改鼠标悬停逻辑**（`onMouseEnter` 不改 `activeIndex`，与之前规划"不改变鼠标悬停行为"一致，避免鼠标停在旧位置导致键盘索引乱跳）。

#### 回归测试计划

**1. `desktop/src/components/controls/ModelSelector.test.tsx`（先改既有查询角色，再加新用例）**

- 用脚本或手动核对：把查询**下拉面板内模型行**的 `getByRole('button'...)` / `findByRole('button'...)`（含 `dropdown.getByRole`、`menu.getByRole` 指向模型选项的）替换为 `'option'`，保留触发器、Effort、Configure 按钮为 `'button'`。这一步在改代码后跑全量现有测试验证无漏改。
- 新增 `keyboard navigation` describe：
  - `打开 → 搜索框自动聚焦（非 mobileBrowser）→ ↓ 高亮首项（aria-activedescendant 指向其 id，aria-selected 不变只标当前选中）→ ↓↓ 移动 → Enter 选中并关闭弹窗、焦点回到触发按钮`。
  - `↑` 在无高亮时跳到末项；首项按 `↑` 循环到末项（或按选定契约边界停留——选定循环并在注释/测试中固定）；长列表触发 `scrollIntoView`（在测试里 mock `Element.prototype.scrollIntoView` 断言被调用，因 jsdom 没有实现）。
  - `Home` 跳到首项、`End` 跳到末项，且输入框光标不被移走。
  - 输入新搜索词（`fireEvent.change`）后 `activeDescendantId` 清空；空结果时按 `↓`/`Enter` 不报错、不关闭弹窗、不触发 `onChange`。
  - IME 组合键：`fireEvent.keyDown(input, { key: 'Enter', isComposing: true })` 与 `keyDown(..., { key: 'ArrowDown', isComposing: true })` 不选中、不移动高亮。
  - `Esc` 关闭弹窗且 `document.activeElement` 回到触发按钮；在 Modal 内打开时一次 Esc 不连 Modal 一起关（`stopEscapePropagation` 契约）。
  - runtime scoped 分支（`filteredProviderChoices` 跨两个 provider 分组）：`↓↓` 跨过分组标题落到第二个分组的模型，Enter 调用 `onRuntimeSelectionChange` 且携带正确的 `providerId`/`modelId`/推理档位。
  - 鼠标 `onClick` 选项行为与键盘 Enter 完全一致（断言同一回调载荷）。
  - 窄屏/移动分支（`isMobileBrowser` 或 bottom sheet 渲染分支，参考现有测试如何触发）键盘操作同样有效。

**2. `SearchField` 测试**

- `isComposing: true` 的 `ArrowDown` 不调用 `onNavigate`；普通 `ArrowDown` 仍调用且 `preventDefault`。

#### T3 执行顺序与验证命令

1. 先读 `DESIGN.md` 与 `SearchField.tsx`、`Dropdown.tsx`。
2. 改 `SearchField.tsx` + 测试，跑通 `SearchField` 测试。
3. 改 `ModelSelector.tsx`，同步更新 `ModelSelector.test.tsx` 的 option 角色查询与新增键盘测试。
4. 运行：
   ```bash
   cd desktop && bunx vitest run src/components/controls/ModelSelector.test.tsx src/components/ui/SearchField.test.tsx
   cd desktop && bun run check:desktop
   ```
5. 真实渲染证据（布局/浮层改动按 AGENTS.md 与 DESIGN.md 要求补视觉证据）：`cd desktop && bun run dev` 后开 `/gallery.html` 或用浏览器工具（Playwright MCP 可用）在 1280px 与窄视口（375px）截图验证键盘高亮态可见、六主题对比度不破。若未跑浏览器验证，交付说明里必须如实标"未做真实浏览器渲染验证"。

### T4 微信 `/send` 文件发送 + `/transcode` 媒体转码

**现状**：`adapters/wechat/` 无 `/send`、`/transcode`；命令路由在 `adapters/common/chat-runtime.ts:315` 的 `tryHandleCommand`（集中处理 `/help`、`/status`、`/projects`、`/new`、`/stop`、`/clear`）；出站上传入口 `adapters/wechat/outbound.ts:44` 的 `loadWechatUpload`；媒体类型 `adapters/wechat/media.ts:9` 只分 `image`/`file`，视频按普通文件下载（:34）。

**文件范围**：`adapters/wechat/outbound.ts`、`adapters/wechat/media.ts`、`adapters/common/chat-runtime.ts`（新增命令分支）、`adapters/wechat/__tests__/`。⚠️ 主工作树已改 `adapters/wechat/__tests__/delivery-runtime.test.ts` 与 `migration.test.ts`，实施前需对齐。

**验收点**

- `/send <路径>`：大小校验（复用 `media.ts:80` 的 `IMAGE_MAX_BYTES`/`FILE_MAX_BYTES`）、上传进度、取消、超时、失败原因；**错误信息不泄露本地绝对路径**。
- `/transcode`：FFmpeg 可选；缺依赖或转码失败时保留原文件发送并明确提示，不阻断；转码可取消；临时文件在成功/失败/取消三条路径都要清理。
- 重复消息去重（复用 `adapters/common/message-dedup.ts`）、部分投递查询、重启恢复。
- 不存在的路径、超限、目录、符号链接、无读权限各有明确结果。
- 离线测试：mock transport，不连真实微信。

### T5 无显示器 Linux 服务入口 + 服务器配对命令

**现状**：`src/server/` 无 standalone 入口；`src/main.tsx:4066` 的 `server` 命令包在 `feature('DIRECT_CONNECT')` 内且启动另一套会话服务，不启动 `serverRuntime` + `PublicAccessServer`；`src/server/publicAccess.ts:405` 的 `control()` 要求 `isLocalAccessAuthorized` 本机凭据，`:429` 的 `pairing` 生成 5 分钟配对码（`PAIR_TTL`）。⚠️ 主工作树已改 `src/server/publicAccess.ts` 与 `src/main.tsx`。

**文件范围**：新增 `src/server/standalone*.ts` 及测试；`src/main.tsx` 只加一行子命令路由（由集成负责人统一加）。

**验收点**

- 一条命令启动完整服务并输出桌面「远程主机 → 添加主机」可直接粘贴的配对链接（格式见 `docs/desktop/remote-hosts.md`）。
- `--port`、`--host`、`--public-url`（强制 HTTPS）、独立数据目录。
- 无 Electron 环境下降级：凭据存储、代理、IM sidecar 缺失时的明确行为。
- 重复启动、端口冲突、配置错误、进程异常退出、Ctrl+C、服务重启、令牌轮换、旧客户端能力降级、结构化日志。
- 配对码 5 分钟过期；撤销后令牌失效；离线回环测试，不接真实公网。

### T6 微信视频分析 + 语音回复

**现状**：视频按普通文件下载（`adapters/wechat/media.ts:34`），无抽帧/音轨/转写；`/voice`、`/speak` 零命中；仓库已有语音服务 `src/server/services/voice/`（含 transcribe、catalog、preferences）。

**文件范围**：`adapters/wechat/` 新增分析模块、`src/server/api/voice.ts`（复用，不改契约）、跨平台 TTS 选型说明。

**验收点**

- 视频抽帧 + 音轨提取 + 语音转写；**长视频按预算抽帧与分段转写**，失败不得阻塞普通文字对话。
- TTS 需先做跨平台选型说明（不得照搬上游仅 Windows `System.Speech` 的做法）；五语言 UI 词条。
- 可取消、可超时；临时文件清理；缺 FFmpeg 时清晰降级。

### T7 服务器部署产物

**依赖**：T5 的启动入口与配对命令约定。

**文件范围**：新增 `deploy/`（`Dockerfile`、`docker-compose.yml`、`.env.example`、`install.sh`、`systemd/echoflow-server.service`、`caddy/Caddyfile.example`、`nginx/echoflow.conf.example`）；`docs/desktop/remote-hosts.md` + `docs/en/` 镜像 + `site/src/content/docNavigation.js`。

**验收点**

- `docker compose config` 通过；`bash -n` 通过；回环环境验证 HTTPS 反代 → 配对 → WebSocket 建连。
- 非 root 运行、固定数据卷、只暴露反代端口；网关只绑 `127.0.0.1`；反代 `client_max_body_size` 匹配网关 16 MB 与主端口 2 MB 上限。
- 安装脚本**重复执行不破坏数据**；健康检查、升级备份、失败回滚、只读根文件系统可行性、secrets 注入方式；令牌不写进镜像或命令行历史。

### T8 无头服务器模型登录（手动粘贴回调）+ 服务商设置页入口

**现状**：`src/server/api/remoteHost.ts` 和 `src/server/services/remoteHostLogin.ts` 已提供 `/login/start`、`/login/complete` 和 `/login/cancel`，可按授权状态校验并交换授权码。缺少无头部署场景下在客户端手动粘贴回调的入口，不另建登录服务。

**文件范围**：`src/server/services/remoteHostLogin.ts` + 测试、`src/server/api/remoteHost.ts` + 测试、`src/server/remoteBrowserPolicy.ts`、桌面远程主机管理弹窗、`ProviderSettings` 对应分区、五语言 i18n。

**验收点**

- 完整回调 URL 与 `code#state` 两种输入都能登录成功；**错误 state、重放、过期均拒绝**。
- 同时发起多个服务商登录互不串号；取消与超时释放监听端口与临时状态。
- 敏感参数不进日志、剪贴板提示与错误上报；界面区分等待授权 / 等待粘贴 / 已完成 / 可重试失败。
- 提供 SSH 端口转发方案文案。

### T9 完整技能同步

**现状**：`src/server/services/remoteHostSync.ts:94` 把含脚本/额外文件的技能包降级为"手动设置"。

**文件范围**：`src/server/services/remoteHostSync.ts` + 测试（⚠️ 与 T10 同一文件，串行合入）。

**验收点**

- 用户明确勾选确认后打包；限制总大小与文件数；**拒绝符号链接逃逸与路径穿越**。
- 远端安全解压；冲突预览并保留远端旧版本可回滚；失败续传、幂等重试、撤销后资源清理。
- 跨平台路径、文件名大小写、重复条目、超大目录、损坏压缩包均有明确结果；同步后哈希一致且可执行。

### T10 受限 MCP 配置同步 + 远程 MCP 连接预检

**现状**：`remoteHostSync.ts:28` 明确 headers/代理凭据不传，`:53` 拒绝自由命令行；`preflight` 在 `src/server/api/mcp.ts` 与 `router.ts` 零命中。

**文件范围**：`src/server/services/remoteHostSync.ts`（与 T9 串行）、`src/server/api/mcp.ts` + 测试。

**验收点**

- 允许声明过的安全 `env` 键；**密钥不明文落盘、不同步**。
- 预检覆盖命令、依赖、环境变量、网络与连接结果。
- 变更预览、冲突处理、部分失败续传、幂等重试、版本回滚、撤销后清理。
- 未授权 scope 返回 403。

### T11 远程 IM 管理

**现状**：`src/server/api/remoteHost.ts` 已按授权提供状态和重启，`desktop/electron/services/remoteHostIm.ts` 依赖桌面进程。只补独立服务器支持、真实平台连接状态和错误恢复，不公开整套管理接口。

**文件范围**：`src/server/api/remoteHost.ts`、`desktop/electron/services/remoteHostIm.ts` 及对应测试。

**验收点**

- 最小权限 scope 的只读状态查询与受限启停/配置接口；纳入网关白名单与审计日志。
- 无桌面 sidecar 时用进程内 adapter 运行时；未授权 scope 返回 403。

### T12 外部 Chrome CDP 连接 + 远程浏览器设置授权

**现状**：`src/server/services/systemBrowser.ts:113` 的 `createSystemBrowserDriver` 只接受 `executable`/`headless`，走 `--remote-debugging-pipe`（:122），不接受外部 CDP 地址；`src/server/api/sessionWorkspaceBrowser.ts` 使远程端修改 Browser Use 开关返回 403，且在 `publicAccess.ts` 中固定 `local: false`。

**文件范围**：`src/server/api/sessionWorkspaceBrowser.ts` + 测试、`src/server/services/browserSessions.ts`、`src/server/services/systemBrowser.ts`、桌面 Browser Use 设置面板。

**验收点**

- 仅允许用户显式添加的 CDP 地址；校验版本探测响应；**防 SSRF 打内网元数据接口**。
- 按设备 grant 校验可远程修改的设置项（不得简单把 `local` 改成 `true`）。
- 连接生命周期可观察：断开、浏览器崩溃、版本不兼容、标签关闭、权限撤销均释放 CDP 会话与订阅。
- **远程 Computer Use 桌面 GUI 输入仍被公共网关禁止，不得顺带放开**。

### T13 独立浏览器实况窗口 + 操作轨迹与回放

**现状**：`browserSessions.ts` 的活动记录与地址历史是两条路径；`BrowserActivityCard.tsx` 已有回放和光标。手机能手动重连，但没有首帧超时后自动重新订阅和有效的取消指令。

**文件范围**：`src/server/services/browserSessions.ts`、桌面 workbench 浏览器组件、跨端状态。

**验收点**

- 弹出实时画面、断线遮罩、自动重连；**画面失效后禁止继续发送操作**。
- 复用已有光标与回放，补聊天区常驻小窗、独立窗口、手机取消。断线只恢复订阅，不重放点击；最后一个窗口关闭时释放资源。

### T14 手机自动找回主机新地址

**现状**：手机已有 `addressNotice`、时效和配对身份检查。缺电脑验证新地址后通知已配对设备，不需要新增公开查询接口。

**文件范围**：`src/server/publicAccess.ts`、`src/server/services/mobilePushService.ts`、`mobile/src/state/hostAddress.ts` 及跨端测试。

**验收点**

- 已配对手机无需重新扫码即可恢复；**未持设备令牌者查不到新地址**。
- 旧推送与迟到地址更新不覆盖新地址；桌面休眠、手机换网、后台回前台、多主机、连续两次换域名、旧域名被第三方接管、长期离线均有明确状态。
- 自动恢复进度与最终需人工重配的明确提示。

### T15 远程主机入口整合

**现状**：`shareThisMachine`/`pairingLink`/`qrCode`/`publicUrl` 在桌面远程主机页零命中。

**文件范围**：桌面远程主机页组件、五语言 i18n。

**验收点**：远程主机页直接提供共享本机、复制配对链接、二维码、自定义公开地址；窄屏可用、键盘可达。

### T16 Antigravity 附件 / 延迟技能 / 执行中提问

**现状**：`src/server/runtime/dshDriver.ts` 已按握手结果处理图片、表单及执行中引导，补传输中断、重开、逐题附件和延迟技能，不把不支持的类型静默丢弃。

**文件范围**：`src/server/services/antigravityLocalTools.ts`、`antigravitySessionReferences.ts`、`src/server/backends/`、相关测试。

**验收点**

- 图片及其他允许附件的上传、传递、恢复与失败提示。
- 按会话能力发现和调用技能；**恢复会话后保持一致**。
- 多问题交互、逐题附件、执行中补充指令、取消。

### T17 完整侧聊与 Fork

**现状**：`src/server/services/sideChatRegistry.ts` 存在但未完整接入 ACP 分派。

**文件范围**：`src/server/services/sideChatRegistry.ts`、`src/server/api/sideChats.ts`、`src/server/ws/handler.ts` + 测试。

**验收点**：侧聊固定父上下文与文件根；Fork 使用独立身份、计量与持久化记录。

### T18 文件写前写后快照

**现状**：`runtimeFileHistory.ts` 已有写前写后记录，含非 Git 路径、文本换行、软链接、存储目录排除、超限与取消保护。确认每个执行引擎允许的恢复范围，外部原生回退维持现有禁令。

**文件范围**：复用 `runtimeFileHistory.ts`、`sessionRewindService.ts`、`workspaceService.ts` 和 `runtimeFileHistory.review.test.ts`，不增加第二个写入者。

**验收点**：会话文件变更快照、查看、恢复；**非 Git 目录场景**；存储上限与清理策略。

### T19 团队锁与异常恢复 + Native Swarm 与 Workflow 历史

**现状**：`teamHelpers.ts`、`permissionSync.ts` 已有锁丢失保护，`teamService.ts` 已能在索引不可用时分页读取。保留重获锁回执和超长成员历史回归。恢复与结束失败分别见 T38、T39。

**文件范围**：`src/utils/swarm/`、`src/server/services/teamService.ts`、`src/server/services/teamWatcher.ts` + 测试。

**验收点**：锁续期失败停止写入；重新获得锁后先核对已接受操作，**避免重复执行**；统一成员事件、暂停恢复、历史重建、归档去重、跨端终态。

### T20 Git/PR/CI 工作台收尾

**现状**：`sessionWorkspaceGit.ts`、`gitPrStatusService.ts` 及 `GitReviewStatus.tsx` 已提供分支、PR 和检查计数，已有超时和分支复核，缺逐项检查、日志链接、侧栏状态和最后一个查看者退出时取消查询。

**文件范围**：`src/server/api/` Git 相关路由、桌面 Git 工作台组件 + 测试。

**验收点**：刷新时核对提交和分支，展示每项失败和日志地址；处理入口只生成供用户确认的任务，不能自动提交、推送或合并。

### T21 系统浏览器驱动与逐标签接管

**现状**：驱动切换和逐标签接管已有。与 T12 合并选择浏览器和连接已有实例的工作，保留关闭时不误关用户浏览器的回归。

**文件范围**：`src/server/services/systemBrowser.ts`、桌面浏览器设置 + 测试。

**验收点**：支持用户选择的系统浏览器；逐标签接管；标签归属与资源释放。

### T22 手机端完整工作台 + 跨端项目与 Git 展示

**现状**：`chat/[id].tsx` 已使用 `GitSheet`、`BrowserSheet`、`WorkflowSheet`，`ChatComposer.tsx` 已接 `DraftTools`。无需重做查看分支、工作流历史、草稿优化和浏览器回放。

**文件范围**：`mobile/src/app/`（只放路由）、`mobile/src/core/`、组件。

**验收点**：在实际聊天入口覆盖主机切换、断线恢复、旧主机降级、逐项检查与浏览器取消；技能选择和远程操作按主机能力显示。安装手机依赖、原生构建和发布另需授权。

### T23 微信通道状态面板

**现状**：`getChannelStatus`/`reconnectChannel` 全仓零命中。

**文件范围**：`adapters/wechat/runtime.ts`、`src/server/api/` 适配器状态路由、`desktop/src/pages/AdapterSettings.tsx`、五语言 i18n。

**验收点**：显示在线、重连中、认证失效、最近收发时间与错误原因；支持手动重新连接；**`/api/adapters` 仍不放进公共网关**；断网/重连/认证失效状态切换正确。

### T24 IM 项目范围提示补齐

**现状**：`formatProjectPicker` 与 `SessionSelectionController` 已有空项目和范围提示，`projectMatchNotice` 在远端基线仍把多种路径错误合并为未找到。

**文件范围**：`adapters/common/project-selection-router.ts`、`adapters/common/session-selection.ts` + 测试。

**验收点**：复验 `327c47ef` 对不存在、非目录、格式错误和未授权的区分；保留翻页、取消及不可访问项目不泄漏路径的回归。

### T25 模型能力与不可用原因展示

**现状**：`unavailableReason`/`disabledReason`/`capability` 在 `ModelSelector.tsx` 与 `types/settings.ts` 零命中；模型行只渲染 `name`/`description`/`badge`。

**文件范围**：`desktop/src/components/controls/ModelSelector.tsx`、`desktop/src/types/settings.ts`、五语言 i18n（⚠️ 与 T3 同一文件，建议合并实施）。

**验收点**：选择器中清楚显示模型来源、能力、限制及不可选原因；选择后同步显示。

### T26 服务商预设扩展（OpenRouter 等）

**D4 已决**：按根规范接入非赞助服务商，不逐家审批。

**文件范围**：`src/server/config/providerPresets.json`、`desktop/src/config/providerPresets.test.ts`。

**验收点**：内置预设、模型发现、鉴权、推理参数映射；不夹带个人品牌或赞助配置。

### T27 主题编辑恢复及独立窗口

设置 → 通用 → 外观已接 `ThemeSettings`、`themeStore` 和 `themePack`，预览、对话和导入导出可复用。补无历史时撤销不丢草稿、关闭后回收迟到的工坊会话、独立窗口同步。保持主机隔离、版本冲突保护、六主题对比度、键盘和窄屏回归。

### T28 Windows ARM64 安装与升级 + 六平台正式升级验收

**现状**：`release-desktop.yml` 对 0.8.0 候选传入已校验的 0.7.7 原包，分别执行 Windows 双架构和 Unix 四种目标的升级测试。离线工具核对同一批产物、原包摘要、升级与重启记录；完整验收另需普通用户、中断恢复、数据保留和正式更新源证据。

**文件范围**：`desktop/scripts/`、`desktop/build/`、`scripts/pr/windows-installer-*.test.ts`、发布文档。

**验收点**：停写清单、原生安装、旧版升级、恢复验证；六平台（Windows/macOS/Linux 各架构）全新安装、旧版升级、数据保留与正式更新源。**发布相关操作须明确授权**。

### T29–T49 增量任务与验收

| 编号 | 优先级及入口 | 已有能力与下一步 |
| --- | --- | --- |
| T29 | P1 首字等待、输出速度 | `QueryEngine`、`usageAccounting` 已采集；补实时最近值、次数与 Antigravity 速率，失败、工具等待、重试及子代理不能算成多次成功。 |
| T30 | P1 连接器配置保护 | `pluginOptionsStorage` 和 `secureStorage` 有平台差异；补跨平台敏感字段保护、旧配置迁移、并发保存、失败保留原件。授权失败释放回调端口。 |
| T31 | 回归审查 | 下表覆盖正式版以后的 49 次主线变更。按实际入口保留验收，不按关键词判断功能是否存在。 |
| T32 | 本树已补：长消息 | 公共字符、字节分段和微信文本边界。按 Unicode 码点不切断代理对，不承诺整组组合表情永不分段。 |
| T33 | 本树已补：Telegram | 错误、停止、断线、切换时清理临时回复；不让旧编辑污染新消息。平台模拟，不等于真实网络投递。 |
| T34 | 本树已补：隧道可达性 | 进程在但公网不通时，30 秒间隔串行验证，连续两次失败才走原重连流程。没有实现唤醒立即验证和手机新地址通知（T14）。 |
| T35 | 本树已补：空会话 | `sessionHistoryContext` 不为零字节记录反复建库；分页、首写和取消回归见前文。 |
| T36 | 本树已补：工作流列表 | `workflowService.listRuns` 在单会话历史不完整时保留其他结果，受影响的状态为未知。执行和详情不放松校验，不掩盖权限或磁盘故障。 |
| T37 | P0 微信收件后重启 | `adapters/wechat/runtime.ts` 在处理批次前推进内存游标，`delivery.ts` 是出站记录。需要绑定账号、会话和消息身份，持久化确认进度；接收、排队、交付、确认四个时点分别中断。只重试明确未交付的消息，结果不明交由用户选择。 |
| T38 | P1 团队中断恢复 | `teamPlanRuntime.ts` 只恢复 running；中断的团队需先核对成员与回执，恢复为暂停，用户选择继续哪些成员。测试并发恢复、成员缺失和恢复中再重启。 |
| T39 | P1 团队结束失败重试 | `teamPlanService.action` 在实际结束前已改 cancelled。记录未完成的清理，重试沿用同一团队实例和请求，不误停同名新团队。 |
| T40 | P1 手机网络与更新 | `sessionTransport`、`hostLink` 处理前后台、切网及旧连接响应；Android 仅对本产品已配对地址处理不可达节点，保留证书验证。自动查新和手动更新合并，取消下载、重启后续传；需要原生真机证据。 |
| T41 | P1 钉钉分段确认 | `dingtalk/runtime.ts` 与 `stream-state.ts` 已分段、能从卡片退回文本；补逐段确认，第二段失败不能重发第一段，超时未确认不盲重试。 |
| T42 | P2 桌面便捷入口 | 模型选择恢复输入焦点、预设分组、设置定位、额度悬浮条和菜单栏。沿用现有查询，不轮询隐藏窗口；额度来自提供商，不从本地价格反推。 |
| T43 | 部分已补：大历史加载 | 本树已补完整读取续页、连接切换取消及旧任务通知兼容。`sessionService.getCachedSessionListSummary` 已有内存缓存和并发合并，仍需复用已验证的索引摘要，并在标题歧义、过期或损坏时只读回对应源文件。 |
| T44 | P2 扩展管理与自动化 | 连接器目前是 MCP 的 HTTP/SSE 传输；普通业务接口工具、配置导入后统一管理独立验收。电脑操作状态查验改异步、合并并发并可超时，复用 T13 的实况小窗，不改变系统权限。 |
| T45 | P1 委派任务复用已有工作树 | `sessionCollaborationHost` 在 Git 项目中固定新建，`SessionDelegationDialog` 无复用选择。以当前行为为默认，允许用户在委派审核时选择同仓已有目录。先核对仓库、占用与未提交内容，再保存选择；取消、失败和重启不得清理用户已有目录或重复创建。 |
| T46 | P1 自动压缩百分比 | `getAutoCompactThreshold` 有环境变量比例，`ProviderSettings` 的窗口大小不是百分比控制。增加可清除的比例设置，保留安全余量与原优先级；验证极小窗口、无效值、旧配置、切换模型和重启后的提示与实际触发点。 |
| T47 | P1 同一会话的不同模型请求 | `sideQuery`、`tokenEstimation` 和正常消息共用 `getAPIMetadata`，代理另取请求头。用回环网关检查主对话、辅助请求、并行子代理和失败重试是否被混为同一段上下文。只隔离对外请求身份，保持本地用量、追踪和原会话不变，不把所有服务商都判为受影响。 |
| T48 | P2 文件链接默认操作 | `openPreviewLink` 依文件类型和可达性决定预览或系统打开；右键另选应用不等于可配置的左键行为。保留默认规则，设置接入 `WorkbenchSettings`；覆盖路径无效、换主机、预览失败、键盘操作和五语言，远端不得在本机静默打开。 |
| T49 | P1 输出截断后的重试设置 | `query.ts` 与 `services/api/claude.ts` 已有内部开关，缺少用户可选的自动、开启、关闭设置。共用一次能力判断，显式限制优先；只对明确的输出截断且未提交副作用的请求升档一次，取消、超时、重启或已接受工具调用后不重放。回环检查请求上限、次数、用量与失败收尾。 |

### T31 正式版之后的主线核对

按 `git log --first-parent v0.9.6..849dd388` 的短提交号追溯问题。下面按需求分类覆盖所有记录，不代表逐行审查了上游所有补丁。标为“验证”的是具体测试任务，不计作已证实缺失。

| 上游变更 | EchoFlow AgentMates 的判断和处理 |
| --- | --- |
| 849dd388、0c30d8b6、d39844f0 | 尾回合写入等待和 Read 下一页提示已有；验证合并消息后合成通知仍能区分来源。 |
| a410e17a、8666b854、83eee173、45ca90af、b20f9b70、fcd4c802 | 选择项目及翻页已显示过滤提示；`config-new-platforms.test.ts` 检查指定配置根和凭据，钉钉、Telegram 下载已有 `withDeadline`。路径分类见 T24，分段见 T32。 |
| 212fe8fc、469b6a45、abca625d、b3db4204、97679684、f58aa1df | 锁失效、成员历史分页、手机过滤已删除评审会话已有入口；补 T38、T39 与等待、停止、重启状态区分。并发取消须保留回归。 |
| c246d319、878f3baa、a9f67b2d、3e9ef719、3a9410fc、651e6e46 | T35、T43；验证历史改写、并发刷新、任务输出嵌套路径、Git 和电源状态查询只执行一次。 |
| 49bdc494、ecf2eae1、1439344e、d274d1ef | 已有当前草稿引导、失败收尾、换行及忽略文件快照、其他客户端切换模型同步；沿用 T16、T18 回归。 |
| b6766f96、c88dc28e、a58e021b、c8becd38、6461560a、69986084 | 验证遗留进程只清理本实例、编辑主机后重新连接、代理与 TLS 错误区分、回调端口释放和 Git 根刷新、MCP 同一连接身份、GLM 请求参数。 |
| fc2c9022、737b32f6、02a6ad3c、a5013bca | 验证 Windows 路径大小写与窗口拖动、工作区差异计数及 Android 更新提醒。 |
| 6edb1e5c、12fcdb0e、2221903d、09faba42、395795b7、493a239c、bae8357e、ab10164a、6d8e2ffb | 验证活动尾段等待提示、毫秒显示、主题冲突和多窗口、流式代码高亮、托盘语言、自定义回答语音和快捷键、错误正文只读一次、复制整轮回复。 |
| ee743fee、aecf4dc1、f24abcd1、3e9e600e、e143eacf | 站点搜索和静态链接按本仓站点验收；上游 CI、品牌、许可和赞助不作为产品差距。 |

### 需产品决策的项（历史记录，已按 #47～#49 定案）

- **D1 远程授权是否持久化**：`publicAccess.ts` 的 grants 仅存内存、重启清零，UI 与文档均明示如此。持久化属产品契约变更。
- **D2 切换远程主机后的本地后台策略**：是否在本机无任务时停止本地服务（避免打断本机后台定时任务）。
- **D3 局域网或 Tailscale 直连**：远程配对网关强制 HTTPS 且只绑 `127.0.0.1`，这是安全边界；支持明文 HTTP 需先设计证书或受信 overlay 方案。

## 五、验证与交付约定

- 定向测试先行，再跑 `bun run check:impact` 路由出的相关检查；WSL 不跑全量 `bun run verify`。
- **测试环境**：先核对 Bun 版本、依赖声明与锁文件。独立工作树只读复用相同版本的现有依赖；执行会重新安装依赖的检查前，确保对应目录不指向其他工作树。
- 测试一律使用临时 `HOME`/`CLAUDE_CONFIG_DIR`、假凭据与 mock/回环，不触碰真实用户状态，不消耗真实模型额度。
- 交付前检查 `git diff --check`、`git diff`、`git status --short`。
- 不 commit、不 push、不建分支、不合并，除非用户明确授权。
- 如实区分通过 / 失败 / 跳过 / 未验证；live 模型检查与真实公网联调属"未验证"。

## 五之二、批次编排与并行边界

**同一文件同一时刻只有一名写入者。** 下列文件被多个任务共享，必须串行或由集成负责人统一合入：

| 共享文件 | 涉及任务 |
| --- | --- |
| `src/server/services/sessionCollaborationService.ts` | T1（独占） |
| `desktop/src/components/controls/ModelSelector.tsx` | T3、T25 → **建议合并为一次实施** |
| `src/server/services/remoteHostSync.ts` | T9、T10 → 串行 |
| `src/server/publicAccess.ts` | T5、T11、T14（⚠️ 主工作树在途改动） |
| `src/main.tsx` | T5（只加一行路由，由集成负责人加） |
| `src/server/services/browserSessions.ts` | T12、T13 → 串行 |
| `src/server/services/systemBrowser.ts` | T12、T21 → 串行 |
| `adapters/common/chat-runtime.ts` | T4（新增命令分支） |
| `adapters/wechat/*` | T4、T6、T23 → 串行（⚠️ 主工作树已改测试） |
| 五语言 i18n | T3、T8、T15、T23、T25、T27 → 由桌面负责人收口 |

### 批次划分

- **第 1 批**：本树 T2、T32–T36 和 T43 的批量续页及兼容读取；T1、T24 复验其他会话的本地成果。下一批优先 T37（微信入站）、T38 → T39（同一位团队负责人）、T14（复用 T34 的可达性验证）。
- **第 2 批**：T3+T25、T4、T8、T20、T27、T29、T30、T40、T41、T45–T47、T49。T37 先于 T4；T1 先于 T45；同一轮仅一位负责人改微信入口和各语言文件。
- **第 3 批**：T5 → T7；T9 → T10；T12 → T13 → T21；T6、T11、T15–T19、T22、T23、T26、T28、T42、T43 摘要复用、T44、T48。T31 的检查随对应模块验证，不能独立宣称全量通过。
- **决策阻塞**：D1 决定是否保留远程管理权限，不阻塞 T14 使用已有设备配对。D3 不改变已有手机局域网连接。

### 每批的验证入口

- 服务端改动：`bun test <定向文件>` → `bun run check:impact`。
- 桌面改动：在根目录执行 `bun run check:desktop`；涉及 Electron 按影响运行 `bun run check:native`。
- 适配器改动：`cd adapters && bun test`。
- 跨端或持久化形状变化：`bun run check:persistence-upgrade`。
- 部署产物：`docker compose config`、`bash -n`、回环联调。
- WSL 不跑全量 `bun run verify`，交给 GitHub Actions。

## 六、风险与边界

1. **T1 语义已定为选法 A（只读）**：用户 `@` 引用一个会话 = 只允许 AI 看它的内容，不允许 AI 往里发消息或把它跑起来。`send` 到仅引用会话返回 403 且无任何副作用；`SessionCollaborationTool.ts:24` 的 `SendSessionMessage` 描述须同步删掉"用户明确引用过的会话"，与 `sessionReferenceContext.ts:41` 的提示词一致。已确认，后续若要放开再单独决策。
2. **T2 提示与别名**：环境提示采用 Fable 5.2；未改用户固定的模型、第三方预设或 CLI 的默认别名。
3. **T2 缓存写入时长**：只有合计写入量时按 5 分钟估算，可能低估 1 小时缓存；不能作为供应商扣费凭据。
4. **T3 并行修改**：模型选择器与服务商列表需由同一负责人核对正在开发的额度展示。
5. **比较边界**：使用远端提交，不把其他工作树的未提交改动或本地合并算作已发布。上游只研究版本、行为和问题，未引入其实现或发布规则。
