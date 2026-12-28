---
title: DeepSeek Harness
nav_title: DeepSeek Harness
description: 在 EchoFlow AgentMates 里通过官方 npx 按需运行原版 DeepSeek Harness。
order: 10
---

# DeepSeek Harness

在桌面端打开「**设置 → 运行时管理**」，找到 **DeepSeek Harness**，点击「**启动**」。状态变为「运行中」后，点击「**打开 DeepSeek Harness**」进入独立窗口。

首次启动时，桌面端通过 `npx` 下载并运行官方 npm 包 `@deepseek-ai/dsh`，需要网络连接。之后启动时会使用 npm 缓存。运行期间点击「**检查更新并重启**」可让 npm 在线检查新版本。

## Node.js 运行环境

桌面端先检测系统中的 Node.js，再检测自己管理的运行时；没有兼容版本时，首次启动会在应用数据目录下载并校验 Node.js LTS。当前最低要求为 Node.js 22.19.0。不会安装或改写系统 Node.js。

「运行时管理」中的 DeepSeek Harness 卡片会显示独立窗口所用的 Node.js 版本及来源。

## 登录与数据隔离

DSH 的配置、会话和插件数据保存在 `deepseek-harness` 专属目录，不会与桌面端的服务商、会话、Skills、MCP 或 Agents 自动同步。DSH 启动时打印的一次性认证 URL 只在 Electron 主进程内存中暂存，用于首次打开和完成认证跳转；认证完成后立即丢弃，不写入配置、日志或渲染进程状态。

在独立窗口内配置模型、登录账号和管理插件。打开窗口的一次性地址只用于连接本地服务。要在 EchoFlow AgentMates 主聊天中选择模型，请在 EchoFlow AgentMates 的服务商设置中配置。

## 生命周期控制

| 状态 | 操作 |
|---|---|
| 已停止 | 启动，或检查更新并启动 |
| 正在准备并启动 | 等待 npx 解析包并启动本地服务 |
| 运行中 | 打开 DeepSeek Harness、重启、停止或检查更新并重启 |
| 没有可用的兼容 Node.js | 点击「准备运行环境并启动」，失败时查看卡片上的错误 |

服务绑定到 `127.0.0.1`，端口按需分配。状态页展示可识别的 DSH 版本、Node 版本与来源，并在页面内显示启动错误。

## 常见问题

**首次启动失败或下载很慢。** 确认网络可访问 npm registry，并重试。DSH 的包下载由官方 npm 流程处理。

**更新后行为变化。** DSH 目前仍是预览软件；用「检查更新并重启」前请留意其数据兼容性。EchoFlow AgentMates 不会自动迁移或清理 DSH 数据。

**在 EchoFlow AgentMates 里配的模型，DSH 里为什么没有？** 两边的数据目录相互独立，模型需要在 DSH 自己的界面中配置。

**DSH 会话会进入桌面端的会话列表吗？** 不会。DSH 使用自己的会话存储，也不接入桌面端的 Agent Loop。
