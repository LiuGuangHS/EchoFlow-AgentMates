---
title: WeCom Integration
nav_title: WeCom
description: Scan a QR code in Settings to create an Enterprise WeChat AI bot, then drive the Desktop app from a private chat with streaming replies.
order: 6
---

# WeCom Integration

For teams already on Enterprise WeChat. Select **Scan to Bind** in Settings, scan with the WeCom app, and the AI bot is created for you — its Bot ID and Secret land in local configuration without opening the admin console. Messages travel over the official WebSocket connection, so your machine needs no public address.

Limits: private chats only, no group chats; permission approval is a text reply, not a card.

## Create the bot by scanning

1. Open **Settings → IM Adapters** and switch to the **WeCom** tab.
2. Select **Scan to Bind**. A QR code appears.
3. Scan it with Enterprise WeChat and confirm creating the AI bot.
4. The host saves the Bot ID and Secret in `adapters.json` in its active data directory. Check that the WeCom channel is online before pairing.

The QR code is valid for five minutes. Generate a new one if it expires. After binding, the page shows **Scan Again** and **Unbind bot account**.

A successful rescan clears WeCom pairings and retains **Allowed Users**. Review that list before switching bots. **Unbind bot account** clears the credentials and both lists.

## Pairing

Authorized senders can chat directly. To grant access manually, enter your colleagues’ WeCom `userid` values in **Allowed Users**, separate entries with commas, and select **Save**.

To pair a sender, select **Generate Code** under **Pairing** at the top of the page. From the sender's account, send the six-character code privately to the WeCom bot. Start chatting once pairing is confirmed.

A code is valid for 60 minutes, works once, and is invalidated the moment a new one is generated. Five failed attempts within five minutes trigger rate limiting.

## Supported commands

- `/help` or `帮助` — list the available commands
- `/status` or `状态` — current project, model, and run state
- `/projects` or `项目列表` — list recent projects and switch
- `/new` or `新会话` — start a fresh session, optionally with an index, name, or absolute path
- `/clear` or `清空` — clear the context, keep the project binding
- `/stop` or `停止` — stop the current turn
- Approvals — `/allow <id>` (`1`) allows once, `/always <id>` (`2`, when offered) allows matching requests for this session, and `/deny <id>` (`3`) denies. Use a number alone only when one request is pending.

## How messages look

WeCom updates a single reply as it streams. Text beyond the 20 KB message limit continues in separate messages. If the bot loses the link to the original message after reconnecting, it tries to send the reply separately when generation ends.

Inbound images and files are decrypted into the host's data directory under `im-downloads/wecom/` and forwarded to the Agent as attachments. Voice notes arrive already transcribed by WeCom and are handled as plain text. Local images referenced in the Agent's output (restricted to the current session's working directory) are uploaded and sent as separate image messages.

## Agent capability and boundaries

WeCom is not a separate question-and-answer model. Messages enter the same agent session for the current project, so they continue the multi-turn context and can use the files, terminal, Git, Skills, and MCP tools that session already has.

That means a paired account holds the full Agent capability of the current project. Permission confirmation is a gate on individual operations, not an OS sandbox. Do not hand the bot to people you do not trust, and do not install unreviewed Skills, plugins, or MCP servers from chat.

The adapter accepts only paired or allow-listed private chats, and project listing and name matching stay inside **Allowed project directories**.

## Running it locally

Desktop manages messaging services. On a standalone server, enable messaging explicitly. When running the adapter separately, use only one instance per account.

```bash
cd adapters
bun install
bun run wecom
```

Optional environment overrides:

```bash
export WECOM_BOT_ID="xxx"
export WECOM_BOT_SECRET="xxx"
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

## Troubleshooting

**No QR code appears.** The scan endpoint lives on `work.weixin.qq.com`; confirm your machine can reach it, and that a proxy is not blocking that host.

**Scanned successfully but the bot stays silent.** Check the Bot ID on the **WeCom** tab and the sender's access. Verify that the WeCom channel is online on the host.

**Messages report "unauthorized".** Check **Paired Users** and **Allowed Users** for the sender. If pairing is needed, use the latest valid code.

**Mentioning the bot in a group does nothing.** That is intended: only private chats are handled. Pairing authorizes one person, and answering in a group would extend that authorization to everyone in it.

## Source entry points

`adapters/wecom/index.ts` (runtime), `adapters/wecom/qr-auth.ts` (scan to create), `adapters/wecom/extract-payload.ts` (inbound parsing), plus the shared session loop in `adapters/common/chat-runtime.ts`.
