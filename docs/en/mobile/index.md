---
title: Mobile App
nav_title: Mobile
description: Install and update the public Android release, pair with a computer to resume sessions and handle approvals, or run tasks on the phone with the Android ARM64 standalone development build.
order: 0
---

# Mobile App

EchoFlow AgentMates has one mobile app for iOS and Android, built with Expo and React Native. Connect to a computer to resume sessions, handle approvals, answer questions, and submit tasks from your phone. The selected computer stores the projects and runs the tasks. The Android ARM64 standalone development build also offers **此手机** (This phone) to create projects and run tasks on the phone.

The H5 browser entry uses the mobile task panel and the same session protocol for temporary access. Remote browser access still requires a restricted entry configured on the computer and browser pairing. H5 is not a second app: it has no native scanner, push notifications, SecureStore, or OS-level background activities, but it can display and control tasks running on the computer.

## Choose an access method

| Need | Entry |
| --- | --- |
| Continue full sessions, approve permissions, and upload material | EchoFlow AgentMates app |
| Temporary access or a device where installing the app is inconvenient | Desktop-hosted H5 (`/m/`) |
| Quick task submission, reminders, and lightweight approvals | A configured [IM adapter](../im/index.md) |

See [desktop remote access](../desktop/remote.md) for enabling connections on the computer, browser pairing, and the remote entry. See [IM integrations](../im/index.md) for platform credentials, pairing codes, and access boundaries. This page covers user operations and support limits; development, Expo configuration, platform differences, and build commands belong in `mobile/README.md` at the repository root.

## Distribution and availability

| How to open EchoFlow AgentMates on your phone | Availability | How to get started |
|---|---|---|
| Android release | Scan a QR code to pair with a computer. Tasks run on that computer. | Choose Android on the [download page](https://agentmates.echoflow.cn/en/download?platform=android) or get the published APK from [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases). For updates, open **设置 → 关于 → 检查应用更新** (Settings → About → Check for app updates), download the update, and confirm installation in Android. |
| Android ARM64 standalone development build | Choose **此手机** (This phone) to run tasks on your phone, or pair with a computer. | Install and update manually through GitHub Actions. See “Work on this phone” below. |
| iPhone / iPad app | Distribution channel pending verification | This page does not link the upstream TestFlight group; use the phone browser instead |
| Phone browser (H5) | Available now | Select **Use phone browser** on the desktop, then enable the connection and scan as described in [desktop remote access](../desktop/remote.md) |

If the latest desktop release lacks the Android APK or its update record, the phone may report a network error during update checks. You can keep using the Android 0.1.7 companion app. For a first installation, choose the APK whose name starts with `agentmates-mobile-0.1.7-` in the [v0.8.0 assets](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases/tag/v0.8.0). You can also scan the desktop QR code to connect in a mobile browser.

If the Android release package changes while downloading through a computer, check for updates again and confirm the new package. The old download will not resume.

Use the corresponding release notes to determine mobile and desktop compatibility. The upstream desktop v0.7.6 requirement does not set the minimum version for this app and does not establish whether v0.7.4 is compatible. The shared Android workspace supports Simplified Chinese, Traditional Chinese, English, Japanese, and Korean. Some native panels and alerts still use Chinese.

## Work on this phone

On the Android ARM64 standalone build, choose **此手机** (This phone) to run tasks with the built-in server and CLI without a connected computer. When you select a paired computer, the project and tasks live on that computer.

Candidate builds that include the desktop workspace open directly on the EchoFlow AgentMates new session page. Both device choices use the desktop sidebar, tabs, chat composer, and model settings. On narrow screens, tap the top-left button to open the sidebar or the device name to switch devices. Available settings and tools depend on the selected device and connection permissions.

:::info
The standalone development build uses a test signature. Verification on a physical Android device is pending. The public release and the standalone build store data separately and cannot update each other.
:::

:::steps
1. Open [successful GitHub Actions builds](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/workflows/build-mobile-dev.yml?query=is%3Asuccess). In the standalone build, open **Settings → Phone settings**. Under **About**, tap **获取本机版更新 → 查看本机版构建** (Get standalone updates → View standalone builds). Older builds put **About** directly under **Settings**.
2. Sign in to GitHub and download the ARM64 archive under Artifacts on a successful run. Artifacts expire after seven days.
3. Extract the archive and open the APK. Follow the Android prompts to install or update the standalone build.
:::

## Use the shared Android workspace (candidate builds)

If you see a sidebar button at the top left, follow these steps. When the top bar shows a computer name, check the device and open its project from the sidebar. To continue at a message, file line, or uncommitted change on that computer, see [Send to desktop](../desktop/remote.md#send-a-location-from-android-to-your-desktop).

### Configure a model and start a conversation on this phone

:::steps
1. Check that **此手机** is selected. Open **Settings** at the top right and choose **Model Settings → Add Model**. Choose a preset or a custom API, enter the service URL, model, and API key, then save and select the default configuration.
2. Return to the new session. Tap **Default project** at the top to choose or name a project. Leave the name blank to use the default. Type a task or tap a suggestion, review the draft, and tap **Run** (up arrow). If you need credentials, configure them in the same Settings tab and return to send the draft yourself.
3. Use the sidebar to start, search for, or resume sessions. Switch tabs at the top. Open a session and tap the folder in the tab strip to view project files. Open **Settings → Phone settings** for notifications, permissions, and updates.
:::

### Switch projects or send a draft to another project

The workspace saves drafts on your phone, separately for each device. New chats have a draft per project and existing chats have a draft per session. After restarting the app, select the original device and project or session to resume a saved draft.

:::steps
1. Start a draft in project A. To work on B’s own draft, tap the new session button beside B in the sidebar. Do the same for A to return to your first draft.
2. On **This phone**, you can also tap the project name above A’s draft, enter B, and tap **Open project** to switch to B’s draft. Look here for **Draft without a project** if an older draft has no project assigned.
3. To send A’s draft to B, enter B in the project picker while editing A and choose **Use current draft here**. Until you send it, reopen A to find this draft. B keeps its own draft. When paired, select a different computer directory above the current draft to change its destination.
4. Before sending, check the device in the top bar, destination, model, attachments, and references. If attachments are missing, review the saved text and add the files again. If saving fails, keep a copy of the draft, check free space on the phone, and retry.
:::

**No reply when creating a session.** Check the original device’s history first. Retrying the same draft looks for the previous empty session. If you see **Create another session?**, choose **Keep editing** or, once you’ve confirmed you need another chat, **Create a new session**.

**First message unconfirmed in an existing chat.** Wait for the connection and history to sync. Check the original chat, composer, and queued messages. The workspace saves your first message and the draft you typed next separately. Resend manually only after confirming the first message never arrived.

### Restore tabs and archived sessions

Settings uses the same search field as the desktop app. Search for **Response Language** to jump to the control, or open **General** to adjust the default reasoning effort, thinking mode, and the wait time for automatic answers. The selected device saves your model configuration. The phone remembers your workspace language, theme, and chat appearance.

- Turn on **Restore tabs on launch** under **Settings → General → Tabs**. **This phone** and each computer restore their own tabs. If restoration fails, reconnect to the original device and tap **Retry**. Reopen closed sessions from the sidebar.
- When a session has finished and you’ve handled pending requests, tap **… → Archive** beside it in the sidebar. To bring it back, tap **… → Archived sessions** beside the project, check the title, and tap the restore button on the right of the row.

### Choose permissions and handle approvals

:::steps
1. Check **Settings → General → Default Session Permissions** for new chats. On **This phone** and over a LAN connection, you can change the default. Wait for the device to confirm it. This setting is read-only over a remote connection.
2. Where available, tap **+ → Execution Permissions** in the composer to choose a mode for the current draft or session. **Auto accept edits** allows direct file writes. Check the scope before confirming **Auto mode** or **Bypass permissions**. See [The five permission modes](../desktop/sessions.md#the-five-permission-modes).
3. Check the device, session, and source of the request. For a tool, tap **View details** to review the target and changes, then allow or deny using the options on the card. To stop the task, tap the stop button on the card.
4. Tap **Answer** for a question or **Review the plan** for a plan. **Automatic question answers** applies only to questions. If the approval outcome is unknown, let the original session sync and check which requests still need attention.
:::

On a supported paired computer, open **Settings → Computer Use** to check its status and confirm access when enabling it. Scheduled tasks in the sidebar run on the selected device. Keep the app in the foreground when using **This phone**.

### Edit a sent message

:::steps
1. Wait for the current turn, team tasks, and background tasks to finish. In a chat that supports rewind, press and hold one of your confirmed messages and choose **Edit and resend**. To keep the original chat, choose **Fork a new conversation** if available.
2. Edit the text and check attachments and references. The app skips unreadable attachments. Tapping **Send** replaces the reply and removes later turns. If you’re editing the latest turn and there’s no file decision to make, the message may go out immediately. If a confirmation appears, review the affected turns.
3. **This phone** rolls back the conversation only and keeps your files. When a paired computer offers file recovery, choose **Roll back conversation only and send** to keep your files or **Roll back code and conversation and send** to restore them. If you disconnect after confirming, check the history, files, and composer before deciding whether to resend.
:::

## Use the mobile task panel

Tap the grid in the top bar to open the phone task panel. The gear and **本机设置 → 模型** (Phone settings → Model) open the current device’s workspace settings. If a task needs a model, configure it, tap the grid again to return to the panel, review your draft, and tap Send.

The panel includes **最近** (Recent), **本机设置** (Phone settings), and the camera. To resume a draft started in the native composer, tap the magnifying glass and select the original project. Tap **继续原生草稿** (Resume native draft) if it appears. The native panel keeps drafts, attachments, and references only while the app process is running. Save the originals before exiting.

### Set up a local model in the older task panel

These steps apply to Android standalone development builds that open directly on the task panel.

:::steps
1. A fresh install defaults to **此手机** (This phone). The app remembers your last device. Check that the top left of the home screen shows **此手机**.
2. At the top right, open **设置 → 模型配置** (Settings → Model configuration). If the phone has no saved providers, the **添加服务商** (Add provider) form opens directly. Select OpenAI Chat, Responses, or Anthropic. Enter the service URL, model ID, and API key, then tap **保存并使用** (Save and use).
3. Return home. The **本机设置** (Phone settings) card shows the runtime status and default model. Tap it to adjust reasoning effort, permissions and automatic answers, or check background activity. Type your first task directly in the composer. For subsequent tasks, tap **想在本机做什么** at the bottom.
4. Enter a name in **本机项目** (Local project), select a recent project under **最近项目**, or leave the name blank for the default project. Use up to 64 characters and avoid a leading dot or path separators.
5. Enter your task and tap Send. If model credentials are missing, the app opens **模型配置**. Save your settings, return to the draft, review it, and tap Send again. If an edit requires approval, review the target and proposed changes before deciding.
:::

In an empty new task, tap **相册** (Photos), **拍照** (Camera), or **文件** (Files) to add material. Tap **+** to reference a session or choose skills, agents, workflows, and commands available in the project. After typing, tap **+ → 优化草稿** (Optimize draft) to preview a suggestion before replacing your draft. In-app voice transcription requires a connected computer with a configured speech model.

Use **添加服务商** (Add provider) or **编辑服务商** (Edit provider) to manage local providers. Give providers distinct names under **服务商名** or leave it blank to use the model ID. Tap **保存名称** to rename a provider. Leave the key blank to keep the saved key when the service URL and protocol match the saved configuration. Enter the key again if you change either one. To switch to an existing provider or model, select it and tap **保存** (Save) to set the default for new tasks. To delete the current default provider, save a different default first, then edit the original provider and confirm deletion.

Local projects, model settings, and sessions live in private app storage. Export files you need before uninstalling. Online models require a network connection and receive the conversation and relevant file contents.

### Resume sessions, view files, and switch devices

| Action | Where to go |
| --- | --- |
| Find a session | Tap a task under **最近** (Recent) or **项目** (Projects) to resume it. Tap the magnifying glass and enter a title, project name, or phrase from a conversation. Search covers unarchived sessions on the selected device. Title and project filters still work on older computers that lack message search. |
| Archive and restore | After a task finishes, tap **… → 归档** (Archive session) to keep the conversation and project files. To bring it back, tap the magnifying glass on the home screen, clear the search field, select **已归档** (Archived), and tap **恢复** (Restore) next to the session. |
| Start a task | Tap **想在本机做什么** (This phone) or **想让电脑做什么** (Computer) at the bottom of the home screen. To use a specific project, tap the new task button on its row. |
| Browse phone files | Under **项目** (Projects), tap a folder to open files or a project name with an arrow to expand its sessions. You can also open **… → 文件** (Files) in a chat. Select **更改** (Changes) in the chat menu to review files and diffs. |
| Save a copy | In a local file preview, tap **另存为** (Save as), select an Android folder and grant write access. Duplicate names get a numeric suffix. You can also share the file with another app. Each export supports up to 20 MiB. |
| Review team activity | Open the activity panel in a chat for team tasks and messages. Tap a member to read their output. Archived records remain available after a team finishes. |
| Schedule a task | Open **本机设置 → 定时任务** (Phone settings → Scheduled tasks) and choose a time. A new session uses the default or a recent project, the model selected when scheduling and the default permission mode at execution. An existing session retains its project, model and permissions. Open the task to change the time, pause it, run it now, review results or delete it. |
| View project files | Tap **…** at the top right of a session. In **会话操作** (Session actions), choose **文件** (Files) for **所有文件** (All files) or **更改** (Changes) for **已修改** (Modified) files from the latest checkpoint. Open a read-only preview and use **存储或分享文件** (Save or share file) where available. |
| Switch devices | Tap the device name on the home screen to open **切换设备** (Switch device). Choose **此手机**, a paired computer, or **添加电脑** (Add computer). Tap **返回本机** (Return to this phone) in the top bar to switch back. Tasks stay on the device where they started. |
| Manage alerts and permissions | Open **设置 → 通知** (Settings → Notifications). Tap **开启通知** (Enable notifications) or **打开系统设置** (Open system settings). Once allowed, tap **测试通知** (Test notification). With **此手机** selected, the phone sends the test locally. Choose alerts under **提醒我** (Reminders) and check camera and photo access under **系统权限** (System permissions). |

On **此手机** (This phone), commands run in Android’s `/system/bin/sh`. Use `pwd` to check the project directory and `ls` to list files. Available commands depend on the device. The standalone build does not bundle Git, Bash, or Python. For tasks that require these tools, switch to a paired computer with the tools installed and use a project on that computer.

If startup fails, tap **在本机使用** (Use this phone) on the welcome screen to retry, or scan a code to connect to a computer. Keep the app in the foreground for local tasks. Android can suspend background processes. The local runtime checks for overdue tasks when it restarts. If Android stops the app or the connection drops, check the original device’s session, run history and files before retrying.

Local tasks use app-managed projects and API keys. When connected to a computer, you can select a provider and model configured on that computer for new tasks. Sustained background execution, offline model inference, and standalone iOS execution still need development or verification.

### Import a file into a local project (candidate build)

:::steps
1. In the Android ARM64 standalone build, select **此手机** (This phone). Open **文件 → 所有文件** (Files → All files) and clear any search.
2. Tap **导入文件** (Import file) for the project root. With a subfolder expanded, the top button reads **导入到根目录** (Import to root). To use the subfolder, tap **导入到这里** (Import here) beside it.
3. Select a file in the Android picker. The app copies it to the chosen folder. If the name is taken, the copy gets a number such as `notes (1).txt`. Both the original and the existing project file are preserved. Tap **打开** (Open) to preview the copy.
:::

## Capabilities and boundaries

The table covers computer connections and H5 at tag v0.7.7. The section above describes the Android standalone development build.

| Capability | Current scope |
| --- | --- |
| Multiple computers | Each computer has its own address, connection state, credentials, and drafts. A connection must be verified before it is saved. |
| Pairing and connection | Scan, paste connection information, or enter it manually. Redirects and untrusted connection addresses are rejected; remote pairing requires approval on the computer. |
| Sessions and approvals | Reuses desktop session, streaming, recovery, deduplication, tool approval, question, and plan protocols. Late or repeated actions must still pass current-session validation. |
| Files and voice | Image and file selection, sharing, and voice input, with feedback for size, type, cancellation, and permission failures. |
| Notifications and background activity | The native app integrates with system notifications and platform activities. It cannot execute tasks in place of a stopped or sleeping computer. |
| H5 | Hosted at `/m/`. After successful LAN H5 verification, when the browser allows local storage, the server address and token are saved in that browser's localStorage. The token is used only for the same server and can be reused after a refresh or reopening. When storage is restricted or a write fails, the verified current connection still works, but a refresh or reopening may require reconnecting. Remote browser pairing uses a device Cookie, separate from native app Bearer credentials. |
| iOS / Android | Source and configuration share one Expo build chain. Release, signing, device notification, and background activity status require evidence for the specific version and platform. |

When connected to a computer, that computer runs its tasks and manages its credentials, project files, MCP, plugins, and system permissions. The standalone Android build uses the phone's own projects and model settings for local work. Approvals are checked against the execution device, session, and request ID.

### Choose a computer’s model and recover a draft in the native panel

Open **模型配置** (Model configuration) to see the computer's providers. Compatible computers list authorized SiHub and free models even when the provider is not the default. Viewing the list does not change the computer's defaults. If access expires, sign in again on the computer, then tap **重新读取** (Reload). Older computers may only show configured models.

If the selected provider's catalog fails to load, **Reload** retries that provider without switching back to the computer's default. If the connection drops during draft optimization, tap **优化草稿** (Optimize draft) again to request a new suggestion.

If the server temporarily cannot read history before the first message goes out, the app waits for one automatic reconnect. Editing the draft, leaving the page, or changing networks cancels automatic sending.

If the first message fails, open the session on the original device and check the composer. Reopening the chat or reconnecting does not automatically send the old draft. If you are unsure whether the computer received it, check the session history before editing and sending it manually. If session creation is unconfirmed, check **最近** (Recent). Choose **已核对，另建并发送** (Create another and send) only if you need another session.

If pairing was saved but switching failed, tap the device name on the home screen and select the computer again under **切换设备** (Switch device). No new scan is needed.

### Edit messages, check usage, and rewind in a native chat

Tap **…** in a session, then tap the model and context usage at the top to view the latest turn and session totals. Reported costs retain their currency. Rate-based calculations appear as **估算费用** (Estimated cost). If some or all prices are unknown, check your model provider's bill.

Press and hold a text message you sent and tap **编辑后重新发送** (Edit and resend). Check how many messages will be removed, then tap **回退并重新发送** (Rewind and resend). This rewinds the conversation only and keeps the files. If editing is unavailable for a message with images or files, copy the text and add the attachments again.

When connected to a computer, open **改动与回退** (Changes and rewind), select a turn and tap **回退到这一轮之前…** (Rewind to before this turn). Check the messages and files in the preview. Choose an available option from **只回退对话** (Conversation only), **只回退代码** (Code only), or **代码和对话一起** (Code and conversation). Reopen an expired preview. If the connection drops after confirmation, reconnect and check the history and files before continuing. The native panel on **This phone** offers read-only checkpoints in **改动记录** (Changes).

### Check a manual run

If you lose the connection after tapping **现在跑一次** (Run now), open the task details and check **最近运行** (Recent runs). Wait for an updated list, check whether the task started, then tap **我已核对** (Checked). Only tap **Run now** again if you want another run. Running a one-time task early cancels its original scheduled run.

### Regain control of a browser tab

If the connection drops while you control the computer's browser from your phone, keep that tab selected. After reconnecting, check the latest picture to see whether your last action took effect. If you still have permission, tap **重新接管此标签页** (Regain control) and wait for the next picture before continuing. The phone never replays clicks or typing from before the interruption. Tap **交还给助手** (Return control) when finished.

### Check team progress and finish cleanup

With remote pairing, check team progress on the phone and pause or resume members on the computer. If cleanup stops while ending a team, reopen the original session and tap **重试结束团队** (Retry ending team). Do not create a replacement team with the same name.

On this phone, a resumed team member may show **已停止** (Stopped) with a prompt to continue. Send that member a message to resume the conversation.

## Inspect Git and failed checks on your phone

First switch to the computer running the project. The 此手机 (This phone) workspace shows the local project directory but does not support Git, PR, or CI queries. On development builds with check details and log actions, tap a project's branch or worktree on the home screen. From a chat, open the session menu and tap the directory and branch row at the top. The native Git panel uses Chinese labels.

:::steps
1. In **Git**, verify the repository, branch, commit and PR. Opening details requests PR and CI results. Tap **刷新** (Refresh) to check again. If GitHub CLI is missing or signed out, check the computer running the task.
2. Find a check with an eligible HTTPS link. In the native app, tap **打开日志** (Open log). In H5, tap **查看日志** (View log) first. After the branch and commit are verified, choose **打开日志** (Open log) or **复制链接** (Copy link). If opening fails, retry or long-press to copy the link.
3. For an open PR with failed check details, tap **复制修复说明** (Copy fix instructions). The text includes the repository, PR, branch, commit, failed checks and available log links. If copying fails, long-press to select the text. To ask the assistant for help, paste it into the intended chat, review it and send it yourself.
:::

Copying writes only to the clipboard. It sends no message, runs no command and makes no repository changes. Recheck the commit after switching computers, sessions or branches. Older hosts may only show the branch. When offline or without an available session, you can read existing information. Checks without log links still show their names and status.

## Connection and security

:::steps
1. Start the EchoFlow AgentMates desktop app or the local service on your computer. Follow [desktop remote access](../desktop/remote.md) to enable LAN H5 or remote access and generate a QR code or pairing link.
2. Tap **扫码连接** (Scan to connect) on the app’s welcome screen, or tap the device name in the standalone app’s top bar and choose **添加电脑** (Add computer). Scan the code or paste the pairing link, then check the host.
3. For a LAN connection, tap **连接** (Connect). For remote pairing, tap **请求电脑授权** (Request approval) and approve the device on the computer. After verification, check the computer name in the top bar. Open a session from the shared workspace sidebar or **最近** (Recent) in the native panel.
:::

`127.0.0.1` and `localhost` in a QR code refer to the phone itself and usually cannot reach your computer from a physical phone. Use the computer's LAN address, VPN address, or HTTPS domain. Do not expose the desktop's primary service port directly to the Internet.

If your phone is lost or credentials may have leaked, revoke the paired device and rotate the relevant credentials on the computer. In v0.7.7, disabling LAN H5 or regenerating its token revokes existing connections and rejects later resume of detached streams. Re-enabling LAN H5 reuses the original token; regenerate it when rotation is needed. For immediate isolation, turn off LAN H5 and the remote entry. A network interruption or sleeping computer does not mean a task completed; check the session state after reconnecting.

### Changing networks or host addresses

When switching networks or returning to the foreground, let the app reconnect and check the session status. For remote access, a native app that supports address notices verifies the new address pushed by a paired computer. Wait while its home screen card says **正在验证新地址** (Verifying new address).

- If the notice expired or the address could not update, check that the computer is online and the phone has network access. Scan the new QR code if the connection still fails.
- If pairing at the new address fails, expires or is revoked, scan again and approve on the computer. Browser clients also need to pair again on a new domain.

When the Android background service receives an address notice through the old connection, open the app to verify the new address. Notices expire quickly. If the old address stopped working before the notice arrived, scan the new QR code instead.

## Support status

Code present in the repository, passing offline tests, simulator or device verification, and a store release are different levels of evidence. Public downloads and installable release versions depend on the files listed on GitHub Releases; an unpublished build configuration is not an installation promise. Native builds, notifications, background activities, camera access, and microphone permissions need separate verification on the relevant platform and version.
