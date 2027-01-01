import { landingMeta } from '../../content/landingMeta.js'

export type LandingLocale = 'zh' | 'en'
export type TaskCategory = 'team' | 'code' | 'apps' | 'review'
export type FeatureId = 'teams' | 'computer-use' | 'models' | 'workbench' | 'skills'

// The Android guide links to the public APK and to standalone development builds.
export const MOBILE_LINKS = {
  android: 'https://agentmates.echoflow.cn/mobile',
  testFlight: 'https://agentmates.echoflow.cn/en/desktop/remote'
}

export interface TaskSuggestion {
  label: string
  prompt: string
  category: TaskCategory
  route: string
}

export interface LandingFeature {
  id: FeatureId
  tab: string
  title: string
  body: string
  route: string
  alt: string
}

export interface LandingContent {
  screenshotNote: string
  hero: {
    headline: string
    accent: string
    description: string[]
    desktopAlt: string
    phoneAlt: string
  }
  overview: { tab: string; title: string; body: string; route: string }
  downloads: {
    desktop: string
    android: string
    iphone: string
    androidLabel: string
    iphoneLabel: string
    requirement: string
  }
  mobile: {
    description: string
    abilities: { title: string; body: string }[]
    connection: string
    docs: string
    route: string
    screens: { caption: string; alt: string }[]
  }
  taskSuggestions: TaskSuggestion[]
  features: LandingFeature[]
  workflowSteps: {
    title: string
    body: string
    route: string
    relatedGuide?: { label: string; route: string }
  }[]
  faqs: { question: string; answer: string }[]
}

export const landingContent: Record<LandingLocale, LandingContent> = {
  zh: {
    screenshotNote: '截图使用合成会话、录制结果与本地演示，非在线执行或原生端验收证据。手机画面均为 H5 浏览器。',
    hero: {
      headline: '让 Agent 并行开发，',
      accent: '你来验收',
      description: landingMeta.zh.lines,
      desktopAlt: 'EchoFlow AgentMates 桌面端：合成的欢迎会话，展示录制结果',
      phoneAlt: 'EchoFlow AgentMates 中文 H5 浏览器：合成的待审批请求，尚未批准或执行'
    },
    overview: {
      tab: '概览',
      title: '桌面看改动，手机做决定。',
      body: '选一个项目和权限模式，让 Agent 读代码、改文件、跑测试。需要确认命令时，打开手机上的会话，核对请求后再决定是否放行。',
      route: '/desktop'
    },
    downloads: {
      desktop: '下载桌面端',
      android: 'Android 安装与更新',
      iphone: 'iPhone 分发状态',
      androidLabel: '查看 EchoFlow AgentMates Android 安装与更新指南',
      iphoneLabel: '查看 EchoFlow AgentMates iPhone 分发状态',
      requirement: 'Android 正式版需要连接电脑。ARM64 本机开发版可直接在手机上运行任务，请从 GitHub Actions 下载。'
    },
    mobile: {
      description: '在 Android 或 iPhone 上扫码，用浏览器打开会话。手机锁屏后，任务继续在电脑上运行。',
      abilities: [
        { title: '审批命令', body: '允许或拒绝 Agent 运行命令、修改文件。' },
        { title: '回答提问', body: '选好答案，Agent 就能继续工作。' },
        { title: '派新任务', body: '发一句话，在电脑上开启新会话。' }
      ],
      connection: '同一 Wi-Fi 下直接连接，外出时走 Cloudflare。电脑需要开着，EchoFlow AgentMates 保持运行。',
      docs: '了解手机连接',
      route: '/desktop/remote',
      screens: [
        { caption: '查看项目会话', alt: '中文 H5 浏览器首页：agentmates-demo 项目的合成会话列表' },
        { caption: '核对待审批命令', alt: '中文 H5 浏览器审批面板：合成的待审批请求，尚未批准或执行' },
        { caption: '查看回复与文件摘要', alt: '中文 H5 浏览器会话页：已完成的合成 v0.7.6 发布说明对话与文件变更摘要' }
      ]
    },
    taskSuggestions: [
      { label: '并行调查', prompt: '创建一个 Agent Team，只读检查测试覆盖。一人梳理功能入口，一人查已有测试，最后汇总最值得补的三个测试，附文件路径。', category: 'team', route: '/desktop/agent-teams' },
      { label: '改页面', prompt: '给任务列表加一个按标题搜索的输入框。沿用现有样式，验证有结果、无匹配和清空输入三种状态。', category: 'code', route: '/cases/ship-feature' },
      { label: '审改动', prompt: '只读审阅未提交的改动。按影响排序列出可能的回归，附文件、行号和复现步骤。', category: 'review', route: '/cases/daily-review' },
      { label: '操作应用', prompt: '在备忘录里新建一条「本周计划」，写下阅读、散步和整理项目三个事项。只操作这一条笔记。', category: 'apps', route: '/desktop/computer-use' }
    ],
    features: [
      {
        id: 'teams',
        tab: 'Agent Teams',
        title: '先分工，再汇总。',
        body: '让一名成员实现欢迎页，另一名复核文案和无障碍体验。确认分工后，在同一面板看进度、依赖和消息。需要改方向时，暂停团队，选出要继续的成员。',
        route: '/desktop/agent-teams',
        alt: 'Agent Teams 演示提案：2 个拟议成员及任务处于 review_pending 待审阅状态，均未开始'
      },
      {
        id: 'computer-use',
        tab: 'Computer Use',
        title: '让 Agent 操作应用。',
        body: '在设置里启用并确认对所有受支持应用的授权。macOS 需要可用的签名组件，未签名包无法启用。Windows 和 Linux 支持部分后台语义操作，物理输入可能占用鼠标或键盘。',
        route: '/desktop/computer-use',
        alt: 'Linux 上的 Computer Use 设置页：已禁用，运行组件不可用'
      },
      {
        id: 'models',
        tab: '多模型',
        title: '每条会话，自己选模型。',
        body: '在 EchoFlow SiHub 主站选「登录并使用福利」，或在专线选「登录并使用」。通过系统浏览器确认后即可打开草稿。也可用 Claude、ChatGPT、Grok 等账号、厂商 API、本机 Magpie、Ollama 或 LM Studio。需要 Agent 动手时，选支持工具调用的模型。',
        route: '/start/models',
        alt: '输入框的模型菜单：无凭据的 EchoFlow AgentMates 演示目录，展示 3 个模型'
      },
      {
        id: 'workbench',
        tab: '工作台',
        title: '对着页面审代码。',
        body: '在对话旁打开本地网页，试试新加的搜索框。空状态不对？选中页面元素或截张图发回会话，再对照文件差异留下行级意见。',
        route: '/desktop/workspace',
        alt: '桌面工作台：合成会话与录制结果，内置浏览器展示静态双语本地演示页面'
      },
      {
        id: 'skills',
        tab: '专家与技能',
        title: '从现成案例开始。',
        body: '用主站 API Key 访问内容市场，挑选专家或专家团，从「场景与案例」把提示词带入新会话。技能页还能浏览 ClawHub 与 SkillHub，安装前先看来源、扫描状态和文件内容。',
        route: '/desktop/skills',
        alt: '技能市场：内置目录的 398 个技能及其扫描状态徽标；徽标非独立安全审计结论'
      }
    ],
    workflowSteps: [
      { title: '安装桌面端', body: '选择适合你电脑的 macOS、Windows 或 Linux 版本，下载并安装。', route: '/start/install' },
      { title: '连接模型', body: '登录账号、配置 API 或连接本地模型。选择本次会话的模型，按需设置新会话默认模型。', route: '/start/models' },
      { title: '选择运行时', body: '安装包已带内置引擎。要用 Antigravity CLI，可在运行时管理中检测安装、登录并检查更新，随后在新会话里选择它。', route: '/desktop/settings' },
      {
        title: '发起任务',
        body: '打开项目，说明目标并选好权限。在本机内置引擎的标准会话里，勾选「科研」和「数据分析」来核对引用和比例。若回答写成 12/40（35%），展开「待复核」就能看到 12/40 = 30%。',
        route: '/start/first-session',
        relatedGuide: { label: '组合专长', route: '/desktop/sessions#组合专长' }
      },
      { title: '审阅改动', body: '逐个文件检查差异，预览页面，在需要调整的地方留下行级反馈。', route: '/desktop/workspace' }
    ],
    faqs: [
      { question: 'EchoFlow AgentMates 的使用条款是什么？', answer: '请阅读仓库 LICENSE 与 THIRD_PARTY_LICENSES.md。根许可证仅保留 EchoFlow AgentMates 原创内容的全部权利；该原创内容的授权须另行取得由 LiuGuangHS / EchoFlow AgentMates 签署的书面协议。它不授予第三方代码许可，也不是完整的最终用户许可协议。第三方代码保留各自适用的许可与声明。模型订阅和 API 费用由相应服务商收取。' },
      { question: '我的设备能用吗？', answer: '桌面端支持 macOS、Windows 和 Linux。在下载页选择系统和处理器架构，查看对应的安装包。如果下载页列出了 Android 正式版 APK，安装后可扫码连接电脑。若未列出，可在 GitHub Releases 的各版本附件（Assets）中查找。Android 和 iPhone 都能扫码用浏览器接力。' },
      { question: '手机怎么连上电脑？', answer: '在桌面端「手机连接」里开启浏览器连接，用手机扫码配对。同一 Wi-Fi 下可以直接连接，外出时可以使用 Cloudflare。通过扫码接入的任务在电脑上运行。' },
      { question: '可以用我已经有的模型吗？', answer: '可以。支持通过 Claude、ChatGPT、Grok 官方账号登录，也可配置第三方 API 或连接本地模型。可用模型取决于账号权限和服务商；完整的 Agent 工作流还需要模型支持工具调用。' },
      { question: 'Computer Use 会抢我的鼠标吗？', answer: 'macOS 未签名包无法使用此功能。具备签名组件的 macOS 14.4 及更新版本支持后台操作。Windows 和 Linux 支持受控件与桌面环境限制的后台语义操作，物理输入可能占用真实鼠标或键盘。Linux 需要可用的图形会话与 AT-SPI 服务；后台操作仍可能改变应用焦点或内容，不会创建独立虚拟桌面。启用前需要完成应用内确认及相应系统授权。' },
      { question: '我能控制 AI 改哪些东西吗？', answer: '可以选择权限模式。默认「询问权限」会在需要授权的写文件、执行命令操作前请求确认，也可以切换到仅规划等模式。编辑后可在工作区审阅差异、留下反馈。Computer Use 单独启用并确认后可操作所有受支持应用，因此也要在任务中写清范围。' }
    ]
  },
  en: {
    screenshotNote: 'Screenshots use synthetic conversations, recorded results, and local demos, not evidence of live execution or native app acceptance testing. All phone views are H5 browser screens.',
    hero: {
      headline: 'Code in parallel. ',
      accent: 'Review together.',
      description: landingMeta.en.lines,
      desktopAlt: 'EchoFlow AgentMates desktop (Chinese interface): a synthetic welcome conversation with recorded results',
      phoneAlt: 'EchoFlow AgentMates H5 browser (Chinese interface): a synthetic pending request, not approved or executed'
    },
    overview: {
      tab: 'Overview',
      title: 'Review at your desk. Approve on the go.',
      body: 'Open a local project and describe a change. Your agent reads the code, edits files and runs checks. Review the diff on your desktop or approve requests from your phone browser.',
      route: '/en/desktop'
    },
    downloads: {
      desktop: 'Get the desktop app',
      android: 'Install and update on Android',
      iphone: 'iPhone availability',
      androidLabel: 'How to install and update EchoFlow AgentMates on Android',
      iphoneLabel: 'Check EchoFlow AgentMates iPhone availability',
      requirement: 'The public Android release requires a computer. To run tasks on your phone, get the ARM64 standalone development build from GitHub Actions.'
    },
    mobile: {
      description: 'Scan a QR code in your Android or iPhone browser. Follow progress on your phone while tasks run on your computer.',
      abilities: [
        { title: 'Approve requests', body: 'Allow or deny commands and file edits.' },
        { title: 'Answer questions', body: 'Choose an answer so the agent can continue.' },
        { title: 'Start new tasks', body: 'Send a message to start a session on your computer.' }
      ],
      connection: 'Connect directly on the same Wi-Fi, or through Cloudflare when you are away. Your computer stays on with EchoFlow AgentMates running.',
      docs: 'How phone pairing works',
      route: '/en/desktop/remote',
      screens: [
        { caption: 'Find your session', alt: 'H5 browser home (Chinese interface): synthetic sessions in the agentmates-demo project' },
        { caption: 'Inspect a pending command', alt: 'H5 browser approval panel (Chinese interface): a synthetic pending request, not approved or executed' },
        { caption: 'Read the change summary', alt: 'H5 browser conversation (Chinese interface): completed synthetic v0.7.6 release notes and a file change summary' }
      ]
    },
    taskSuggestions: [
      { label: 'Team up', prompt: 'Create an Agent Team for a read-only review. Have one member trace entry points and another inspect tests. Rank the top three coverage gaps and cite the files.', category: 'team', route: '/en/desktop/agent-teams' },
      { label: 'Build', prompt: 'Add a title search to the task list. Match the existing style and check a match, no matches, and clearing the field.', category: 'code', route: '/en/cases/ship-feature' },
      { label: 'Review', prompt: 'Review uncommitted changes without editing files. Rank possible regressions by impact. Include file paths, line numbers, and steps to reproduce.', category: 'review', route: '/en/cases/daily-review' },
      { label: 'Use apps', prompt: 'In Notes, create “This week” with three tasks: read, take a walk and tidy up the project. Only edit this note.', category: 'apps', route: '/en/desktop/computer-use' }
    ],
    features: [
      {
        id: 'teams',
        tab: 'Agent Teams',
        title: 'Plan the work together.',
        body: 'Ask one teammate to build a welcome page and another to review the copy and accessibility. Approve the plan, follow dependencies and messages, then pause the team or resume selected members.',
        route: '/en/desktop/agent-teams',
        alt: 'Agent Teams demo proposal (Chinese interface): 2 proposed members and tasks in review_pending, none started'
      },
      {
        id: 'computer-use',
        tab: 'Computer Use',
        title: 'Let your agent work across apps.',
        body: 'Enabling this feature grants access to all supported apps after you confirm. macOS requires signed components. Windows and Linux support some background semantic actions. Physical input may use your mouse or keyboard.',
        route: '/en/desktop/computer-use',
        alt: 'Computer Use settings on Linux (Chinese interface): disabled, runtime unavailable'
      },
      {
        id: 'models',
        tab: 'Models',
        title: 'Choose a model per session.',
        body: 'On EchoFlow SiHub Main, choose “Sign in for free models.” On Dedicated, choose “Sign in and start.” Confirm in your system browser to open a draft. Or use Claude, ChatGPT, Grok, provider APIs, Magpie, Ollama, or LM Studio. File edits and commands require tool calling.',
        route: '/en/start/models',
        alt: 'Composer model menu (Chinese interface): EchoFlow AgentMates demo catalog with 3 models, configured without credentials'
      },
      {
        id: 'workbench',
        tab: 'Workbench',
        title: 'Check the page beside the code.',
        body: 'Open the local page beside the conversation. Try the search field. If the empty state looks wrong, send the element or a screenshot back to the agent and comment on specific lines in the diff.',
        route: '/en/desktop/workspace',
        alt: 'Desktop workbench (Chinese interface): a synthetic conversation with recorded results and a static bilingual local demo in the built-in browser'
      },
      {
        id: 'skills',
        tab: 'Experts & skills',
        title: 'Start with a working example.',
        body: 'Use a Main API key to browse experts and teams or turn an example prompt into a draft. Browse ClawHub and SkillHub skills and inspect the source, scan status, and files before installing.',
        route: '/en/desktop/skills',
        alt: 'Skills Market (Chinese interface): 398 skills in the bundled catalog with scan-status badges, not an independent security audit'
      }
    ],
    workflowSteps: [
      { title: 'Install the desktop app', body: 'Download and install the build for macOS, Windows, or Linux.', route: '/en/start/install' },
      { title: 'Connect a model', body: 'Use an account, an API, or a local model. Choose a model for this chat and optionally set a default for new chats.', route: '/en/start/models' },
      { title: 'Pick a runtime', body: 'Use the bundled engine or open Runtime management to find, sign in to, and update Antigravity CLI. Select it when starting a new session.', route: '/en/desktop/settings' },
      {
        title: 'Start a task',
        body: 'Open a project, describe your goal, and set permissions. In a local standard session with the bundled engine, select Research and Data analysis to check citations and proportions. If a reply reports 12/40 (35%), expand “Review needed” to see 12/40 = 30%.',
        route: '/en/start/first-session',
        relatedGuide: { label: 'Combine expertise', route: '/en/desktop/sessions#combine-expertise' }
      },
      { title: 'Review changes', body: 'Check the diff file by file, preview the page, and leave feedback on individual lines.', route: '/en/desktop/workspace' }
    ],
    faqs: [
      { question: 'What are the EchoFlow AgentMates use terms?', answer: 'Read LICENSE and THIRD_PARTY_LICENSES.md in the repository. The root license reserves all rights in original EchoFlow AgentMates work only. Permission for that work requires a separate written agreement signed by LiuGuangHS / EchoFlow AgentMates. It does not license third-party code and is not a full end-user license agreement. Third-party code retains its applicable licenses and notices. Model subscriptions and API usage are billed separately by your provider.' },
      { question: 'Will it work on my devices?', answer: 'The desktop app supports macOS, Windows, and Linux. Choose your system and processor on the download page to see available installers. If the download page lists a public Android APK, install it and scan the QR code to pair with your computer. Otherwise, check the Assets section on GitHub Releases. On Android or iPhone, you can also scan the code and open the link in your browser.' },
      { question: 'How do I connect my phone?', answer: 'Enable browser access under Phone connection in the desktop app and scan its QR code. Connect directly on the same Wi-Fi, or through Cloudflare when away. Tasks started through this connection run on your computer.' },
      { question: 'Can I use a model I already have?', answer: 'Yes. Sign in with an official Claude, ChatGPT, or Grok account, configure a third-party API, or connect a local model. Available models depend on your account and provider. Agent workflows also require a model that supports tool calling.' },
      { question: 'Will Computer Use take over my mouse?', answer: 'Unsigned macOS builds cannot use this feature. Signed components on macOS 14.4 and later support background actions. Windows and Linux support background semantic operations where the control and desktop environment allow them; physical input may use your mouse or keyboard. Linux needs an available graphical session and AT-SPI services. Background operations can still change app focus or content and do not create a separate virtual desktop. Enabling the feature requires in-app consent and the relevant system permissions.' },
      { question: 'Can I control what AI changes?', answer: 'Choose a permission mode. The default Ask mode requests approval for file writes and commands that require authorization; other modes include planning only. Review edits and leave feedback in the workspace. Computer Use is enabled separately: once confirmed, it can operate all supported apps, so define the scope in your task as well.' }
    ]
  }
}
