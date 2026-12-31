# EchoFlow AgentMates

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-horizontal-dark.svg">
    <img src="docs/images/logo-horizontal.svg" alt="EchoFlow AgentMates" width="480">
  </picture>
</p>

[English](README.en.md) · [简体中文](README.zh-CN.md)

EchoFlow AgentMates is a **local-first AI coding workspace for macOS, Windows, and Linux**. Give agents a project, split the work across a team, and review the diff next to a running preview. When you step away, you can approve a command from your phone while the task runs on your computer.

[Download for desktop](https://agentmates.echoflow.cn/en/download) · [Start a session](docs/en/start/first-session.md) · [Try an example](docs/en/cases/index.md) · [Documentation](https://agentmates.echoflow.cn/en/start) · [Discussions](https://github.com/LiuGuangHS/EchoFlow-AgentMates/discussions)

<!-- release:start -->
> **[v0.9.1 · Release notes](release-notes/v0.9.1.md)** — Combine research, coding, data analysis and writing in one chat. Review pending decisions in the sidebar, check team handoffs and scheduled runs, and pick up conversations from your phone.
<!-- release:end -->

[![Review a sample conversation and its file changes side by side in EchoFlow AgentMates](docs/images/app/en/workspace-diff.webp)](docs/en/desktop/workspace.md)

*The desktop app showing a sample session and recorded changes. Open the [workspace guide](docs/en/desktop/workspace.md) to review individual lines, leave feedback, and undo edits covered by a checkpoint.*

## Try it on a project

| Task | What to ask for | What to check |
| --- | --- | --- |
| [Build a search box](docs/en/cases/ship-feature.md) | Filter the task list by title. Keep the existing layout. | Try a match, a missing title, and an empty query in the browser preview. |
| [Fix duplicate submissions](docs/en/cases/fix-bug.md) | Reproduce the double click, add a regression test, then fix it. | The same test fails before the fix and passes after it. |
| [Run a team review](docs/en/desktop/agent-teams.md) | Have one agent map entry points and another inspect tests. Ask a third to rank the gaps. | Review the dependencies, member reports, and three highest-priority tests. |
| [Schedule a daily review](docs/en/cases/daily-review.md) | Review recent commits every weekday without editing files. | Follow each finding to a file and line, then try the suggested check. |

| [Choose a model](docs/en/start/models.md) | [Preview the result](docs/en/cases/ship-feature.md) |
| --- | --- |
| ![Model picker with a sample catalog](docs/images/app/en/model-picker.webp) | ![Static sample page in the desktop browser](docs/images/app/en/workspace-preview.webp) |
| Pick a model for the session. The menu shows demo entries. | Open the local site beside the conversation and send a screenshot back for another pass. |

## Set up your workspace

1. Pick your system and CPU on the [download page](https://agentmates.echoflow.cn/en/download). On [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases), look for an installer under **Assets**. Check the [installation guide](docs/en/start/install.md) and [signing policy](docs/en/start/code-signing.md) before upgrading.
2. [Connect a model](docs/en/start/models.md) via [EchoFlow SiHub](docs/en/start/account.md), a supported account, a provider API, Magpie, Ollama, or LM Studio. Choose a model that supports tool calls.
3. Open a project and select a branch, a working tree, and a [permission mode](docs/en/desktop/sessions.md). Try a read-only [project walkthrough](docs/en/cases/explore-project.md) or use a separate Git worktree for edits.

## Work across agents and devices

- **Combine expertise.** In a local standard session with the bundled engine, mix research, coding, data analysis, and professional writing. The desktop app checks citations, command records, proportions, and length locally according to your selection. You can draft a follow-up from the findings. [Session guide](docs/en/desktop/sessions.md#combine-expertise)
- **Coordinate a team.** Choose specialists and bundled skills in the [market](docs/en/desktop/skills.md). [Agent Teams](docs/en/desktop/agent-teams.md) shows members, dependencies, and messages. Use [Dynamic Workflows](docs/en/desktop/dynamic-workflow.md) for parallel checks and multi-stage handoffs.
- **Choose the execution engine.** Start with the bundled runtime or connect Antigravity CLI in [Runtime management](docs/en/desktop/settings.md). The selected engine determines which commands, attachments, and team actions are available.
- **Review work as it happens.** Search across sessions, inspect tool calls and model timings, review files line by line, and take over a browser tab during an authorized task. [Workspace](docs/en/desktop/workspace.md) · [Settings and diagnostics](docs/en/desktop/settings.md)
- **Continue on another device.** [Pair a second computer](docs/en/desktop/remote-hosts.md) to open the host workspace. Scan a QR code in a [phone browser](docs/en/cases/phone-handoff.md) to respond to requests, or connect a [messaging platform](docs/en/im/index.md). Keep the host awake and running. Check [mobile availability](docs/en/mobile/index.md) for native builds.
- **Extend the workspace.** Add MCP connectors, install community skills after reviewing their source, generate images with a compatible provider, and schedule recurring work. [Connectors](docs/en/desktop/connectors.md) · [Scheduled tasks](docs/en/desktop/schedule.md)
- **Control desktop apps.** [Computer Use](docs/en/desktop/computer-use.md) requires consent for all supported apps and the relevant OS permissions. Unsigned macOS builds cannot use it and require manual updates. On Windows and Linux, supported background actions can leave the pointer free, while physical input may take focus.

<details>
<summary>More desktop features</summary>

Customize subagents, tools, and permissions. Configure MCP over STDIO, Streamable HTTP, or SSE. Review local usage and diagnostics, choose a theme, or enable a [desktop pet](docs/en/desktop/pets.md) to follow task status. Supported messaging integrations include Telegram, Feishu, WeChat, DingTalk, WhatsApp, WeCom, QQ, and Slack.

</details>

## Run the CLI from source

```bash
bun install
cp .env.example .env
./bin/agentmates
```

[CLI setup](docs/en/cli/index.md) · [Commands](docs/en/cli/reference.md) · [Environment variables](docs/en/cli/env.md)

## Documentation

[Getting started](docs/en/start/index.md) · [Desktop features](docs/en/desktop/index.md) · [Privacy and network access](docs/en/start/privacy.md) · [Troubleshooting](docs/en/start/troubleshooting.md) · [FAQ](docs/en/start/faq.md)

[Architecture](docs/en/internals/desktop.md) · [Agents](docs/en/internals/agent.md) · [Skills](docs/en/internals/skills.md) · [Memory](docs/en/internals/memory.md) · [Computer Use](docs/en/internals/computer-use.md) · [Server API](docs/en/internals/server.md) · [Channels](docs/en/internals/channel.md) · [Source layout](docs/en/internals/structure.md) · [Contributing](docs/en/internals/contributing.md)

## Feedback

Use [Discussions](https://github.com/LiuGuangHS/EchoFlow-AgentMates/discussions) for questions and ideas, and [Issues](https://github.com/LiuGuangHS/EchoFlow-AgentMates/issues) for reproducible bugs. Read [SUPPORT.md](SUPPORT.md) before sharing logs and [SECURITY.md](SECURITY.md) for vulnerabilities.

## Stack and acknowledgements

TypeScript, Electron, React + Vite, Bun, React + Ink, Commander.js, Anthropic SDK, MCP, and LSP.

- [React](https://github.com/facebook/react) and [Electron](https://github.com/electron/electron): UI ecosystem and cross-platform desktop capabilities.
- [agent-desktop](https://github.com/vercel-labs/agent-desktop) by Vercel Labs: directly reused Windows / Linux native implementation, pinned to **1.0.2**, commit [`9eb9b296192fcb70bda25e918cd6dd66abfa3d0d`](https://github.com/vercel-labs/agent-desktop/tree/9eb9b296192fcb70bda25e918cd6dd66abfa3d0d). Retained [Apache-2.0 license](native/agent-desktop/LICENSE), [provenance and hashes](native/agent-desktop/UPSTREAM.json), and [local changes](native/agent-desktop/PATCHES.md).
- [cc-switch](https://github.com/farion1231/cc-switch): model provider configuration references.
- [LINUX DO](https://linux.do/): community practices and inspiration.

## License

The root [LICENSE](LICENSE) reserves all rights in original EchoFlow AgentMates work only. Permission for that work requires a separate written agreement signed by LiuGuangHS / EchoFlow AgentMates. It does not license third-party code and is not a full end-user license agreement.

Reused agent-desktop code retains its Apache-2.0 license. Other third-party code and dependencies retain their applicable licenses and notices; see [Third-Party Licenses](THIRD_PARTY_LICENSES.md) and the notices alongside the source.
