---
title: EchoFlow UI 基础整理计划
nav_title: UI 基础整理
description: 桌面、站点、移动端和 CLI 的组件调用、排版与状态映射、依赖来源及首批迁移建议。
order: 14
---

# EchoFlow UI 基础整理计划

本次盘点以 `20ffe2eb` 的已提交源码为准。先按用户动作找到现有组件，再核对尺寸、状态、焦点和业务约束。首批建议只处理桌面「打开项目」菜单的定位，验收通过后再选择下一个场景。

## 去哪里找现有实现

| 界面 | 组件入口 | 样式与行为归属 |
| --- | --- | --- |
| 桌面与触屏 H5 | [基础控件](../../desktop/src/components/ui)、[业务组合](../../desktop/src/components/composite)、[设置页骨架](../../desktop/src/components/settings/SettingsSection.tsx) | [DESIGN.md](../../DESIGN.md) 定义组件契约，[globals.css](../../desktop/src/theme/globals.css) 管理主题。单一业务场景留在功能目录，纯 UI 与 store、API 分开 |
| 站点 | [共享控件](../../site/src/components/ui)、Base UI | [base.css](../../site/src/styles/base.css) 管理全局刻度和主题，[tokens.css](../../site/src/styles/tokens.css) 管理共享控件及挂到 body 的浮层 |
| 移动端与 Expo Web | [kit](../../mobile/src/ui/kit.tsx)、[Text](../../mobile/src/ui/Text.tsx) | [palette.ts](../../mobile/src/ui/palette.ts) 定义颜色、字阶、圆角，[theme.tsx](../../mobile/src/ui/theme.tsx) 提供主题。Expo Web 的 [导出入口](../../mobile/scripts/export-h5.ts) 对应 `/m` |
| CLI | [Ink 入口](../../src/ink.ts)、[终端组件](../../src/components/design-system) | [theme.ts](../../src/utils/theme.ts) 提供终端色彩。按字符宽度、截断、ANSI 和键盘行为验收 |

## 组件与调用方

表中 `538/146` 表示 538 处 JSX 写法，分布在 146 个调用文件。重复渲染、页面访问量和实际可见性需要另行测量。CLI 单列直接导入模块的文件数。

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

### 从调用方判断改动范围

| 调用方 | 已有实现 | 适合复用的部分 |
| --- | --- | --- |
| [桌面设置](../../desktop/src/components/settings/SettingsSection.tsx) | SettingsPageHeader 26/22、SettingsSection 70/33、SettingsSwitchRow 31/16 | 先按页头、分区、分组、行核对层级。局部对齐问题先在调用页复现，再决定是否改共享行 |
| [桌面标签栏](../../desktop/src/components/layout/TabBar.tsx) | 第 782、785 行分别渲染 OpenProjectMenu，共 1 个调用文件 | 菜单定位可直接用现有 hook。两个渲染分支只对应一个业务调用方 |
| [站点首页](../../site/src/pages/home/LandingControls.tsx) | ChoiceTabs 管理方向键、Home、End、tabIndex 和焦点 | 评估已安装的 Base UI Tabs 时，逐项对照选中状态、焦点顺序及 tab 和面板的关联 |
| [移动设置](../../mobile/src/app/settings.tsx) | 7 处 Group、10 处 ListRow | 可对照已有分组、分隔线、行尾操作和字体缩放效果 |
| [移动运行方式](../../mobile/src/ui/compose/RunToggles.tsx) | 第 66 行 View 重复 Group 的卡片底色、16 圆角和裁剪 | 可单独复用 Group，检查开关、禁用说明与确认面板 |

## 排版、间距和状态

### 同一角色在各端的写法

| 角色 | 桌面 | 站点 | 移动端 |
| --- | --- | --- | --- |
| 正文与阅读 | 界面用 `--font-body`，正文常用 14、15，代码用 `--font-mono` | `--fs-base` 为 14px。Wandor 文档正文声明 16px、1.85 行高、最大 72ch，620px 及以下为 15px | `type.body` 16/23、`reading` 16/25、`sub` 14/20，保留系统字号缩放 |
| 标题与说明 | 设置页头 22 半粗、分区标题 13 半粗、行标签 13 中等、行说明 12 | 全局 `--fs-sm/md/lg/xl` 分别为 13/15/16/18px，文档标题由主题单独定义 | `headline` 16/22、`section` 13/18 半粗、`meta` 13/18 常规、`caption` 12/16 |
| 控件高度 | [Button](../../desktop/src/components/ui/Button.tsx) 的 xs/sm/base/md/lg 对应 h-5/6/8/9/10。[IconButton](../../desktop/src/components/ui/IconButton.tsx) 的 sm 为 h-7，主要触屏操作用 2xl 的 44px | [按钮样式](../../site/src/components/ui/button.css) 的常规按钮最小高度 52px，窄屏 48px，小按钮和图标按钮用 `--ui-target` 44px | kit Button 的小号、默认、大号高度分别为 34、44、50 |
| 间距与圆角 | 设置行用 `gap-x-6 gap-y-2.5`，控件组用 `gap-2`。圆角 sm/md/lg 为 6/8/12px | `--sp-1` 到 `--sp-4` 为 4/8/12/16px，圆角 sm/md/lg 为 6/10/13px | `radius.inner/group/card/sheet` 为 12/16/18/28 |

桌面字号门禁为 11、12、13、14、15、18、22、26。上表记录设置页的具体实现，评审其他页面时按页面角色选择层级。相同尺寸名在不同控件上的高度有差异，例如 Button 和 IconButton 并排时，对齐 32px 应核对 `base` 和 `md` 这一对。

移动端 kit 外，直接写在同一个内联对象里的字号和行高组合有 13/18 共 38 处、14/20 共 21 处、12/16 共 21 处。13/18 同时对应次要说明和分区标题，迁移时要读上下文与字重。

站点 [doc.css](../../site/src/docs/doc.css) 的 `.prose` 有多段正文和断点规则，[doc-wandor.css](../../site/src/docs/doc-wandor.css) 通过 `.docs-site .prose` 覆盖主题。清理时先在同一篇中英文文档上核对最终计算样式、行长和换行，分别记录桌面与窄屏结果。

### 状态色与文字层级

| 语义 | 桌面 | 站点 | 移动端 | CLI |
| --- | --- | --- | --- | --- |
| 主、次、弱文字 | `--color-text-primary`、`--color-text-secondary`、`--color-text-tertiary` | `--text`、`--text-2`、`--text-3` | `ink`、`ink2`、`ink3` | `text`、`inactive`、`subtle` |
| 运行或普通提示 | 运行用 `--color-info` | 信息提示用 `--info` | 运行用 `run` | info 用 `suggestion`，loading 用弱化省略号 |
| 待处理或警告 | 待确认用 `--color-warning` | 警告用 `--warn` | `attn`，等待和卡住有不同图形 | warning 用 `warning`，pending 用弱化空心圆 |
| 成功、失败 | `--color-success`、`--color-error` | `--ok`、`--danger` | `ok`、`err` | `success`、`error` |

桌面语义底色 `--color-<tone>-container` 配 `--color-on-<tone>-container`，站点提示底色与文字分别查 `-soft` 和 `-ink`。桌面多个执行信号并存时，等待或权限优先于错误、运行和完成。移动端由 StatusGlyph 区分停止、离线、空闲等状态，CLI 以 [StatusIcon](../../src/components/design-system/StatusIcon.tsx) 的图形和颜色为准。

## 手写实现如何处理

桌面 `components` 内有 202 处原生 button，其中基础 UI 外有 195 处，分布在 95 个文件。外部有 28 处明确指定了 menuitem、option、tab 等角色，1 处动态指定角色，166 处未显式指定。先核对用户动作和键盘行为，再从普通操作中挑选 Button 或 IconButton 的迁移对象。

### 桌面 22 处 createPortal 的用途

| 处数 | 组件 | 处理建议 |
| ---: | --- | --- |
| 4 | Modal、MobileBottomSheet、Dropdown、Tooltip | 基础组件自身的挂载实现 |
| 4 | OpenWithMenu、ArchivedSessionsPanel、WorkspaceAddMenu、SettingsHelp | 已复用定位与关闭 hook，可对照各自的锚点和焦点约定 |
| 1 | OpenProjectMenu | 单独核对手写定位 |
| 4 | DirectoryPicker、RepositoryLaunchControls、ModelSelector、ReasoningEffortPopover | 分别涉及目录、启动方式、模型选择和滑块交互，逐项核对 |
| 4 | ContextUsageIndicator、ConversationNavigator、GlobalSearchModal、FindInPageModal | 保留详情弹窗、预览与搜索各自的焦点行为 |
| 2 | MessageList、FloatingSelectionMenu | 依赖文字选区、指针位置和拖动区域 |
| 3 | WorkspaceSurface、EchoFlowAPIOfficialLogin、MarkdownHtml | 标签栏插槽、登录宿主和 Markdown 媒体挂载 |

同一目录中 [useDismissable](../../desktop/src/hooks/useDismissable.ts) 调用 29/25，[useAnchoredPosition](../../desktop/src/hooks/useAnchoredPosition.ts) 8/8，[useRoomAbove](../../desktop/src/hooks/useRoomAbove.ts) 5/5。81 处 `getBoundingClientRect()` 还包含选区测量与虚拟列表布局。

### 其他端的重复与例外

- **站点**有 10 处原生 button，共享 UI 外 8 处、4 个文件。[DocEnhancements](../../site/src/docs/DocEnhancements.tsx) 的 portal 用于文档内容挂载。
- **移动端**有 102 个文件直接导入 kit。1,395 处内联样式中，kit 外有 1,281 处、104 个文件。kit 外的 Pressable 为 143/61、TextInput 为 15/11、Modal 为 4/4。
- **移动分组**有 6 处与 Group 相同的三项样式。RunToggles 1 处和 [TeamPlanSheet](../../mobile/src/ui/team/TeamPlanSheet.tsx) 的 4 处可逐个评估。[RunSheet](../../mobile/src/ui/compose/RunSheet.tsx) 第 295 行还承担 `radiogroup` 和可访问名称，现有 Group 只接收 children 和 style，该处需保留分组语义。

## 依赖选择

| 现有来源 | 复用顺序和补依赖条件 |
| --- | --- |
| [桌面依赖](../../desktop/package.json) 为 React 18、Tailwind 4 | 先复用内部控件、定位和关闭 hook，尺寸或状态缺口先核对 variant、tone、size。桌面现行契约限制新增 UI 依赖，引入新库需单独说明现有实现的缺口、可删除的代码及兼容验证 |
| [站点依赖](../../site/package.json) 为 React 19、Tailwind 3，直接依赖 `@base-ui/react@1.10.0` | 已有 6 个文件导入 Popover、Dialog、Accordion 或 Autocomplete。优先核对同库能力。[锁文件](../../site/package-lock.json) 中 `@floating-ui/react-dom@2.1.10` 由 Base UI 间接引入 |
| [移动依赖](../../mobile/package.json) 为 Expo 58、React Native 0.88，直接依赖 `@expo/ui` | 常规页面先复用 kit，SwiftUI 已用于 [iOS 实时活动](../../mobile/src/widgets/TaskActivity.ios.tsx)。原生能力按具体平台验证 |
| CLI 的 Ink 渲染层 | 复用现有终端组件，对齐状态文案和键盘提示 |

## 首批建议 · 桌面「打开项目」菜单

[OpenProjectMenu](../../desktop/src/components/layout/OpenProjectMenu.tsx) 第 63 行在渲染时读取触发器位置，菜单放在下方 6px，右边至少留 12px。它执行打开外部应用的命令，使用 `menu/menuitem`。[Dropdown](../../desktop/src/components/ui/Dropdown.tsx) 使用 `listbox/option` 表达选值，两者的键盘和选择语义不同。

1. 从标签栏选择有多个打开目标的项目，记录常规窗口、短窗口和靠边时的菜单位置及焦点。如能复现溢出，先将视口和可观察结果写入回归用例。
2. 仅在该组件和对应测试中验证 `useAnchoredPosition`，用 `bottom-end`、间距 6、视口边距 12，测量完成后显示。沿用现有触发器、关闭逻辑和打开目标的调用。[OpenWithMenu](../../desktop/src/components/composite/OpenWithMenu.tsx) 另有滚动关闭及 mousedown 约定，当前菜单使用 pointerdown。
3. [组件测试](../../desktop/src/components/layout/OpenProjectMenu.test.tsx) 已覆盖空路径、单目标直开、多目标选择与图标。[标签栏测试](../../desktop/src/components/layout/TabBar.test.tsx) 模拟了菜单，可验证路径传递。实施时补右对齐、上下翻转、重复触发、外部点击、Esc、焦点、失败后重试及路径切换。
4. 在真实标签栏检查六主题、五语言、窄屏和长目标名。若最小宽度 220px 或列表高度仍造成裁剪，记录对应视口与滚动行为，单独评估尺寸处理。

后续视觉评审先看阅读层级、控件对齐和文字密度。桌面长内容使用不透明表面，玻璃限于紧凑的临时浮层、输入外壳和速览，检查关闭模糊与降低透明度时的回退。站点按 [Wandor 规范](site-maintenance.md) 使用纸张插画。动效围绕用户触发的状态变化，检查减少动效时的信息完整性。

## 复核口径

使用 TypeScript AST 解析四端已提交的 JS、JSX、TS、TSX，排除测试、声明、mock、fixture 和 dev 目录。桌面原生标签与函数调用只查 `desktop/src/components` 下 356 个文件。共享组件查整个 `desktop/src`、`site/src`、`mobile/src`，按直接命名导入及其 JSX 起始标签计数，排除各自基础组件目录或 kit 文件。设置页组件单查 SettingsSection 模块。CLI 查 `src` 中设计系统目录外的直接模块导入。

函数只计实际调用，内联样式只计直接对象字面量，字号与行高只计同一对象中的数值。按调用文件去重时，同一文件不同分支合为一个文件。源码计数用于定位复核对象，视觉结论以真实渲染为准。
