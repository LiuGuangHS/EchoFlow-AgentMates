---
title: Mobile App
nav_title: Mobile
description: Connect to a computer, resume sessions, handle approvals, and learn how the desktop workspace and model settings work in the Android ARM64 standalone development build.
order: 0
---

# Mobile App

Connect the EchoFlow app for iOS or Android to a computer to resume sessions and handle approvals from your phone. Projects stay on the selected computer, which runs the tasks. The Android ARM64 standalone version in development also offers **此手机** (This phone) for projects and tasks that run on the phone.

For temporary access, open the computer’s H5 site in your phone browser. Remote access requires a restricted entry on the computer and browser pairing. Native QR scanning, push notifications, secure storage, and OS-level background activities require the app.

## Choose an access method

| Need | Entry |
| --- | --- |
| Continue full sessions, approve permissions, and upload material | EchoFlow app |
| Temporary access or a device where installing the app is inconvenient | Desktop-hosted H5 (`/m/`) |
| Quick task submission, reminders, and lightweight approvals | A configured [IM adapter](../im/index.md) |

See [desktop remote access](../desktop/remote.md) for enabling connections on the computer, browser pairing, and the remote entry. See [IM integrations](../im/index.md) for platform credentials, pairing codes, and access boundaries. This page covers user operations and support limits; development, Expo configuration, platform differences, and build commands belong in `mobile/README.md` at the repository root.

## Work on this phone

The Android ARM64 standalone APK bundles the desktop app’s new session composer, chat, and model settings. You use the same workspace for **此手机** and paired computers. Choosing **此手机** lets you work without a connected computer.

:::info
The standalone version uses a test signature. For development APKs, check the successful GitHub Actions run for the corresponding commit and its artifacts. Verification on a physical Android device is pending. Check the release notes for features available in each public build.
:::

### Configure a model and start a conversation

:::steps
1. A fresh install opens the new session composer on **此手机** (This phone). The app remembers your last device. Check the name at the top left before you start. Model settings and new tasks belong to that device.
2. Tap the **Settings** gear at the top right. Under **Model Settings**, choose **Model provider → Add Model**. Pick a preset or **Custom API**. Enter the configuration name, base URL, and API key. Check **API Format** and enter the provider’s model ID under **Model Mapping → Main Model**.
3. Tap **Add**. In the provider list, tap **Set default** on the new entry and return to the composer.
4. On **此手机**, tap **Default project** or the current project name next to the composer. In **Project on this phone**, enter a name and tap **Select**. Reuse a name to reopen a project or leave it blank for the default project. Use up to 64 characters and avoid a leading dot or path separators.
5. Send your task. If credentials are missing, the workspace opens model settings. After configuring the provider, return to the composer, check your model and draft, then send again. If an edit requires approval, review the target and proposed changes before deciding.
:::

Local projects, model settings, and sessions live in private app storage. Export files you need before uninstalling. Online models require a network connection and receive the conversation and relevant file contents. When editing a configuration, leave the key blank to keep the saved key. If you change the request URL or network proxy, re-enter the key when prompted.

### Resume sessions, view files, and switch devices

| Action | Where to go |
| --- | --- |
| Switch devices | Tap the device name at the top left of the home screen to open **切换设备** (Switch device). Choose **此手机**, a paired computer, or **添加电脑** (Add computer). In a computer workspace, the phone icon at the top also offers **Return to this phone**. Existing tasks stay on the device where they started. |
| Resume a session | Tap the **Sessions** history icon on the home screen. Search, filter by project, or tap **New task**. After opening a session from history, go back twice to return through the list to your draft. |
| View project files | Tap the **Files** folder at the top right of a session. The native files panel opens on **所有文件** (All files). Switch to **已修改** (Modified) for checkpoint changes when available. Open a file for a read-only preview and use **存储或分享文件** (Save or share file) where available. |
| Open the phone task dashboard | Tap the four-square **Phone tools, notifications, files and management** icon on the home screen. Browse **最近** (Recent) or **项目** (Projects), or search for a task or project. Tap the back arrow to return to the workspace. |
| Adjust workspace settings | Open **Settings** for **Appearance**, **Language**, and **Agent preferences**. The workspace supports English, 简体中文, 繁體中文, 日本語, and 한국어. When connected to a computer, you can also view **Token usage**. |
| Manage phone options | Open **Settings → Phone settings** to manage notifications, permissions, and devices. Native screens currently use Chinese. |

If the workspace fails to load, choose **重新打开工作区** (Reopen workspace), **切换设备** (Switch device), or **打开手机任务面板** (Open phone task dashboard). Keep the app in the foreground for local tasks. If Android stops it or the connection drops, check the original device’s session and files before retrying.

The current on-device workspace uses app-managed projects and API key configurations. Desktop account sign-in, connection tests, fetching model lists, terminals, Git worktrees, scheduled tasks, and the team workbench are outside its current scope. Importing system files, sustained background execution, offline model inference, and standalone iOS execution still need development or verification.

## Distribution and availability

| How to open EchoFlow AgentMates on your phone | Availability | How to get started |
|---|---|---|
| Android app | Check the EchoFlow release page for availability | Use artifacts actually listed in [EchoFlow Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases/latest); upstream APKs are not an EchoFlow distribution channel |
| iPhone / iPad app | No EchoFlow distribution channel verified | This page does not link the upstream TestFlight group; use the phone browser instead |
| Phone browser (H5) | Available now | Select **Use phone browser** on the desktop, then enable the connection and scan as described in [desktop remote access](../desktop/remote.md) |

Use the corresponding EchoFlow release notes to determine mobile and desktop compatibility. The upstream desktop v0.7.6 requirement is not an EchoFlow minimum-version commitment and does not establish whether v0.7.4 is compatible.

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

## Connection and security

Start EchoFlow Desktop or the local service on your computer, then follow [desktop remote access](../desktop/remote.md) to enable LAN H5 or the remote connection and generate a QR code or pairing link. After scanning or pasting connection information into the native app, confirm the host and complete verification; remote pairing requires approving the device on the computer.

`127.0.0.1` and `localhost` in a QR code refer to the phone itself and usually cannot reach your computer from a physical phone. Use the computer's LAN address, VPN address, or HTTPS domain. Do not expose the desktop's primary service port directly to the Internet.

If your phone is lost or credentials may have leaked, revoke the paired device and rotate the relevant credentials on the computer. In v0.7.7, disabling LAN H5 or regenerating its token revokes existing connections and rejects later resume of detached streams. Re-enabling LAN H5 reuses the original token; regenerate it when rotation is needed. For immediate isolation, turn off LAN H5 and the remote entry. A network interruption or sleeping computer does not mean a task completed; check the session state after reconnecting.

## Support status

Code present in the repository, passing offline tests, simulator or device verification, and a store release are different levels of evidence. Public downloads and installable release versions depend on actual EchoFlow release artifacts; an unpublished build configuration is not an installation promise. Native builds, notifications, background activities, camera access, and microphone permissions need separate verification on the relevant platform and version.
