---
title: WhatsApp 接入
nav_title: WhatsApp
description: 用手机 WhatsApp 的「已关联设备」扫码，把桌面端挂成一台已登录的 Web 设备。
order: 5
---

# WhatsApp 接入

适合海外用户：不需要 Meta 开发者账号，扫一次码就能用自己的 WhatsApp 个人号远程驱动桌面端。代价是它走的是 WhatsApp Web 的关联设备登录，不是官方 Cloud API，所以没有官方 SLA、模板消息和群发能力；只处理个人私聊，不处理群组、频道和状态。权限审批靠回复文本。

## 它不是「创建一个机器人」

这条链路的本质，是把桌面端挂成你 WhatsApp 账号下的一台已登录 Web 设备。因此不需要在 Meta for Developers 建 App，不需要 WhatsApp Business Account，也不需要 Phone Number ID、Access Token、Webhook 回调地址和消息模板审核。

对面的人看到的对话对象，就是你扫码绑定的那个 WhatsApp 账号本身，不是一个另外创建的 bot。

如果之后要做客服、模板消息、官方 SLA 或规模化群发，那是另一套官方 Cloud API 方案，需要单独实现。参考[Linked Devices 帮助](https://faq.whatsapp.com/1317564962315842/)和[WhatsApp Cloud API 概览](https://developers.facebook.com/docs/whatsapp/cloud-api/overview)。

## 扫码绑定

1. 打开「设置」→「IM 接入」，切到「WhatsApp」Tab。
2. 点「扫码绑定」。
3. 在手机 WhatsApp 里打开「设置」→「已关联设备」。
4. 扫描桌面端显示的二维码。
5. 等页面状态变成「WhatsApp 已绑定」。

主机会自动保存登录状态。重新扫码成功会清空配对并保留「允许的用户」，换账号前请核对这份名单。默认登录目录位于当前数据目录下。

```text
<当前数据目录>/whatsapp-auth/default
```

这个目录等同于一份可直接收发消息的登录凭据，不要外传、不要提交进仓库。

## 授权具体用户

已配对或已列入「允许的用户」的账号可以直接私聊。其他联系人可用配对码授权。

1. 回到页面顶部的「配对管理」，点「生成配对码」。
2. 用需要授权的那个 WhatsApp 账号，私聊你刚绑定的账号，把这枚 6 位码发过去。
3. 配对成功后，主机会记录发信人的 JID，该账号会出现在「已配对用户」中。

也可以把私聊中实际使用的完整 JID 填进「允许的用户」并点「保存」。JID 可能以 `@lid` 结尾，无法确定时请用配对码。以下是手机号形式的示例。

```text
15551234567@s.whatsapp.net
```

配对码 60 分钟内有效、只能用一次，重新生成后旧码立刻作废。

## 支持的命令

- `/start` 或 `/help` — 显示帮助和可用命令
- `/projects` — 列出最近项目并切换
- `/status` — 当前项目、模型和运行状态
- `/new [项目]` — 开新会话或切换项目
- `/clear` — 清空上下文，保留项目绑定
- `/stop` — 停止本轮生成

## 权限审批与消息表现

按文字提示选择本次可用的操作。只有一项待审批时，才可单独回复数字。多项待审批时，请使用带完整请求 ID 的命令。

- `1` 或 `/allow <requestId>` — 允许这一次
- `2` 或 `/always <requestId>` — 在当前会话内允许同类请求（有此选项时）
- `3` 或 `/deny <requestId>` — 拒绝

回复方式上，adapter 不靠反复编辑同一条消息做逐字流式：思考阶段发一条简短状态提示，完成后把正文按长度上限分片发送；Agent 输出里的 markdown 图片引用会被识别成图片消息发出。

## 解除绑定

点「解除 WhatsApp 绑定」，核对弹窗中的账号再确认。即使是同一账号，重新扫码绑定后，旧的解绑确认也会失效。若提示无法确认结果，请刷新设置并核对当前绑定。

解除账号绑定会清空 WhatsApp 的配对和允许名单，并尝试清理当前绑定的托管登录目录。非托管目录中的登录文件会保留。重新接入时需扫码。

只撤销某个人的访问时，在「已配对用户」中点「解绑」并确认。若其 JID 也在「允许的用户」中，还需删除并点「保存」。

## 本地开发启动

桌面端会管理消息服务，独立服务需显式启用消息通道。单独调试前，请确认同一账号只由一个实例运行。

```bash
cd adapters
bun install
bun run whatsapp
```

自定义 `WHATSAPP_AUTH_DIR` 时，请指定当前数据目录内的完整账号目录。桌面端扫码要求使用 `whatsapp-auth/` 下直接管理的账号子目录。以下环境变量可按需覆盖。

```bash
export WHATSAPP_ACCOUNT_JID="15551234567@s.whatsapp.net"
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

## 常见问题

**adapter 启动时报没有绑定账号**：先在桌面端完成扫码，`bun run whatsapp` 本身不会弹二维码。

**绑定后提示未授权** — 核对发信人的 JID 是否在「允许的用户」中，或用发信账号私聊发送有效的配对码。

**WhatsApp 提示已登出**：在设置页解除绑定后重新扫码。手机端在「已关联设备」里移除这台设备也会导致登出。

## 源码入口

`adapters/whatsapp/` 下的 `index.ts`、`protocol.ts`、`session.ts`、`media.ts`，以及 `adapters/common/` 下的 `pairing.ts`、`session-store.ts`、`ws-bridge.ts`。
