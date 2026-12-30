---
title: Telegram Integration
nav_title: Telegram
description: Get a Bot Token from BotFather, paste it into Desktop, and handle Telegram approvals with buttons or text.
order: 2
---

# Telegram Integration

Get a token from `@BotFather`, enter it in Desktop, then authorize the sender. The bot handles private chats only. The host needs to be able to reach Telegram.

## Create a bot

In Telegram, open the official `@BotFather` account and send `/newbot`. Then:

1. Choose a display name, for example `EchoFlow AgentMates Bot`.
2. Choose a username in Latin letters ending in `_bot`, for example `agentmates_helper_bot`.
3. Copy the **Bot Token** that BotFather returns.

That token is the bot's password. Do not paste it anywhere public.

## Enter the token in Desktop

1. Open **Settings → IM Adapters** and select the **Telegram** tab.
2. Paste the value into **Bot Token**.
3. Select **Save**.

When **Allowed Users** is empty, only paired accounts have access. To grant access directly, enter numeric Telegram user IDs separated by commas and select **Save**. Review both lists before replacing the Bot Token, since both are retained.

## Pair your account

Authorized accounts can skip this step. To pair another account, select **Generate Code** under **Pairing** at the top of the page. The six-character code takes effect immediately.

Send any message to your new bot, then send the code when prompted. Once pairing is confirmed you can talk to the agent directly.

Codes are valid for 60 minutes, work once, and are invalidated when a new one is generated. Repeated failures are rate limited; wait a few minutes before retrying.

## Commands

- `/start` — show help and available commands
- `/help` — show available commands
- `/projects` — list recent projects and switch
- `/resume` — choose and restore a previous session
- `/status` — project, model, run state, and task summary
- `/new` — start a new session in the default working directory. `/new <project number, name, or path>` starts one in a specified project
- `/clear` — clear context, keep the project binding
- `/stop` — stop the current generation
- `/provider` — view or switch the provider
- `/model [model]` — view or switch the model
- `/skills` — list project Skills and invoke one by selecting it

## Agent capabilities and boundaries

Telegram is not a separate question-and-answer model. Regular messages and Skills selected from `/skills` enter the same agent session for the current project, so they retain multi-turn context and can use the file, terminal, Git, Skill, and MCP tools already available to that session. Selecting a Skill sends its `/<skill-name>` invocation into the Agent, where the existing Skill system loads `SKILL.md` and continues the task.

These capabilities are intended for one trusted user remotely controlling their own machine. A paired account receives the full Agent capabilities available in the selected project. Permission prompts are an operation gate, not an operating-system sandbox. Do not expose the Bot to public groups or untrusted accounts, and do not install unreviewed Skills, Plugins, or MCP servers from chat.

The adapter accepts private chats only from paired or allowlisted accounts. Project lists, name matching, and historical session restore are restricted to the configured project root. New remote sessions always use the `default` permission mode, and historical `bypassPermissions` sessions are not restored remotely. Local images in Agent output must resolve inside the active session work directory; the Adapter never fetches remote image URLs from Agent-authored text.

## Approval and reply behavior

Use the options shown in the approval message. For long request IDs or IDs containing `:`, Telegram sends a text prompt. Copy the full ID into `/allow <requestId>` to allow once or `/deny <requestId>` to deny. When offered, **Always allow** applies to matching operations in this session only.

Buttons and text replies act on the same request. Wait for the host to confirm. After a disconnect, check the approval status in the session to avoid submitting twice.

Replies pass through a streaming buffer: a placeholder can be sent while the agent is thinking, text deltas accumulate in place, and completed text is split into platform-sized messages.

## Development

Desktop manages messaging services. On a standalone server, enable messaging explicitly. When running the adapter separately, use only one instance per account.

```bash
cd adapters
bun install
bun run telegram
```

Optional overrides:

```bash
export TELEGRAM_BOT_TOKEN="123456:ABC-DEF..."
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

## Troubleshooting

**The adapter reports a missing token.** Neither `TELEGRAM_BOT_TOKEN` nor `telegram.botToken` in `adapters.json` in the host's active data directory took effect. Re-enter the token in Settings and save.

**Settings opens but the bot does nothing.** Check that the Telegram channel is online on the host. The web settings page on its own only saves configuration.

**A sender is rejected.** Confirm a code was generated, that it is within its 60-minute window, and that it was sent to the correct bot in a private chat.

**Session not restored after a restart.** Check that the original session still exists and that the host can read and write `adapter-sessions.json` in its active data directory. If prompted to select a session after upgrading, use `/sessions` and then `/resume <number>`.

## Source

`adapters/telegram/index.ts`, plus `pairing.ts`, `session-store.ts`, `ws-bridge.ts`, `message-buffer.ts`, and `format.ts` under `adapters/common/`.
