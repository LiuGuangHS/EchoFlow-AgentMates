---
title: DingTalk Integration
nav_title: DingTalk
description: Authorize a DingTalk bot by QR code and run over DingTalk Stream, with no public callback URL required.
order: 4
---

# DingTalk Integration

For organizations already running on DingTalk: one QR scan authorizes a bot, and the adapter connects over DingTalk Stream, so no public callback URL or tunnel is needed. Replies stream through an AI Card by default. Only private chats are supported, and tappable approval cards need one extra template ID — otherwise approval is text replies.

## Bind the bot by QR code

1. Open **Settings → IM Adapters** and select the **DingTalk** tab.
2. Under **Bind DingTalk bot with QR**, select **Scan to bind**.
3. Scan with the DingTalk mobile app and confirm bot creation and authorization.
4. Wait for Desktop to report the bound state.

Desktop saves the **Client ID** and **Client Secret** automatically. Rescanning keeps both **Paired Users** and **Allowed Users** for DingTalk. Review both lists before switching bots.

## Manual credentials

If QR binding is unavailable, fill in the fields below the QR area yourself:

- **Client ID** — the DingTalk application `appKey`
- **Client Secret** — the application `appSecret`
- **Stream Endpoint** — optional; defaults to `https://api.dingtalk.com`
- **Permission Card Template ID** — optional; when set, permission requests prefer an interactive card
- **Allowed Users** — optional; explicit DingTalk user IDs

Select **Save**, then check that the DingTalk channel connects with the new credentials.

## Authorize a user

Accounts listed under **Paired Users** or **Allowed Users** can start chatting directly. For other accounts, follow these steps.

1. Back at the top of the page, under **Pairing**, select **Generate Code**.
2. Send the six-character code to the bot in a private chat.
3. Once pairing is confirmed, you can start chatting.

Codes are valid for 60 minutes and work once. Paired accounts appear under **Paired Users**.

## Projects and sessions

If the chat has no session, the first regular message opens one in the default working directory. With **Default Project** empty, the host uses an allowed default directory, usually your home directory.

Later messages continue that session. Use `/status` to check the project, `/projects` to list recent projects, and `/new <project name or path>` to choose a working directory for a new session.

## Commands

DingTalk has no bot menu like Feishu, so the chat box is the only entry point. After pairing, the bot suggests `/help`.

- `/help` or `帮助` — show available commands
- `/status` or `状态` — project, branch, model, run state, and task summary
- `/projects` or `项目列表` — list recent projects again
- `/new` or `新会话` — start a session in the default working directory
- `/new <number, project name, or absolute path>` — start directly in that project
- `/clear` or `清空` — clear context, keep the project binding
- `/stop` or `停止` — stop the current generation

## Approval and reply behavior

Permission requests arrive as text by default. Use an option listed in the request and include the full request ID.

- `/allow <requestId>` — allow once
- `/always <requestId>` — allow matching requests for this session when offered
- `/deny <requestId>` — deny

With a published **Permission Card Template ID**, the bot prefers an interactive card and receives button callbacks over DingTalk Stream. If the card is missing, follow the accompanying text prompt. Wait for the host to confirm your decision.

Normal replies prefer AI Card streaming. Image attachments are downloaded and passed as inline image input; oversized attachments are reported back in the chat.

## Unbind

- **Unbind bot account** clears the DingTalk credentials, the permission card template ID, and this platform's authorization lists. Binding again means scanning or entering credentials again.
- Select **Unbind** under **Paired Users** and confirm to remove that pairing. If the user also appears in **Allowed Users**, remove them there and select **Save** to revoke access.

## Development

Desktop manages messaging services. On a standalone server, enable messaging explicitly. When running the adapter separately, use only one instance per account.

```bash
cd adapters
bun install
bun run dingtalk
```

Optional overrides:

```bash
export DINGTALK_CLIENT_ID="..."
export DINGTALK_CLIENT_SECRET="..."
export DINGTALK_STREAM_ENDPOINT="https://api.dingtalk.com"
export DINGTALK_PERMISSION_CARD_TEMPLATE_ID="..."
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

Normal Desktop use needs none of these; QR binding or manual entry writes the local configuration.

## Troubleshooting

**Still unauthorized after a successful scan.** Check **Paired Users** and **Allowed Users** for the current DingTalk user ID. If you need to pair, send the latest valid code in a private chat.

**Scanning fails or waits forever.** Select **Scan to bind** again for a fresh QR code. If it still fails, enter **Client ID** and **Client Secret** manually.

**The adapter reports missing credentials.** Neither the environment variables nor `dingtalk.clientId` / `dingtalk.clientSecret` in `adapters.json` in the host's active data directory took effect. Complete QR binding or manual entry in Settings first.

**No permission card appears.** Check that the template is published, supports the adapter's callback route, and that the bot's new version is published.

**No replies.** Check that the DingTalk channel is online, the sender is authorized, and the host can read and write `adapters.json` in its active data directory. When running from source, check that `ADAPTER_SERVER_URL` points to the running service.

**Session not restored after a restart.** Check that the original session exists and the host can read and write `adapter-sessions.json` in the same data directory. If prompted to select a session after upgrading, use `/sessions` followed by `/resume <number>`.

## Source

`index.ts`, `helpers.ts`, `ai-card.ts`, `permission-card.ts`, and `media.ts` under `adapters/dingtalk/`, plus `pairing.ts`, `session-store.ts`, `ws-bridge.ts`, and `http-client.ts` under `adapters/common/`.
