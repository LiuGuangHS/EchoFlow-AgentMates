# EchoFlow AgentMates

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-horizontal-dark.svg">
    <img src="docs/images/logo-horizontal.svg" alt="EchoFlow AgentMates" width="480">
  </picture>
</p>

[English](README.md) · **简体中文**

EchoFlow AgentMates 是一款**本地优先的 AI 编程工作台**，支持 macOS、Windows 和 Linux。打开项目，把开发和测试分给不同的 Agent，在桌面逐行审阅改动、预览网页。离开工位后，任务继续在电脑上运行，你可以用手机处理审批。

[下载桌面端](https://agentmates.echoflow.cn/download) · [开始第一条会话](docs/start/first-session.md) · [实战案例](docs/cases/index.md) · [使用文档](https://agentmates.echoflow.cn/start) · [反馈与讨论](https://github.com/LiuGuangHS/EchoFlow-AgentMates/discussions)

<!-- release:start -->
> **[v0.8.1 · 更新日志](release-notes/v0.8.1.md)** — 从标签栏跳到等待审批的会话，团队中断后先核对进度，再选择要恢复的成员。定时任务可以查到实际执行结果，微信文件也能按批次核对，避免断线后重复操作。
<!-- release:end -->

[![在 EchoFlow AgentMates 工作区对照示例会话和文件差异](docs/images/app/zh-CN/workspace-diff.webp)](docs/desktop/workspace.md)

*桌面端展示的是示例会话和录制的改动。打开[工作区指南](docs/desktop/workspace.md)，了解怎样逐行审阅、留下评论和撤销检查点记录的修改。*

## 用自己的项目试一试

| 想完成的任务 | 可以这样交代 | 怎样验收 |
| --- | --- | --- |
| [给列表加搜索框](docs/cases/ship-feature.md) | 按标题过滤任务，沿用现有布局。 | 在内置浏览器里试试有结果、无匹配、清空输入三种情况。 |
| [修复重复提交](docs/cases/fix-bug.md) | 先复现双击导致的重复提交，补一个回归测试，再修复。 | 同一条测试在修复前失败，修复后通过。 |
| [组队审查测试覆盖](docs/desktop/agent-teams.md) | 一人查功能入口，一人查已有测试，第三人汇总缺口。 | 核对任务依赖和成员记录，列出最值得补的三个测试。 |
| [安排每日审查](docs/cases/daily-review.md) | 每个工作日只读审查最近的提交。 | 按报告里的文件和行号定位问题，再试一遍建议的验证方法。 |

| [选择模型](docs/start/models.md) | [预览页面](docs/cases/ship-feature.md) |
| --- | --- |
| ![显示演示目录的模型菜单](docs/images/app/zh-CN/model-picker.webp) | ![内置浏览器里的静态示例页面](docs/images/app/zh-CN/workspace-preview.webp) |
| 每条会话都能选模型。图中使用演示目录。 | 在对话旁打开本地网页，把截图送回会话，指出要调整的地方。 |

## 开始使用

1. 在[下载页](https://agentmates.echoflow.cn/download)选择系统和处理器架构。使用 [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases) 时，在 **Assets** 中查找安装包。升级前核对[安装指南](docs/start/install.md)和[签名说明](docs/start/code-signing.md)。
2. [连接模型](docs/start/models.md)。可使用 [EchoFlow SiHub](docs/start/account.md)、官方账号、厂商 API、Magpie、Ollama 或 LM Studio。执行工具调用时，选择支持该能力的模型。
3. 打开项目，选好分支、工作树和[权限模式](docs/desktop/sessions.md)。可以先让 Agent [只读梳理项目](docs/cases/explore-project.md)，需要试验性改动时再用独立的 Git 工作树。

## 从分工到验收

- **组合专长。** 在本机内置引擎的标准会话中，多选科研、编程、数据分析和专业写作。桌面端按所选专长在本地核对引用、命令记录、比例和篇幅，发现疑点可起草复核请求。[会话指南](docs/desktop/sessions.md#组合专长)
- **组建团队。** 在[市场](docs/desktop/skills.md)选择专家和配套技能，在 [Agent Teams](docs/desktop/agent-teams.md) 里查看成员、依赖和消息。需要并行检查或分阶段交接时，可使用[动态工作流](docs/desktop/dynamic-workflow.md)。
- **选择执行引擎。** 直接用内置运行时，或在[运行时管理](docs/desktop/settings.md)接入 Antigravity CLI。可用的命令、附件和团队操作取决于所选引擎。
- **检查执行过程。** 跨会话搜索，查看工具调用和模型请求耗时，逐文件检查差异。开启浏览器操作并授权后，你可以在需要时接管标签页。[工作区](docs/desktop/workspace.md) · [设置与诊断](docs/desktop/settings.md)
- **跨设备接力。** [配对另一台电脑](docs/desktop/remote-hosts.md)后打开原主机的工作区。也可以用[手机浏览器扫码](docs/cases/phone-handoff.md)处理请求，或从[聊天软件](docs/im/index.md)跟进。原电脑需要保持运行和唤醒。原生安装包见[移动端分发说明](docs/mobile/index.md)。
- **扩展工作台。** 通过 MCP 连接外部工具，查看来源后安装社区技能，使用支持图像的服务生成或编辑图片，把重复工作设为定时任务。[连接器](docs/desktop/connectors.md) · [定时任务](docs/desktop/schedule.md)
- **操作桌面应用。** [Computer Use](docs/desktop/computer-use.md) 需要一次确认授权所有受支持应用，并授予对应的系统权限。未签名的 macOS 包无法使用此功能，升级也要手动下载安装。Windows 和 Linux 的部分后台操作可以让出鼠标，物理输入可能占用前台。

<details>
<summary>更多桌面功能</summary>

可以自定义子 Agent 的模型、工具和权限，管理 STDIO、Streamable HTTP、SSE 三种 MCP 连接，查看本地用量与诊断记录，选择主题或启用[桌面宠物](docs/desktop/pets.md)跟踪任务状态。消息平台支持 Telegram、飞书、微信、钉钉、WhatsApp、企业微信、QQ 和 Slack。

</details>

## 从源码启动 CLI

```bash
bun install
cp .env.example .env
./bin/agentmates
```

[安装与启动](docs/cli/index.md) · [命令参考](docs/cli/reference.md) · [环境变量](docs/cli/env.md)

## 常见问题

[首次使用](docs/start/index.md) · [桌面功能地图](docs/desktop/index.md) · [隐私与联网说明](docs/start/privacy.md) · [故障排查](docs/start/troubleshooting.md) · [常见问题解答](docs/start/faq.md)

[桌面架构](docs/internals/desktop.md) · [多 Agent 系统](docs/internals/agent.md) · [技能](docs/internals/skills.md) · [记忆](docs/internals/memory.md) · [桌面控制](docs/internals/computer-use.md) · [服务端 API](docs/internals/server.md) · [消息通道](docs/internals/channel.md) · [源码结构](docs/internals/structure.md) · [参与贡献](docs/internals/contributing.md)

## 反馈与讨论

使用问题、功能想法和实践交流请到 [Discussions](https://github.com/LiuGuangHS/EchoFlow-AgentMates/discussions)；可复现的产品问题请提交 [Issues](https://github.com/LiuGuangHS/EchoFlow-AgentMates/issues)。分享日志前先看 [SUPPORT.md](SUPPORT.md)，安全漏洞请遵循 [SECURITY.md](SECURITY.md)。

## 技术栈

| 类别 | 技术 |
|------|------|
| 语言 | TypeScript |
| 桌面 APP | Electron |
| 桌面 UI | React + Vite |
| 本地运行时 | [Bun](https://bun.sh) |
| 终端 UI | React + [Ink](https://github.com/vadimdemedes/ink) |
| CLI 解析 | Commander.js |
| API | Anthropic SDK |
| 协议 | MCP, LSP |

## 致谢

- [React](https://github.com/facebook/react)：前端工程与组件化 UI 生态。
- [Electron](https://github.com/electron/electron)：跨端桌面应用能力与工程实践。
- [cc-switch](https://github.com/farion1231/cc-switch)：模型供应商配置能力参考。
- [agent-desktop](https://github.com/vercel-labs/agent-desktop)（Vercel Labs）：Windows / Linux Computer Use 直接复用其原生实现，固定版本 **1.0.2**、commit `9eb9b296192fcb70bda25e918cd6dd66abfa3d0d`；保留 [Apache-2.0 许可](native/agent-desktop/LICENSE)、[来源与摘要](native/agent-desktop/UPSTREAM.json)及[本地改动说明](native/agent-desktop/PATCHES.md)。

## 许可说明

根目录的 [LICENSE](LICENSE) 仅保留 EchoFlow AgentMates 原创内容的全部权利；该原创内容的授权须另行取得由 LiuGuangHS / EchoFlow AgentMates 签署的书面协议。它不授予第三方代码的许可，也不是完整的最终用户许可协议。

复用的 agent-desktop 代码保留 Apache-2.0 许可。其他第三方代码和依赖保留各自适用的许可与声明，见[第三方许可](THIRD_PARTY_LICENSES.md)及源码附带的声明。
