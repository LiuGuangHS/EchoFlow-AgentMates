---
title: EchoFlow AgentMates UI 基础整理计划
nav_title: UI 基础整理
description: 桌面工作台与移动端分批任务清单、组件调用、依赖替换条件和验收记录。
order: 14
---

# EchoFlow AgentMates UI 基础整理计划

[下一阶段](#下一阶段)从聊天输入开始，按工作台实际操作分批验收。上一轮交付基线为 `ac6e1482`。四端基础整理见 `f52d7f22` 至 `815c5162`，生产包启动修复与交互迁移见 `7cef6dcf` 至 `eeced223`。初始盘点来自原开发树 `20ffe2eb`，原树的 `3270581b` 至 `ba5ffa73` 对应本分支 `dc655eee` 至 `3a23aaed`。下文保留各阶段的原始计数和验收范围。

## 下一阶段

从 `c3aaada7` 继续，按用户完成一次工作的顺序安排桌面端任务。先把新建会话、连续输入和文件操作做顺，再处理执行反馈、审批和工作区阅读。触屏 H5 随相应入口验证。移动原生端单列设备任务，官网转为维护，CLI 排版和低频设置排到工作台之后。

### 排期与分工

共 53 项，其中 P0 有 17 项、P1 有 18 项、P2 有 16 项、P3 有 2 项。首批只交付 01 的 6 项。

按完成一次工作的顺序排期。每个勾选项可以单独复验。先记录现状，已满足验收条件的项目附证据即可勾选，复现差距后再做最小改动。清单中的排期按操作影响和失败后果估计，后续结合实际反馈调整。

| 优先级 | 批次 | 启动条件 | 交付给用户看的结果 |
| --- | --- | --- | --- |
| P0 | 01 输入与附件 | 先记录空白会话、已有会话和分栏基线 | 三组同内容前后图和键盘演示 |
| P0 | 02 消息阅读与执行反馈 | 可与 01 并行采集同一段离线会话 | 长回答、代码和工具展开前后对照 |
| P0 | 03 审批与恢复 | 02 定下状态顺序，审批用例可先准备 | 桌面与触屏审批演示、请求和处理结果 |
| P1 | 04 工作区、05 会话导航、06 轨迹 | 01 的文件引用和 02 的阅读样例可复用，三组按文件分工 | 分栏、长文件、查找返回和加载失败对照 |
| P1 | 07 计划任务与团队 | 03 确认待处理状态和会话切换行为 | 一次任务执行和一次团队交接演示 |
| P2 | 08 配置与组件替换、09 扩展与连接 | 逐个选真实调用页，先跑现有契约 | 配置保存、取消、失败恢复与依赖取舍记录 |
| P2 | 10 移动原生端 | 可提前准备设备和模拟数据，复用 01、03、04 的操作样例 | iOS、Android 分别记录结果，Expo Web 单列 |
| P3 | 维护项 | 随对应入口变更安排 | CLI 和官网定向回归 |

首轮由输入区负责人顺序做 01.2 至 01.4，持有两个输入入口和对应测试。拖放负责人并行做 01.5，持有拖放提示和独立回归。验证负责人做 01.1、01.6，并提前准备 02、03 的会话回放。共享控件、主题文件和锁文件各指定一名维护者。依赖安装、构建和完整检查由负责人串行执行。

### 01 输入与附件

- [x] **01.1 记录基线**。用同一份隔离数据，从空白会话搜索文件、插入引用、发送并继续输入。再在已有会话打开工作区，拖窄聊天栏、拖入文件、切走并返回。记录长路径、长模型名和已有草稿下的间距、换行和焦点顺序。
- [x] **01.2 空白会话的“＋”按钮**。[EmptySession](../../desktop/src/pages/EmptySession.tsx) 先复用 [IconButton](../../desktop/src/components/ui/IconButton.tsx)。对照图标、圆角、打开态和焦点环，量取桌面 28px、触屏 44px 的实际点击区域。
- [x] **01.3 已有会话的“＋”按钮**。在 [ChatInput](../../desktop/src/components/chat/ChatInput.tsx) 复用已验证的触发器。检查成员会话的入口限制、运行中排队和停止操作，切换会话后草稿和附件各归原会话。
- [x] **01.4 键盘和触屏**。核对触发器、[桌面搜索列表](../../desktop/src/components/chat/ComposerCapabilityMenu.tsx)的 combobox、listbox 与[触屏对话框](../../desktop/src/components/chat/MobileComposerSheet.tsx)的实际关系。验证方向键、逐层 Esc、关闭后焦点、中文组词时 Enter、单次插入。触屏打开时软键盘不抢占列表，轻点遮罩或关闭按钮后保留草稿。
- [x] **01.5 文件拖放**。[ComposerDropOverlay](../../desktop/src/components/chat/ComposerDropOverlay.tsx) 常规模式使用 2px 模糊，降低透明度或强制颜色时使用实色。拖入、移出、取消、放下均可恢复输入，引用列表可见，取消零附件，放下一次只添加一次。
- [x] **01.6 交付首批预览**。复验 EmptySession、ChatInput、ChatInput.teamMember、ComposerCapabilityMenu。提供新会话、运行中会话、工作区分栏三组同内容前后图，以及“打开工具 → 插入引用 → 返回输入”的键盘演示。记录 1366px 整窗、拖窄后的实际聊天栏宽度和 390、320px 触屏布局。

**01 验收记录 · `c3aaada7` → 本地工作树**

- 01.1、01.6 · 生产包在 Chromium 以 1366px 打开。分栏拖窄至 400px，输入卡片宽 368px，搜索面板由越界的 480px 收至 367px。209 字符路径的引用和多行草稿可继续编辑，编辑区可视宽与滚动宽均为 350px。对照图 `composer-01.png`，六组前后图及键盘回放 `composer-01.html`。
- 01.2 至 01.4 · 两入口复用 [ComposerTools](../../desktop/src/components/chat/ComposerTools.tsx) 和 IconButton。桌面按钮 28px，触屏按钮和文件行 44px。320px 英文草稿出现优化按钮时模型名收缩。Esc 逐层返回，插入后在菜单关闭时恢复光标。五语言、六主题、两入口、1366/390/320px 共 180 组开闭及草稿检查通过。真实本地服务与离线模拟模型收发一条带完整路径的消息，界面收到回复。成员限制、排队、停止和输入法组词由组件测试覆盖。
- 01.5 · 两入口用浏览器拖入文件，移出后取消为零附件，放下一次新增一个附件，分栏切走再返回保留草稿与附件。提示卡片仅入场一次，减少动态效果时关闭。浏览器内直接取消拖动未派发离开事件，宿主取消用模拟事件验证。
- 桌面渲染层及玻璃样式构建回归 642 个文件、10,659 项通过。补充斜杠命令和 Agent 插入测试后，定向复测 26 个文件、803 项通过，九个生产文件中带覆盖记录的改动行命中 158/158。聊天协议三组通过。触屏使用 Chromium 模拟，系统输入法、手机软键盘、读屏软件和 Electron 原生拖放待设备复核。
- 回退按入口恢复 EmptySession、ChatInput 对应的触发器和插入回调。宽度回退涉及 ComposerCapabilityMenu 与 useRoomAbove，拖放外观涉及 ComposerDropOverlay 与 globals.css。保留回归用例。

### 02 消息阅读与执行反馈

第 05 批已复现并修复 02.5 并行工具组只显示运行状态的问题。失败与运行数量同时显示，窄栏中标题、统计和操作可换行。02.4 仍需滚动至工具组卸载再返回，核对展开状态。

- [ ] **02.1 正文排版**。在 [ActiveSession](../../desktop/src/pages/ActiveSession.tsx) 用同一段中英混排、列表、引用、长链接对照用户与助手消息。统一字号、行高和段间留白，分栏时正文能自然换行。
- [ ] **02.2 代码与表格**。核对 [MarkdownRenderer](../../desktop/src/components/markdown/MarkdownRenderer.tsx) 中行内代码、长代码、表格和图示。横向滚动限于内容块，选区和复制保留原文，解析失败仍能读到内容。
- [ ] **02.3 流式阅读**。在 [MessageList](../../desktop/src/components/chat/MessageList.tsx) 回放长会话，检查跟随新消息、上翻阅读、加载旧记录、回到底部和切换会话。内容增长时用户正在阅读的段落保持可见。
- [ ] **02.4 思考和工具详情**。依次检查 ThinkingBlock、ToolCallGroup、ToolResultBlock 的标题、耗时、展开与复制。连续收到结果时保留用户选择的展开状态，单条渲染失败可定位，其他消息仍可读。
- [ ] **02.5 执行状态**。同一任务截取运行、等待审批、失败、完成四个时刻，对照消息、侧栏和 [活动面板](../../desktop/src/components/activity/SessionActivityPanel.tsx)。多状态并存时优先显示待处理事项，错误有文字说明，长日志内层使用实色。
- [ ] **02.6 消息操作**。分别复验编辑重发、复制、图片放大、文件链接和右键操作。取消编辑保留原消息，切换会话或继续输入后迟到的文件菜单不抢焦点。

### 03 审批与恢复

第 05 批已验证 03.4 附件处理失败后保留内容、允许手动重试，交付结果未知时等待同步。重连只接受与本次提交匹配的拒收回执。03.2 仍需收起触屏详情再打开，核对拒绝理由和模型选择。

- [ ] **03.1 桌面决策**。从 [PermissionDialog](../../desktop/src/components/chat/PermissionDialog.tsx) 核对操作对象、影响范围、允许、拒绝和拒绝理由。只展示当前请求实际支持的授权范围，键盘焦点与危险操作清晰可辨。
- [ ] **03.2 触屏决策**。从 [MobileApprovalDock](../../desktop/src/components/chat/MobileApprovalDock.tsx) 进入详情再返回。连续两条请求顺序正确，提交期间所有决策入口同步禁用，切会话后只显示当前请求。
- [ ] **03.3 提问和计划**。分别回放 AskUserQuestion 与 PlanModePreview 的填写、修改、确认、停止。待答时 Enter 不误发聊天消息，回答完成后输入区恢复可用。
- [ ] **03.4 中断与重连**。模拟发送失败、连接中断、回执延迟和切换主机。区分已接受、明确失败与结果未知，保留可恢复草稿，重连后核对状态，避免重复执行。
- [ ] **03.5 跨进程验收**。使用隔离服务和离线模拟模型，从实际界面分别完成允许、拒绝和中断。按会话与请求标识核对协议事件、服务端处理次数和最终界面，保存脱敏证据。

### 04 工作区与文件阅读

- [ ] **04.1 分栏布局**。拖动 [WorkspaceSurface](../../desktop/src/components/workbench/WorkspaceSurface.tsx) 到宽、窄两端再恢复。核对聊天工具栏、工作区标签和分隔条的点击范围，长标题可识别，输入区和关闭操作始终可达。
- [ ] **04.2 文件树与菜单**。从文件树键盘打开深层文件，切换标签、刷新、重命名或移除测试文件。确认右键目标和当前选区一致，Esc 归还焦点，旧菜单不会作用于新文件。
- [ ] **04.3 长代码**。在 [CodeSurface](../../desktop/src/components/workspace/surfaces/CodeSurface.tsx) 比较 2,000 行与 2,001 行的固定底栏，验证实色背景、展开、收起、定位行、复制和把选区带回输入框。
- [ ] **04.4 差异审阅**。从当前回合变更进入 [WorkspaceDiffSurface](../../desktop/src/components/workspace/WorkspaceDiffSurface.tsx)。检查新增、删除、长行和空差异，切换文件后路径、行号和选区指向同一文件。
- [ ] **04.5 文档预览**。按图片、Markdown、PDF、文档、表格分别检查打开、缩放或滚动、失败和返回。大文件和损坏文件有明确反馈，切走后旧预览不覆盖当前内容。
- [ ] **04.6 终端与浏览器**。分别检查标签切换、焦点、快捷键和关闭。终端恢复标签时沿用现有启动策略，退出后可识别并手动重启。浏览器地址栏、页面和应用快捷键按焦点响应，宿主行为用 Electron 实测。

### 05 会话导航与查找

- [ ] **05.1 项目与会话**。在 [Sidebar](../../desktop/src/components/layout/Sidebar.tsx) 对照长项目名、置顶、归档和大分组。复验展开收起、滚动加载、批量操作及返回原会话的位置。
- [ ] **05.2 标签与窗口**。在 [TabBar](../../desktop/src/components/layout/TabBar.tsx) 验证多标签溢出、键盘切换、关闭后焦点和新消息提示。在 Electron 中实测标题栏拖动、窗口控制与打开项目菜单的命中区域。
- [ ] **05.3 搜索返回**。分别从全局搜索和页内查找进入结果。更换查询后忽略迟到结果，空结果和失败可恢复，Esc 返回原输入位置。
- [ ] **05.4 项目菜单**。按侧栏普通菜单、坐标菜单、多级子菜单、归档菜单逐项评估共享能力。键盘和鼠标均能进入、退出，确认动作只作用于原项目，触屏底部面板单独验收。

### 06 轨迹、活动与视觉试点

- [ ] **06.1 详情加载**。从 [TraceSession](../../desktop/src/pages/TraceSession.tsx) 整页复测此前局部样例的 408px 宽度。先核对 [SkeletonGroup](../../desktop/src/components/ui/Skeleton.tsx) 的减少动效，再接入详情。320、390、768、1366px 均无横向溢出，一组内容只播报一次。
- [ ] **06.2 列表加载**。单独复验 [TraceList](../../desktop/src/pages/TraceList.tsx) 的筛选、加载、空数据、错误、重试和成功。占位行与内容列对齐，结束时清除忙碌状态。
- [ ] **06.3 请求详情**。对照追踪树和轨迹表中的同一请求，补强 MessageBlocks 与 RawRequestDetail 的长文本、工具结果、复制和缺失字段回归。分别保留连续滚动与局部滚动。
- [ ] **06.4 液体玻璃和动效**。仅选一个已接入的紧凑浮层，以同一密集文字背景预览实色和轻玻璃。检查打开、退出、快速重开和焦点环。六主题下验证降低透明度、禁用模糊、强制颜色和减少动效。根据可读性和滚动表现决定保留范围。

### 07 计划任务与团队

第 05 批已验证以下路径。各项复选框对应完整验收范围。

- 07.2 任务行在版本或启用状态变化时关闭旧确认。启停冲突后重新读取，手动运行区分会话占用、任务执行中和其他失败。
- 07.3 工作台按运行区分同名团队，读取结果按顺序合并，提示保存、归档、重建和刷新失败。通讯筛选复用分段控件，打开成员再返回时恢复位置。查看历史时保留所选帧，超出范围时提示。团队停止已确认、清理失败时沿用原请求重试。
- 07.4 从旧聊天卡打开团队时核对原运行。长任务链中的焦点返回、父会话草稿和成员消息送达仍按下列清单验收。

- [ ] **07.1 创建与编辑**。从 [ScheduledTasks](../../desktop/src/pages/ScheduledTasks.tsx) 进入任务编辑，复验时间、星期、提示词、必填反馈和保存失败。取消后保留原任务，重复点击只产生一次提交。
- [ ] **07.2 运行记录**。用模拟任务检查 TaskRow 更多操作、确认浮层、暂停恢复与 TaskRunsPanel。取消确认返回原行，失败记录可追溯，运行状态和对应会话一致。
- [ ] **07.3 团队协作**。在 [AgentTeamsWorkbench](../../desktop/src/components/agentTeams/AgentTeamsWorkbench.tsx) 对照成员、计划卡片、通信记录和时间线。切换成员后详情与选中项一致，窄栏中仍能读到等待和失败原因。
- [ ] **07.4 委派与返回**。从父会话进入 [子代理或成员会话](../../desktop/src/pages/SubagentRunPage.tsx)，查看结果、返回并继续输入。核对来源、会话范围、草稿隔离和焦点，反馈只送达目标会话。

### 08 设置、表单与依赖替换

依赖试验沿用下方[候选与退出条件](#依赖替换候选与退出条件)。先记录原入口行为，再对照已有依赖。每个试验都可以得出“保留现有实现”的结论，并记录实际限制。

- [ ] **08.1 设置骨架**。先从设置搜索进入一个深层字段，统一页标题、分组、标签、说明、错误与保存状态。检查长译文、键盘定位、窄窗换行和返回搜索结果。
- [ ] **08.2 运行方式**。用 [CliRuntimeSelector](../../desktop/src/components/controls/CliRuntimeSelector.tsx) 试验 Dropdown 与 Base UI Select。收起时打字、选项消失和取消均零写入，确认只提交一次。再补行内、portal 和弹窗内嵌套回归。
- [ ] **08.3 模型选择**。从服务商配置试验 ModelIdCombobox，核对自由文本、中文输入法、分组、100 项上限、空结果和失效模型。聊天模型与推理强度另验，切换时保留本会话选择范围。
- [ ] **08.4 数字输入**。先比较网络超时的键盘步长 1 与按钮步长 30，再验证保留天数 0。空值和非法草稿保留到修正，264、320、480px 宽度下错误信息完整、单位可读。
- [ ] **08.5 分段选择**。从 23 处单选和 7 处标签页中各取一个代表。分别对照 RadioGroup 与 Tabs，验证禁用跳过、组合快捷键、标签与面板双向关联和多实例 ID。
- [ ] **08.6 菜单与弹窗**。先在语音词汇行试用 Menu，验证编辑、取消和删除后焦点。再单独选一个只读详情试验 Dialog，核对焦点循环、逐层 Esc、遮罩、忙碌时关闭策略和滚动恢复。
- [ ] **08.7 依赖收口**。逐项复核 useMenuKeyboard、useAnchoredPosition、useDismissable 和 usePickerPopover 的生产调用方。记录专用交互的保留理由，删除最后一个调用方迁出且已补回归的旧逻辑。记录依赖版本、来源、许可、包体和启动差异。

### 09 扩展、连接与辅助页面

- [ ] **09.1 扩展与技能**。从 [ExtensionMarket](../../desktop/src/pages/ExtensionMarket.tsx) 搜索、筛选、查看详情并返回。用离线样例检查安装确认、取消、失败和已安装状态，核对来源、目标作用域和返回后的筛选位置。
- [ ] **09.2 MCP、连接器与 IM**。按入口分别核对导入预览、项目选择、连接中、失败、重试和断开反馈。账号及项目范围可辨认，取消操作保留原配置，预览使用假凭据。
  - 第 05 批已验证连接器市场快速切换详情、关闭后迟到的响应、重复安装和旧安装回执。继续核对安装结果与项目范围。
- [ ] **09.3 启动、登录与远程主机**。从启动错误页、[远程主机边界](../../desktop/src/components/remote/RemoteHostBoundary.tsx) 和 H5 连接页分别复测连接失败、取消、重试与主机切换。用户能辨认当前目标，旧主机结果不覆盖新页面。
- [ ] **09.4 语音与辅助功能**。检查语音输入、取消、转写失败、纠正和恢复编辑。对照聊天与终端字号、主题和系统减少动效，切换偏好后当前页面可继续操作。
- [ ] **09.5 用量与诊断**。分别检查用量图表的空值、长数字、窄窗和文字说明，诊断页的检查中、结果、失败与重试。预览使用脱敏数据，更新及迁移界面用隔离样例核对进度、取消与恢复说明。

### 10 移动原生端

- [ ] **10.1 选择电脑**。在 [hosts](../../mobile/src/app/hosts.tsx) 使用同名、端口分别为 8443 和 8444 的主机。检查窄屏、字体放大和读屏名称，确保能区分连接目标。
- [ ] **10.2 输入与搜索**。检查新会话、聊天编辑与搜索清除。清除后可以继续输入，取消后键盘收起，提交中避免误改，失败后草稿可恢复。
- [ ] **10.3 审批与通知**。从应用内和通知进入同一模拟请求。核对目标电脑、会话、请求状态与返回路径，过期或已处理请求不重复提交。
- [ ] **10.4 工作区与任务**。从手机查看文件、差异、计划任务和成员详情。检查系统返回、长列表位置、横向内容滚动和断线后恢复。逐项注明 iOS、Android 的设备和系统版本，缺设备的项目保持待验。

### 维护项

- [ ] **11.1 CLI**。对照 6、20、40 列和动态缩放，检查长名称、中文、Emoji、NO_COLOR 与下一行输入位置。补充 MCP 菜单调用方的终端渲染回归。
- [ ] **11.2 官网与指南**。随用户可见能力变化核对中英文指南、官网演示、截图、限制和 GitHub 首页。触及官网时按 [Wandor 规范](site-maintenance.md) 回归宽窄屏、键盘边界与触屏滚动。

### 每项如何验收

1. **开始前**记录任务编号、起始提交、入口、复现步骤和预期。仅在隔离数据下验证，先留失败用例或画面。涉及多个入口时逐个改、逐个验。
2. **实现后**通过实际路由进入，跑同区域回归，记录成功与失败路径。视觉调整使用相同数据和窗口尺寸作前后对照，标出关键信息、焦点、换行和触摸区域。桌面共享控件检查六主题、五语言、键盘、读屏名称和减少动效。新增共享原语同步画廊和产品入口。
3. **按影响验证**。使用 `bun run check:impact` 确认范围。聊天与审批核对真实协议、界面及跨进程结果。宿主改动补 Electron 与 `check:native`，持久化变动补旧数据及 `check:persistence-upgrade`。分别标明浏览器模拟、桌面宿主、原生设备的验收结果。
4. **交付与回退**。在清单对应项附上验证记录、对照图或演示、剩余限制和回退位置。若出现误提交、数据丢失、焦点丢失或明显布局回归，回退当前入口并保留回归用例。推送前按交付起点复核变更行覆盖，跨仓完整门禁交由 PR 流程。

记录格式为 `任务编号 · 起始版本 → 验证版本 · 入口与环境 · 测试结果 · 预览或证据 · 待验项 · 回退位置`。仅在任务所需的检查完成后勾选。

### 当前实现和影响面

桌面与站点都在包清单中精确固定 `@base-ui/react` 1.10.0。桌面通过子路径接入 Menu（项目、工作区添加）、Popover 和 Slider（推理强度）、Tooltip（共享提示）、useRender（提示和下拉触发器）。业务组件管理异步结果、主题、翻译和提交值。来源为 MUI Team 发布的 npm 包，MIT 许可及 Material-UI SAS 署名见[第三方许可](../../THIRD_PARTY_LICENSES.md#base-ui)。安装版本和间接依赖见[桌面锁文件](../../desktop/bun.lock)。

下表按 `ac6e1482` → `eeced223` 的生产源码统计，覆盖整个 `desktop/src`，含共享组件内部和 H5 分支。每格为直接调用处数 / 去重文件数。使用 TypeScript AST 解析调用表达式和 JSX 起始标签，排除声明、测试、开发工具、mock、fixture、stories 和测试辅助文件。条件分支分计，循环模板只计一次。

| 对象 | 基线 → 当前 | 审查范围 |
| --- | --- | --- |
| useMenuKeyboard | 5/5 → 7/7 | 打开方式、权限模式、标签栏、文件、文件树、审查和工作区标签菜单 |
| useAnchoredPosition、useDismissable | 9/9 → 7/7、38/31 → 34/27 | 关闭逻辑也服务搜索、详情和确认，逐个确认焦点归属 |
| usePickerPopover、createPortal | 0/0 → 2/2、24/24 → 20/20 | 目录和模型选择器共用前者。选区、宿主挂载和菜单分别核查 |
| Dropdown、SegmentedControl | 15/8 → 15/8、30/23 → 30/23 | 下拉有 14 处行内和 1 处 portal。分段控件有 23 处单选、7 处标签页 |
| Modal、ActionDialog、ConfirmDialog | 32/31 → 32/31、14/10 → 14/10、36/30 → 36/30 | ConfirmDialog 组合 ActionDialog，后者组合 Modal，影响面有重叠 |

显式 `role="menu"` 共 19 处，其中 3 处属于触屏底部面板、7 处已接入菜单键盘逻辑。其余 9 处分布于 Sidebar（6）、ArchivedSessionsPanel、RepositoryLaunchControls 和 VoiceVocabularySettings。另有 TaskRow 的更多操作切换到确认浮层。按业务入口分批检查这 5 个文件的 10 处操作。

### 依赖替换候选与退出条件

下表编号用于区分依赖试验。排期跟随上面的软件任务。优先复用现有组件和已锁定的 Base UI，新增依赖前用实际入口证明它能删除哪段重复实现、保留哪些交互，并比较生产包体与启动结果。

| 顺序 | 入口和候选依赖 | 通过条件 |
| --- | --- | --- |
| 1A | [Dropdown](../../desktop/src/components/ui/Dropdown.tsx) 对照 Base UI Select | 现有 useRender 只组合触发器。试验中收起时打字、动态移除选项可能提交新值。先验证这两种操作零写入，再比对触发器角色、禁用跳过、循环、Tab、嵌套 Esc、portal 测量后聚焦。只有显式确认才写值一次 |
| 1B | [词汇设置](../../desktop/src/pages/settings/VoiceVocabularySettings.tsx) 试用 Menu，随后单独检查归档与 TaskRow | 键盘可进出，取消回到原行，删除后焦点有落点，命令只执行一次。侧栏坐标菜单和多级子菜单另测，触屏面板独立验收 |
| 2 | [ModelIdCombobox](../../desktop/src/components/settings/ModelIdCombobox.tsx) 对照 Autocomplete，再评估 Combobox | 保留任意自定义 ID、分组过滤、最多 100 项和业务回调。中文输入法组词时 Enter 不提前选中，清空、无匹配、异步列表更新均可继续输入 |
| 3 | 网络超时单独试 NumberField，再处理保留天数 | 保留空草稿、范围、错误关联、保存时机、键盘步长 1 和按钮步长 30，保留天数 0 可正常保存。在 264、320、480px 内容宽度检查数字、单位和反馈 |
| 4 | SegmentedControl 分别对照 RadioGroup 和 Tabs | 偏好选择保留单选语义，切换视图逐一核对 tab 与面板双向关联。跳过禁用项，Ctrl/Meta 加 Home 或 End 不写偏好 |
| 5 | 选一个只读详情弹窗试 Dialog | 在真实 Modal 嵌套菜单中检查逐层 Esc、Tab 循环、关闭后焦点、滚动恢复、触摸和卸载。通过后再评估确认与破坏性操作 |

数值输入按 `type="number"` 和 `inputMode="numeric"` 去重为 11 处、8 个文件，均使用 Input。将 GeneralSettings 内 1 处局部封装展开为 2 个调用，再加 MCP 端口和 Provider 的 2 个窗口文本输入，业务复核范围为 15 处、10 个文件。字号、缩放、时间线、宠物尺寸的 4 处 range 单列。

每批先固定现有用户动作和失败用例，再替换一个入口。对照组件测试、生产构建和真实浏览器操作，视觉变更附同内容、同宽度的前后图。若出现隐式写入、焦点丢失或需要复制整套定位与键盘逻辑，回退该入口及样式，保留行为测试。确认最后一个调用方迁移后再删除旧实现。依赖升级独立验收锁文件、许可和构建产物。

## 基于主线的交付复验

以 `ac6e1482` 为对照，保留主线的官网首页内容和内置智能体本地化。侧栏会话展开按钮沿用项目行的缩进、文字层级和点击区域。官网页头只在宽度不足时将字标分为两行。

| 范围 | 验收结果 |
| --- | --- |
| 桌面 | 冻结安装、lint、类型、生产构建通过。renderer 639 个文件共 10,642 项通过，另验 Vite 配置和玻璃样式。补测会话展开收起、同 ID 内置与自定义智能体详情。Chromium 离线启动生产包到 H5 连接页 |
| 站点 | 生产构建、类型、文档检查及 182 项测试通过。Chromium 中英文各检查 13 种宽度，覆盖 320 至 1366px 和断点两侧。英文页头在 320、390px 的横向溢出从 30、4px 降到 0。两种语言在 390、1366px 均复测两组标签的拖出取消、边界键、方向键与面板关联 |
| 移动与 CLI | 移动类型及 1,555 项测试通过，CLI 终端排版与产品身份两组共 30 项通过。原生设备与实际外部应用启动另验 |
| 增量覆盖 | 使用仓库的变更行范围和 90% 阈值，将通过的 renderer 与 CLI 定向测试 LCOV 对照基线。桌面 1,872/1,904，CLI 65/91，合计 1,937/1,995（97.09%）。后续补强 CLI 菜单调用方和轨迹消息详情 |

跨仓完整门禁由 PR 流程验证。CLI 核心路径需要维护者批准及 `allow-cli-core-change` 标签。

## 四端治理结果

下表为第一阶段历史快照，按相同目录、相同标签对照迁移前后两版。计数来自 JSX 和 TSX 的直接调用，排除测试、dev、设计系统、桌面与站点的基础 UI、移动 kit。移动字阶统计同一对象内同时出现的数值字号和行高。下文组件与调用方表保留初始盘点口径。

| 范围 | 迁移前 → 迁移后 | 统一入口 |
| --- | --- | --- |
| 桌面 components、pages、features | 原生 button 230 → 167，input 31 → 17，textarea 9 → 4 | Button、IconButton、[Field](../../desktop/src/components/ui/Field.tsx)、Checkbox。输入框、文本域、搜索框和选择框共用标签、提示与错误关联 |
| 桌面设置 | Input 103 → 110，TextArea 5 → 10，Checkbox 25 → 28（桌面上述三个目录合计） | 设置分区统一换行，聊天与终端共用 [FontSizeRow](../../desktop/src/pages/settings/FontSizeRow.tsx)。网络和运行方式移除旧复选标记 |
| 移动端 | 固定字号与行高组合 241 → 21，Group 41 → 53，Pressable 143 → 115，TextInput 15 → 5 | kit 和 palette 统一分组、字号、输入和操作。Group 透传无障碍属性，运行方式仍为单选组 |
| 站点 | 基础 UI 外原生 button 8 → 2 | 首页标签使用 Base UI Tabs；截图与下载复用共享控件。中英文正文与断点由 Wandor 维护 |
| CLI components | StatusIcon 2 → 9，Divider 20 → 23，DialogShortcutHints 0 → 8 | 用终端组件统一 MCP 状态、团队分隔线与键盘提示 |

桌面 [usePickerPopover](../../desktop/src/components/controls/usePickerPopover.ts) 负责目录和模型浮层的测量与关闭。推理强度已由 Base UI Popover 和 Slider 管理。聊天工具详情统一展开和复制操作，文件菜单按 Esc 后归还焦点。工作区共用菜单项、文件刷新状态和可换行的批量操作栏。轨迹和请求详情共用 [RawRequestDetail](../../desktop/src/components/trace/detail/RawRequestDetail.tsx)、消息块及分区，分别保留连续滚动和局部滚动。

保留专用交互时先核对焦点、键盘与手势。桌面文件选择、滑杆、组合框、整行选择、图表和窗口控制依赖具体宿主。站点首页的标签使用 Base UI Tabs，处理 Home、End 的默认滚动和指针拖出取消。移动端保留长按、拖动、消息编辑、时刻输入和独立弹层等行为。新增普通操作优先复用上表入口，评审时检查可访问名称、禁用与失败反馈、长文本和窄屏。

### 第一阶段验收记录（原开发树）

- 桌面 lint、类型和生产构建通过。Chromium 对两版的聊天外观、自动化设置分别运行六主题、五语言、390 与 1366px 共 120 组。检查主区域横向滚动和分段控件右边界，越界从 6 组降至 0 组。窄屏字体选择改为两列。
- 桌面 renderer 共 639 个文件，10,506 项通过，84 项失败，另有 1 条未处理异常。用相同依赖在基线重跑相关文件，84 个失败路径与用例名逐条相同，H5 设置的 AbortSignal 异常也可复现。
- 移动端类型、1,554 项测试与离线 Expo Web 导出通过。Chromium 使用模拟接口检查 320 和 390px 设置页。站点类型、177 项测试、文档检查与构建通过，中英文文档在 1366、900、620、390px 的抽样排版一致。首页实测键盘切换、放大后 Esc 返回及下载选择，下载清单使用模拟数据。
- CLI 用 Ink 屏幕缓冲区检查窄终端、中文宽度和 NO_COLOR。原生 Electron、外部应用启动、iOS、Android 和 Safari 15 WebView 尚缺实机证据。

## 去哪里找现有实现

| 界面 | 组件入口 | 样式与行为归属 |
| --- | --- | --- |
| 桌面与触屏 H5 | [基础控件](../../desktop/src/components/ui)、[业务组合](../../desktop/src/components/composite)、[设置页骨架](../../desktop/src/components/settings/SettingsSection.tsx) | [DESIGN.md](../../DESIGN.md) 定义组件契约，[globals.css](../../desktop/src/theme/globals.css) 管理主题。单一业务场景留在功能目录，纯 UI 与 store、API 分开 |
| 站点 | [共享控件](../../site/src/components/ui)、Base UI | [base.css](../../site/src/styles/base.css) 管理全局刻度和主题，[tokens.css](../../site/src/styles/tokens.css) 管理共享控件及挂到 body 的浮层 |
| 移动端与 Expo Web | [kit](../../mobile/src/ui/kit.tsx)、[Text](../../mobile/src/ui/Text.tsx) | [palette.ts](../../mobile/src/ui/palette.ts) 定义颜色、字阶、圆角，[theme.tsx](../../mobile/src/ui/theme.tsx) 提供主题。Expo Web 的 [导出入口](../../mobile/scripts/export-h5.ts) 对应 `/m` |
| CLI | [Ink 入口](../../src/ink.ts)、[终端组件](../../src/components/design-system) | [theme.ts](../../src/utils/theme.ts) 提供终端色彩。按字符宽度、截断、ANSI 和键盘行为验收 |

## 组件与调用方

以下为初始盘点。表中 `538/146` 表示 538 处 JSX 写法，分布在 146 个调用文件。重复渲染、页面访问量和实际可见性需要另行测量。CLI 单列直接导入模块的文件数。

| 场景 | 桌面 | 站点 | 移动端 |
| --- | --- | --- | --- |
| 操作 | Button 538/146、IconButton 136/64、CopyButton 15/14 | Button 7/5、ButtonLink 9/7、IconButton 7/6 | Button 87/39、TextButton 47/19、IconButton 5/5 |
| 输入与搜索 | Input 103/36、TextArea 5/5、SearchField 21/20 | 搜索框使用 Base UI Autocomplete | SearchField 4/4、FieldRow 6/3 |
| 选择与切换 | SelectField 39/20、Dropdown 15/8、SegmentedControl 30/23、Checkbox 25/15、Switch 17/12 | 首页 ChoiceTabs、目录 Accordion | Segmented 6/6、Switch 9/9、Checkbox 2/1 |
| 弹窗与浮层 | Modal 31/30、ConfirmDialog 36/30、ActionDialog 13/9、MobileBottomSheet 15/13、Tooltip 10/5 | Modal 4/4、PopoverPanel 2/2 | Sheet 29/22、PageSheet 5/4、ActionMenu 1/1 |
| 分组与行 | Card 44/23、SettingsGroup 75/29、SettingsRow 83/26 | 文档布局由页面 CSS 管理 | Card 12/10、Group 41/22、ListRow 18/8 |
| 状态与反馈 | Badge 141/74、StatusDot 28/22、EmptyState 66/39、ErrorState 46/29、LoadingState 36/27 | 文档提示按 info、tip、warning、danger 表达 | InlineError 69/45、Callout 57/24、EmptyState 26/18、StatusGlyph 9/3 |
| 加载与进度 | Spinner 26/24、Progress 5/4、Skeleton 10/3 | 页级加载与搜索反馈 | Spinner 38/29、Loading 24/17 |

CLI 的 Dialog 有 66 个直接导入文件，Byline 和 KeyboardShortcutHint 各 56 个，Pane 16 个，Tabs 11 个，Divider 10 个，LoadingState 6 个，StatusIcon 和 FuzzyPicker 各 3 个。通过 `src/ink.ts` 重新导出的 Box、Text 由 ThemeProvider 提供主题。

### 初始调用方与迁移路径

| 调用方 | 已有实现 | 适合复用的部分 |
| --- | --- | --- |
| [桌面设置](../../desktop/src/components/settings/SettingsSection.tsx) | SettingsPageHeader 26/22、SettingsSection 70/33、SettingsSwitchRow 31/16 | 先按页头、分区、分组、行核对层级。局部对齐问题先在调用页复现，再决定是否改共享行 |
| [桌面标签栏](../../desktop/src/components/layout/TabBar.tsx) | 两个渲染分支各有一处 OpenProjectMenu | 同一业务调用方，现用 Base UI Menu，核对标题栏拖动区与触发器命中区域 |
| [站点首页](../../site/src/pages/home/LandingControls.tsx) | ChoiceTabs 已使用 Base UI Tabs | 回归时逐项对照选中状态、焦点顺序及 tab 和面板的关联 |
| [移动设置](../../mobile/src/app/settings.tsx) | 7 处 Group、10 处 ListRow | 可对照已有分组、分隔线、行尾操作和字体缩放效果 |
| [移动运行方式](../../mobile/src/ui/compose/RunToggles.tsx) | 已复用 Group 的卡片底色、圆角和裁剪 | 检查开关、禁用说明与确认面板 |

## 排版、间距和状态

### 同一角色在各端的写法

| 角色 | 桌面 | 站点 | 移动端 |
| --- | --- | --- | --- |
| 正文与阅读 | 界面用 `--font-body`，正文常用 14、15，代码用 `--font-mono` | `--fs-base` 为 14px。Wandor 文档正文声明 16px、1.85 行高、最大 72ch，620px 及以下为 15px | `type.body` 16/23、`reading` 16/25、`sub` 14/20，保留系统字号缩放 |
| 标题与说明 | 设置页头 22 半粗、分区标题 13 半粗、行标签 13 中等、行说明 12 | 全局 `--fs-sm/md/lg/xl` 分别为 13/15/16/18px，文档标题由主题单独定义 | `headline` 16/22、`section` 13/18 半粗、`meta` 13/18 常规、`caption` 12/16 |
| 控件高度 | [Button](../../desktop/src/components/ui/Button.tsx) 的 xs/sm/base/md/lg 对应 h-5/6/8/9/10。[IconButton](../../desktop/src/components/ui/IconButton.tsx) 的 sm 为 h-7，主要触屏操作用 2xl 的 44px | [按钮样式](../../site/src/components/ui/button.css) 的常规按钮最小高度 52px，窄屏 48px，小按钮和图标按钮用 `--ui-target` 44px | kit Button 的小号、默认、大号高度分别为 34、44、50 |
| 间距与圆角 | 设置行用 `gap-x-6 gap-y-2.5`，控件组用 `gap-2`。圆角 sm/md/lg 为 6/8/12px | `--sp-1` 到 `--sp-4` 为 4/8/12/16px，圆角 sm/md/lg 为 6/10/13px | `radius.inner/group/card/sheet` 为 12/16/18/28 |

桌面字号门禁为 11、12、13、14、15、18、22、26。上表记录设置页的具体实现，评审其他页面时按页面角色选择层级。相同尺寸名在不同控件上的高度有差异，例如 Button 和 IconButton 并排时，对齐 32px 应核对 `base` 和 `md` 这一对。

初始盘点中，移动端 kit 外，直接写在同一个内联对象里的字号和行高组合有 13/18 共 38 处、14/20 共 21 处、12/16 共 21 处。13/18 同时对应次要说明和分区标题，迁移时要读上下文与字重。

站点正文和断点现由 [doc-wandor.css](../../site/src/docs/doc-wandor.css) 维护，[doc.css](../../site/src/docs/doc.css) 承担文档基础布局。修改时在同一篇中英文文档上核对计算样式、行长和换行，分别记录桌面与窄屏结果。

### 状态色与文字层级

| 语义 | 桌面 | 站点 | 移动端 | CLI |
| --- | --- | --- | --- | --- |
| 主、次、弱文字 | `--color-text-primary`、`--color-text-secondary`、`--color-text-tertiary` | `--text`、`--text-2`、`--text-3` | `ink`、`ink2`、`ink3` | `text`、`inactive`、`subtle` |
| 运行或普通提示 | 运行用 `--color-info` | 信息提示用 `--info` | 运行用 `run` | info 用 `suggestion`，loading 用弱化省略号 |
| 待处理或警告 | 待确认用 `--color-warning` | 警告用 `--warn` | `attn`，等待和卡住有不同图形 | warning 用 `warning`，pending 用弱化空心圆 |
| 成功、失败 | `--color-success`、`--color-error` | `--ok`、`--danger` | `ok`、`err` | `success`、`error` |

桌面语义底色 `--color-<tone>-container` 配 `--color-on-<tone>-container`，站点提示底色与文字分别查 `-soft` 和 `-ink`。桌面多个执行信号并存时，等待或权限优先于错误、运行和完成。移动端由 StatusGlyph 区分停止、离线、空闲等状态，CLI 以 [StatusIcon](../../src/components/design-system/StatusIcon.tsx) 的图形和颜色为准。

## 初始手写实现与例外

以下为迁移前的局部统计。桌面 `components` 内有 202 处原生 button，其中基础 UI 外有 195 处，分布在 95 个文件。外部有 28 处明确指定了 menuitem、option、tab 等角色，1 处动态指定角色，166 处未显式指定。先核对用户动作和键盘行为，再从普通操作中挑选 Button 或 IconButton 的迁移对象。

### 桌面 22 处 createPortal 的用途

| 处数 | 组件 | 处理建议 |
| ---: | --- | --- |
| 4 | Modal、MobileBottomSheet、Dropdown、Tooltip | 基础组件自身的挂载实现 |
| 4 | OpenWithMenu、ArchivedSessionsPanel、WorkspaceAddMenu、SettingsHelp | 已复用定位与关闭 hook，可对照各自的锚点和焦点约定 |
| 1 | OpenProjectMenu | 已复用定位与菜单键盘逻辑 |
| 4 | DirectoryPicker、RepositoryLaunchControls、ModelSelector、ReasoningEffortPopover | 分别涉及目录、启动方式、模型选择和滑块交互，逐项核对 |
| 4 | ContextUsageIndicator、ConversationNavigator、GlobalSearchModal、FindInPageModal | 保留详情弹窗、预览与搜索各自的焦点行为 |
| 2 | MessageList、FloatingSelectionMenu | 依赖文字选区、指针位置和拖动区域 |
| 3 | WorkspaceSurface、EchoFlowAPIOfficialLogin、MarkdownHtml | 标签栏插槽、登录宿主和 Markdown 媒体挂载 |

同一目录中 [useDismissable](../../desktop/src/hooks/useDismissable.ts) 调用 29/25，[useAnchoredPosition](../../desktop/src/hooks/useAnchoredPosition.ts) 8/8，[useRoomAbove](../../desktop/src/hooks/useRoomAbove.ts) 5/5。81 处 `getBoundingClientRect()` 还包含选区测量与虚拟列表布局。

### 其他端的重复与例外

- **站点**有 10 处原生 button，共享 UI 外 8 处、4 个文件。[DocEnhancements](../../site/src/docs/DocEnhancements.tsx) 的 portal 用于文档内容挂载。
- **移动端**有 102 个文件直接导入 kit。1,395 处内联样式中，kit 外有 1,281 处、104 个文件。kit 外的 Pressable 为 143/61、TextInput 为 15/11、Modal 为 4/4。
- **移动分组**有 6 处与 Group 相同的三项样式。RunToggles 1 处和 [TeamPlanSheet](../../mobile/src/ui/team/TeamPlanSheet.tsx) 的 4 处可逐个评估。[RunSheet](../../mobile/src/ui/compose/RunSheet.tsx) 第 295 行还承担 `radiogroup` 和可访问名称，迁移后由 Group 透传分组语义。

## 依赖升级优先级

先查待治理的组件依赖谁、当前版本是否缺少能力，再安排升级。波及范围按真实调用方和构建链判断。每次只验证一组依赖，组件改动单独验收。

### 版本基线

原开发树的依赖盘点基线为 `04686e4e`，对应[桌面](../../desktop/package.json)、[站点](../../site/package.json)、[移动端](../../mobile/package.json)、[根包](../../package.json)和各自锁文件。四处直接依赖声明与锁文件的根条目一致。下表的 npm 列来自 2026-12-25 对官方 registry 的只读查询，复核命令为 `npm view <包名>@latest version peerDependencies --json --registry=https://registry.npmjs.org`。该列用于比较发布进度，实际目标还要经过本端兼容检查。

| 范围 | 包 | 升级前锁定版本 | npm latest 快照 | 处理顺序 |
| --- | --- | --- | --- | --- |
| 桌面排版 | `@tailwindcss/typography` | 0.5.19 | 0.5.20 | 已升至 0.5.20，补丁调整兼容声明 |
| 桌面样式构建 | `tailwindcss`、`@tailwindcss/vite` | 均为 4.2.2 | 均为 4.3.5 | 已同步升至 4.3.5 |
| 站点样式构建 | `tailwindcss` | 3.4.17 | 4.3.5 | 跨主版本，先复核 PostCSS、关闭 Preflight 的配置和首页实际使用范围 |
| 站点交互 | `@base-ui/react`、`@floating-ui/react-dom` | 1.10.0、2.1.10 | 1.10.0、2.1.10 | 已对齐。前者精确固定，后者为[间接依赖](../../site/package-lock.json)。ChoiceTabs 已接入现有 Tabs |
| 桌面与站点图标 | `lucide-react` | 桌面 0.469.0、站点 1.48.0 | 1.96.0 | 两端均已升至 1.96.0，分别在 React 18 和 19 下验收 |
| 站点动画 | `gsap` | 3.15.0 | 3.15.1 | 先查 AnimatedContent 的生产可达性。当前首页使用 AmbientScene，单独导入未证明线上使用 |
| 桌面状态 | `zustand` | 5.0.12 | 5.1.1 | 涉及 store 订阅和重渲染，独立于控件排版 |
| 渲染运行时 | `react`、`react-dom` | 桌面 18.3.1、站点 19.2.8、移动 19.3.0。CLI 仅 React 19.2.4 | 均为 19.3.1 | 每端按渲染器、类型、测试工具配套验证 |
| CLI | `react-reconciler` | 0.33.0 | 0.34.0 | 新版本要求 React `^19.3.0`，需联查 [自定义渲染器](../../src/ink/reconciler.ts) 和 Ink 6.8.0 |
| 移动 | `expo`、`@expo/ui`、`react-native` | 58.0.17、58.0.22、0.88.0 | 58.1.5、58.2.1、0.89.1 | 按 Expo 配套矩阵选版本，先处理三个[版本绑定补丁](../../mobile/patches) |

### 哪些升级会影响已有组件

- **图标**。按下文口径统计，桌面 222 个文件直接导入 Lucide，共 234 个图标名及 LucideIcon 类型。跨版本核对导出名、别名、字形和可访问名称。工作区审查入口使用 SquareSplitVertical，音视频文件使用 FileAudio、FileVideo。三个旧名称仍可导入，需留意新版图形变化。
- **移动端**。当前 Expo 58.0.17 的 `bundledNativeModules.json` 覆盖 31 个直接依赖，锁定版本均满足对应范围。Router 58.0.25、Camera 58.0.12、Audio API 0.13.6 有本地补丁，更新前分别回归 Web 路径、Android 扫码和录音释放。
- **React**。桌面迁移需联动 React DOM 与类型包，先核对 [WorkspaceFileTab](../../desktop/src/components/workbench/WorkspaceFileTab.tsx) 和 [MarkdownRenderer](../../desktop/src/components/markdown/MarkdownRenderer.tsx) 的无初值 useRef。站点 Base UI 1.10.0 的 peer 范围覆盖 React 18 和 19。桌面新增 UI 库仍按 DESIGN.md 单独评估。
- **浮层**。项目菜单和工作区添加菜单由 Base UI Menu 管理定位、关闭与键盘。其余入口按[下一阶段](#下一阶段)逐个迁移。

### 先验证升级能解决什么

对比 npm 官方的 Typography 0.5.19 和 0.5.20 发布包，`src/index.js`、`src/styles.js`、`src/utils.js`、声明和测试文件逐字节一致。包清单只调整版本号和 Tailwind peer 范围，两个版本都接受桌面的 4.2.2。追查排版偏差时先对照 [MarkdownRenderer](../../desktop/src/components/markdown/MarkdownRenderer.tsx) 的 `prose-sm`、段落和行内代码规则，以及 [globals.css](../../desktop/src/theme/globals.css) 的聊天正文覆盖。

### 已验证的升级

1. **桌面构建**。Tailwind 核心和 Vite 插件从 4.2.2 同步到 4.3.5。Bun 1.4.3 冻结安装与两版 Vite 生产构建通过。两版各跑 44 个测试文件、924 项用例，覆盖主题、玻璃 CSS、Markdown、UI 原语以及项目菜单和定位。主 CSS 从 258,142 字节降至 254,526 字节。用同一份画廊和 Markdown 样例分别加载两版生产 CSS，在 Chromium 下检查六主题、1366px 和 390px 的按钮、表单、状态及正文，48 组截图逐像素一致。
2. **站点图标**。Lucide React 从 1.48.0 升至 1.96.0。新版 npm ci、生产构建、类型与文档检查、174 项测试通过。站点 49 个图标在 16px、描边 1.75 下有 5 个像素结果变化，分别为 Send、MonitorSmartphone、MousePointer2、Smartphone、MessageCircleQuestion。首页、英文文档、搜索、下载页的桌面浅色与窄屏深色共 8 组对照中，可见图标的位置、尺寸和所属按钮或链接的 aria-label 一致。浏览器使用本地静态构建、模拟下载清单和减少动效模式，搜索可由 Ctrl+K 打开、Esc 关闭。
3. **桌面图标**。Lucide React 从 0.469.0 升至 1.96.0。两版均使用桌面 React 18.3.1 渲染，234 个图标在 16px、描边 1.75 下有 92 个栅格结果变化。六主题、1366px 与 390px 共 48 组 Chromium 画廊对照中，图标按钮和表单的字形有变化，缩放工具栏与弹窗内下拉列表截图一致。所测控件位置、尺寸及 1,056 处按钮名称与状态一致。新版默认隐藏装饰性 SVG，轨迹表错误图标传入的 aria-label 仍可用。两版各通过 53 个文件的 1,021 项定向测试。升级后冻结安装、桌面 lint、类型检查和 Vite 生产构建通过。

**用量字号回退**。升级前后均复现构建丢失回退声明。已用 `@supports` 隔离容器单位，复核生产 CSS 中 `.token-hero-number` 和 `.token-hero-unit` 同时保有 120px、40px 回退与对应 cqw 表达式。

## 桌面「打开项目」菜单验收

[OpenProjectMenu](../../desktop/src/components/layout/OpenProjectMenu.tsx) 执行打开外部应用的命令，采用 menu/menuitem 语义。[Dropdown](../../desktop/src/components/ui/Dropdown.tsx) 使用 listbox/option 表达选值。

- **位置**。Base UI Menu.Positioner 使用固定定位，在标签栏下方留 6px，右对齐，视口边距 12px。长列表在可用高度内滚动。聊天区随消息滚动时菜单保持打开，窗口调整或切换项目时关闭。
- **键盘与路径**。Menu 负责焦点导航。指针打开后聚焦首项，方向键循环，Home 和 End 跳到两端，Esc 归还焦点，Tab 退出。选择目标后收起，先前的异步操作完成后不会关闭重新打开的菜单。
- **失败恢复**。首次获取应用失败时通过 IconButton 手动重试。调用应用失败时使用已有的五语言提示。[组件回归](../../desktop/src/components/layout/OpenProjectMenu.test.tsx) 覆盖上述入口及单目标直开、空路径和图标加载。
- **第一阶段浏览器实测**。Chromium 加载真实 TabBar、菜单和生产样式，模拟桌面环境与外部应用接口。1366px 宽时菜单仍为 220px。390px 宽且含长应用名时左边界从 −124px 移到 12px。390 × 250px 的 16 项列表底边从 632px 移到 238px，End 可滚至末项。六主题、五语言、两种窗口共 60 组检查通过，另测会话与草稿路径、外部点击、重复触发、窗口调整、加载重试及失败提示。原生 Electron 和实际启动 IDE 待验证。

后续视觉评审先看阅读层级、控件对齐和文字密度。桌面长内容使用不透明表面，玻璃限于紧凑的临时浮层、输入外壳和速览，检查关闭模糊与降低透明度时的回退。站点按 [Wandor 规范](site-maintenance.md) 使用纸张插画。动效围绕用户触发的状态变化，检查减少动效时的信息完整性。

## 复核口径

初始盘点使用 TypeScript AST 解析四端已提交的 JS、JSX、TS、TSX，排除测试、声明、mock、fixture 和 dev 目录。桌面原生标签与函数调用只查 `desktop/src/components` 下 356 个文件。共享组件查整个 `desktop/src`、`site/src`、`mobile/src`，按直接命名导入及其 JSX 起始标签计数，排除各自基础组件目录或 kit 文件。设置页组件单查 SettingsSection 模块。CLI 查 `src` 中设计系统目录外的直接模块导入。

函数只计实际调用，内联样式只计直接对象字面量，字号与行高只计同一对象中的数值。按调用文件去重时，同一文件不同分支合为一个文件。源码计数用于定位复核对象，视觉结论以真实渲染为准。
