---
title: WeChat Integration
nav_title: WeChat
description: Bind a WeChat account, pair private chats, send project files, process video and audio, and check channel and delivery status.
order: 3
---

# WeChat Integration

Scan the QR code on the desktop to bind a bot account, then pair the WeChat users who need access. Use private chats and text replies for approvals. Sessions accept text, transcribed voice messages, images and files. Send `/help` to see which media commands your bot supports.

## Bind the bot account

1. Open **Settings → IM Adapters** and select the **WeChat** tab.
2. Select **Scan to Bind**.
3. Scan the QR code with WeChat and confirm the login on your phone.
4. Wait for the status to read **WeChat is bound**.

Credentials are written to local configuration and the adapter restarts on its own; no separate save is needed. The tab then offers **Rescan** and **Unbind WeChat account**.

Binding the bot account is not the same as allowing every WeChat contact. Who may use it is decided in the next step.

## Authorize a user

1. Back at the top of the page, under **Pairing**, select **Generate Code**.
2. Send the six-character code to the bound bot in WeChat.
3. Once pairing is confirmed, you can send messages directly.

Codes are valid for 60 minutes, work once, and are invalidated when a new one is generated.

Known WeChat user IDs can instead be entered in **Allowed Users**, separated by commas. That suits a fixed allowlist but is less convenient than pairing.

## Projects and sessions

Send `/status` to check the current project. Use `/projects` to list recent projects within the allowed directories. Reply with a number, project name or absolute path. For duplicate names, choose a number or full path. If the list is empty or a project is missing, check the [allowed project directories](./index.md) on the host.

The same chat reuses its bound session. `/new` starts a session in the default working directory, prompting for a project if no default is available. `/clear` clears context and keeps the project binding.

## Commands

WeChat has no configurable menu, so the chat box is the only entry point. After pairing, the bot suggests `/help`.

- `/help` or `帮助` — show available commands
- `/status` or `状态` — project, branch, model, run state, and task summary
- `/projects` or `项目列表` — list recent projects again
- `/new` or `新会话` — start a session in the default working directory
- `/new <number, project name, or absolute path>` — start directly in that project
- `/clear` or `清空` — clear context, keep the project binding
- `/stop` or `停止` — stop the current generation
- `/sessions [project]`, `/resume <number>`, `/sessions next|prev`, `/cancel` — list and resume past sessions, page, or cancel selection (same as other IM platforms; see the [IM overview](./index.md))

Send each of the following commands as a text message on its own, without attachments.

- `/channel` — report whether the WeChat channel is online, whether this chat's session is connected, the pending approval count, and the latest delivery batch.
- `/delivery [batch]` — follow transcoding, upload authorization, upload and the wait for a delivery receipt. Afterward, check counts by status, failure reasons and retryable item numbers. Without a batch ID, the active transfer takes priority over the most recent batch.
- `/delivery pending [page]` — list up to 10 batches per page that need review or contain retryable items in the current session. Use `/delivery pending 2` for the next page. The list can change. Review and retry by batch ID, not page number.
- `/delivery mark <batch> <item> received` — after checking WeChat history, record that the item arrived. Use `missing` instead if it did not. Number items from 1. You can record a decision once. It does not change the platform receipt, resend the message, or approve an action.
- `/retry [batch] [item number]` — **resend** items that definitely did not go out (`rejected` or `prepared`) **without calling the model again**. Omit the item number to retry all retryable items in the batch; add a 1-based item number (for example `/retry <batch> 2`) to retry just one.

## Send or transcode a project file

:::steps
1. Choose a project with `/new` or `/new project-name`. Send `/send output/report.pdf` with a path relative to the current project. Use a nonempty regular file in a recognized format inside the allowed project. Hidden files, hidden directories and symbolic links are rejected. Images are limited to 10 MiB and other files to 30 MiB.
2. To convert media, send `/transcode output/clip.mov` instead. The host uses FFmpeg to convert video to MP4 or audio to MP3. **If FFmpeg is missing or conversion fails, the bot gives notice and sends the original file.** Size limits also apply to the original.
3. Send one file at a time per chat. Track progress with `/delivery`. File transfers have a 90-second timeout. Use `/cancel` to stop processing or waiting. Messages already submitted cannot be recalled. Check delivery after a timeout or cancellation.
:::

## Incoming videos and spoken replies

- Send a video directly in WeChat. The host uses FFprobe to inspect it, FFmpeg to sample frames and extract audio, and a local speech recognition model to transcribe it. Each request samples up to six frames and four audio clips of up to 30 seconds each. Long videos receive partial coverage. Missing tools leave the original attachment available. Frames can still be used if transcription fails.
- Send `/speak The task is complete` to read up to 500 characters aloud. The host needs eSpeak NG and the appropriate language pack. The result is a WAV file.
- Once you have a session, send `/voice on` to keep text replies and receive audio for the first 500 characters. Use `/voice` to check the current session's setting and `/voice off` to disable it. `/cancel` also cancels video processing or speech synthesis. Use `/stop` to stop model generation.

## Approval and reply behavior

A permission request arrives as text containing a request ID. Reply with one of:

- `/allow <requestId>` — allow once
- `/always <requestId>` — persist the matching approval
- `/deny <requestId>` — deny

When there is **only one pending approval** in the chat, you can also reply with a plain-text shortcut (messages with attachments do not trigger shortcuts):

- `1` (or `y`, `yes`, `allow`) — allow once
- `2` (or `always`, `permanently allow`) — always allow matching requests
- `3` (or `n`, `no`, `deny`) — deny

When **two or more approvals are pending**, number shortcuts are ignored so you do not approve the wrong request. Use the full `/allow <requestId>` commands instead.

Messages are received through long polling and long replies are split into platform-sized messages. A typing indicator is shown while Claude thinks or runs tools. Images enter model input inline; other files are downloaded to a local temporary path. Oversized attachments are reported back in the chat.

## Returning images, files, and videos

Local files referenced in the assistant's reply are sent back to WeChat automatically; no command is needed. The adapter recognizes:

- Markdown images or links (`!` prefix means image; plain links are classified by file type)
- Links starting with `file://`
- A standalone line starting with `MEDIA: ` followed by a path or inline image data

```text
MEDIA: ./output/report.pdf
MEDIA: ./screenshots/result.png
```

Rules and limits:

- Images, regular files, and videos (such as MP4) are supported. Images go as images, videos go as WeChat video messages (not voice bubbles), and other types go as files.
- **Must stay inside the session working directory:** real paths (after resolving symlinks) outside the project folder are refused. Use an absolute path inside the project or a path relative to it.
- **Size limits:** images up to 10 MB (including `data:image/...;base64` inline images); regular files and videos up to 30 MB.
- **Remote URLs are not fetched:** `http://` and `https://` file URLs are never downloaded and re-uploaded (ordinary web links stay in the text body).
- Repeating the same source in one reply sends it only once. Unsupported formats, missing files, or oversized files are marked `skipped`; `/delivery` shows a hint about them.

## Connection state, restarts, and resending

Every reply and permission notice is written to a local delivery journal (under `wechat-delivery/` in EchoFlow AgentMates's internal config directory) before sending to WeChat. The journal keeps recent batches. New messages do not displace unreviewed items with unknown outcomes or pending approval batches.

When sending a file, note the batch ID in the preparation message. After cancellation, timeout or restart, use `/delivery <batch>` to find out where the transfer stopped. Uploading the file does not send it to the recipient. If the message was never submitted, follow the instructions to retry manually. If it was submitted but no receipt arrived, check your WeChat history first. Marking an item as `missing` does not unlock retries.

- **Marked `unknown` before sending:** Right before calling WeChat's send API, an item is persisted as `unknown` (handed to the channel, no success receipt yet). If the process crashes or restarts, a message that may already have arrived is **never treated as unsent and replayed automatically**.
- **Unknown items are locked:** `/delivery` reports "Missing a valid receipt; check WeChat history. Unknown items are locked." Locked items cannot be blindly resent with `/retry`. Check your WeChat history first, then ask the assistant to restate anything missing.
- **Retry scope:** `/retry` only resends `rejected` (explicitly refused by the API) or `prepared` (never sent) items. An approval batch can be retried only while it is still pending and has no `unknown` items.
- **Permission changes:** An old batch cannot resend attachments from a project outside the current allowed directories. After approval status syncs, a request resolved on the computer no longer appears as retryable.
- **Attachment retries** read the file again and check its path, size and recorded content digest. If the original moved, disappeared or changed, verify the file before sending it again.
- **Interrupted incoming messages** can trigger a notice that the previous message may have run or could not be recovered. Check session history for task results and approvals before resubmitting an instruction. `/retry` applies only to outbound messages.

## Channel status in Settings

Under **Settings → IM Adapters → WeChat**, click **Refresh status**. Once the account is bound, the panel shows whether WeChat is connecting, online, reconnecting, expired or offline. It includes recent send and receive times and errors when available. Scan again if sign-in expired.

To restore WeChat while other platforms keep running, click **Reconnect WeChat only** when available. **Reconnect all messaging services** restarts every platform. If the result is unclear, refresh status first. See [Remote hosts](../desktop/remote-hosts.md) for remote controls.

## Unbind

Two levels:

- **Unbind WeChat account** clears the bot credentials and this platform's authorization lists. Binding again means scanning again.
- **Unbind** next to a name under **Paired Users** revokes only that person. They need a fresh pairing code afterwards.

## Development

The desktop app manages messaging services. On a [standalone server](../desktop/standalone.md), enable messaging explicitly. Before running an adapter separately for development, check that another instance is not running the same account.

```bash
cd adapters
bun install
bun run wechat
```

Optional overrides:

```bash
export WECHAT_ACCOUNT_ID="..."
export WECHAT_BOT_TOKEN="..."
export WECHAT_BASE_URL="https://ilinkai.weixin.qq.com"
export WECHAT_USER_ID="..."
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

Normal Desktop use needs none of these; QR binding writes the local configuration.

## Troubleshooting

**Still unauthorized after a successful scan.** That is the expected flow. Scanning only stores bot credentials; the individual user still has to send a pairing code or appear in **Allowed Users**.

**The QR code expired.** Select **Scan to Bind** again. WeChat login QR codes are short-lived.

**Missing WeChat account at startup.** Complete QR binding on the host. When running from source, check the service data directory and `adapters.json`, and look for environment variables overriding the binding.

**No replies.** Refresh WeChat status on the host and confirm the user is paired or allowed. When running from source, check that `ADAPTER_SERVER_URL` points to the running service.

**Session not restored after a restart.** Check that the original session still exists and that the service can read and write `adapter-sessions.json` in the same data directory.

## Source

`index.ts`, `protocol.ts`, and `media.ts` under `adapters/wechat/`, plus `pairing.ts`, `session-store.ts`, `ws-bridge.ts`, and `http-client.ts` under `adapters/common/`.
