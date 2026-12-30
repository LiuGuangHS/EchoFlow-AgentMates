---
title: Feishu Integration
nav_title: Feishu
description: Use the Feishu tab for both Feishu (飞书) and Lark. Scan to create a bot, manage desktop sessions in a private chat, and approve requests with cards.
order: 1
---

# Feishu Integration

Feishu and Lark share the **Feishu** tab. For international tenants, setup switches to Lark automatically after you confirm the QR scan. The bot handles private (`p2p`) chats only. You can approve requests on interactive cards and add common commands to the bot menu. Publish a new version in the developer console after editing the menu.

## Create the bot by scanning

1. Open **Settings → IM Adapters** and select the **Feishu** tab.
2. Select **Scan to Create**. A QR code appears.
3. Scan as prompted. The confirmation page prefills the bot's name and description and requests only the scopes, event subscriptions, and card callback the adapter uses.
4. On confirmation the host saves the App ID and App Secret in `adapters.json` in its active data directory. Check that the Feishu channel is online before pairing.

The code is valid for 10 minutes; generate a new one if it lapses. Once bound, the button becomes **Scan Again** and an **Unbind Feishu bot** button appears next to it.

Scanning **creates a new bot**. Feishu assigns a different `open_id` for each app, so a successful rescan clears both pairings and allowed users for Feishu. To reuse an existing bot, enter its credentials by hand.

Leave **Encrypt Key** and **Verification Token** empty: messages travel over the WebSocket connection, which does not use them.

::: tip Creating one by hand also works
If you would rather not scan, or want to reuse an existing bot, create one from the [official OpenClaw template](https://open.feishu.cn/page/openclaw?form=multiAgent) and paste its App ID and App Secret into the fields below the QR panel. Desktop also shows that entry point while no credentials are stored.
:::

## Configure the bot menu

This step is optional. With a menu, you can switch projects and start sessions by tapping instead of typing.

In the [Feishu developer console](https://open.feishu.cn/app?lang=en-US), open your bot and go to its bot menu configuration. Add three entries, each with a label of your choice and one of these commands:

- `/projects` — list recent projects and switch
- `/new` — start a new session
- `/clear` — clear the current context

Save the menu, then publish a new application version. Menu changes take effect only after publishing.

## Entering credentials by hand

A bot created by scanning needs none of this — its credentials are already stored. This is only for the template flow or for reusing an existing bot:

1. Open **Settings → IM Adapters** and select the **Feishu** tab.
2. Paste the values into **App ID** and **App Secret**.
3. Leave **Encrypt Key** and **Verification Token** empty; the long-connection mode does not need them.
4. Enable **Streaming Card Mode** if you want long replies to update one card in place.
5. Select **Save**.

When **Allowed Users** is empty, only paired accounts have access. Changing app credentials by hand keeps both lists. Check that their entries belong to the current app.

## Pair your account

Authorized accounts can chat directly. To pair another account, select **Generate Code** under **Pairing** at the top of the page. The six-character code takes effect immediately.

Send any message to your new bot in Feishu, then send the code when prompted. Once pairing is confirmed you can talk to EchoFlow AgentMates directly.

Codes are valid for 60 minutes, work once, and are invalidated when a new one is generated.

## Commands

Alongside the menu buttons, these work in the chat box at any time:

- `/help` or `帮助`
- `/status` or `状态`
- `/projects` or `项目列表`
- `/new` or `新会话`
- `/clear` or `清空`
- `/stop` or `停止`

## Approval and reply behavior

Feishu tries an interactive card first. If the card fails to send, follow the text prompt. After choosing an option, wait for the host to confirm. A request resolved on another device needs no further action.

Normal replies use Feishu post messages. Streaming output prefers patching the same message, and long completed text is split to respect platform limits.

## Development

Desktop manages messaging services. On a standalone server, enable messaging explicitly. When running the adapter separately, use only one instance per account.

```bash
cd adapters
bun install
bun run feishu
```

Optional overrides:

```bash
export FEISHU_APP_ID="cli_xxx"
export FEISHU_APP_SECRET="xxx"
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

## Troubleshooting

**Scanning does nothing.** The flow runs on `accounts.feishu.cn`; confirm your machine can reach it. International (Lark) tenants switch to `accounts.larksuite.com` automatically after confirmation — there is nothing to change by hand.

**The code reports as expired.** The QR code is valid for 10 minutes. Generate a new one if it expires.

**No messages arrive.** Confirm the app is published — menu edits require a new version — and that the conversation is a private chat rather than a group.

**Card buttons do nothing.** Check the approval status in the original session first. If the request is still pending, check the developer console to see whether the published version includes the card callback.

**Still unauthorized.** Check **Paired Users** and **Allowed Users** for the current app. If you need to pair, send the latest code in a private chat within 60 minutes.

**Session not restored after a restart.** Check that the original session still exists and that the host can read and write `adapter-sessions.json` in its active data directory. If prompted to select a session after upgrading, use `/sessions` and then `/resume <number>`.

## Source

`adapters/feishu/index.ts` (runtime) and `adapters/feishu/registration.ts` (scan to create), plus `pairing.ts`, `session-store.ts`, `ws-bridge.ts`, and `http-client.ts` under `adapters/common/`.
