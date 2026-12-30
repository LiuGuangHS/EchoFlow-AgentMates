---
title: 飞书接入
nav_title: 飞书
description: 飞书（Feishu）和国际版 Lark 共用飞书入口。扫码创建机器人，在单聊里操作桌面端并用卡片审批权限。
order: 1
---

# 飞书接入

飞书和 Lark 都从「飞书」页签接入。国际版租户扫码确认后会自动切换到 Lark。机器人只处理单聊（`p2p`），支持卡片审批和常用命令菜单。修改菜单后需在开放平台发布新版本。

## 扫码创建机器人

1. 打开「设置」→「IM 接入」，切到「飞书」Tab。
2. 点「扫码创建」，页面上会出现一张二维码。
3. 按提示扫码。确认页会预填机器人的名称和说明，只申请适配器需要的权限、事件订阅和卡片回调。
4. 确认后，App ID 和 App Secret 会自动写入主机当前数据目录中的 `adapters.json`。确认飞书通道在线后再配对。

二维码 10 分钟内有效，过期后点一下重新生成。绑定成功后按钮变成「重新扫码」，旁边多一个「解除机器人绑定」。

扫码会**新建**机器人。飞书的 `open_id` 随应用变化，重新扫码成功会清空该平台的配对和允许名单。复用已有机器人时请手动填凭据。

「Encrypt Key」和「Verification Token」留空即可：消息走 WebSocket 长连接，用不到这两个值。

::: tip 也可以手动创建
不想扫码，或者要复用已有机器人，就用[官方 OpenClaw 模板](https://open.feishu.cn/page/openclaw?form=multiAgent)建一个，再把 App ID 和 App Secret 填进「飞书」Tab 下方的输入框。桌面端在没有凭据时也会显示这个入口。
:::

![模板创建入口](../images/im/feishu/01-create-app-entry.png)

给机器人取个名字，点创建。

![给机器人取名](../images/im/feishu/02-name-bot.png)

创建成功后把**App ID**和**App Secret**留着，下一步要填进桌面端。

## 配置机器人菜单

这一步可选，但配了之后在飞书里就能点按钮切项目、开新会话，不用手打命令。

进入[飞书开放平台](https://open.feishu.cn/app?lang=zh-CN)，选中刚创建的机器人。

![开放平台里的机器人](../images/im/feishu/03-dev-console.png)

打开「机器人菜单」。

![进入机器人菜单](../images/im/feishu/04-menu-enter.png)

依次添加三个命令，每个都是一样的填法：菜单名称自定，命令填下面的值。

- `/projects` — 列出最近项目并切换
- `/new` — 开一条新会话
- `/clear` — 清空当前上下文

![添加 menu 命令](../images/im/feishu/05-menu-projects.png)

三个都加完后保存。

![保存菜单](../images/im/feishu/08-menu-save.png)

菜单只有发布后才生效，点「创建新版本并发布」。

![创建新版本并发布](../images/im/feishu/09-publish-version.png)

## 手动填凭据

扫码创建的机器人不需要这一步——凭据已经写好了。只有用模板手动创建、或者要复用已有机器人时才需要：

1. 打开「设置」→「IM 接入」，切到「飞书」Tab。
2. 把 App ID 和 App Secret 填进「App ID」和「App Secret」。
3. 「Encrypt Key」和「Verification Token」留空即可，长连接模式不需要。
4. 需要长时间流式更新同一张卡片时，勾上「流式卡片模式」。
5. 点「保存」。

![填写 App ID 和 App Secret](../images/im/feishu/10-fill-app-credentials.png)

「允许的用户」留空时，只有已配对的账号能用。手动更换应用凭据会保留两份名单，请核对其中的账号是否对应当前应用。

## 配对

已获授权的账号可直接私聊。若需配对，在页面顶部的「配对管理」点「生成配对码」，6 位码立即生效。

![生成配对码](../images/im/feishu/11-generate-pairing-code.png)

在飞书里私聊刚创建的机器人，随便发一条消息，按提示把这枚码发过去。

![在飞书里发送配对码](../images/im/feishu/13-send-code-in-feishu.png)

看到配对成功提示，就可以直接对话了。

![配对成功](../images/im/feishu/14-pair-success.png)

配对码 60 分钟内有效、只能用一次，重新生成后旧码立刻作废。

## 支持的命令

除菜单按钮外，聊天框里随时可以打：

- `/help` 或 `帮助`
- `/status` 或 `状态`
- `/projects` 或 `项目列表`
- `/new` 或 `新会话`
- `/clear` 或 `清空`
- `/stop` 或 `停止`

## 权限审批与消息表现

飞书优先发送交互卡片，卡片发送失败时可按文字提示审批。点选后请等待主机确认。若已在其他设备处理，同步后无需再点旧卡片。

普通回复走飞书的富文本消息，流式内容优先原地更新同一条消息，完成后过长的正文会自动分片发送。

## 本地开发启动

桌面端会管理消息服务，独立服务需显式启用消息通道。单独调试前，请确认同一账号只由一个实例运行。

```bash
cd adapters
bun install
bun run feishu
```

可选的环境变量覆盖：

```bash
export FEISHU_APP_ID="cli_xxx"
export FEISHU_APP_SECRET="xxx"
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

## 常见问题

**二维码扫了没反应**：扫码走 `accounts.feishu.cn`，确认本机能访问。国际版租户（Lark）在确认后会自动切到 `accounts.larksuite.com` 完成，不用手动切换。

**扫完提示已过期** — 二维码 10 分钟有效，过期后请重新生成。

**收不到消息**：确认机器人已发布（改过菜单要重新「创建新版本并发布」），以及聊天窗口是和机器人的单聊而不是群。

**权限卡片点了没反应** — 先核对原会话中的审批状态。若仍待审批，检查开放平台发布的版本是否包含卡片回调能力。

**一直提示未授权** — 核对当前应用的「已配对用户」和「允许的用户」。需要配对时，请在 60 分钟内私聊发送最新的配对码。

**重启后会话没接回来**：确认原会话仍存在，主机使用相同的数据目录且能读写其中的 `adapter-sessions.json`。升级后若提示重新选择，发 `/sessions` 查看历史，再发 `/resume <编号>`。

## 源码入口

`adapters/feishu/index.ts`（运行时）、`adapters/feishu/registration.ts`（扫码创建），以及 `adapters/common/` 下的 `pairing.ts`、`session-store.ts`、`ws-bridge.ts`、`http-client.ts`。
