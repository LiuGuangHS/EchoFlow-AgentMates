---
title: DeepSeek Harness
nav_title: DeepSeek Harness
description: Run the original DeepSeek Harness on demand through the official npx package.
order: 10
---

# DeepSeek Harness

In the desktop app, go to **Settings → Runtime management**. Find **DeepSeek Harness** and select **Start**. When the status changes to **Running**, select **Open DeepSeek Harness** to open its own window.

The first start requires network access. EchoFlow AgentMates uses `npx` to download and run the official `@deepseek-ai/dsh` npm package. Subsequent starts use the npm cache. While the service is running, select **Check for updates and restart** to have npm check for a newer version online.

## Node.js runtime

The desktop app checks system Node.js first, then its app-managed runtime. If neither meets the requirement, the first start downloads and verifies a compatible Node.js LTS in the app data directory. The current minimum is Node.js 22.19.0. It does not install or modify system Node.js.

The DeepSeek Harness card shows the Node.js version used by the standalone window and whether EchoFlow AgentMates or your system provides it.

## Authentication and data isolation

DSH configuration, sessions, and plugin data live in its own `deepseek-harness` directory. They are not synchronized with the desktop app’s providers, sessions, Skills, MCP servers, or agents. DSH's one-time authenticated URL is held briefly in Electron's main-process memory for the initial navigation. It is discarded after the authentication redirect and is never written to config, logs, or renderer state.

Use the standalone window to configure models, sign in, and manage plugins. The one-time URL connects the window to the local service. For the main EchoFlow AgentMates chat, configure models in EchoFlow AgentMates’s provider settings.

## Lifecycle

| State | Actions |
|---|---|
| Stopped | Start, or Check for updates and start |
| Preparing and starting | Wait for npx to resolve the package and start the local service |
| Running | Open DeepSeek Harness, Restart, Stop, or Check for updates and restart |
| Compatible Node.js unavailable | Select Prepare environment and start. Check the card for errors if this fails. |

The service binds to `127.0.0.1` on an automatically allocated port. The panel shows a DSH version when it can identify one from startup output, the Node.js version and source, and startup errors.

## Troubleshooting

**The first start fails or downloads slowly.** Check that the network can reach the npm registry, then retry. The package download uses the official npm flow.

**Behavior changed after an update.** DSH is still preview software. Review its data compatibility before selecting **Check for updates and restart**. EchoFlow AgentMates does not migrate or delete DSH data.

**My EchoFlow AgentMates models are not in DSH.** Their data directories are separate; configure models in DSH itself.

**Will DSH sessions appear in the desktop app?** No. DSH has its own session store and does not use the desktop app’s agent loop.
