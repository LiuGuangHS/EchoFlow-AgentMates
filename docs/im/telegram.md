---
title: Telegram 接入
nav_title: Telegram
description: 从 BotFather 获取 Bot Token 并填入桌面端，在 Telegram 私聊里用按钮或文字审批。
order: 2
---

# Telegram 接入

向 `@BotFather` 获取 Token，填入桌面端，再授权发消息的账号。机器人只处理私聊，主机需要能连接 Telegram。

## 创建机器人

在 Telegram 里搜索官方账号 `@BotFather`。

![搜索 BotFather](../images/im/telegram/01-search-botfather.png)

给它发送 `/newbot`。

![发送 newbot 命令](../images/im/telegram/02-newbot-command.png)

按提示走完两步：

1. 取一个机器人名称，例如 `EchoFlow AgentMates 机器人`。
2. 取一个用户名，全英文且必须以 `_bot` 结尾，例如 `agentmates_helper_bot`。

创建成功后复制 BotFather 返回的**Bot Token**。这枚 Token 等同于机器人的密码，别贴到公开的地方。

## 在桌面端填 Token

1. 打开「设置」→「IM 接入」，切到「Telegram」Tab。
2. 把 Bot Token 粘进「Bot Token」。
3. 点「保存」。

![填写 Bot Token](../images/im/telegram/04-fill-bot-token.png)

「允许的用户」留空时，只有已配对的账号能用。也可以填入 Telegram 数字用户 ID，多个用逗号分隔，点「保存」直接授权。更换 Bot Token 会保留两份名单，请先核对。

## 配对

已获授权的账号可以跳过这一步。若需配对，在页面顶部的「配对管理」点「生成配对码」，6 位码立即生效。

![生成配对码](../images/im/telegram/05-generate-pairing-code.png)

在 Telegram 里私聊刚创建的机器人，随便发一条消息，按提示把这枚码发过去。看到配对成功提示就可以开始对话。

![配对成功](../images/im/telegram/06-pair-success.png)

配对码 60 分钟内有效、只能用一次，重新生成后旧码立刻作废。连续输错会被限流，等几分钟再试。

## 支持的命令

- `/start` — 显示帮助和可用命令
- `/help` — 显示当前可用命令
- `/projects` — 列出最近项目并切换
- `/resume` — 选择并恢复历史会话
- `/status` — 当前项目、模型、运行状态和任务摘要
- `/new` — 在默认工作目录新建会话。`/new <项目编号、名称或路径>` 在指定项目新建会话
- `/clear` — 清空上下文，保留项目绑定
- `/stop` — 停止本轮生成
- `/provider` — 查看或切换 Provider
- `/model [model]` — 查看或切换模型
- `/skills` — 查看当前项目可用的 Skills，点选后直接调用

## Agent 能力与边界

Telegram 不是一套独立的问答模型。普通消息和从 `/skills` 点选的 Skill 都会进入当前项目的同一条 Agent 会话，因此会延续多轮上下文，并能使用该会话已经加载的文件、终端、Git、Skills 和 MCP 工具。点选 Skill 后，adapter 会把对应的 `/<skill-name>` 作为用户消息送入 Agent，由现有 Skill 系统加载 `SKILL.md` 并继续执行。

这些能力只适合单一可信用户远程控制自己的机器。配对账号获得的是当前项目中的完整 Agent 能力，权限确认只是操作闸门，并不是操作系统沙箱；不要把 Bot 暴露给公开群聊或不可信账号，也不要从聊天中安装未经本机审核的 Skill、Plugin 或 MCP。

Adapter 只接受已配对或在允许列表中的私聊账号。项目列表、名称匹配和历史会话恢复都会限制在配置的项目根目录内；新建远程会话固定使用 `default` 权限模式，`bypassPermissions` 历史会话不会在远程恢复。Agent 输出中的本地图片只能从当前会话工作目录读取，远程图片 URL 不会由 Adapter 自动请求。

## 权限审批与消息表现

按审批消息中的选项操作。请求 ID 较长或含 `:` 时，Telegram 会改发文字提示。复制完整 ID，回复 `/allow <requestId>` 允许一次或 `/deny <requestId>` 拒绝。提供「永久允许」时，它只对当前会话中的同类操作生效。

按钮和文字回复处理同一请求。提交后请等待主机确认，断线后先核对会话中的审批状态，避免换一种方式重复提交。

回复走一层流式缓冲：思考阶段先发占位消息，正文逐步累积更新，完成后按 Telegram 的长度上限分片发送。

## 本地开发启动

桌面端会管理消息服务，独立服务需显式启用消息通道。单独调试前，请确认同一账号只由一个实例运行。

```bash
cd adapters
bun install
bun run telegram
```

可选的环境变量覆盖：

```bash
export TELEGRAM_BOT_TOKEN="123456:ABC-DEF..."
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

## 常见问题

**adapter 启动时报缺少 Token**：`TELEGRAM_BOT_TOKEN` 和 当前数据目录中的 `adapters.json` 里的 `telegram.botToken` 都没生效，回设置页把 Token 填好并保存。

**设置页能打开但机器人没反应** — 检查主机的 Telegram 通道是否在线。单独运行网页设置页只会写配置。

**发消息提示未授权**：检查是否已生成配对码、码是否还在 60 分钟有效期内、是否发到了正确的机器人私聊里。

**重启后会话没接回来**：确认原会话仍存在，主机使用相同的数据目录且能读写其中的 `adapter-sessions.json`。升级后若提示重新选择，发 `/sessions` 查看历史，再发 `/resume <编号>`。

## 源码入口

`adapters/telegram/index.ts`，以及 `adapters/common/` 下的 `pairing.ts`、`session-store.ts`、`ws-bridge.ts`、`message-buffer.ts`、`format.ts`。
