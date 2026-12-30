---
title: IM Integrations
nav_title: Overview
description: Bridge Feishu, Telegram, WeChat, DingTalk, WhatsApp, WeCom, QQ, or Slack private chats into the Desktop app and continue the same session from your phone.
order: 0
---

# IM Integrations

Continue your EchoFlow AgentMates session from a private chat in Feishu, Telegram, WeChat, DingTalk, WhatsApp, WeCom, QQ, or Slack. Start a long task before you leave, then check progress, handle approvals, and switch projects from your phone.

Keep the host and messaging channel online. The steps below use the Desktop app, which needs to stay running in this setup. A standalone Linux host can run channels independently once you enable messaging. See [standalone messaging setup](../desktop/standalone.md).

![Settings → IM Adapters: the unpaired Telegram setup form](../../images/app/en/settings-im.webp)

## What you get

- **The same session, continued.** Messages from your phone enter the session on the host, where the agent reads files, makes edits, and runs commands.
- **Resume history.** Use `/sessions` to list history in the current project or `/sessions <project name or absolute path>` to browse another project. Use `/resume <number>` to continue a session, including one created on Desktop.
- **Project switching.** Use `/projects` to list recent projects and `/new <project name or path>` to start a session in a specific project.
- **Permission approval.** Follow the options in each request. Feishu supports interactive cards. DingTalk requires a template for cards. Telegram uses buttons or text. Other platforms use text replies.
- **Status and stop.** `/status` reports the current project, model, and run state. `/stop` asks the host to stop the current turn.

If an approval shows as sent or its outcome is uncertain, wait for the host to confirm. Reconnecting syncs the status without resending your decision. A request resolved on another device needs no further action. Retry manually only if the host explicitly rejected your submission and the same request is still pending in the original session.

## Choosing a platform

All eight support chat, with different setup and approval flows. To receive [scheduled task notifications](../desktop/schedule.md#notification-preferences), choose Feishu (including Lark) or Telegram.

| Platform | How you connect | Best for | Known limits |
|---|---|---|---|
| Feishu | Scan a QR code in Settings; the bot is created and its credentials stored for you | Teams that want one-tap permission approval | Private (`p2p`) chats only; menu changes require publishing a new app version |
| Telegram | Ask `@BotFather` for a Bot Token, paste it into Settings | Individuals who can reach Telegram; fastest setup | Private chats only |
| WeChat | Scan a QR code in Settings to log in a bot account | People who only want WeChat | Private chats only; permission approval is text replies |
| DingTalk | Scan a QR code in Settings; credentials are filled in for you | Organizations already on DingTalk | Private chats only; interactive approval cards need an extra template ID |
| WhatsApp | Scan from **Linked devices** on your phone | Users outside mainland China | Personal linked-device login, not the official Cloud API; personal private chats only |
| WeCom | Scan a QR code in Settings to create an AI bot | Organizations on Enterprise WeChat | Private chats only; permission approval is text replies |
| QQ | Scan a QR code in Settings; credentials are filled in for you | Individuals on QQ | Private (C2C) chats only, no groups or guilds; text approval |
| Slack | Create the app from a pre-filled manifest, paste two tokens | Teams on Slack | Direct messages only; no QR flow, tokens are pasted by hand |

If you have no preference, start with Telegram or Feishu — their approval flows are the most comfortable.

## Pairing flow

First bind the bot or platform account, then authorize individual senders. Anyone listed under **Allowed Users** or **Paired Users** for that platform can already start a private chat. **Skip pairing for authorized accounts.** A code sent from one of them may be treated as a chat message.

1. Open **Settings → IM Adapters**.
2. Bind one platform in its tab: Feishu, WeChat, DingTalk, WhatsApp, WeCom, and QQ use a QR code; Telegram and Slack take credentials.
3. Pick a **Default Project**. If you know the sender's platform ID, you can add it directly to **Allowed Users**.
4. Select **Save** after entering credentials, editing the list, or choosing a default project. A successful QR scan saves the credentials automatically. Check that the channel is online.
5. For a sender who still needs access, select **Generate Code** under **Pairing**. From that sender's account, send the six-character code privately to the bot or linked account. Start chatting once pairing is confirmed.

A pairing code takes effect immediately and works once on any platform within 60 minutes. Generating a new code invalidates the previous one. Five failed attempts by the same user in five minutes trigger rate limiting.

**Review both lists before and after switching accounts.** A successful rescan clears both lists on Feishu and QQ, clears only pairings on WeChat, WeCom, and WhatsApp, and keeps both lists on DingTalk. Changing only the credentials by hand also keeps both lists. Unbinding the entire bot or account first clears its saved credentials and both lists for that platform.

In **Paired Users**, select **Unbind** and confirm to remove that pairing. If the account also appears in **Allowed Users** for that platform, remove it there and select **Save** to revoke access. If the pairing changes, check the refreshed list before confirming which account to unbind.

## Default project decides where work happens

**Default Project** sets the working directory for new sessions. If a chat has no bound session, the first regular message opens one there. If you leave the field empty, the host uses an allowed default directory, usually your home directory.

`/new` starts a session in the default working directory. Use `/new <project name or path>` to change directories. `/clear` empties the context while keeping the project binding.

Builds with account-specific recovery remember a separate session for each platform, bot account, and chat. Use the same account and chat after a restart to resume. If an upgrade prompts you to select a session because the old mapping lacks account information, the old record is preserved. Send `/sessions` to find your conversation and `/resume <number>` to confirm it, or use `/new` to start another session. The new mapping is saved for the current account.

## Find an old session from your phone

Send `/sessions` to list history for your current project. Without a session binding, it starts with a project picker. Use `/sessions projects` to choose a different project, or `/sessions <project name or absolute path>` to open one directly. Ambiguous names show a list to choose from.

**Use `/resume <number>` to select a session on the current page.** You can also reply with just the number when no approvals are pending. With one approval pending, a bare `1`, `2`, or `3` answers the approval first, even if you just opened the list. Handle the approval or send `/stop` and wait for the turn to stop before switching.

Each page shows eight sessions with their title, update time, message count, and a marker for the current session. Use `/sessions next` and `/sessions prev` to turn pages. Lists expire after 15 minutes. Accessible worktree sessions appear under their project and resume in their original working directory. Send `/cancel` to exit selection. Ordinary chat text also closes the history picker and continues your current conversation.

Browsing history keeps your current session. If the session you select has been deleted, its directory is unavailable, or the connection fails, the original binding is preserved. If the host confirms that the **currently bound session** was deleted, your next chat message may start a session in the default working directory and run there.

If the adapter detects a changed or unreadable binding while reconnecting, it stops delivery of that message. After a disconnect or a partial reply, check the project with `/status` and review the original session history before deciding whether to resend.

Telegram also keeps its `/resume` project and session button menu. The text commands above work on all platforms.

## Allowed project directories decide which projects it can touch

**Default Project** only decides where new sessions start — it is **not** the access boundary. The real boundary is **Allowed project directories**: the bot can only list, open, and start sessions in projects inside those directories, which constrains `/projects`, `/sessions`, and picking a project by name or absolute path.

Leaving it empty means the default: your home directory (plus the default project, if it is outside home). Most people never need to change it. To narrow it to a few directories, add them to the list in Settings.

The configuration lives in `adapters.json` in the host's active data directory, and each platform can be narrowed on its own:

```json
{
  "allowedProjectRoots": ["~/work", "~/side"],
  "whatsapp": { "allowedProjectRoots": ["~/work/sandbox"] }
}
```

A per-platform setting **replaces** (does not add to) the global one: in the config above, WhatsApp can only touch `~/work/sandbox`, while every other platform gets `~/work` and `~/side`. The Settings UI edits the global copy, so once a platform is configured separately, changes made there no longer affect it.

Running an adapter standalone (without the Desktop app) also accepts the `ADAPTER_ALLOWED_PROJECT_ROOTS` environment variable, with directories separated by the platform path delimiter (`:` on macOS / Linux, `;` on Windows). This environment variable outranks both file layers.

After you narrow access, existing chats no longer list out-of-scope sessions or paths. If only a worktree is allowed, its own history remains available without granting access to the entire repository. Use `/projects` to switch projects.

A few boundary rules:

- A directory must be an existing absolute path (`~` is expanded). Paths that do not exist are ignored and logged; if none resolve, the default is used rather than locking the bot out.
- The default never inherits roots such as `/` or `/Users`. When the Desktop app is launched as a GUI, the sidecar's working directory is `/`, and taking that as the boundary is the same as having none.
- If **Default Project** falls outside the allowed set, a new session starts in the first allowed directory and a line is logged — so `/new` does not fail when the two settings disagree.

Directory limits apply to both paired and manually allowed users. Your home directory can contain sensitive paths like `~/.claude` and `~/.ssh`. For stronger isolation, allow only specific project directories.

## Common commands

Entry points differ slightly per platform — Feishu can expose commands as a bot menu — but these work everywhere:

- `/help` — list available commands
- `/status` — current project, model, and run state
- `/projects` — list recent projects and switch
- `/new` — start a new session in the default working directory. `/new <project number, name, or path>` starts one in a specified project
- `/sessions [project]` — list old sessions; `/sessions projects` chooses another project; `/sessions next` and `/sessions prev` turn pages
- `/resume <number>` — continue a session from the list
- `/cancel` — exit selection and keep the current session
- `/clear` — clear context, keep the project binding
- `/stop` — request a stop for the current turn. This can also stop background tasks in the same session.

Some platforms and older hosts only report that the bot sent the stop signal. Even if the server confirms that it accepted the request, wait until the turn ends and the session is idle before switching.

If the stop target has changed, the host cannot confirm it, or you just reconnected, use `/status` to check the current session and run state. Send `/stop` again only if you intend to stop the current turn.

Send commands and approval replies as plain text. The bot treats an attachment caption as part of the message, even when it reads `/clear`, `/stop`, or `1`.

Feishu, WeChat, DingTalk, WeCom, QQ, and Slack also accept Chinese aliases such as `帮助`, `状态`, `项目列表`, `新会话`, `清空`, and `停止`.

## Reconnect a single platform

For WeChat, refresh status in **Settings → IM Adapters → WeChat**. Where available, **Reconnect WeChat only** keeps other platforms running. For remote controls, click **Status** in **Manage hosts → Messaging services**, then use the reconnect button for the affected platform. **Restart selected only** stops unselected platforms. A group restart on older hosts also affects other platforms. See [Remote hosts](../desktop/remote-hosts.md).

## Security

::: warning This is a remote control for your computer
An authorized account can make the agent read files, write files, and run commands on the host. Send pairing codes only to yourself, never post one in a group, and never commit bot credentials.
:::

Authorization is the union of **Allowed Users** and paired users. When both are empty, every sender is rejected. Binding a bot or a linked account does not authorize its contacts.

In the host's active data directory, `adapters.json` stores platform credentials, pairing state and allowed users. `adapter-sessions.json` maps chats to sessions. Keep both files private. Settings masks sensitive fields when reading the configuration.

For a full mobile interface rather than a chat window, see [H5 access](../desktop/remote.md).

## Per-platform guides

- [Feishu](./feishu.md) — scan to create a bot, card approval
- [Telegram](./telegram.md) — BotFather token, button or text approval
- [WeChat](./wechat.md) — QR binding, file transfers, video, speech, delivery checks and reconnection
- [DingTalk](./dingtalk.md) — QR authorization, AI Card streaming
- [WhatsApp](./whatsapp.md) — personal linked device, text approval
- [WeCom](./wecom.md) — scan to create an AI bot, streaming replies
- [QQ](./qq.md) — QR authorization, private-chat streaming
- [Slack](./slack.md) — app manifest, Socket Mode connection
