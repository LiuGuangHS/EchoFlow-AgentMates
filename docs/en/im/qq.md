---
title: QQ Integration
nav_title: QQ
description: Scan a QR code in Settings to authorize a QQ bot, then drive the Desktop app from a private chat with streaming replies.
order: 7
---

# QQ Integration

For individuals on QQ. Select **Scan to Bind** in Settings, scan with the QQ mobile app, and the AppID and AppSecret land in local configuration — no manual app creation on the QQ Open Platform. Messages travel over the official WebSocket gateway, so your machine needs no public address.

Limits: private (C2C) chats only, no groups or guilds; permission approval is a text reply.

## Authorize the bot by scanning

1. Open **Settings → IM Adapters** and switch to the **QQ** tab.
2. Select **Scan to Bind**. A QR code appears.
3. Scan it with the QQ mobile app and confirm the authorization.
4. The host saves the AppID and AppSecret in `adapters.json` in its active data directory. Check that the QQ channel is online before pairing.

Scan the latest QR code on the page. If it expires, generate a new one. After binding, the page shows **Scan Again** and **Unbind bot account**.

QQ assigns each sender an `openid` specific to the bot. A successful rescan clears both QQ user lists. Authorize senders again for the current bot.

## Pairing

Authorized senders can chat directly. For manual access, enter the current bot’s `openid` values for the senders in **Allowed Users**, separate them with commas, and select **Save**. QQ numbers won't work here.

To pair a sender, select **Generate Code** under **Pairing** at the top of the page. From the sender's account, send the six-character code privately to the QQ bot. Start chatting once pairing is confirmed.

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

QQ private chats use stream messages (`stream_messages`) to update a reply in place. If the bot cannot link the reply to the original message or streaming breaks, it tries to send the remaining text as ordinary messages.

A typing indicator is sent while the agent is thinking or running tools. Inbound images and files are downloaded into the host's data directory under `im-downloads/qq/` and forwarded as attachments; voice notes use QQ's own transcript rather than downloading the audio. Local images referenced in the Agent's output (restricted to the current session's working directory) are uploaded and sent as separate image messages.

## Agent capability and boundaries

QQ is not a separate question-and-answer model. Messages enter the same agent session for the current project, so they continue the multi-turn context and can use the files, terminal, Git, Skills, and MCP tools that session already has.

That means a paired account holds the full Agent capability of the current project. Permission confirmation is a gate on individual operations, not an OS sandbox. Do not hand the bot to people you do not trust, and do not install unreviewed Skills, plugins, or MCP servers from chat.

The adapter accepts only paired or allow-listed private chats, and project listing and name matching stay inside **Allowed project directories**.

## Running it locally

Desktop manages messaging services. On a standalone server, enable messaging explicitly. When running the adapter separately, use only one instance per account.

```bash
cd adapters
bun install
bun run qq
```

Optional environment overrides:

```bash
export QQ_APP_ID="xxx"
export QQ_APP_SECRET="xxx"
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

## Troubleshooting

**The QR code never appears.** Scanning goes through the QQ Open Platform; confirm your machine can reach it. The request times out after 20 seconds, so try again.

**Scanned successfully but the bot stays silent.** Check the AppID on the **QQ** tab and the sender's access. Verify that the QQ channel is online on the host.

**Messages report "unauthorized".** Check **Paired Users** and **Allowed Users** for the sender. If pairing is needed, use the latest valid code.

**Mentioning the bot in a group does nothing.** That is intended: only private chats are handled. Pairing authorizes one person, and answering in a group would extend that authorization to everyone in it.

## Source entry points

`adapters/qq/index.ts` (runtime), `adapters/qq/qr-auth.ts` (scan authorization), `adapters/qq/extract-payload.ts` (inbound parsing), plus the shared session loop in `adapters/common/chat-runtime.ts`.
