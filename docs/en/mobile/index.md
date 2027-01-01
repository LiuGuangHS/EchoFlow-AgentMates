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
| Android release | Scan a QR code to pair with a computer. Tasks run on that computer. | Choose Android on the [download page](https://agentmates.echoflow.cn/en/download?platform=android) to see whether a verified APK is available. For updates, open **设置 → 关于 → 检查应用更新** (Settings → About → Check for app updates). |
| Android ARM64 standalone development build | Choose **此手机** (This phone) to run tasks on your phone, or pair with a computer. | Install and update manually through GitHub Actions. See “Work on this phone” below. |
| iPhone / iPad app | Distribution channel pending verification | This page does not link the upstream TestFlight group; use the phone browser instead |
| Phone browser (H5) | Available now | Select **Use phone browser** on the desktop, then enable the connection and scan as described in [desktop remote access](../desktop/remote.md) |

The Android 0.1.7 companion APK went offline when desktop v0.8.0 was withdrawn. You can keep using the installed app. For a first connection, choose **先用浏览器连接** on the computer and scan the QR code with your phone. Update checks may report a network error if the latest desktop release lacks an APK or its update record.

If the Android release package changes while downloading through a computer, check for updates again and confirm the new package. The old download will not resume.

Use the corresponding release notes to determine mobile and desktop compatibility. The upstream desktop v0.7.6 requirement does not set the minimum version for this app and does not establish whether v0.7.4 is compatible. The shared Android workspace supports Simplified Chinese, Traditional Chinese, English, Japanese, and Korean. Some native panels and alerts still use Chinese.

## Work on this phone

On the Android ARM64 standalone build, choose **此手机** (This phone) to run tasks with the built-in server and CLI without a connected computer. When you select a paired computer, the project and tasks live on that computer.

A fresh standalone installation starts on **This phone**. The app remembers the last device you selected, even if that computer is offline. Android candidate builds with the shared workspace show a sidebar, tabs, and a chat composer once the device is ready. If you see **最近** (Recent) and **项目** (Projects) on the home screen, follow “Use the mobile task panel” below.

:::info
The standalone development build uses a test signature. Verification on a physical Android device is pending. The public release and the standalone build store data separately and cannot update each other.
:::

:::steps
1. Open [successful GitHub Actions builds](https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/workflows/build-mobile-dev.yml?query=is%3Asuccess). If you already have the standalone build, open **Settings → All settings → About** in the shared workspace, then tap **获取本机版更新 → 查看本机版构建** (Get standalone updates → View standalone builds). Older builds put **About** directly under **Settings**.
2. Sign in to GitHub and download the ARM64 archive under Artifacts on a successful run. Artifacts expire after seven days.
3. Extract the archive and open the APK. Follow the Android prompts to install or update the standalone build.
:::

## Use the shared Android workspace (candidate builds)

Tap the device name in the top bar to switch devices or add a computer. Builds with the local runtime also offer a phone icon for **Return to this phone**. Open a project on the selected device from the sidebar. Tasks stay on the device where they started. To continue at a message, file line, or uncommitted change on your computer, see [Send to desktop](../desktop/remote.md#send-a-location-from-android-to-your-desktop).

On narrow screens, tap the top-left button for the sidebar. Use the tabs at the top to switch chats. Tap the top-right gear and choose **All settings** to browse, or search for **Phone tools**, **Background activity**, or **Switch device**.

### Configure a model and start a conversation on this phone

:::steps
1. Check that **此手机** (This phone) is selected. Open **Settings → Model Settings → Add Model**. Choose a provider preset or **Custom API** and enter the service URL, model, and API key. Tap **Add**, then **Set default** next to the configuration you want to use.
2. Return to the new session and tap the project name at the top. Select a recent project or type a name to create or reopen a local project. Leave it blank for **Default project**. Use up to 64 characters and avoid a leading dot or path separators.
3. Type a task or tap a suggestion to add it to the draft. Tap **+ → Add files or photos** to take a photo, choose from your library, or attach a file. Review the draft and tap **Run** (up arrow). If prompted to set up a model, return to your draft after setup and send it yourself.
:::

When connected to a computer, **Model Settings** shows that computer’s providers. Use the available controls to add, edit, or switch providers. Saved keys stay hidden. In the older native panel and H5, choose an existing provider. Add providers or change API keys on the computer.

### Switch projects or send a draft to another project

The workspace saves drafts on your phone, separately for each device. New chats have a draft per project and existing chats have a draft per session. After restarting the app, select the original device and project or session to resume a saved draft.

:::steps
1. Start a draft in project A. To work on B’s own draft, tap the new session button beside B in the sidebar. Do the same for A to return to your first draft.
2. On **This phone**, tap the project name above A’s draft. Select B from the list or enter B and tap **Open project**. Look here for **Draft without a project** if an older draft has no project assigned.
3. To send A’s draft to B on **This phone**, enter B in the project picker and tap **Use current draft here**. When paired, select a different computer directory above the draft and check the branch and worktree if applicable. Until you send it, reopen A to find this draft. B keeps its own draft.
4. Before sending, check the device in the top bar, destination, model, attachments, and references. If attachments are missing, review the saved text and add the files again. If saving fails, keep a copy of the draft, check free space on the phone, and retry.
:::

**No reply when creating a session.** Check the original device’s history first. Retrying the same draft looks for the previous empty session. If you see **Create another session?**, choose **Keep editing** or, once you’ve confirmed you need another chat, **Create a new session**.

**First message unconfirmed in an existing chat.** Wait for the connection and history to sync. Check the original chat, composer, and queued messages. The workspace saves your first message and the draft you typed next separately. Resend manually only after confirming the first message never arrived.

### Restore tabs and archived sessions

In Settings, search for **Response Language** to jump to the control. In **General**, adjust the default reasoning effort, thinking mode, and wait time for automatic answers. The selected device saves your model configuration. The phone remembers your workspace language, theme, and chat appearance.

- Turn on **Restore tabs on launch** under **Settings → General → Tabs**. **This phone** and each computer restore their own tabs. If restoration fails, reconnect to the original device and tap **Retry**. Reopen closed sessions from the sidebar.
- To find older chats, open a project in the sidebar, tap **Expand display**, and scroll down through its sessions. Tap **Retry** if loading fails. You can also use **Search chats** to find unarchived sessions by project, title, or conversation text. Tap a matching passage to jump to the message.
- When a session has finished and you’ve handled pending requests, tap **… → Archive** beside it in the sidebar. To bring it back, tap **… → Archived sessions** beside the project, check the title, and tap the restore button on the right of the row.

### Choose permissions and handle approvals

:::steps
1. Check **Settings → General → Default Session Permissions** for new chats. On **This phone** and over a LAN connection, you can change the default. Wait for the device to confirm it. This setting is read-only over a remote connection.
2. Where available, tap **+ → Execution Permissions** in the composer to choose a mode for the current draft or session. **Auto accept edits** allows direct file writes. Check the scope before confirming **Auto mode** or **Bypass permissions**. See [The five permission modes](../desktop/sessions.md#the-five-permission-modes).
3. Check the device, session, and source of the request. For a tool, tap **View details** to review the target and changes, then allow or deny using the options on the card. To stop the task, tap the stop button on the card.
4. Tap **Answer** for a question or **Review the plan** for a plan. **Automatic question answers** applies only to questions. If the approval outcome is unknown, let the original session sync and check which requests still need attention.
:::

On **This phone**, use **Memory**, **Network**, and **Data & Storage** in Settings to manage project memory, network timeouts, and request redaction. When paired, open **Voice Input** to check the computer’s speech model. On a supported computer, check **Settings → Computer Use** and read the consent dialog. Tapping **Enable Computer Use** grants access to all supported apps on that computer at once. Follow the prompts to grant any required operating system permissions on the computer.

Scheduled tasks in the sidebar run on the selected device. Keep the app in the foreground when using **This phone**.

### Edit a sent message

:::steps
1. Wait for the current turn, team tasks, and background tasks to finish. In a chat that supports rewind, press and hold one of your confirmed messages and choose **Edit and resend**. To keep the original chat, choose **Fork a new conversation** if available.
2. Edit the text and check attachments and references. The app skips unreadable attachments. Tapping **Send** replaces the reply and removes later turns. If you’re editing the latest turn and there’s no file decision to make, the message may go out immediately. If a confirmation appears, review the affected turns.
3. **This phone** rolls back the conversation only and keeps your files. When a paired computer offers file recovery, choose **Roll back conversation only and send** to keep your files or **Roll back code and conversation and send** to restore them. If you disconnect after confirming, check the history, files, and composer before deciding whether to resend.
:::

### Import a file into a local project (candidate build)

Use **+** in the composer to attach material to a message. To keep a copy in a project folder, select **This phone** in the Android standalone development build.

:::steps
1. Open the target chat and tap the folder in the tab strip for **Files**. If you’re previewing a file, tap the folder to return to **File tree**. Tap **Import** at the bottom to open the native **所有文件** (All files) page. From a native chat, tap **… → 文件 → 所有文件** (Files → All files). Clear any search.
2. Tap **导入文件** (Import file) for the project root. With a subfolder expanded, the top button reads **导入到根目录** (Import to root). To use the subfolder, tap **导入到这里** (Import here) beside it.
3. Select one file in the Android picker. If the name is taken, the copy gets a number such as `notes (1).txt`. Both the original and the existing project file are preserved. Tap **打开** (Open) to preview the copy or return to the original chat’s file tree to locate it.
:::

### Review changes, quote text, and comment on lines

- **Review changes.** On **This phone** or a paired computer, tap **Changed files** at the bottom of the tree to see current project changes. To see which turns changed a text file, open its preview, tap the clock icon for **Saved turn checkpoint**, and choose a turn. If that snapshot is missing, tap **Current workspace diff** when offered to see the file’s changes as of now.
- **Quote text.** In a code, plain-text, or rendered Markdown preview, press and hold, drag the selection handles, and tap **Add to chat**. To reference the entire file, tap the chat button at the bottom of the preview.
- **Comment on lines.** In a synced chat that supports path references, select text in a complete code or plain-text preview. Tap **Local comment**, check the line range, enter a note, and tap **Add comment**. The path, line numbers, full source lines, and note go into your chat draft for review before you send it. Line comments are unavailable in diffs, truncated previews, and while switching projects.

### Save project files and export sessions

- **Original project files.** Tap **Open file** in the workspace preview to open the native preview. On Android, tap **另存为** (Save as), choose a system folder, and grant write access. Duplicate names get a numeric suffix. Use the share button to send a file to another app. The limit is **20 MiB** per file for both local and paired projects.
- **Chat history.** In the sidebar, tap **… → Copy as Markdown** beside a session. To save a file, tap **Export as Markdown** when available and choose a folder on the phone. Both actions fetch the history again. If it’s incomplete, reload it and retry. The Markdown includes conversation and tool content, with placeholders for binary attachments.
- **Files generated by the workspace.** Each saved Markdown transcript, full-resolution generated image, theme package, or Token usage share image can be up to **9 MiB**.

## Use the mobile task panel

Tap the grid in the workspace’s top bar or choose **Settings → All settings → Phone tools, notifications, files and management**. If the workspace fails to load, choose **重新打开工作区** (Reopen workspace), **切换设备** (Switch device), or **打开手机任务面板** (Open mobile task panel).

### Choose the workspace or native chat

Once the workspace for the same device is ready, opening a session from Recent, a project, search results, background activity, or a scheduled run takes you back to that chat in the workspace. The app uses the native view for a pending first message, a matching native draft or attachments, or an older session the workspace can’t open.

:::steps
1. Tap the magnifying glass in the panel’s top bar. Under **全部项目** (All projects), tap **工作区新任务** (New workspace task) beside the search box when available. To open a particular project’s workspace draft, filter by that project first and tap the new task button.
2. For the native composer, tap **原生新任务** (New native task). To continue a native draft, select the original project and tap **继续原生草稿** (Resume native draft). The draft keeps its original project. The native composer keeps text, attachments, and references only while the app process is running. Save anything you need before exiting.
3. If a search result would open in the workspace, tap **原生打开** (Open in native chat) beside it. For a session that opens only in native chat, tap the result itself. Tap **…** at the top right of the chat to open the session menu. From Archived, press Android Back to return to search, then to the panel, then to the original workspace.
:::

When the workspace is ready, the panel’s gear opens **General**. Tap **本机设置** (Phone settings) or the computer card for the model, permissions, reasoning effort, automatic answers, and scheduled tasks. If a native draft needs a model, configure it, reopen the original draft from the panel, review it, and send it yourself.

### Set up notifications and respond to alerts

:::steps
1. In the workspace, open **Settings → All settings → System Notifications**. In the older panel, tap the gear and expand **通知** (Notifications). Tap **开启通知** (Enable notifications) or **打开系统设置** (Open system settings) to grant access. Choose alert types and quiet hours under **提醒我** (Reminders). Check camera and photo access under **系统权限** (System permissions).
2. Tap **测试通知** (Test notification) and read the result. **This phone** sends a local alert. When paired, check the computer’s push or Android background service status. If the test covered only local alerts, check delivery from the computer separately.
3. While the app is running, tap the body of a completion or failure notification, including an Android background service alert. It opens the chat when the same device’s workspace is ready and no native action needs recovery. The native app handles cold starts, other devices’ alerts, older links, and explicit notification buttons.
4. Approval alerts open the app to recheck the device, chat, and pending request. For tools, use the available allow or deny buttons. For questions and plans, tap **查看并处理** (View and respond) to answer or review the plan in the chat.
:::

When scheduling a task on a paired computer, choose **不通知** (Off), **重要结果** (Important results), **每次结果** (Every result), or **仅失败** (Failures only) under **运行通知** (Run notifications). Each run linked to a chat can trigger its own alert. Failures include timeouts. Important results skip successful runs marked as silent. The phone also checks your completion and error preferences and quiet hours. Tap the notification to return to the chat.

Set up Feishu and Telegram on the computer before choosing those channels. Tasks created on **This phone** are silent by default. Open the task details to check recent runs.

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

In this table, **最近** (Recent) and **项目** (Projects) are on the mobile task panel. The **…** menu is at the top right of a native chat.

| Action | Where to go |
| --- | --- |
| Find a session | Tap a task under **最近** (Recent) or **项目** (Projects) to resume it. Tap the magnifying glass and enter a title, project name, or phrase from a conversation. Search covers unarchived sessions on the selected device. Title and project filters still work on older computers that lack message search. |
| Archive and restore | After a task finishes, tap **… → 归档** (Archive session) to keep the conversation and project files. To bring it back, tap the magnifying glass on the home screen, clear the search field, select **已归档** (Archived), and tap **恢复** (Restore) next to the session. |
| Start a task | Tap **想在本机做什么** (This phone) or **想让电脑做什么** (Computer) at the bottom of the panel. The new task button on a project row selects that directory. A ready workspace opens the corresponding draft unless there’s a matching native draft to resume. |
| Browse phone files | Under **项目** (Projects), tap a folder to open files or a project name with an arrow to expand its sessions. You can also open **… → 文件** (Files) in a chat. Select **更改** (Changes) in the chat menu to review files and diffs. |
| Save a copy | In the file preview, tap **另存为** (Save as) to choose a folder on Android, use system sharing on iOS, or tap **下载文件** (Download file) in H5. The limit is 20 MiB per project file. |
| Review team activity | Open the activity panel in a chat for team tasks and messages. Tap a member to read their output. Archived records remain available after a team finishes. |
| Schedule a task | Open **本机设置 → 定时任务** (Phone settings → Scheduled tasks) and choose a time. A new session uses the default or a recent project, the model selected when scheduling and the default permission mode at execution. An existing session retains its project, model and permissions. Open the task to change the time, pause it, run it now, review results or delete it. |
| View project files | In **会话操作** (Session actions), choose **文件** (Files) for **所有文件** (All files) or **更改** (Changes) for **已修改** (Modified) files from the latest checkpoint. Tap a file to preview it and **存储或分享文件** (Save or share file) for system options. |
| Switch devices | In the app, tap the device name in the top bar to open **你的电脑** (Your computers) or **切换设备** (Switch device). Choose a paired computer or **添加电脑** (Add computer). Builds with the local runtime also offer **此手机** (This phone) and **返回本机** (Return to this phone). H5 connects only to the computer hosting the page. |

On **此手机** (This phone), commands run in Android’s `/system/bin/sh`. Use `pwd` to check the project directory and `ls` to list files. Available commands depend on the device. The standalone build does not bundle Git, Bash, or Python. For tasks that require these tools, switch to a paired computer with the tools installed and use a project on that computer.

If startup fails, tap **在本机使用** (Use this phone) on the welcome screen to retry, or scan a code to connect to a computer. Keep the app in the foreground for local tasks. Android can suspend background processes. The local runtime checks for overdue tasks when it restarts. If Android stops the app or the connection drops, check the original device’s session, run history and files before retrying.

Local tasks use app-managed projects and API keys. When connected to a computer, you can select a provider and model configured on that computer for new tasks. Sustained background execution, offline model inference, and standalone iOS execution still need development or verification.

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

Open **模型配置** (Model configuration) to see the computer's providers. Computers with full catalog support list configured SiHub Main free models, paid Main models, and Dedicated models, even when the provider is not the default. Viewing the list does not change the computer's defaults. If authorization expires, [sign in to the relevant account](../start/account.md) on the computer, then tap **重新读取** (Reload) on the phone. Older computers may only show configured models.

Before sending the first message, the phone waits for the computer to confirm your SiHub provider and model. If the account changed, the model was removed, or an older desktop app cannot confirm the selection, keep your draft. Check the account and app version on the computer, then reload the list on the phone, select a model and send the message manually.

On both QR-paired and remote connections, some older desktop versions only report the service address and whether a key exists. If you use your own key at a SiHub Main or Dedicated address, the phone may also say it cannot confirm the model source. Upgrade the desktop app, reload the list and select the model again, or choose another provider manually. Your draft stays available.

If the selected provider's catalog fails to load, **Reload** retries that provider without switching back to the computer's default. If the connection drops during draft optimization, tap **优化草稿** (Optimize draft) again to request a new suggestion.

If the server temporarily cannot read history before the first message goes out, the app waits for one automatic reconnect. Editing the draft, leaving the page, or changing networks cancels automatic sending.

If the first message fails, open the session on the original device and check the composer. Reopening the chat or reconnecting does not automatically send the old draft. If you are unsure whether the computer received it, check the session history before editing and sending it manually. If session creation is unconfirmed, check **最近** (Recent). Retrying the same native draft looks for the original session first. Choose **已核对，另建并发送** (Create another and send) only if you need another session.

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

Switch to the computer running the project. **This phone** shows local project files and changes recorded in the chat. It does not support Git, PR, or CI queries.

**Review diffs in read-only mode.** In the shared workspace, open a chat on the computer, tap **Files** in the tab strip, and choose **Review** in the file tree. Under **Comparison**, select **Unstaged**, **Staged**, or **All uncommitted**. You can also choose **Compare branch…** or **View commit…**, enter a branch name or commit hash, and tap **Compare**. Use the computer to stage, unstage, or revert files.

**Check PR and CI status.** On the mobile task panel, tap the branch or worktree under the project. You can also tap **…** in a native chat and select the directory and branch row at the top. The following steps apply to builds with check details and log actions.

:::steps
1. In **Git**, verify the repository, branch, commit and PR. Opening details requests PR and CI results. Tap **刷新** (Refresh) to check again. If GitHub CLI is missing or signed out, check the computer running the task.
2. Find a check with an eligible HTTPS link. In the native app, tap **打开日志** (Open log). In H5, tap **查看日志** (View log) first. After the branch and commit are verified, choose **打开日志** (Open log) or **复制链接** (Copy link). If opening fails, retry or long-press to copy the link.
3. For an open PR with failed check details, tap **复制修复说明** (Copy fix instructions). The text includes the repository, PR, branch, commit, failed checks and available log links. If copying fails, long-press to select the text. To ask the assistant for help, paste it into the intended chat, review it and send it yourself.
:::

Copying writes only to the clipboard. It sends no message, runs no command and makes no repository changes. Recheck the commit after switching computers, sessions or branches. Older hosts may only show the branch. When offline or without an available session, you can read existing information. Checks without log links still show their names and status.

## Connection and security

:::steps
1. Start the EchoFlow AgentMates desktop app or the local service on your computer. Follow [desktop remote access](../desktop/remote.md) to enable LAN H5 or remote access and generate a QR code or pairing link.
2. Tap **Scan QR code** on the welcome screen or tap the device name in the top bar and choose **添加电脑** (Add computer). Scan the code, select a QR image from your library, or tap **粘贴配对链接** (Paste pairing link). If you choose **Enter address manually**, enter the computer’s address and access token for LAN or paste the complete HTTPS pairing link for remote access.
3. Check the host. For a LAN connection, tap **连接** (Connect). For remote pairing, tap **请求电脑授权** (Request approval) and approve the device on the computer. After verification, check the computer name in the top bar. Open a session from the shared workspace sidebar or **最近** (Recent) in the native panel.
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
