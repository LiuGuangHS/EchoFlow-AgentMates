---
title: EchoFlow AgentMates UI 基础整理计划
nav_title: UI 基础整理
description: 桌面、移动端与维护任务总表，含原场景编号、组件入口、依赖、定向回归和验收记录。
order: 14
---

# EchoFlow AgentMates UI 基础整理计划

本页是 EchoFlow AgentMates 前端升级的唯一任务表。按[下一阶段](#下一阶段)选工作，在[执行总表](#执行总表)更新状态，从[验收场景](#验收场景)查原编号、操作顺序和边界。视觉与组件契约以 [DESIGN.md](../../DESIGN.md) 为准。

## 下一阶段

**先保证操作对象正确，再让人看清焦点、选中与反馈。** 纯白优先，不改变六套主题、自定义配色、用户栏宽和字号。输入和按钮保持紧凑，阅读区、长列表与审批用实底。只对短浮层试轻透，材质与密度的人工偏好另行决定。

本次归并保留 240 个组件任务编号。原 53 项中，01–10 的 51 个场景映射到这些任务，不重复计数；11.1 和 11.2 仍是独立维护项。合计 **242 项**：桌面与关联入口 198 项、独立移动端 42 项、维护 2 项。这个数不是缺陷数或剩余实施量。旧清单的 6 项勾选只说明 01 批输入与附件已按当时范围验证。

| 排期 | 入口 | 项数 | 交付检查 |
| --- | --- | ---: | --- |
| P0 | [首轮修正](#首轮修正) | 12 | 文件、选区、消息和审批不串对象，焦点清楚，操作只触发一次 |
| P1 | [控件和主题](#控件和主题) | 33 | 六套配色、五种语言、常用状态和真实调用页 |
| P1 | [导航与会话](#导航与会话) | 43 | 从空会话到长历史，工具展开、切页和草稿保持 |
| P1 | [工作区与文档](#工作区与文档) | 18 | 文件树、分栏、代码、预览、审查和批注 |
| P1 | [定时与团队](#定时与团队) | 14 | 创建、取消、运行记录与跨会话协作 |
| P1 | [技能与连接器](#技能与连接器) | 10 | 来源、安装意图、失败恢复与返回位置 |
| P1 | [设置与外观](#设置与外观)、[复杂配置与确认](#复杂配置与确认) | 28 + 13 | 22 个设置入口、授权、导入、迁移和诊断 |
| P2 | [用量与追踪](#用量与追踪)、[系统与触屏](#系统与触屏) | 14 + 11 | 统计值与原始记录对照；独立窗口和触屏分别验 |
| 待决策 | [材质与密度](#材质与密度) | 2 | 先做等尺寸对照，不预设新增选项或写入偏好 |
| 独立 | [移动应用与独立 H5](#移动应用与独立-h5) | 42 | 另排设备与移动 Web 验证，不阻塞桌面 |
| P3 | [维护项](#维护项) | 2 | CLI 和官网随相关入口复核 |

### 首轮分工

- **文件与阅读**：X04、W05、R10 分属三个组件。对照 09.1、04.3、02.3 和 02.4 的完整场景；修好一个反例不能关闭整项。
- **公共控件**：F05、U01、U02 可并行。F05 验证逐层退出后再验 U10、U11 和 E05；U02 确认命中区后再验 C03、C13；H05 需要 U01 和 E05。
- **同一文件一人写**：R10 汇总 R11 对 `MessageList` 的需求；T03 汇总 T04 对 `NewTaskModal` 的需求；S05 汇总 S03 对 `SessionRetentionSettings` 的需求。设置滑块归 P04，文件选择按钮归 V10，移动套件归 K01。
- **先判语义**：在 `fb8fee902` 的 156 处原生按钮中，46 处已有明确归属，110 处复核后分为 10 处普通动作候选、21 处局部复用、79 处保留领域语义。10 处候选分布在 C03、C13、H04、H05、I03、S01（两处）、S22、V08、W07。不要批量替换文件行、树、标签、系统选择器或真实链接。

### 证据与边界

- **归并基线**：工作台改动 `a0eb71ae3` 的 61 项局部实现、3 项联动、10 项窄栏抽查和 2 项待决策保留。原 122 项待逐项核实，不直接认定为未开发。对照 `95391ffcc` 核查了 678 个实现与协同文件、449 个既有测试候选的路径；文件存在不等于测试已通过。
- **补认已有工作**：`cb5c215da` 已涉及拖放和引用（C03、C05）、离线答复和触屏审批（E07、H05）、查找定位（N09）、任务行（T02）、团队与成员（G01–G06）、词表菜单（V09）和连接器详情（X11）。`fb8fee902` 已将表格批注绑定到加载版本（D04）。这 15 项改列局部，保留剩余验收要求。S12 的自动选项刷新保护另见 `4d44bf8c8`；`097b12a43` 的附件引用修正不等于 C03 的打开方式已验。
- **首轮修正**：X04、W05、R10 新增失败反例并完成下列定向验证，按局部记录。归并时桌面共 79 项局部、104 项待核、3 项联动、10 项窄栏、2 项待定。历史截图、开发画廊和浏览器模拟不替代发布包或设备验证。

### 首轮验证记录

2026-12-30，基线 `95391ffcc` 至 `4e77603c0` 间该批目标文件无上游变动。使用主树改动、隔离 Vitest 和 Chromium 实际组件配离线数据；本批不涉及服务协议、存储或主题默认值。

| 编号 | 失败反例与通过证据 | 待验与回退边界 |
| --- | --- | --- |
| X04 | 已读 A → 慢读 B → 切回 A。迟到成功不再改写正文，迟到错误不再显示；重试和同路径旧结果由 `FilePreview.test.tsx` 的 5 个用例覆盖。浏览器复验成功、失败、缓存复用和手动重试。 | 联查目录返回、安装与来源变更。只调整文件列表和缓存，不改变加载接口。 |
| W05 | 行号原先只有字色变化。`CodeSurface.test.tsx` 21 项通过；浏览器核对六主题、强制色、2,000 与 2,001 行、反向扩选和 Esc 回焦。行高仍为 22px，正文起点距行左边 60px。 | 剪贴板、真实草稿联动另验。可单独回退行号样式，不改选区协议。 |
| R10 | 目标卡缺展开语义，259 条消息的流式样例重新展开时按钮从 299px 跳到 220px。修正后展开前后均为 299px，浏览器无障碍树与键盘开合同步。六主题、五种语言分组抽查，`MessageList.test.tsx` 362 项与 `MessageList.itemBoundary.test.tsx` 3 项通过。 | 系统读屏、宿主缩放和真实跨进程会话另验。滚动校正仅限展开时同一触发器发生上移，必要时单独回退，保留内容关联和焦点。 |

## 执行总表

每个编号只维护一行。点任务名看实现入口，点“候选”看就近测试；“关联”表示仅有相关测试线索，需要补本项用例。前置是需要先稳定的行为，不阻止并行准备样例。编号只在本页内解释，不与运行时计划合并。

**待核**为先对照现状再改；**局部**为已有实现或局部验证；**联动**仅改共享层或调用方；**窄栏**只查过布局；**待定**未批准新设置；**建议**不计入桌面排期；**维护**随入口变更安排。满足[每项如何验收](#每项如何验收)后才改为“已验”，同一入口的其他任务不连带关闭。

### 首轮修正

先修文件内容、代码行号和消息折叠。F05、U01、U02 可按文件并行；选择与审批沿用同一套焦点和关闭规则。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| X04 | [技能详情与文件预览](../../desktop/src/components/market/FilePreview.tsx) | 局部 | — | 切回缓存文件后，旧请求成功或失败都不改选中行、标题和正文；检查重试、空元信息、长路径和返回筛选结果。 | [候选](../../desktop/src/components/market/FilePreview.test.tsx) |
| W05 | [代码与选区菜单](../../desktop/src/components/workspace/surfaces/CodeSurface.tsx) | 局部 | — | 行号焦点与选区可同时识别，行高不变；对照 2,000 / 2,001 行、长行、反向扩选、Esc 回焦和引用原文。 | [候选](../../desktop/src/components/workspace/surfaces/CodeSurface.test.tsx) |
| R10 | [虚拟列表与局部异常](../../desktop/src/components/chat/MessageList.tsx) | 局部 | — | 目标卡键盘开合后焦点与展开状态一致；长历史反复开合、媒体迟到和流式更新不跳位，单条异常不影响其余消息。 | [候选](../../desktop/src/components/chat/MessageList.test.tsx) |
| H05 | [审批停靠与轮次差异](../../desktop/src/components/chat/MobileApprovalDock.tsx) | 局部 | U01、E05 | 验证拒绝理由触发键的实际命中区，保持紧凑外观并扩展触控。提交中禁用，切待办清空旧理由，异端已决定时停止提交。 | [候选](../../desktop/src/components/chat/MobileApprovalDock.test.tsx) |
| F05 | [焦点、浮层与键盘](../../desktop/src/hooks/useDismissable.ts) | 局部 | — | 弹窗嵌套菜单只注册一套关闭与回焦逻辑。用 Tab、Esc、点外、输入法、锚点移除和窗口缩小复验；见 08.7 的迁移条件。 | [候选](../../desktop/src/hooks/useDismissable.test.tsx) |
| U01 | [文字按钮 · Button](../../desktop/src/components/ui/Button.tsx) | 局部 | — | 对 10 处普通动作候选区分文字、链接和图标。长标签能换行，忙态不跳位或重复提交；保留真实链接及领域语义。 | [候选](../../desktop/src/components/ui/Button.test.tsx) |
| U02 | [图标按钮 · IconButton](../../desktop/src/components/ui/IconButton.tsx) | 局部 | — | 侧栏、媒体与告警的图标不放大；独立校准点击区、焦点、提示与读屏名，非悬停时也能发现操作。 | [候选](../../desktop/src/components/ui/IconButton.test.tsx) |
| U10 | [文本选择 · SelectField](../../desktop/src/components/ui/SelectField.tsx) | 局部 | F05 | 按 44 处调用复核唯一原生字段；新建任务的 8 种频率中，Esc 只取消当次选择，键盘、系统回退和触屏均可用。 | [候选](../../desktop/src/components/ui/SelectField.test.tsx) |
| U11 | [复合选择 · Dropdown](../../desktop/src/components/ui/Dropdown.tsx) | 局部 | F05 | 按 14 处调用复核图标和描述对齐，短菜单才轻透，长列表实底滚动；键入仅定位，确认才提交。另核 08.2。 | [候选](../../desktop/src/components/ui/Dropdown.test.tsx) |
| C03 | [附件与拖入](../../desktop/src/components/chat/AttachmentGallery.tsx) | 局部 | U02 | 分开文件主操作与打开方式箭头；验证拖离不丢草稿、重选只添加一次，菜单关闭后回到箭头。 | [候选](../../desktop/src/components/chat/AttachmentGallery.test.tsx) |
| C13 | [语音录制与校正](../../desktop/src/features/voiceInput/VoiceInputButton.tsx) | 待核 | U02 | 用离线麦克风拒绝样例量取关闭键热区；保持 14px 图形，扩展命中区，核对两种告警底色、录制释放与失败草稿。 | [候选](../../desktop/src/features/voiceInput/VoiceInputButton.test.tsx) |
| E05 | [命令审批与定位](../../desktop/src/components/chat/PermissionDialog.tsx) | 局部 | F05 | 并排说明命令、影响范围和实际可用的允许与拒绝选项。对照界面与协议：过期、异端已处理或结果未知不重复决定。 | [关联](../../desktop/src/components/chat/chatBlocks.test.tsx) |

### 控件和主题

纯白下核对输入、按压、焦点与选中，再对照其余五套主题和自定义配色。只在实际调用方需要时补组件变体。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| F01 | [基准场景与组件陈列](../../desktop/src/dev/ComponentGallery.tsx) | 局部 | — | 在产品页和画廊固定同一批真实长度样本：空、长、禁用、等待、失败、窄窗。分开记录截图出处，新增原语不能只在画廊出现。 | [关联](../../desktop/src/__tests__/componentReachability.test.ts) |
| F02 | [六主题与自定义覆盖](../../desktop/src/theme/globals.css) | 局部 | F01 | 增加首帧与应用后截图配对；六套主题逐一切换，叠加极浅和极深强调色，验证预览、撤销与切窗后不留旧色。 | [候选](../../desktop/src/theme/contrast.test.ts) |
| F06 | [字形、图标与五语言](../../desktop/src/i18n/locales/zh.ts) | 局部 | F01 | 用相同长标题比对五语路径、说明、单位和图标对齐；统一描边与数字基线，窄列先换行，不缩小关键文字。 | [关联](../../desktop/src/i18n/locales.test.ts) |
| F07 | [执行状态的共同语言](../../desktop/src/lib/sessionAttention.ts) | 局部 | F01 | 把同一混合状态样例送到会话、任务和团队。只共用同义状态的显示，不合并本地生命周期；多状态时先露出等待决定与失败。 | [候选](../../desktop/src/lib/sessionAttention.test.ts) |
| U03 | [复制 · CopyButton](../../desktop/src/components/ui/CopyButton.tsx) | 待核 | U02 | 对齐代码块与消息底部复制键；空闲、成功、剪贴板拒绝均占同一槽，重复操作不让旧定时器清掉新反馈。 | [关联](../../desktop/src/components/chat/chatBlocks.test.tsx) |
| U12 | [分段切换 · SegmentedControl](../../desktop/src/components/ui/SegmentedControl.tsx) | 局部 | F05 | 对比轨道式、标签式和分行选项，检查方向键与禁用跳转；切视图用标签语义，改值用单选语义，保留选中轮廓。 | [候选](../../desktop/src/components/ui/SegmentedControl.test.tsx) |
| U15 | [等待图标 · Spinner](../../desktop/src/components/ui/Spinner.tsx) | 待核 | U01 | 同一操作只保留一个等待指示，换图标不改按键宽度，检查读屏状态与减少动效模式下的静态反馈。 | [候选](../../desktop/src/components/ui/Spinner.test.tsx) |
| U18 | [空白面 · EmptyState](../../desktop/src/components/ui/EmptyState.tsx) | 待核 | U01 | 在空项目、无匹配与尚未配置三类入口选各一例；只保留已有的直接下一步，清筛选不等于新建项目。 | [候选](../../desktop/src/components/ui/EmptyState.test.tsx) |
| U21 | [模态框 · Modal](../../desktop/src/components/ui/Modal.tsx) | 局部 | F05、U02 | 复核最小短窗与嵌套菜单：标题和底部按钮始终可达，内容单独滚动，关闭后回到原触发器或合理备选位置。 | [候选](../../desktop/src/components/ui/Modal.test.tsx) |
| U24 | [触屏底单 · MobileBottomSheet](../../desktop/src/components/ui/MobileBottomSheet.tsx) | 待核 | F05、U02 | 用虚拟键盘、手势返回和安全区验证底单；短内容按需收高，长内容可滚动。拖动手柄、关闭键和表单互不吞事件。 | [候选](../../desktop/src/components/ui/MobileBottomSheet.test.tsx) |
| U25 | [短提示 · Tooltip](../../desktop/src/components/ui/Tooltip.tsx) | 待核 | F05、U02 | 核对真实组件触发器转发 ref、键盘出现与 Esc 关闭；提示只能补充含义，不覆盖图标可访问名称或承载确认。 | [候选](../../desktop/src/components/ui/Tooltip.test.tsx) |
| U27 | [缩放工具 · ZoomControls](../../desktop/src/components/ui/ZoomControls.tsx) | 待核 | U02 | 把倍率读数设为稳定宽度，检查极值、适配与重置；媒体上的操作条使用实底，缩放时左右按钮不被推移。 | [候选](../../desktop/src/components/ui/ZoomControls.test.tsx) |
| F03 | [轻透与实色](../../desktop/src/theme/controls.css) | 局部 | F02、U11 | 对选区工具条做同尺寸实底与轻透对照；在密集字、差异、图片上关闭模糊，读数或边缘变差就保留实底。 | [关联](../../desktop/src/components/ui/Dropdown.test.tsx) |
| U04 | [字段框架 · Field](../../desktop/src/components/ui/Field.tsx) | 待核 | U10 | 对照必填、隐藏标题、说明与错误并存四种表单；关联可访问名称与描述，移除重复朗读，校验失败定位第一处错误。 | [候选](../../desktop/src/components/ui/Field.test.tsx) |
| U13 | [状态签与圆点 · Badge](../../desktop/src/components/ui/Badge.tsx) | 待核 | F07 | 压缩同一行重复徽章，保留状态、范围与计数的不同位置；对缺失和未知状态提供可读名称。 | [候选](../../desktop/src/components/ui/Badge.test.tsx) |
| U14 | [进度 · Progress](../../desktop/src/components/ui/Progress.tsx) | 待核 | F07 | 用确定进度、未知进度和失败重试校准轨道；无可信总数不报百分比，减弱动效后仍知道是否在进行。 | [候选](../../desktop/src/components/ui/Progress.test.tsx) |
| U16 | [骨架 · Skeleton](../../desktop/src/components/ui/Skeleton.tsx) | 待核 | F06 | 让骨架对齐真实标题、头像与行高；慢加载和刷新时比较占位与首行位置，取消无意义的整页扫光。 | [候选](../../desktop/src/components/ui/Skeleton.test.tsx) |
| U20 | [独立容器 · Card](../../desktop/src/components/ui/Card.tsx) | 待核 | F02 | 盘点卡片直接调用者。独立对象留外框，连续列表改成同一边界和分隔线；减少内外双边框，不抹掉选择与拖动边界。 | [候选](../../desktop/src/components/ui/Card.test.tsx) |
| U22 | [操作对话框 · ActionDialog](../../desktop/src/components/ui/ActionDialog.tsx) | 待核 | U21、U01 | 分离主提交、次动作和取消的加载态；长文案换行时不遮最后一个字段，失败可修正，不依赖整窗禁用。 | [关联](../../desktop/src/components/ui/Modal.test.tsx) |
| U26 | [文件类型 · FileTypeIcon](../../desktop/src/components/ui/FileTypeIcon.tsx) | 待核 | F06 | 在文件树、附件和差异中对比同一组文件与未知扩展名；状态标识独立于文件种类，深色下仍有足够边缘。 | [候选](../../desktop/src/components/ui/FileTypeIcon.test.tsx) |
| U28 | [可缩放图像 · ZoomableImage](../../desktop/src/components/ui/ZoomableImage.tsx) | 待核 | U27 | 验证滚轮、键盘、拖拽、双击与切图；保留宽高比，限制移出边界，透明图与加载失败都有清楚背景。 | [候选](../../desktop/src/components/ui/ZoomableImage.test.tsx) |
| B01 | [品牌印记](../../desktop/src/components/composite/BrandSeal.tsx) | 待核 | F02 | 在新会话和设置空态核查现有品牌图形的占位，避免加载抖动和重复装饰；不同主题不对原素材加滤镜。 | [候选](../../desktop/src/components/composite/BrandSeal.test.tsx) |
| B03 | [打开方式](../../desktop/src/components/composite/OpenWithMenu.tsx) | 待核 | U11、U02 | 联查附件与工作区的打开方式菜单，复用目标排序和回焦，未安装与启动失败给出不同提示，不重复打开文件。 | [候选](../../desktop/src/components/composite/OpenWithMenu.test.tsx) |
| U05 | [单行输入 · Input](../../desktop/src/components/ui/Input.tsx) | 局部 | U04 | 逐项核对单位、尾部操作、密码显隐、只读和禁用。只读能选择文字；数字编辑的中间态不可被即时格式化吞掉。 | [候选](../../desktop/src/components/ui/Input.test.tsx) |
| U06 | [多行输入 · TextArea](../../desktop/src/components/ui/TextArea.tsx) | 联动 | U04 | 检查长提示与审批理由的多行槽位，把末行、滚动条和操作区分开。记忆与任务编辑器只取相同笔触，不强换专用输入协议。 | [候选](../../desktop/src/components/ui/TextArea.test.tsx) |
| U08 | [复选 · Checkbox](../../desktop/src/components/ui/Checkbox.tsx) | 局部 | U04 | 用全选、半选和无权限列表对照，点击文字只变化一次，辅助操作不改变勾选，强制色仍能辨别半选。 | [候选](../../desktop/src/components/ui/Checkbox.test.tsx) |
| U09 | [开关 · Switch](../../desktop/src/components/ui/Switch.tsx) | 局部 | U04 | 给即时生效项核对滑钮位置、键盘切换、提交失败恢复与说明行换行；需要二次确认的动作不改成开关。 | [候选](../../desktop/src/components/ui/Switch.test.tsx) |
| U17 | [加载面 · LoadingState](../../desktop/src/components/ui/LoadingState.tsx) | 待核 | U15、U16 | 将首次加载与局部刷新分开，已有结果留在原位，变化的区域单独标忙，消除空页和加载页交替闪动。 | [候选](../../desktop/src/components/ui/LoadingState.test.tsx) |
| U23 | [确认对话框 · ConfirmDialog](../../desktop/src/components/ui/ConfirmDialog.tsx) | 联动 | U22 | 让风险描述直接点名对象、范围与后果；取消无副作用，默认焦点不诱导破坏性选择，跨对象切换必须重新确认。 | [关联](../../desktop/src/components/ui/Modal.test.tsx) |
| B04 | [目标图标](../../desktop/src/components/composite/TargetIcon.tsx) | 待核 | B03 | 核对图标缺失、异步到达和同名编辑器；图形宽度固定，实际目标由名称和标识决定，不靠图标推断。 | [候选](../../desktop/src/components/composite/TargetIcon.test.tsx) |
| U07 | [搜索 · SearchField](../../desktop/src/components/ui/SearchField.tsx) | 联动 | F05、U05 | 搜索槽统一清空键、范围和快捷键位置；对照全局搜索、页内查找及地址栏，用中文选词和 Escape 验证不会误跳转。 | [候选](../../desktop/src/components/ui/SearchField.test.tsx) |
| U19 | [失败面 · ErrorState](../../desktop/src/components/ui/ErrorState.tsx) | 待核 | U01、U17 | 让错误贴住失败对象，区分可重试、无权限、数据不完整；部分失败保留其余数据，按钮连按不重复请求。 | [候选](../../desktop/src/components/ui/ErrorState.test.tsx) |
| B02 | [目录选择与最近项目](../../desktop/src/components/composite/DirectoryPicker.tsx) | 待核 | U07、U21 | 根目录、面包屑和目录行保留导航行为。长路径显示尾段，进入子目录与确认当前路径分开，关闭回焦且不改原选择。 | [候选](../../desktop/src/components/composite/DirectoryPicker.test.tsx) |

### 导航与会话

按新建、输入、阅读、执行和返回验收。长内容用实底，摘要就近显示耗时与操作，避免卡片层层嵌套。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| R08 | [音视频播放](../../desktop/src/components/chat/InlineVideoGallery.tsx) | 待核 | F05 | 对照播放、拖动时间轴、音量和键盘操作；隐藏页暂停或清理按原策略执行，无法播放时保留原位错误与出口。 | [候选](../../desktop/src/components/chat/InlineVideoGallery.test.tsx) |
| N01 | [窗口框架与侧栏拖动](../../desktop/src/components/layout/AppShell.tsx) | 局部 | F02、F05 | 实测左右侧栏、拖动极值、折叠和分屏；保留当前默认与用户栏宽，仅将较窄尺寸用作对照，不重置已存偏好。 | [候选](../../desktop/src/components/layout/AppShell.test.tsx) |
| C04 | [添加能力与建议行](../../desktop/src/components/chat/ComposerCapabilityMenu.tsx) | 局部 | U11 | 分清选择已有能力、查看说明、主动安装三种动作；核查搜索变更、安装失败、重复按键和菜单关闭后的草稿。 | [候选](../../desktop/src/components/chat/ComposerCapabilityMenu.test.tsx) |
| C08 | [角色与团队选择](../../desktop/src/components/chat/AgentProfileChip.tsx) | 待核 | U12、U24 | 角色、团队和精简模式只显示当前有效值；验证受限选项与已有草稿，选择本身不启动任务。 | [候选](../../desktop/src/components/chat/AgentProfileChip.test.tsx) |
| C10 | [权限模式与自动模式说明](../../desktop/src/components/controls/PermissionModeSelector.tsx) | 局部 | F05、E05 | 验证权限短菜单、自动模式说明和高风险确认逐层返回；高亮不改变模式，取消不写入，触屏底单保留同等选择。 | [候选](../../desktop/src/components/controls/PermissionModeSelector.test.tsx) |
| R04 | [正文排版与 HTML 片段](../../desktop/src/components/markdown/MarkdownRenderer.tsx) | 待核 | F06 | 统一正文、标题、引用、列表、内联代码和表格的段落节奏；宽表只在自身滚动，保留原 HTML 限制与链接行为。 | [候选](../../desktop/src/components/markdown/MarkdownRenderer.test.tsx) |
| N02 | [标题栏、标签与窗口键](../../desktop/src/components/layout/TabBar.tsx) | 局部 | N01、U02 | 用长标签、拖动和溢出菜单检查活动页与正文接缝；右键对象移除后不再能误关邻页，原生窗控另做宿主核验。 | [候选](../../desktop/src/components/layout/TabBar.test.tsx) |
| N10 | [页面保活与工作区标题插槽](../../desktop/src/components/layout/ContentRouter.tsx) | 局部 | N01 | 切换会话、终端和网页，检查隐藏页不会夺焦或重建，工作区标题只反映当前页，滚动、草稿与连接保持。 | [候选](../../desktop/src/components/layout/ContentRouter.test.tsx) |
| C06 | [斜杠命令与本地检查器](../../desktop/src/components/chat/SlashCommandMenu.tsx) | 待核 | C04 | 统一斜杠列表和二级说明面板的搜索、返回与滚动；查看技能或 MCP 信息不自动执行命令，设置跳转保留原草稿。 | [候选](../../desktop/src/components/chat/SlashCommandMenu.test.tsx) |
| C11 | [上下文用量](../../desktop/src/components/chat/ContextUsageIndicator.tsx) | 待核 | U13、U14 | 缺数据、接近上限与正在计算用不同表述；展开明细后逐项核对合计、未知值与关闭回焦。 | [候选](../../desktop/src/components/chat/ContextUsageIndicator.test.tsx) |
| R05 | [代码块与流程图](../../desktop/src/components/chat/CodeViewer.tsx) | 待核 | R04、U03 | 区分源代码、渲染图和失败回退。复制只取代码；流程图异步出现不移动相邻轮次，长行水平滚动可达。 | [候选](../../desktop/src/components/chat/CodeViewer.test.tsx) |
| R06 | [图片读取与行内缩略图](../../desktop/src/components/chat/AuthedImage.tsx) | 待核 | U28 | 将附件、工具结果及正文图片做同一组坏图和迟到测试；保留宽高比、分组索引与独立回焦，再决定是否共享入口。 | [候选](../../desktop/src/components/chat/AuthedImage.test.tsx) |
| R11 | [消息里的事件与选区](../../desktop/src/components/chat/MessageList.tsx) | 待核 | R10、F03 | 在目标事件、压缩和记忆消息上复测展开记忆与选区操作；焦点环、处理状态、文字选区互不覆盖，滚动时短菜单跟随或退出。 | [候选](../../desktop/src/components/chat/MessageList.test.tsx) |
| R12 | [可打开的产物与会话链接](../../desktop/src/components/chat/AssistantOutputTargetCard.tsx) | 待核 | B03、U26 | 文件名、类型、路径和打开动作分列；菜单与主操作独立，检查失效目标、同名文件与关联会话返回。 | [候选](../../desktop/src/components/chat/AssistantOutputTargetCard.test.tsx) |
| N03 | [导航的当前项与批选](../../desktop/src/components/layout/Sidebar.tsx) | 局部 | N01、U05 | 区分当前、批选、置顶与活动；长项目名与时间并排核宽，用中文重命名、失焦和保存失败复核草稿。 | [候选](../../desktop/src/components/layout/Sidebar.test.tsx) |
| N07 | [跨标签待办定位](../../desktop/src/components/layout/SessionAttentionMark.tsx) | 待核 | N02、F07 | 待确认比运行状态更醒目；标签被挤出时仍能依次定位待办，清空后入口不再指向旧会话。 | [候选](../../desktop/src/components/layout/SessionAttentionMark.test.tsx) |
| N12 | [会话标题与工作区切换](../../desktop/src/pages/ActiveSession.tsx) | 局部 | N02、N10 | 在长标题、工作区并排和轨迹切换时验证列起点；保留目标来源、视图选中与返回焦点，不让次要信息挤走主操作。 | [候选](../../desktop/src/pages/ActiveSession.test.tsx) |
| R07 | [生成结果与大图浏览](../../desktop/src/components/chat/ImageGenerationBlock.tsx) | 待核 | R06 | 分开生成中、失败、成图和历史批次；多图前后切换、缩放和关闭后返回原缩略图，不改变消息顺序。 | [候选](../../desktop/src/components/chat/ImageGenerationBlock.test.tsx) |
| E06 | [计划预览与授权](../../desktop/src/components/chat/PlanModePreview.tsx) | 局部 | E05、U23 | 让计划原文、反馈和执行模型各自可见；提交中锁选择，明确失败才恢复原草稿，结果不明保持锁定并核实。 | [关联](../../desktop/src/components/chat/PlanModePermissionDialog.test.tsx) |
| E07 | [提问与补充回答](../../desktop/src/components/chat/AskUserQuestion.tsx) | 局部 | E05、U08 | 用多题、单选、多选、自填和附件验证分步导航；返回保留答案，选词不提交，超时与已提交不可再次发送。 | [候选](../../desktop/src/components/chat/AskUserQuestion.test.tsx) |
| N04 | [项目历史与任务分组](../../desktop/src/components/layout/ProjectSessionList.tsx) | 局部 | N03 | 核对项目视图和任务视图的时间列、末页加载、恢复与空分组。分页、重命名返回时保持滚动与当前行。 | [候选](../../desktop/src/components/layout/Sidebar.test.tsx) |
| N08 | [全局搜索](../../desktop/src/components/search/GlobalSearchModal.tsx) | 局部 | U07、U21 | 检查分组结果、键盘当前行与文字命中三种标记；空查询、延迟返回、打开目标并回到搜索时保留正确上下文。 | [候选](../../desktop/src/components/search/GlobalSearchModal.test.tsx) |
| N09 | [页内查找](../../desktop/src/components/search/FindInPageModal.tsx) | 局部 | U07 | 保留匹配序号和返回位置。窄屏避开命中行；验证中文选词、零匹配、跨界循环和焦点恢复。 | [候选](../../desktop/src/components/search/FindInPageModal.test.tsx) |
| N11 | [新会话与最近会话](../../desktop/src/pages/EmptySession.tsx) | 局部 | N03、B01 | 对照首次使用、有最近项目、开始输入与拖入附件。收拢装饰时不改变光标位置，最近会话仍按原规则排序。 | [候选](../../desktop/src/pages/EmptySession.test.tsx) |
| N05 | [项目打开与编辑](../../desktop/src/components/layout/OpenProjectMenu.tsx) | 待核 | B02、N03 | 核主目录与多附加目录的选择、冲突、移除和取消；编辑中切项目不能把上一个路径写入新项目。 | [候选](../../desktop/src/components/layout/OpenProjectMenu.test.tsx) |
| N06 | [归档与恢复](../../desktop/src/components/layout/ArchivedSessionsPanel.tsx) | 待核 | N04、U23 | 归档与恢复留在对象所在行，长列表里验证右键、恢复失败、最后一项移走和重新定位焦点。 | [候选](../../desktop/src/components/layout/ArchivedSessionsPanel.test.tsx) |
| C01 | [聊天编辑器与工具条](../../desktop/src/components/chat/ChatInput.tsx) | 局部 | N11、U06 | 验既有与新会话的草稿、长提及、附件和文件拖入；工具条先换行，内层始终实底，输入外沿不能吃掉可编辑高度。 | [候选](../../desktop/src/components/chat/ChatInput.test.tsx) |
| C07 | [项目与工作树](../../desktop/src/components/chat/ProjectContextChip.tsx) | 待核 | B02、U11 | 拆清项目、分支与新工作树三种选择；长路径显示尾段，创建分支失败能回到原菜单，切换项目同步核对草稿归属。 | [候选](../../desktop/src/components/chat/ProjectContextChip.test.tsx) |
| C02 | [富文本提及与光标](../../desktop/src/components/chat/MentionComposer.tsx) | 待核 | C01 | 用中文选词、粘贴、跨行删除、撤销和提及插入实测光标；候选切换不提前发送，结构化引用与可见文本保持对应。 | [关联](../../desktop/src/components/chat/composerEditor.test.ts) |
| C09 | [运行时、模型与推理强度](../../desktop/src/components/controls/CliRuntimeSelector.tsx) | 局部 | C01、U11 | 核对模型与推理强度分段入口的独立禁用、键盘和回焦。工具条负责让位，锁定模型不改默认服务商或其他会话。 | [候选](../../desktop/src/components/controls/CliRuntimeSelector.test.tsx) |
| C12 | [草稿优化、取消与撤回](../../desktop/src/components/chat/DraftActionButton.tsx) | 待核 | C01 | 优化中保留原草稿，区分取消、撤销和应用。用户继续输入或切会话后，过期结果不得覆盖现有内容。 | [关联](../../desktop/src/components/chat/ChatInput.test.tsx) |
| R01 | [用户消息与回复](../../desktop/src/components/chat/UserMessage.tsx) | 局部 | C01 | 比对短消息、多段回复、引用和混合附件的左右起点；回复不套卡，内容换行或重播历史时保留原阅读宽度。 | [候选](../../desktop/src/components/chat/UserMessage.test.tsx) |
| C05 | [引用候选与详情](../../desktop/src/components/chat/ComposerReferenceMenu.tsx) | 局部 | C02、C04 | 让候选名称、来源和预览对应同一结果；连续输入时过期详情不能覆盖新焦点，取消不插入引用。 | [候选](../../desktop/src/components/chat/ComposerReferenceMenu.test.tsx) |
| R02 | [消息操作与完成时间](../../desktop/src/components/chat/MessageActionBar.tsx) | 待核 | U03、R01 | 将时间、耗时和操作排在同一辅助行；键盘和触屏也能发现复制、编辑及更多，出现反馈不推动正文。 | [候选](../../desktop/src/components/chat/ChatDetailActions.test.tsx) |
| R09 | [会话位置与轮次导航](../../desktop/src/components/chat/ConversationNavigator.tsx) | 待核 | N12、R01 | 验证三种导航宽度、阅读历史时到来新消息、切回到底部及键盘跳轮；导航与当前轮次一致，末行不被覆盖。 | [候选](../../desktop/src/components/chat/ConversationNavigator.test.tsx) |
| R13 | [旁问与连接提示](../../desktop/src/components/sideChat/SideChatSurface.tsx) | 待核 | R01、U19 | 用旁问、过期会话及重连失败并排比对归属；提示贴在受影响会话内，恢复不重发已接受操作。 | [候选](../../desktop/src/components/sideChat/SideChatSurface.test.tsx) |
| E01 | [工具时间线与分组](../../desktop/src/components/chat/ActivityGroup.tsx) | 局部 | F07、R01 | 桌面摘要保持按内容收宽；用嵌套执行、失败与等待混合样例核对优先级、耗时和展开记忆，触摸区不跟视觉高度缩小。 | [候选](../../desktop/src/components/chat/ActivityGroup.test.tsx) |
| R03 | [编辑重发与回退确认](../../desktop/src/components/chat/UserMessageEditor.tsx) | 待核 | R02、U23 | 在原消息位置展示修改、受影响轮次与回退范围；检查点缺失时解释不可用，不把未确认重发当成成功。 | [候选](../../desktop/src/components/chat/UserMessageEditor.test.tsx) |
| E02 | [工具节点与结构化输出](../../desktop/src/components/chat/ToolCallBlock.tsx) | 局部 | E01、U03 | 分别检查命令、文件、图片、结构化输入及长输出的标题、复制与折叠；无详情时不提供假展开入口。 | [关联](../../desktop/src/components/chat/ToolCallBlock.timeline.test.tsx) |
| E03 | [思考、流式与任务摘要](../../desktop/src/components/chat/ThinkingBlock.tsx) | 待核 | E01、R10 | 将思考、流式内容和任务摘要的更新限制在对应区段；展开后新片段不抢焦点，减少动效时保留阶段文字。 | [候选](../../desktop/src/components/chat/ThinkingBlock.test.tsx) |
| E08 | [活动摘要与后台输出](../../desktop/src/components/activity/SessionActivityButton.tsx) | 局部 | F07、E01 | 让会话、成员、执行与后台任务行共用对齐方式，不共用状态机。检查长输出、停止失败、重新打开与原任务对应。 | [候选](../../desktop/src/components/activity/SessionActivityPanel.test.tsx) |
| E04 | [会话内差异与本轮改动](../../desktop/src/components/chat/DiffViewer.tsx) | 待核 | E02、W05 | 明确单轮改动、当前工作区和回退清单的来源；空文件、删除、旧快照不可混淆，打开文件与撤销互不冒泡。 | [候选](../../desktop/src/components/chat/DiffViewer.test.tsx) |
| E09 | [工作流保存](../../desktop/src/components/chat/WorkflowSavePanel.tsx) | 待核 | E02、U22 | 保存前明确工作流名称、来源和作用域；取消不保存，重复提交只处理一次，失败时原填写内容可改。 | [候选](../../desktop/src/components/chat/WorkflowSavePanel.test.tsx) |

### 工作区与文档

先稳定分栏、标签与文件标识，再验证选区、批注和跳转。切换材质或字号不能改写原文、坐标和来源版本。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| W01 | [工作区入口与分隔条](../../desktop/src/components/workbench/WorkspaceSurface.tsx) | 待核 | N10、F05 | 在对话、文件、审查并排时量取分隔条实际热区；支持拖动与键盘，窄窗让出阅读空间且不覆盖保存的宽度。 | [候选](../../desktop/src/components/workbench/WorkspaceSurface.test.tsx) |
| W02 | [工作区标签与添加菜单](../../desktop/src/components/workbench/WorkspaceTabStrip.tsx) | 待核 | W01、U11 | 让活动标签与内容连通，添加菜单随锚点翻转；超长文件名、溢出滚动、关闭和恢复不误伤相邻标签。 | [候选](../../desktop/src/components/workbench/WorkspaceTabStrip.test.tsx) |
| W03 | [文件树与侧栏](../../desktop/src/components/workbench/WorkspaceTreeSidebar.tsx) | 待核 | W01、U26 | 区分当前文件、可展开目录、键盘焦点和变更标记；验深层目录、折叠后定位、长路径和懒加载失败。 | [候选](../../desktop/src/components/workbench/WorkspaceTreeSidebar.test.tsx) |
| W04 | [文件头与更新提示](../../desktop/src/components/workbench/WorkspaceFileTab.tsx) | 待核 | W03、B03 | 文件标题保留末段，过期、刷新与打开方式靠近来源；快速切文件后旧响应和旧提示不能覆盖新标签。 | [候选](../../desktop/src/components/workbench/WorkspaceFileTab.test.tsx) |
| W09 | [终端标签与渲染面](../../desktop/src/components/workbench/WorkspaceTerminalTab.tsx) | 待核 | W02、N10 | 对照终端连接、断开、重连和切页；字号、缩放和分屏后字符格不裁切，菜单和查找不截获终端组合键。 | [候选](../../desktop/src/components/workbench/WorkspaceTerminalTab.test.tsx) |
| W10 | [网页地址栏与访客层](../../desktop/src/components/workbench/WorkspaceBrowserTab.tsx) | 局部 | W02、U07 | 复用已验地址栏与查找结果，补桌面宿主的历史选择、访客层遮挡、标签切换、真实回焦与取消输入。 | [候选](../../desktop/src/components/workbench/WorkspaceBrowserTab.test.tsx) |
| W08 | [Markdown 与图片预览](../../desktop/src/components/workspace/surfaces/MarkdownSurface.tsx) | 待核 | W04、U28 | 阅读、源码与图片工具置于内容外。切模式后复核滚动、透明图边缘、长表格和当前文件名。 | [候选](../../desktop/src/components/workspace/surfaces/MarkdownSurface.test.tsx) |
| W11 | [网页选取、编辑气泡与截图](../../desktop/src/components/workbench/WorkspaceBrowserSelectionBar.tsx) | 待核 | W10、F03 | 用不同页面缩放和滚动位置检查选框、气泡、截图区域与定位；取消恢复原页，说明文本保持实底。 | [候选](../../desktop/src/components/workbench/WorkspaceBrowserSelectionBar.test.tsx) |
| W12 | [浏览活动与独立观察窗](../../desktop/src/components/workspace/BrowserActivityCard.tsx) | 待核 | W10 | 检查浏览活动卡与独立观察窗的实时、断开、失控和只读；量取点击坐标映射，控制不可用时不发送输入。 | [候选](../../desktop/src/components/workspace/BrowserActivityCard.test.tsx) |
| D01 | [阅读器外壳与工具条](../../desktop/src/components/workspace/surfaces/document/DocumentSurface.tsx) | 待核 | W04、U27 | 对齐页码、文件名、缩放和适配，窄栏先缩路径不缩按钮；工具条不盖住第一行，适配只改变画布。 | [候选](../../desktop/src/components/workspace/surfaces/document/DocumentSurface.test.tsx) |
| D02 | [PDF 分页与文字层](../../desktop/src/components/workspace/surfaces/document/PdfSurface.tsx) | 待核 | D01 | 比较跨页选择、缩放、跳页和重渲染后的文字层与批注位置；纸页保留原色，外部台面随主题变化。 | [候选](../../desktop/src/components/workspace/surfaces/document/PdfSurface.test.tsx) |
| D03 | [DOCX 预览](../../desktop/src/components/workspace/surfaces/document/DocxSurface.tsx) | 待核 | D01 | 用长段落、内嵌图片和宽表验证原排版与页面适配，超出支持范围给出限制；关闭后释放文档资源。 | [候选](../../desktop/src/components/workspace/surfaces/document/DocxSurface.test.tsx) |
| D04 | [工作表网格与选区](../../desktop/src/components/workspace/surfaces/document/SpreadsheetSurface.tsx) | 局部 | D01 | 让活动格、选区和合并范围使用不同轮廓；复用已落地的表格版本保护，重测跨表切换、文件替换和旧批注失效，不重写加载器。 | [候选](../../desktop/src/components/workspace/surfaces/document/SpreadsheetSurface.test.tsx) |
| D06 | [选区批注与加入会话](../../desktop/src/components/workspace/surfaces/document/DocumentAnnotation.tsx) | 待核 | D01、W05 | 对照页码、原文引用和单元格范围；选择后换页、切表或文件更新时确认指向原版本，添加到草稿不等于发送。 | [候选](../../desktop/src/components/workspace/surfaces/document/SpreadsheetSurface.test.tsx) |
| D07 | [文档故障隔离](../../desktop/src/components/workspace/surfaces/document/DocumentFailure.tsx) | 待核 | D01、U19 | 在两个标签同时打开时制造损坏或超限文档；仅替换失败阅读面，重试、关闭或外部打开不影响另一标签。 | [候选](../../desktop/src/components/workspace/surfaces/document/DocumentFailure.test.tsx) |
| D05 | [分隔文本与源文件](../../desktop/src/components/workspace/surfaces/document/DelimitedSource.tsx) | 待核 | D04 | 验证表格与源文本来回切换，包含不同分隔符、空值和多行字段，源文本保留原换行并可局部横滚。 | [关联](../../desktop/src/components/workspace/surfaces/document/SpreadsheetSurface.test.tsx) |
| W06 | [审查来源与文件索引](../../desktop/src/components/workbench/WorkspaceReviewTab.tsx) | 待核 | W03、E04 | 对照不同审查来源的路径、增删统计与过期提示，切筛选和刷新后保留有效选择；批量动作清楚列出范围。 | [候选](../../desktop/src/components/workbench/WorkspaceReviewTab.test.tsx) |
| W07 | [差异正文与评论](../../desktop/src/components/workspace/WorkspaceDiffSurface.tsx) | 待核 | W06、U01 | 验统一差异、左右对照与跨行批注；仅评估提交键迁移。保持双侧行号、原选区和请求版本，变化后不把批注提交到新位置。 | [候选](../../desktop/src/components/workspace/WorkspaceDiffSurface.test.tsx) |

### 定时与团队

任务与团队可以并行。用同名不同运行、保存中切换、失败重试和历史回放验证归属，保留各自状态机。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| T03 | [新建与编辑任务](../../desktop/src/components/tasks/NewTaskModal.tsx) | 局部 | U10、U21 | 复验编辑中的异步保存、关闭、切连接和通知失败；必填项、项目与权限同时可见，未保存草稿不能被迟到回执清空。 | [候选](../../desktop/src/components/tasks/NewTaskModal.test.tsx) |
| T01 | [任务总览与空态](../../desktop/src/pages/ScheduledTasks.tsx) | 待核 | N01、U18 | 对比空列表、有任务与加载失败；创建入口和任务数量位置稳定，刷新时保留旧列表与焦点。 | [关联](../../desktop/src/components/tasks/TaskRow.test.tsx) |
| T04 | [日期与周期选择](../../desktop/src/components/tasks/DayOfWeekPicker.tsx) | 局部 | T03 | 在 8 种频率中切入月末、指定星期、一次性和自定义表达式，检查时区、摘要与实际输入一致，保留系统时间编辑器。 | [关联](../../desktop/src/components/tasks/NewTaskModal.test.tsx) |
| G07 | [委派前的决定](../../desktop/src/components/sessionDelegation/SessionDelegationReviewBar.tsx) | 待核 | E05、U22 | 将委派前的目标、执行条件和范围压入摘要加实底详情；连续两批只确认当前批次，取消或条件缺失不触发启动。 | [候选](../../desktop/src/components/sessionDelegation/SessionDelegationReviewBar.test.tsx) |
| T02 | [任务行与安全操作](../../desktop/src/components/tasks/TaskRow.tsx) | 局部 | T01、U23 | 任务名、下一次、最近结果与启停各有固定位置；展开和行尾操作分开，验证并发修改、停用、重试与删除取消。 | [候选](../../desktop/src/components/tasks/TaskRow.test.tsx) |
| T05 | [运行记录抽屉](../../desktop/src/components/tasks/TaskRunsPanel.tsx) | 待核 | T02、U22 | 运行历史按时间定位，抽屉内区分摘要、长输出与错误；滚动分页、加载失败和重新进入均不串任务。 | [候选](../../desktop/src/components/tasks/TaskRunsPanel.test.tsx) |
| G01 | [团队入口与计划](../../desktop/src/components/agentTeams/AgentTeamsSummary.tsx) | 局部 | F07、E06 | 团队摘要和报告入口先局部对齐；计划里的成员选择不影响批选，未启动、审批中与已结束各有实际可用操作。 | [候选](../../desktop/src/components/agentTeams/AgentTeamsSummary.test.tsx) |
| G02 | [工作台与回放](../../desktop/src/components/agentTeams/AgentTeamsWorkbench.tsx) | 局部 | G01、N10 | 分清实时工作台和历史回放，保留回放专用时间轴；收起通信区后回焦触发器，切会话不串成员或播放进度。 | [候选](../../desktop/src/components/agentTeams/AgentTeamsWorkbench.test.tsx) |
| G03 | [协作画布](../../desktop/src/components/agentTeams/AgentTeamsCanvas.tsx) | 局部 | G02 | 测密集节点、长名称、平移和缩放，成员、连线与状态各有清楚层级；选择节点只更新相应检查器。 | [候选](../../desktop/src/components/agentTeams/AgentTeamsCanvas.test.tsx) |
| G04 | [通信流与成员检查](../../desktop/src/components/agentTeams/AgentTeamsCommunicationFeed.tsx) | 局部 | G02 | 搜索通信记录并切换成员，检查发送者、时间、来源和长输出；新消息抵达时不强拉回底部或重置筛选。 | [候选](../../desktop/src/components/agentTeams/AgentTeamsCommunicationFeed.test.tsx) |
| G05 | [团队运行控制与成本](../../desktop/src/components/teams/TeamRuntimeControls.tsx) | 局部 | G02、U23 | 把暂停、继续、结束和成本核对分开；按同一团队版本检查过期、部分失败和权限缺失，总额不因分组变化而改变。 | [候选](../../desktop/src/components/teams/TeamRuntimeControls.test.tsx) |
| T06 | [会话内定时任务](../../desktop/src/components/tasks/ScheduledTaskTrigger.tsx) | 待核 | T02、E01 | 把会话内任务的来源和下一次执行写在同一摘要；卡片、列表与记录交叉核对同一任务标识，手动启动需明确动作。 | [候选](../../desktop/src/components/tasks/ScheduledTaskTrigger.test.tsx) |
| G06 | [子执行与成员独立页](../../desktop/src/pages/SubagentRunPage.tsx) | 局部 | G02、R09 | 从父会话进入相邻子任务和成员，返回仍能定位来源；草稿不串会话，成员消息只送达目标，保留只读限制。 | [候选](../../desktop/src/pages/SubagentRunPage.test.tsx) |
| G08 | [委派后的同步与变更](../../desktop/src/components/sessionDelegation/DelegationActivityExtras.tsx) | 待核 | G07、E08 | 将已开始的批次归入活动区，核对目标会话、同步变化、部分失败与重新打开，管理操作不重新触发委派。 | [候选](../../desktop/src/components/sessionDelegation/DelegationActivityExtras.test.tsx) |

### 技能与连接器

区分浏览、安装与启用。先验证 X04 的文件切换，再核目录到详情的往返和安装确认。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| X01 | [目录总入口](../../desktop/src/pages/ExtensionMarket.tsx) | 待核 | U12、U07 | 对齐五类目录标题、搜索、筛选和结果起点；从引用菜单带目标进入再返回，保留来源、筛选和滚动位置。 | [候选](../../desktop/src/pages/ExtensionMarket.test.tsx) |
| X02 | [搜索、分类与来源](../../desktop/src/components/market/MarketHome.tsx) | 待核 | X01、U11 | 检查筛选器 ref、选中态及清空范围；慢响应、无结果和来源不可用分别显示，旧分类结果不得覆盖新查询。 | [候选](../../desktop/src/components/market/MarketHome.test.tsx) |
| X07 | [插件来源与管理](../../desktop/src/components/plugins/MarketplaceBrowser.tsx) | 待核 | X01、U08 | 分隔来源浏览与已装管理，版本、启用和作用域按列排好。保留批选与详情独立，停用失败后不显示假成功。 | [候选](../../desktop/src/components/plugins/MarketplaceBrowser.test.tsx) |
| X09 | [连接器目录与自定义连接](../../desktop/src/pages/Connectors.tsx) | 待核 | X01、U04 | 行尾显示连接状态与可行动作，按认证方式显示对应字段。用假凭据测试切换、取消授权和断开，错误不回显敏感值。 | [候选](../../desktop/src/pages/Connectors.test.tsx) |
| X10 | [专家浏览与详情](../../desktop/src/components/expertMarket/ExpertMarket.tsx) | 待核 | X01、U21 | 用长介绍与无头像样例核对专家列表和详情；选择开场提示后确认使用才生效，取消回到原条目。 | [候选](../../desktop/src/components/expertMarket/ExpertMarket.test.tsx) |
| X11 | [连接器专题与场景案例](../../desktop/src/components/mainStationExt/ConnectorMarket.tsx) | 局部 | X01 | 区分连接器的接入条件与场景案例的所需能力；检查空、错、受限与详情返回，查看案例不等于执行。 | [候选](../../desktop/src/components/mainStationExt/ConnectorMarket.test.tsx) |
| X03 | [技能结果与安装状态](../../desktop/src/components/market/SkillCard.tsx) | 待核 | X02、U20 | 在同名、缺图、已装和失败的条目中稳定对齐名称、作者与状态，详情热区和安装按钮互不触发。 | [候选](../../desktop/src/components/market/SkillCard.test.tsx) |
| X08 | [插件内的能力](../../desktop/src/components/plugins/PluginDetail.tsx) | 待核 | X07 | 让命令、钩子和其他能力分组呈现，长参数可查看；点击只预览不执行，卸载取消与失败不改变启用状态。 | [候选](../../desktop/src/components/plugins/PluginDetail.test.tsx) |
| X05 | [能力说明与安全报告](../../desktop/src/components/market/CapabilityPanel.tsx) | 待核 | X03、F07 | 将来源、能力、风险结论和报告证据分开；比较缺失、未检查、异常、通过四类反馈，不把未知绘制成成功。 | [候选](../../desktop/src/components/market/CapabilityPanel.test.tsx) |
| X06 | [安装确认](../../desktop/src/components/market/InstallConfirmDialog.tsx) | 待核 | X05、U23 | 在安装确认面同时列出来源、目标和影响；打开不安装，取消无变化，连点、失败重试及返回后状态按同一对象核对。 | [候选](../../desktop/src/components/market/InstallConfirmDialog.test.tsx) |

### 设置与外观

P01–P06 负责设置框架。S01–S22 对应全部 22 个设置入口，逐页核对跳转、长译文、保存失败和未提交内容。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| P02 | [分区、行与帮助](../../desktop/src/components/settings/SettingsSection.tsx) | 局部 | U04、U09 | 统一页头、分区、组与设置行的基线；把帮助和错误关联到目标控件。逐行测试长标签、双操作与保存中换行。 | [候选](../../desktop/src/components/settings/SettingsSection.test.tsx) |
| P03 | [主题工坊与独立编辑窗](../../desktop/src/pages/settings/ThemeSettings.tsx) | 局部 | F02、P02 | 将手动主题编辑与独立窗口对照；测试修改、撤销、复制、应用、取消、无效色和并发版本冲突，撤销无残留。 | [候选](../../desktop/src/features/theme/ThemeHost.test.tsx) |
| P04 | [聊天排版与缩放](../../desktop/src/pages/settings/ChatAppearanceSettings.tsx) | 局部 | P02、U05 | 对照界面缩放、聊天字号、阅读宽度与终端字号，验证键盘增减、重置、拖动预览和提交失败；不共享不同保存时机。 | [候选](../../desktop/src/components/settings/SettingsRange.test.tsx) |
| P05 | [工作台、标签与启动偏好](../../desktop/src/pages/settings/WorkbenchSettings.tsx) | 待核 | N02、P02 | 验证标签数量、恢复、启动入口和工作台偏好在切窗与重启后仍有效；未提交编辑不能被初始化回执覆盖。 | [候选](../../desktop/src/pages/settings/WorkbenchSettings.test.tsx) |
| P06 | [电源与防休眠](../../desktop/src/pages/settings/PreventSleepSettings.tsx) | 待核 | P02、U23 | 区分防休眠和完成后的系统动作；用模拟宿主检查不支持、倒计时、取消和操作失败，不执行真实关机。 | [候选](../../desktop/src/pages/settings/PreventSleepSettings.test.tsx) |
| S01 | [模型配置](../../desktop/src/pages/settings/ProviderSettings.tsx) `providers` | 局部 | P02、U01 | 在多账号列表分离激活、拖动、更多与密钥帮助。给两处外链键评估链接变体；核同 ID 上下文、代理校验和切账号草稿。 | [候选](../../desktop/src/pages/settings/ProviderSettings.test.tsx) |
| S02 | [运行时管理](../../desktop/src/pages/settings/RuntimeSettings.tsx) `runtime` | 局部 | P02、U10 | 现有改动只涉及输出风格选择器。继续整理运行时来源、版本、路径和不可用状态；用模拟探测覆盖不存在、取消及重复操作。 | [候选](../../desktop/src/pages/settings/RuntimeSettings.test.tsx) |
| S03 | [通用](../../desktop/src/pages/settings/GeneralSettings.tsx) `general` | 局部 | P02、F02 | 对照手动选择与跟随系统，检查明暗偏好、语言、侧栏、提醒和自定义主题在窄栏的组合布局；不提前添加两项待决策偏好。 | [候选](../../desktop/src/pages/settings/AppearancePicker.test.tsx) |
| S04 | [网络](../../desktop/src/pages/settings/NetworkSettings.tsx) `network` | 窄栏 | P02、U05 | 检查直连、系统与手动代理的互斥选择和焦点。对超时输入做空值、越界、步进与保存失败测试，区分三类代理作用域。 | [候选](../../desktop/src/pages/settings/NetworkTimeoutField.test.tsx) |
| S05 | [数据与存储](../../desktop/src/pages/settings/DataSettings.tsx) `data` | 局部 | P02、U23 | 对通用及数据页复用同一保留期编辑器；核过期估算、切主机和异步回滚。脱敏词表保留换行，用模拟数据验证，不清理真实记录。 | [候选](../../desktop/src/pages/settings/SessionRetentionSettings.test.tsx) |
| S06 | [语音输入](../../desktop/src/pages/settings/VoiceInputSettings.tsx) `voice` | 局部 | P02、U14 | 将模型列表、快捷键、试说与词表按操作频率分段；下载进度不推走动作，设备拒绝与不可用要能区分，不调用真实麦克风。 | [候选](../../desktop/src/pages/settings/VoiceInputSettings.test.tsx) |
| S08 | [Agents](../../desktop/src/components/settings/AgentManager.tsx) `agents` | 窄栏 | P02、U12 | 分离 Agent 行的打开、编辑、删除和作用域；推理强度显示继承值，锁定项解释原因，取消不提交配置。 | [候选](../../desktop/src/__tests__/agentsSettings.test.tsx) |
| S09 | [技能](../../desktop/src/components/skills/SkillList.tsx) `skills` | 窄栏 | P02、X04 | 检查本地技能名称、来源、可用目录和详情返回；无文件、列表切换、缓存命中时复用 X04 的一致性用例。 | [候选](../../desktop/src/__tests__/skillsSettings.test.tsx) |
| S11 | [MCP](../../desktop/src/pages/McpSettings.tsx) `mcp` | 局部 | P02、U04 | 为命令、地址、数组和键值行保留独立错误与删除对象；切换传输、项目、认证或忙态时不清空其他作用域草稿。 | [关联](../../desktop/src/__tests__/mcpSettings.test.tsx) |
| S12 | [记忆](../../desktop/src/pages/MemorySettings.tsx) `memory` | 局部 | P02、U23 | 项目、目录与文件使用分层行，搜索暂时展开，退出恢复原结构。切换、保存、失败和目标过期分别核对选中项与正文。 | [候选](../../desktop/src/__tests__/memorySettings.test.tsx) |
| S13 | [Computer Use](../../desktop/src/pages/ComputerUseSettings.tsx) `computerUse` | 窄栏 | P02、U23 | 全局开关、一次确认与系统权限分开呈现。离线检查拒绝、取消和全局禁用，不新增按应用的询问、名单或权限分支。 | [候选](../../desktop/src/pages/ComputerUseSettings.test.tsx) |
| S14 | [浏览器操作](../../desktop/src/pages/BrowserUseSettings.tsx) `browserUse` | 窄栏 | P02、U09 | 标出浏览器能力、可用性和控制范围；模拟启用失败、不可用和关闭返回，界面不得把只读观察伪装为控制权。 | [候选](../../desktop/src/pages/BrowserUseSettings.test.tsx) |
| S15 | [远程主机](../../desktop/src/pages/settings/RemoteHostSettings.tsx) `remoteHosts` | 窄栏 | P02、U19 | 区分当前主机、不可用主机和待登录主机，长地址可读。模拟切换、取消、重连和返回，旧响应不得覆盖新主机。 | [候选](../../desktop/src/pages/settings/RemoteHostSettings.test.tsx) |
| S16 | [手机连接](../../desktop/src/pages/settings/H5AccessSettings.tsx) `h5Access` | 局部 | P02、U22 | 核对连接方式、配对码、有效期和高级设置；用假数据检查过期、刷新、保存失败与换主机，未提交输入始终归属原连接。 | [候选](../../desktop/src/pages/settings/H5AccessSettings.test.tsx) |
| S17 | [IM 接入](../../desktop/src/pages/AdapterSettings.tsx) `adapters` | 局部 | P02、U04 | 按平台分区放账号、状态、配对与动作，检查八个平台的长名称和失败重试；切账号、平台和连接不得串草稿或触发外部绑定。 | [候选](../../desktop/src/pages/AdapterSettings.test.tsx) |
| S19 | [Token 用量](../../desktop/src/pages/ActivitySettings.tsx) `activity` | 窄栏 | P02、U17 | 把用量总览、时间范围、分类和分享入口分层；用同一离线数据核空值、加载失败和内容刷新，明细与分享单独验。 | [候选](../../desktop/src/pages/ActivitySettings.test.tsx) |
| S20 | [Trace](../../desktop/src/pages/TraceList.tsx) `trace` | 局部 | P02、U19 | 分开会话轨迹与 Trace 检查。复核刷新、分页失败、删除后定位、独立窗和返回；错误只影响相应区域。 | [候选](../../desktop/src/pages/TraceList.test.tsx) |
| S21 | [诊断](../../desktop/src/pages/DiagnosticsSettings.tsx) `diagnostics` | 局部 | P02、U19 | 诊断摘要与日志详情分层，保留长错误和可复制关键信息；只读检查与修复入口明确分开，用失败样例核回焦和重试。 | [关联](../../desktop/src/__tests__/diagnosticsSettings.test.tsx) |
| S22 | [关于](../../desktop/src/pages/settings/AboutSettings.tsx) `about` | 窄栏 | P02、U01 | 版本与更新状态置前，外链采用现有链接变体，展开代理后保留草稿；禁用、下载失败和返回据模拟宿主检查。 | [候选](../../desktop/src/pages/settings/AboutSettings.test.tsx) |
| P01 | [导航、搜索与落点](../../desktop/src/pages/Settings.tsx) | 窄栏 | N08、U07 | 搜索 22 个设置入口及其字段，核对当前页、匹配高亮和自动滚入；命中子区后返回原搜索，窄栏不横向溢出。 | [候选](../../desktop/src/pages/Settings.test.tsx) |
| S07 | [宠物](../../desktop/src/features/pets/PetSettings.tsx) `pets` | 局部 | P04、U24 | 检查桌宠创建方式、模板裁剪、长名称、尺寸和状态同步；静态预览与独立窗口分别验，保留现有图片和拖动行为。 | [候选](../../desktop/src/features/pets/PetSettings.test.tsx) |
| S18 | [终端](../../desktop/src/pages/TerminalSettings.tsx) `terminal` | 局部 | P04、U10 | 复核终端字体、起始 Shell 和运行中实例的区别，检查键盘步进、无效路径与长命令；不改变活动终端字符格。 | [候选](../../desktop/src/pages/TerminalSettings.test.tsx) |
| S10 | [插件](../../desktop/src/components/plugins/PluginList.tsx) `plugins` | 窄栏 | P02、X07 | 将插件管理入口与已装列表对齐。切来源、批量勾选、打开详情和返回后复核范围、版本与操作状态。 | [关联](../../desktop/src/__tests__/pluginsSettings.test.tsx) |

### 复杂配置与确认

只用离线数据、临时目录和假凭据。先看范围与差异，再确认执行；已接受或结果不明时不得重复提交。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| V01 | [账号登录与风险说明](../../desktop/src/components/settings/ChatGPTOfficialLogin.tsx) | 待核 | S01、U22 | 各登录方式共用等待、取消和到期布局，风险说明单独确认；用离线回调模拟拒绝、迟到和切账号，不发生真实登录。 | [候选](../../desktop/src/components/settings/ChatGPTOfficialLogin.test.tsx) |
| V02 | [官方渠道与凭据](../../desktop/src/components/settings/EchoFlowAPIOfficialLogin.tsx) | 待核 | S01、U11 | 对齐账号、渠道、凭据和可用模型的层次，模型选择与密钥编辑不嵌套提交；更新失败不覆盖已有值。 | [候选](../../desktop/src/components/settings/EchoFlowAPIOfficialLogin.test.tsx) |
| V03 | [Magpie 与其他专用控件](../../desktop/src/components/settings/MagpieProviderDialog.tsx) | 待核 | S01 | 核对专用服务入口的工作区限制、可用模型、连接和错误；保留原登录路径，不替用户切换默认服务商。 | [候选](../../desktop/src/components/settings/MagpieProviderDialog.test.tsx) |
| V04 | [模型选择与请求选项](../../desktop/src/components/settings/ModelIdCombobox.tsx) | 待核 | S01、U07 | 模型 ID 的输入与候选列表共用可读名称和光标策略；长 ID、动态来源和请求选项按条件显示，错误贴对应字段。 | [候选](../../desktop/src/components/settings/ModelIdCombobox.test.tsx) |
| V05 | [账号配额与用量反馈](../../desktop/src/components/settings/OfficialProviderQuota.tsx) | 待核 | S01、U14 | 区分余额、配额周期、上次查询与未知。模拟超时、未支持及额度为零；无可信分母时不画满额或耗尽。 | [候选](../../desktop/src/components/settings/QuotaPanel.test.tsx) |
| V06 | [导入与深链确认](../../desktop/src/components/settings/ConfigImportModal.tsx) | 待核 | S01、U23 | 在导入和深链确认之前显示来源、目标、差异和风险；解析失败不执行，取消无写入，确认回执未知不得重放。 | [候选](../../desktop/src/components/settings/ConfigImportModal.test.tsx) |
| V07 | [存储迁移](../../desktop/src/pages/settings/DataMigrationSettings.tsx) | 待核 | S05、U23 | 对照迁移前预检、源与目标目录、保留项和失败恢复；模拟取消中与结果不明状态，只在临时目录验收，禁止触碰真实数据。 | [候选](../../desktop/src/pages/settings/DataMigrationSettings.test.tsx) |
| V08 | [语音模型与试说](../../desktop/src/pages/settings/VoiceModelList.tsx) | 局部 | S06、U01 | 下载代理入口复用链接键并验设置定位。快捷键录入处理组合键与失焦；设备、试说、中断、切页使用 mock 核释放。 | [候选](../../desktop/src/pages/settings/VoiceInputSettings.test.tsx) |
| V09 | [转写校正与词表](../../desktop/src/pages/settings/VoiceCorrectionSettings.tsx) | 局部 | S06、U04 | 保留校正模型继承和显式指定。词条菜单支持键盘退出与回焦；批量录入逐行反馈，失败可恢复原草稿。 | [候选](../../desktop/src/pages/settings/VoiceVocabularySettings.test.tsx) |
| V10 | [MCP 导入与项目选择](../../desktop/src/pages/mcp/McpImportDialog.tsx) | 局部 | S11、U21 | 检查文件选择、解析预览、项目范围、确认写入四步。保留取消与同文件重选，处理格式错误、跨项目切换及重复确认。 | [候选](../../desktop/src/components/ui/FilePickerButton.test.tsx) |
| V12 | [公网配对与访问页](../../desktop/src/pages/settings/PublicAccessSettings.tsx) | 待核 | S16、U23 | 申请端与电脑确认端分开，配对到期、拒绝、重复申请与停用逐步核验。只用假凭据，截图不留可用令牌。 | [候选](../../desktop/src/pages/settings/PublicAccessSettings.test.tsx) |
| V13 | [诊断修复](../../desktop/src/components/doctor/DoctorPanel.tsx) | 局部 | S21、U23 | 列清检测结果、可安全重建项及受保护项。演练默认拒绝、取消和部分失败，只验证允许清单内的临时数据。 | [关联](../../desktop/src/__tests__/diagnosticsSettings.test.tsx) |
| V11 | [远程登录与同步](../../desktop/src/components/remote/RemoteProviderLogins.tsx) | 待核 | S15、V01 | 将登录、技能同步与 MCP 同步分别报告，保留当前主机标识；一个成功不掩盖另一个冲突或取消。 | [候选](../../desktop/src/components/remote/RemoteProviderLogins.test.tsx) |

### 用量与追踪

用同一份脱敏离线数据核对汇总、详情与导出，不改统计口径、轨迹行高和虚拟列表测量方式。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| I01 | [会话轨迹入口与筛选](../../desktop/src/components/trajectory/TrajectoryView.tsx) | 局部 | N12、P02 | 复核筛选、收起、暂停与停止按钮的分组，控制迟到分页与失败游标；只有明确的重试重新取数。 | [候选](../../desktop/src/components/trajectory/TrajectoryView.test.tsx) |
| A01 | [个人信息与总量](../../desktop/src/features/tokenUsage/TokenHero.tsx) | 待核 | S19、F06 | 总量、单位和署名按基线排齐；长名称和大数不挤主体。覆盖头像取消、重选与保存失败，不使用真实身份。 | [候选](../../desktop/src/features/tokenUsage/ProfileEditModal.test.tsx) |
| I02 | [轨迹虚拟表与缩略导航](../../desktop/src/components/trajectory/TrajectoryTable.tsx) | 待核 | I01 | 保留 30px 固定行和测量关系，长历史滚动时核列表、小地图、选中行和错误标记；密度选项不得覆盖这里。 | [候选](../../desktop/src/components/trajectory/TrajectoryView.test.tsx) |
| I05 | [Trace 窗口与诊断摘要](../../desktop/src/pages/TraceSession.tsx) | 待核 | S20、F07 | 在应用内和独立 Trace 窗口打开同一会话，对照时间范围、部分加载和诊断结果；关闭后回原列表。 | [候选](../../desktop/src/pages/TraceSession.test.tsx) |
| A02 | [日历热力与日详情](../../desktop/src/features/tokenUsage/TokenHeatmap.tsx) | 待核 | A01、U25 | 用键盘选日，区分当前日、空白日和焦点；切月、时区边界与明细返回后逐项核对原始日期与合计。 | [关联](../../desktop/src/pages/ActivitySettings.test.tsx) |
| A03 | [模型趋势与图例](../../desktop/src/features/tokenUsage/TokenStreamChart.tsx) | 待核 | A01、F07 | 让图例、趋势线和每日热区对应相同系列，零用量和缺失分开；切筛选后峰值、选中日和明细一致。 | [候选](../../desktop/src/features/tokenUsage/TokenStreamChart.test.tsx) |
| A04 | [模型、技能和插件明细](../../desktop/src/features/tokenUsage/ModelDetails.tsx) | 待核 | A01 | 将模型、技能和插件按各自统计口径分组，固定数值和单位的对齐；长尾、同名、空值和排序后总数不变。 | [关联](../../desktop/src/pages/ActivitySettings.test.tsx) |
| A05 | [分享预览与导出画布](../../desktop/src/features/tokenUsage/ShareImageDialog.tsx) | 局部 | A01、F02 | 以同一数据对照预览和导出图片，检查六主题与横、方、竖三种比例，长署名不裁切，取消导出不遗留下载。 | [候选](../../desktop/src/features/tokenUsage/ShareImageDialog.test.tsx) |
| I03 | [轨迹详情抽屉](../../desktop/src/components/trajectory/TrajectoryDetailPanel.tsx) | 局部 | I02、U01 | 复核抽屉宽度、返回焦点和跳转发起者的链接键。滚动或切换目标时标题、调用标识和正文始终一致。 | [候选](../../desktop/src/components/trajectory/TrajectoryDetailPanel.test.tsx) |
| I06 | [事件树与分栏](../../desktop/src/components/trace/TraceTree.tsx) | 待核 | I05、W01 | 区分父子缩进、当前行、错误与运行；核键盘折叠、分隔条、树与正文独立滚动，缩窄后仍能返回。 | [候选](../../desktop/src/components/trace/TraceSplitLayout.test.tsx) |
| I04 | [快照与版本差异](../../desktop/src/components/trajectory/detail/SnapshotDetail.tsx) | 待核 | I03 | 快照提示、上下文、工具和差异分区，标明无前版、截断及缺失；版本切换后折叠与展开指向正确条目。 | [关联](../../desktop/src/components/trajectory/TrajectoryDetailPanel.test.tsx) |
| I07 | [详情框架与会话概览](../../desktop/src/components/trace/TraceDetail.tsx) | 待核 | I06 | 以摘要、合计、子事件和正文形成主从层级；连续切换后保留合理折叠习惯，旧会话不带入新会话。 | [关联](../../desktop/src/pages/TraceSession.test.tsx) |
| I08 | [模型、消息与工具细节](../../desktop/src/components/trace/detail/LlmCallDetail.tsx) | 待核 | I07、R04 | 对照一次请求的输入、回复、工具参数和结果，检查长 JSON、媒体、错误与缺失字段，保留原始顺序。 | [关联](../../desktop/src/pages/TraceSession.test.tsx) |
| I09 | [原始请求与代码](../../desktop/src/components/trace/detail/RawRequestDetail.tsx) | 待核 | I07、R05 | 将请求头、注入、工具定义和响应拆成可折叠段；切换请求不串状态，复制遵守原脱敏与截断边界。 | [关联](../../desktop/src/pages/TraceSession.test.tsx) |

### 系统与触屏

H 组使用桌面渲染器的触屏入口；原生宿主、系统窗口、真实设备和浏览器模拟分别取证。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| H02 | [手机与平板框架](../../desktop/src/components/mobile/MobileShell.tsx) | 局部 | U24、N10 | 在手机与平板验证历史返回、底单关闭、横竖切换和安全区；先关闭最上层，不跨两级返回或重置会话。 | [候选](../../desktop/src/components/mobile/MobileShell.test.tsx) |
| L01 | [首帧与启动异常](../../desktop/index.html) | 待核 | F02、U19 | 对照六主题首帧、慢启动和启动失败；区分重试入口与不可恢复错误，不出现亮暗闪切或空白死路。 | [候选](../../desktop/src/components/layout/StartupErrorView.test.tsx) |
| L02 | [结果提示与更新状态](../../desktop/src/components/layout/Toast.tsx) | 待核 | U14、U19 | 临时提示只反馈结果，更新与失败保留持久入口；检验底单、输入区和原生窗口键附近的遮挡与播报。 | [候选](../../desktop/src/components/layout/Toast.test.tsx) |
| H01 | [连接与重连页](../../desktop/src/components/layout/H5ConnectionView.tsx) | 待核 | U04、U19 | 让地址、令牌和继续按钮在键盘弹出时可达；分清记住的主机和临时地址，断线、取消与重连不丢输入。 | [候选](../../desktop/src/components/layout/H5ConnectionView.test.tsx) |
| H03 | [会话列表与触屏活动](../../desktop/src/components/mobile/MobileSessionBrowser.tsx) | 局部 | H02、N03 | 检查长按、拖动、松开、筛选和重命名；会话当前项与等待状态都有非颜色线索，触屏主动作维持 44px 热区。 | [候选](../../desktop/src/components/layout/MobileAttentionDot.test.tsx) |
| H06 | [精简设置与工作区权限](../../desktop/src/pages/settings/H5Settings.tsx) | 局部 | H02、P02 | 精简设置只展示当前主机支持项，检查返回、主题与服务商名称；文件选择核对项目、目录与只读限制。 | [候选](../../desktop/src/pages/settings/H5Settings.test.tsx) |
| L04 | [托盘、菜单与通知边界](../../desktop/electron/services/tray.ts) | 待核 | L02 | 只审产品提供给系统的名称、图形和可用状态；用对应桌面宿主复核托盘、通知跳转与文件选择，网页演示不替代原生结果。 | [候选](../../desktop/electron/services/tray.test.ts) |
| L05 | [独立窗口与原生外观](../../desktop/electron/services/windows.ts) | 待核 | L01、P03、I05 | 分别记录主窗、主题窗、观察窗、Trace 和桌宠的首帧、标题和关闭恢复；只读窗口不继承主会话操作。 | [候选](../../desktop/electron/services/windows.test.ts) |
| L06 | [登录返回页](../../src/server/api/echoflow-oauth.ts) | 待核 | V01 | 用离线回调逐种比对成功、拒绝和错误页，核对返回与关闭路径及敏感内容处理；不改第三方页面或登录协议。 | [候选](../../src/server/services/echoFlowDesktopAuthService.test.ts) |
| H04 | [新任务、项目与输入底单](../../desktop/src/components/mobile/MobileNewTaskSheet.tsx) | 待核 | H02、C01 | 取消键评估共享 Button，保留 44px 和拖动排除；软键盘展开时项目、草稿、已选材料和发送均可达。 | [候选](../../desktop/src/components/mobile/MobileShell.test.tsx) |
| L03 | [桌宠、活动与独立窗口](../../desktop/src/features/pets/PetApp.tsx) | 待核 | S07、E08 | 复核桌宠拖动、任务与审批角标、活动窗聚焦和收起。点击穿透与拖动结束不能误触操作。 | [候选](../../desktop/src/features/pets/PetApp.test.tsx) |

### 材质与密度

先用同一尺寸对比实色或轻透、紧凑或舒展四种组合。差异无益就不新增设置；不由 Agent 代调，不阻塞其他任务。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| P07 | [材质和密度的局部预览](../../desktop/src/pages/settings/GeneralSettings.tsx) | 待定 | F03、P02 | 在通用设置内对比会话行、搜索槽与短菜单。保持字号、栏宽和缩放不变，若无明显收益不新增偏好。 | [关联](../../desktop/src/pages/settings/AppearancePicker.test.tsx) |
| F04 | [密度与外观记忆](../../desktop/src/lib/persistenceMigrations.ts) | 待定 | P07 | 仅在用户确认后独立保存材质与留白。检查旧记录、只读存储、未来版本和跨窗口同步；恢复不影响其他设置。 | [候选](../../desktop/src/stores/chatAppearanceStore.test.ts) |

### 移动应用与独立 H5

与桌面触屏入口分开排期。复用既有移动组件；iOS、Android 和移动 Web 的结果互不替代。本表不授权安装、构建或发布。

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| K01 | [导航、页头与底栏](../../mobile/src/ui/kit.tsx) | 建议 | — | 独立排期先建立手机、平板和移动 Web 的标题、返回、底栏及安全区对照，系统返回和应用返回次序一致。 | [关联](../../mobile/src/ui/keyboardLayout.test.ts) |
| K02 | [分组列表与脚注](../../mobile/src/ui/kit.tsx) | 建议 | K01 | 将同一设置组组织成连续行，分隔从文字起点开始；大字体、长脚注和行尾动作并存时不裁切。 | [关联](../../mobile/src/ui/settings/settingsModel.test.ts) |
| K03 | [触控动作与选项](../../mobile/src/ui/kit.tsx) | 建议 | K01 | 复核主键、图标、危险与加载行为；保持图形克制，测单手触达和重复点击，取消不能触发相邻确认。 | [关联](../../mobile/src/ui/keyboardLayout.test.ts) |
| K09 | [调色、文字与图形](../../mobile/src/ui/theme.tsx) | 建议 | K01 | 沿用移动端调色与字体缩放，检查浅深、系统切换和大字模式；不直接移植桌面六主题或硬编码桌面尺寸。 | [候选](../../mobile/src/ui/Logo.test.ts) |
| K04 | [开关与单多选](../../mobile/src/ui/kit.tsx) | 建议 | K03 | 分离即时开关、单选和多选；文字、形状、读屏状态同步，禁用项说明限制且不改值。 | [关联](../../mobile/src/state/preferences.test.ts) |
| K05 | [字段与键盘视口](../../mobile/src/ui/KeyboardViewport.tsx) | 建议 | K02 | 让输入、校验和说明就地关联，软键盘弹出仍能滚到最后一个必填项，中文选词、换行和提交互不冲突。 | [候选](../../mobile/src/ui/keyboardLayout.test.ts) |
| K07 | [状态、空错与通知](../../mobile/src/ui/kit.tsx) | 建议 | K02 | 区分未连接、空结果、加载失败与等待确认，结果提示避开底栏；错误动作能回到当前对象。 | [关联](../../mobile/src/core/connection.test.ts) |
| K08 | [代码、文件与差异](../../mobile/src/ui/kit.tsx) | 建议 | K02 | 让文件名、来源、代码与增删符号独立对齐；小屏长路径、横滚、超长行与复制内容分别验收。 | [关联](../../mobile/src/ui/results/highlight.test.ts) |
| K10 | [移动 H5 首帧与宿主](../../mobile/public/index.html) | 建议 | K09 | 在独立移动 Web 和嵌入宿主检查首帧、键盘视口、安全区与返回行为；浏览器结果不能当原生证据。 | [关联](../../mobile/src/core/h5BasePath.test.ts) |
| K06 | [菜单与分档底单](../../mobile/src/ui/DetentSheet.tsx) | 建议 | K03、K05 | 对照短菜单、分档底单和整页表单；滑动、系统返回、键盘与滚动冲突时一次只关闭一层。 | [关联](../../mobile/src/ui/detents.test.ts) |
| M01 | [首次使用与首页分流](../../mobile/src/app/index.tsx) | 建议 | K01、K07 | 在无设备、已配对和本机工作区之间验证首屏分流，入口说明执行位置，不自动改变连接。 | [候选](../../mobile/src/ui/home/Welcome.test.ts) |
| M02 | [扫码与手动配对](../../mobile/src/app/connect.tsx) | 建议 | M01、K05 | 将扫码授权与手动输入分开，模拟拒绝、超时与重复扫码，失败后可继续手填，不显示完整凭据。 | [候选](../../mobile/src/ui/connect/Scanner.test.ts) |
| M03 | [切换设备与连接摘要](../../mobile/src/app/hosts.tsx) | 建议 | M02 | 设备名、连接状态和本机标记同时可见；切换或断开时旧设备响应不能刷新当前设备列表或会话。 | [关联](../../mobile/src/ui/home/computerCardModel.test.ts) |
| M04 | [任务面板与待处理](../../mobile/src/ui/home/Dashboard.tsx) | 建议 | M03、K07 | 待处理项明确动作、归属与数量。跨设备同名任务分别定位，状态变化后刷新不丢当前位置。 | [候选](../../mobile/src/ui/home/Dashboard.test.ts) |
| M06 | [新任务与执行位置](../../mobile/src/app/new.tsx) | 建议 | M03、K06 | 新任务先展示目标设备和目录，向下展开分支与工作树。切来源后检查草稿归属，未确认不创建。 | [关联](../../mobile/src/ui/newtask/NewSession.test.ts) |
| M07 | [设备偏好与权限](../../mobile/src/app/computer.tsx) | 建议 | M03、K04 | 设备偏好与系统权限分别显示，核对无人响应与只在电脑可用选项；切设备不共用未提交值。 | [关联](../../mobile/src/ui/settings/settingsModel.test.ts) |
| M08 | [移动端模型配置](../../mobile/src/app/models.tsx) | 建议 | M03、K05 | 让当前主机与默认模型同时可见；模拟旧入口、切换、编辑和取消删除，验证结果只作用选定主机。 | [关联](../../mobile/src/core/runtimeCatalog.test.ts) |
| Y01 | [项目工作区和文件选择](../../mobile/src/app/workspace.tsx) | 建议 | M03、K08 | 分开当前项目、每轮变化和全部文件，检查搜索范围、无匹配、目录返回和只读主机。 | [关联](../../mobile/src/ui/workspace/Workspace.test.ts) |
| Y04 | [任务列表与详情](../../mobile/src/app/schedules.tsx) | 建议 | M03、K07 | 同一行列清名称、周期和状态，切设备后对照详情和待办；停用、最近失败与正在执行分开。 | [关联](../../mobile/src/ui/schedules/Schedules.test.ts) |
| Z01 | [手机设置与提醒偏好](../../mobile/src/app/settings.tsx) | 建议 | M03、K04 | 分组展示外观、设备、屏幕与提醒，系统设置和主机开关分开；切换系统配色后保留应用选择。 | [候选](../../mobile/src/ui/settings/DeliveryCard.test.ts) |
| Z04 | [个人主页与使用记录](../../mobile/src/app/profile.tsx) | 建议 | M03、K09 | 个人信息与使用日历按内容排列，离线、未同步和空记录区别展示，切设备不混合用量。 | [候选](../../mobile/src/ui/profile/ProfileContent.test.ts) |
| M05 | [任务搜索与归档](../../mobile/src/ui/home/HomeSearch.tsx) | 建议 | M04 | 搜索、项目与归档范围有独立提示；清词、返回、恢复失败和长列表分页后保留当前设备。 | [候选](../../mobile/src/ui/home/ArchivedSessions.test.ts) |
| J01 | [对话页面与历史](../../mobile/src/app/chat/[id].tsx) | 建议 | M04、K07 | 上翻记录时保留可见消息锚点，断线和重连不重复历史。标题、会话 ID 与设备始终对应。 | [关联](../../mobile/src/core/chatRecovery.test.ts) |
| Y02 | [文件预览与导出](../../mobile/src/app/file.tsx) | 建议 | Y01 | 文件预览和系统导出分别操作，长路径、不可预览及分享取消各有反馈，切换后标题与文件内容对应。 | [关联](../../mobile/src/core/workspaceDownload.test.ts) |
| Y05 | [新建定时与时间编辑](../../mobile/src/ui/schedules/NewScheduleSheet.tsx) | 建议 | Y04、K05 | 用跨天、时区、已有会话与新项目样例逐步核对排程摘要，保存失败保留草稿，重复点击不重复创建。 | [候选](../../mobile/src/ui/schedules/NewScheduleSheet.test.ts) |
| Y06 | [单次执行结果](../../mobile/src/ui/schedules/RunRow.tsx) | 建议 | Y04 | 选中执行记录后核对触发时间、目标、状态和输出；分页、超长内容及错误返回不串记录。 | [关联](../../mobile/src/core/schedulesView.test.ts) |
| Z02 | [首次提醒与通知跳转](../../mobile/src/app/notify.tsx) | 建议 | Z01、K07 | 区分引导、系统授权、等待注册和已停用；使用离线通知样例检验跳转目标、过期及撤销。 | [候选](../../mobile/src/state/NotificationBridge.test.ts) |
| Z05 | [Android 更新入口](../../mobile/src/app/android-update.tsx) | 建议 | Z01、K07 | 把版本、来源、进度、失败和下一步排成连续流程；系统安装交给系统，取消与失败不显示为已更新。 | [候选](../../mobile/src/ui/settings/AndroidUpdateScreen.test.ts) |
| J02 | [输入器与排队消息](../../mobile/src/ui/ChatComposer.tsx) | 建议 | J01、K05 | 保持输入、发送、停止与队列稳定，测试离线重连、排队修改和取消，已接收或状态未知不自动重发。 | [关联](../../mobile/src/core/chatComposer.test.ts) |
| J06 | [消息菜单与编辑重发](../../mobile/src/ui/chat/MessageMenu.tsx) | 建议 | J01、K06 | 消息长按菜单清楚指向原对象，编辑重发先核影响范围，取消回原消息，不丢本轮草稿。 | [关联](../../mobile/src/core/userMessageDisplay.test.ts) |
| J07 | [步骤与媒体查看](../../mobile/src/ui/chat/StepGroup.tsx) | 建议 | J01、K08 | 让工具结果、媒体与长输出就近展开；测试切图、关闭、未知格式、加载失败和返回原消息。 | [候选](../../mobile/src/ui/chat/StepGroup.test.ts) |
| J08 | [会话详情、浏览与上下文](../../mobile/src/ui/chat/ChatDetails.tsx) | 建议 | J01、K06 | 会话详情仅呈现可用能力，标明 Git、网页观察和上下文的来源；切会话后旧内容不串页。 | [候选](../../mobile/src/ui/chat/ChatDetails.test.ts) |
| J09 | [工具审批与停止](../../mobile/src/ui/Approval.tsx) | 建议 | J01、K03 | 分开一次允许、拒绝与停止。模拟另一端已处理、请求失效和重复点击，只提交当前有效请求。 | [候选](../../mobile/src/ui/Approval.test.ts) |
| J12 | [后台活动与任务输出](../../mobile/src/app/activity.tsx) | 建议 | J01、K07 | 按会话和主机分组活动记录，长输出局部滚动；停止入口显示目标，失败时只有当前任务可重试。 | [候选](../../mobile/src/ui/activity/ActivitySheet.test.ts) |
| Y03 | [变更记录与回退](../../mobile/src/app/changes.tsx) | 建议 | Y01、J01 | 核对每轮增删和实际差异，切文件、来源变化及回退确认保留对象；取消和过期快照不触发回退。 | [关联](../../mobile/src/core/changesView.test.ts) |
| Z03 | [锁屏与实时活动](../../mobile/src/app/live-activity.tsx) | 建议 | Z02 | 锁屏、活动区与应用内预览分别取证；检查长标题、隐藏敏感信息、停用和结束，不用模拟图代替设备结果。 | [候选](../../mobile/src/widgets/liveActivityController.test.ts) |
| J03 | [材料、引用与草稿工具](../../mobile/src/ui/compose/BringSheet.tsx) | 建议 | J02、K06 | 将最近材料、附件、技能和引用分级显示，保留已选项及移除入口。取消系统选择器不清空草稿。 | [候选](../../mobile/src/ui/compose/DraftTools.test.ts) |
| J04 | [运行方式与强度](../../mobile/src/ui/RuntimePicker.tsx) | 建议 | J02、K04 | 运行方式与推理强度按能力展示，锁定值说明来源；仅明确选择改变本次目标，取消不写回默认设置。 | [候选](../../mobile/src/ui/RuntimePicker.test.ts) |
| J05 | [手机语音](../../mobile/src/ui/compose/VoiceInput.tsx) | 建议 | J02 | 验麦克风拒绝、中断、超时、转写失败、校正及恢复，离开页面释放资源，不自动发送文字。 | [候选](../../mobile/src/ui/compose/VoiceInput.test.ts) |
| J10 | [计划与问题](../../mobile/src/ui/decision/PlanDecision.tsx) | 建议 | J09 | 计划正文独立滚动，问答保留题号、自填与附件。切题、超时和取消不误交，批准范围不被布局改变。 | [候选](../../mobile/src/ui/decision/QuestionDecision.test.ts) |
| J11 | [电脑操作同意](../../mobile/src/ui/ComputerUseControl.tsx) | 建议 | J09 | 电脑操作先说明受控设备及现有授权条件，验证全局关闭、系统权限缺失和取消；手机端不建立独立授权层。 | [候选](../../mobile/src/ui/ComputerUseControl.test.ts) |
| J13 | [团队与子执行](../../mobile/src/app/member.tsx) | 建议 | J12 | 将计划、团队运行和成员详情分层，子执行页保留父级定位；历史回放和实时控制不混用。 | [候选](../../mobile/src/ui/activity/MemberRun.test.ts) |

### 维护项

| 编号 | 任务与实现入口 | 状态 | 前置 | 下一步与验收条件 | 回归 |
| --- | --- | --- | --- | --- | --- |
| 11.1 | [CLI](../../src/components/mcp) | 维护 | — | 对照 6、20、40 列和动态缩放，检查长名称、中文、Emoji、`NO_COLOR` 与下一行输入位置。补 MCP 菜单调用方渲染回归。 | [关联](../../src/components/design-system/terminalLayout.test.tsx) |
| 11.2 | [官网与指南](site-maintenance.md) | 维护 | — | 用户可见能力变化时核对双语指南、演示、截图、限制和 GitHub 首页。官网按 Wandor 规范回归宽窄屏、键盘与触屏。 | [关联](../../site/src/pages/home/landingPage.test.js) |

## 验收场景

原 01–10 批按操作检索。括号首项链接到主要任务组，其他编号需要联查。以下为验收条件和已留存的阶段证据，不再维护第二套复选框。01.1–01.6 已在原批次勾选，02–10 的 45 个场景尚无完整验收记录。

原排期从 `c3aaada7` 继续：01–03 为 P0（17 项），04–07 为 P1（18 项），08–10 为 P2（16 项），11 为 P3（2 项）。复核时用同一份离线会话对照输入、消息和审批；文件与导航复用同一组长文和引用。原优先级只用于回查，开发顺序以[执行总表](#执行总表)为准。

### 01 输入与附件

- **01.1 记录基线**（[F01](#控件和主题)、N11、C01、C05、W01）。用同一份隔离数据，从空白会话搜索文件、插入引用、发送并继续输入。再在已有会话打开工作区，拖窄聊天栏、拖入文件、切走并返回。记录长路径、长模型名和已有草稿下的间距、换行和焦点顺序。
- **01.2 空白会话的“＋”按钮**（[U02](#首轮修正)、N11、C04）。[EmptySession](../../desktop/src/pages/EmptySession.tsx) 先复用 [IconButton](../../desktop/src/components/ui/IconButton.tsx)。对照图标、圆角、打开态和焦点环，量取桌面 28px、触屏 44px 的实际点击区域。
- **01.3 已有会话的“＋”按钮**（[C01](#导航与会话)、C03、C04、U02）。在 [ChatInput](../../desktop/src/components/chat/ChatInput.tsx) 复用已验证的触发器。检查成员会话的入口限制、运行中排队和停止操作，切换会话后草稿和附件各归原会话。
- **01.4 键盘和触屏**（[F05](#首轮修正)、C02、C04、C05、U24、H04）。核对触发器、[桌面搜索列表](../../desktop/src/components/chat/ComposerCapabilityMenu.tsx)的 combobox、listbox 与[触屏对话框](../../desktop/src/components/chat/MobileComposerSheet.tsx)的实际关系。验证方向键、逐层 Esc、关闭后焦点、中文组词时 Enter、单次插入。触屏打开时软键盘不抢占列表，轻点遮罩或关闭按钮后保留草稿。
- **01.5 文件拖放**（[C03](#首轮修正)、C01、F03）。[ComposerDropOverlay](../../desktop/src/components/chat/ComposerDropOverlay.tsx) 常规模式使用 2px 模糊，降低透明度或强制颜色时使用实色。拖入、移出、取消、放下均可恢复输入，引用列表可见，取消零附件，放下一次只添加一次。
- **01.6 交付首批预览**（[F01](#控件和主题)、F02、F06、C01、N11、W01、H04）。复验 EmptySession、ChatInput、ChatInput.teamMember、ComposerCapabilityMenu。提供新会话、运行中会话、工作区分栏三组同内容前后图，以及“打开工具 → 插入引用 → 返回输入”的键盘演示。记录 1366px 整窗、拖窄后的实际聊天栏宽度和 390、320px 触屏布局。

**01 验收记录 · `c3aaada7` → 本地工作树**

- 01.1、01.6 · 生产包在 Chromium 以 1366px 打开。分栏拖窄至 400px，输入卡片宽 368px，搜索面板由越界的 480px 收至 367px。209 字符路径的引用和多行草稿可继续编辑，编辑区可视宽与滚动宽均为 350px。对照图 `composer-01.png`，六组前后图及键盘回放 `composer-01.html`。
- 01.2 至 01.4 · 两入口复用 [ComposerTools](../../desktop/src/components/chat/ComposerTools.tsx) 和 IconButton。桌面按钮 28px，触屏按钮和文件行 44px。320px 英文草稿出现优化按钮时模型名收缩。Esc 逐层返回，插入后在菜单关闭时恢复光标。五语言、六主题、两入口、1366/390/320px 共 180 组开闭及草稿检查通过。真实本地服务与离线模拟模型收发一条带完整路径的消息，界面收到回复。成员限制、排队、停止和输入法组词由组件测试覆盖。
- 01.5 · 两入口用浏览器拖入文件，移出后取消为零附件，放下一次新增一个附件，分栏切走再返回保留草稿与附件。提示卡片仅入场一次，减少动态效果时关闭。浏览器内直接取消拖动未派发离开事件，宿主取消用模拟事件验证。
- 桌面渲染层及玻璃样式构建回归 642 个文件、10,659 项通过。补充斜杠命令和 Agent 插入测试后，定向复测 26 个文件、803 项通过，九个生产文件中带覆盖记录的改动行命中 158/158。聊天协议三组通过。触屏使用 Chromium 模拟，系统输入法、手机软键盘、读屏软件和 Electron 原生拖放待设备复核。
- 回退按入口恢复 EmptySession、ChatInput 对应的触发器和插入回调。宽度回退涉及 ComposerCapabilityMenu 与 useRoomAbove，拖放外观涉及 ComposerDropOverlay 与 globals.css。保留回归用例。

### 02 消息阅读与执行反馈

第 05 批已复现并修复 02.5 并行工具组只显示运行状态的问题。失败与运行数量同时显示，窄栏中标题、统计和操作可换行。02.4 仍需滚动至工具组卸载再返回，核对展开状态。

- **02.1 正文排版**（[R01](#导航与会话)、R04、F06、P04）。在 [ActiveSession](../../desktop/src/pages/ActiveSession.tsx) 用同一段中英混排、列表、引用、长链接对照用户与助手消息。统一字号、行高和段间留白，分栏时正文能自然换行。
- **02.2 代码与表格**（[R04](#导航与会话)、R05、U03）。核对 [MarkdownRenderer](../../desktop/src/components/markdown/MarkdownRenderer.tsx) 中行内代码、长代码、表格和图示。横向滚动限于内容块，选区和复制保留原文，解析失败仍能读到内容。
- **02.3 流式阅读**（[R10](#首轮修正)、R09、E03）。在 [MessageList](../../desktop/src/components/chat/MessageList.tsx) 回放长会话，检查跟随新消息、上翻阅读、加载旧记录、回到底部和切换会话。内容增长时用户正在阅读的段落保持可见。
- **02.4 思考和工具详情**（[E01](#导航与会话)、E02、E03、R10、R11、U03）。依次检查 ThinkingBlock、ToolCallGroup、ToolResultBlock 的标题、耗时、展开与复制。连续收到结果时保留用户选择的展开状态，单条渲染失败可定位，其他消息仍可读。
- **02.5 执行状态**（[F07](#控件和主题)、E01、E08、N07）。同一任务截取运行、等待审批、失败、完成四个时刻，对照消息、侧栏和 [活动面板](../../desktop/src/components/activity/SessionActivityPanel.tsx)。多状态并存时优先显示待处理事项，错误有文字说明，长日志内层使用实色。
- **02.6 消息操作**（[R02](#导航与会话)、R03、R06、R07、R08、R12、U03）。分别复验编辑重发、复制、图片放大、文件链接和右键操作。取消编辑保留原消息，切换会话或继续输入后迟到的文件菜单不抢焦点。

### 03 审批与恢复

第 05 批已验证 03.4 附件处理失败后保留内容、允许手动重试，交付结果未知时等待同步。重连只接受与本次提交匹配的拒收回执。03.2 仍需收起触屏详情再打开，核对拒绝理由和模型选择。

- **03.1 桌面决策**（[E05](#首轮修正)、U01、F05）。从 [PermissionDialog](../../desktop/src/components/chat/PermissionDialog.tsx) 核对操作对象、影响范围、允许、拒绝和拒绝理由。只展示当前请求实际支持的授权范围，键盘焦点与危险操作清晰可辨。
- **03.2 触屏决策**（[H05](#首轮修正)、E05、U24）。从 [MobileApprovalDock](../../desktop/src/components/chat/MobileApprovalDock.tsx) 进入详情再返回。连续两条请求顺序正确，提交期间所有决策入口同步禁用，切会话后只显示当前请求。
- **03.3 提问和计划**（[E06](#导航与会话)、E07）。分别回放 AskUserQuestion 与 PlanModePreview 的填写、修改、确认、停止。待答时 Enter 不误发聊天消息，回答完成后输入区恢复可用。
- **03.4 中断与重连**（[C01](#导航与会话)、C03、R13、H01、E05）。模拟发送失败、连接中断、回执延迟和切换主机。区分已接受、明确失败与结果未知，保留可恢复草稿，重连后核对状态，避免重复执行。
- **03.5 跨进程验收**（[E05](#首轮修正)、H05、E06、E07）。使用隔离服务和离线模拟模型，从实际界面分别完成允许、拒绝和中断。按会话与请求标识核对协议事件、服务端处理次数和最终界面，保存脱敏证据。

### 04 工作区与文件阅读

- **04.1 分栏布局**（[W01](#工作区与文档)、W02、N01、N10）。拖动 [WorkspaceSurface](../../desktop/src/components/workbench/WorkspaceSurface.tsx) 到宽、窄两端再恢复。核对聊天工具栏、工作区标签和分隔条的点击范围，长标题可识别，输入区和关闭操作始终可达。
- **04.2 文件树与菜单**（[W03](#工作区与文档)、W04、B03、F05）。从文件树键盘打开深层文件，切换标签、刷新、重命名或移除测试文件。确认右键目标和当前选区一致，Esc 归还焦点，旧菜单不会作用于新文件。
- **04.3 长代码**（[W05](#首轮修正)、D06）。在 [CodeSurface](../../desktop/src/components/workspace/surfaces/CodeSurface.tsx) 比较 2,000 行与 2,001 行的固定底栏，验证实色背景、展开、收起、定位行、复制和把选区带回输入框。
- **04.4 差异审阅**（[W06](#工作区与文档)、W07、E04）。从当前回合变更进入 [WorkspaceDiffSurface](../../desktop/src/components/workspace/WorkspaceDiffSurface.tsx)。检查新增、删除、长行和空差异，切换文件后路径、行号和选区指向同一文件。
- **04.5 文档预览**（[W08](#工作区与文档)、D01、D02、D03、D04、D05、D06、D07）。按图片、Markdown、PDF、文档、表格分别检查打开、缩放或滚动、失败和返回。大文件和损坏文件有明确反馈，切走后旧预览不覆盖当前内容。
- **04.6 终端与浏览器**（[W09](#工作区与文档)、W10、W11、W12、S18）。分别检查标签切换、焦点、快捷键和关闭。终端恢复标签时沿用现有启动策略，退出后可识别并手动重启。浏览器地址栏、页面和应用快捷键按焦点响应，宿主行为用 Electron 实测。

### 05 会话导航与查找

- **05.1 项目与会话**（[N03](#导航与会话)、N04、N06、N11、N12）。在 [Sidebar](../../desktop/src/components/layout/Sidebar.tsx) 对照长项目名、置顶、归档和大分组。复验展开收起、滚动加载、批量操作及返回原会话的位置。
- **05.2 标签与窗口**（[N02](#导航与会话)、N07、N10、L05、B03）。在 [TabBar](../../desktop/src/components/layout/TabBar.tsx) 验证多标签溢出、键盘切换、关闭后焦点和新消息提示。在 Electron 中实测标题栏拖动、窗口控制与打开项目菜单的命中区域。
- **05.3 搜索返回**（[N08](#导航与会话)、N09、U07）。分别从全局搜索和页内查找进入结果。更换查询后忽略迟到结果，空结果和失败可恢复，Esc 返回原输入位置。
- **05.4 项目菜单**（[N05](#导航与会话)、N06、F05、B02、U24）。按侧栏普通菜单、坐标菜单、多级子菜单、归档菜单逐项评估共享能力。键盘和鼠标均能进入、退出，确认动作只作用于原项目，触屏底部面板单独验收。

### 06 轨迹、活动与视觉试点

- **06.1 详情加载**（[I05](#用量与追踪)、I07、U16、U17）。从 [TraceSession](../../desktop/src/pages/TraceSession.tsx) 整页复测此前局部样例的 408px 宽度。先核对 [SkeletonGroup](../../desktop/src/components/ui/Skeleton.tsx) 的减少动效，再接入详情。320、390、768、1366px 均无横向溢出，一组内容只播报一次。
- **06.2 列表加载**（[S20](#设置与外观)、I01、I02、U16、U18、U19）。单独复验 [TraceList](../../desktop/src/pages/TraceList.tsx) 的筛选、加载、空数据、错误、重试和成功。占位行与内容列对齐，结束时清除忙碌状态。
- **06.3 请求详情**（[I03](#用量与追踪)、I04、I06、I08、I09）。对照追踪树和轨迹表中的同一请求，补强 MessageBlocks 与 RawRequestDetail 的长文本、工具结果、复制和缺失字段回归。分别保留连续滚动与局部滚动。
- **06.4 液体玻璃和动效**（[F03](#控件和主题)、F02、U11、P07、F04）。仅选一个已接入的紧凑浮层，以同一密集文字背景预览实色和轻玻璃。检查打开、退出、快速重开和焦点环。六主题下验证降低透明度、禁用模糊、强制颜色和减少动效。根据可读性和滚动表现决定保留范围。

### 07 计划任务与团队

第 05 批已验证以下路径，仍需按下列场景复核完整流程。

- 07.2 任务行在版本或启用状态变化时关闭旧确认。启停冲突后重新读取，手动运行区分会话占用、任务执行中和其他失败。
- 07.3 工作台按运行区分同名团队，读取结果按顺序合并，提示保存、归档、重建和刷新失败。通讯筛选复用分段控件，打开成员再返回时恢复位置。查看历史时保留所选帧，超出范围时提示。团队停止已确认、清理失败时沿用原请求重试。
- 07.4 从旧聊天卡打开团队时核对原运行。长任务链中的焦点返回、父会话草稿和成员消息送达仍按下列清单验收。

- **07.1 创建与编辑**（[T03](#定时与团队)、T04、T01、U10）。从 [ScheduledTasks](../../desktop/src/pages/ScheduledTasks.tsx) 进入任务编辑，复验时间、星期、提示词、必填反馈和保存失败。取消后保留原任务，重复点击只产生一次提交。
- **07.2 运行记录**（[T02](#定时与团队)、T05、T06）。用模拟任务检查 TaskRow 更多操作、确认浮层、暂停恢复与 TaskRunsPanel。取消确认返回原行，失败记录可追溯，运行状态和对应会话一致。
- **07.3 团队协作**（[G01](#定时与团队)、G02、G03、G04、G05）。在 [AgentTeamsWorkbench](../../desktop/src/components/agentTeams/AgentTeamsWorkbench.tsx) 对照成员、计划卡片、通信记录和时间线。切换成员后详情与选中项一致，窄栏中仍能读到等待和失败原因。
- **07.4 委派与返回**（[G06](#定时与团队)、G07、G08、E08）。从父会话进入 [子代理或成员会话](../../desktop/src/pages/SubagentRunPage.tsx)，查看结果、返回并继续输入。核对来源、会话范围、草稿隔离和焦点，反馈只送达目标会话。

### 08 设置、表单与依赖替换

依赖试验沿用下方[候选与退出条件](#依赖替换候选与退出条件)。先记录原入口行为，再对照已有依赖。每个试验都可以得出“保留现有实现”的结论，并记录实际限制。

- **08.1 设置骨架**（[P01](#设置与外观)、P02、U04、U07、S03）。先从设置搜索进入一个深层字段，统一页标题、分组、标签、说明、错误与保存状态。检查长译文、键盘定位、窄窗换行和返回搜索结果。
- **08.2 运行方式**（[C09](#导航与会话)、S02、U11）。用 [CliRuntimeSelector](../../desktop/src/components/controls/CliRuntimeSelector.tsx) 试验 Dropdown 与 Base UI Select。收起时打字、选项消失和取消均零写入，确认只提交一次。再补行内、portal 和弹窗内嵌套回归。
- **08.3 模型选择**（[V04](#复杂配置与确认)、S01、C09）。从服务商配置试验 ModelIdCombobox，核对自由文本、中文输入法、分组、100 项上限、空结果和失效模型。聊天模型与推理强度另验，切换时保留本会话选择范围。
- **08.4 数字输入**（[U05](#控件和主题)、S04、S05）。先比较网络超时的键盘步长 1 与按钮步长 30，再验证保留天数 0。空值和非法草稿保留到修正，264、320、480px 宽度下错误信息完整、单位可读。
- **08.5 分段选择**（[U12](#控件和主题)）。从 23 处单选和 7 处标签页中各取一个代表。分别对照 RadioGroup 与 Tabs，验证禁用跳过、组合快捷键、标签与面板双向关联和多实例 ID。
- **08.6 菜单与弹窗**（[F05](#首轮修正)、U21、U22、U23、V09）。先在语音词汇行试用 Menu，验证编辑、取消和删除后焦点。再单独选一个只读详情试验 Dialog，核对焦点循环、逐层 Esc、遮罩、忙碌时关闭策略和滚动恢复。
- **08.7 依赖收口**（[F05](#首轮修正)、U11、U21、U25、B02）。逐项复核 useMenuKeyboard、useAnchoredPosition、useDismissable 和 usePickerPopover 的生产调用方。记录专用交互的保留理由，删除最后一个调用方迁出且已补回归的旧逻辑。记录依赖版本、来源、许可、包体和启动差异。

### 09 扩展、连接与辅助页面

- **09.1 扩展与技能**（[X01](#技能与连接器)、X02、X03、X04、X05、X06、X07、X08、X10、S09、S10）。从 [ExtensionMarket](../../desktop/src/pages/ExtensionMarket.tsx) 搜索、筛选、查看详情并返回。用离线样例检查安装确认、取消、失败和已安装状态，核对来源、目标作用域和返回后的筛选位置。
- **09.2 MCP、连接器与 IM**（[X09](#技能与连接器)、X11、S11、S17、V10）。按入口分别核对导入预览、项目选择、连接中、失败、重试和断开反馈。账号及项目范围可辨认，取消操作保留原配置，预览使用假凭据。
  - 第 05 批已验证连接器市场快速切换详情、关闭后迟到的响应、重复安装和旧安装回执。继续核对安装结果与项目范围。
- **09.3 启动、登录与远程主机**（[L01](#系统与触屏)、L06、H01、S15、V01、V11）。从启动错误页、[远程主机边界](../../desktop/src/components/remote/RemoteHostBoundary.tsx) 和 H5 连接页分别复测连接失败、取消、重试与主机切换。用户能辨认当前目标，旧主机结果不覆盖新页面。
- **09.4 语音与辅助功能**（[C13](#首轮修正)、S06、V08、V09、P04、F02、S18）。检查语音输入、取消、转写失败、纠正和恢复编辑。对照聊天与终端字号、主题和系统减少动效，切换偏好后当前页面可继续操作。
- **09.5 用量与诊断**（[S19](#设置与外观)、S21、S22、A01、A02、A03、A04、A05、L02、V07、V13）。分别检查用量图表的空值、长数字、窄窗和文字说明，诊断页的检查中、结果、失败与重试。预览使用脱敏数据，更新及迁移界面用隔离样例核对进度、取消与恢复说明。

### 10 移动原生端

- **10.1 选择电脑**（[M03](#移动应用与独立-h5)、M02、M07、K01）。在 [hosts](../../mobile/src/app/hosts.tsx) 使用同名、端口分别为 8443 和 8444 的主机。检查窄屏、字体放大和读屏名称，确保能区分连接目标。
- **10.2 输入与搜索**（[J02](#移动应用与独立-h5)、M05、M06、K05）。检查新会话、聊天编辑与搜索清除。清除后可以继续输入，取消后键盘收起，提交中避免误改，失败后草稿可恢复。
- **10.3 审批与通知**（[J09](#移动应用与独立-h5)、J10、J11、Z02、Z03）。从应用内和通知进入同一模拟请求。核对目标电脑、会话、请求状态与返回路径，过期或已处理请求不重复提交。
- **10.4 工作区与任务**（[Y01](#移动应用与独立-h5)、Y02、Y03、Y04、Y05、Y06、J13、K08）。从手机查看文件、差异、计划任务和成员详情。检查系统返回、长列表位置、横向内容滚动和断线后恢复。逐项注明 iOS、Android 的设备和系统版本，缺设备的项目保持待验。

### 每项如何验收

1. **开始前**记录任务编号、起始提交、入口、复现步骤和预期。仅在隔离数据下验证，先留失败用例或画面。涉及多个入口时逐个改、逐个验。
2. **实现后**通过实际路由进入，跑同区域回归，记录成功与失败路径。视觉调整使用相同数据和窗口尺寸作前后对照，标出关键信息、焦点、换行和触摸区域。桌面共享控件检查六主题、五语言、键盘、读屏名称和减少动效。新增共享原语同步画廊和产品入口。
3. **按影响验证**。使用 `bun run check:impact` 确认范围。聊天与审批核对真实协议、界面及跨进程结果。宿主改动补 Electron 与 `check:native`，持久化变动补旧数据及 `check:persistence-upgrade`。分别标明浏览器模拟、桌面宿主、原生设备的验收结果。
4. **交付与回退**。在清单对应项附上验证记录、对照图或演示、剩余限制和回退位置。若出现误提交、数据丢失、焦点丢失或明显布局回归，回退当前入口并保留回归用例。推送前按交付起点复核变更行覆盖，跨仓完整门禁交由 PR 流程。

记录格式为 `任务编号 · 起始版本 → 验证版本 · 入口与环境 · 测试结果 · 预览或证据 · 待验项 · 回退位置`。只更新总表对应行和必要证据，不用调用处数量推断完成率。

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

历史基线：四端基础整理见 `f52d7f22` 至 `815c5162`，生产包启动修复与交互迁移见 `7cef6dcf` 至 `eeced223`。初始盘点来自原开发树 `20ffe2eb`，原树的 `3270581b` 至 `ba5ffa73` 对应本分支 `dc655eee` 至 `3a23aaed`。以下保留当时计数和验收范围，不是当前候选的检查结果。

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
