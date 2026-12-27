---
title: Mobile App
nav_title: Mobile
description: Connect to your computer with the unified Expo and React Native app, continue sessions, handle approvals, and understand H5 support limits.
order: 0
---

# Mobile App

EchoFlow has one iOS / Android app mainline, built with Expo and React Native. When you connect to EchoFlow Desktop, your tasks and projects stay on your computer. The Android ARM64 development build with the embedded runtime also lets you create projects, chat, and approve file edits directly on your phone.

The H5 browser entry shares the same UI and session protocol and is useful for temporary access. Remote browser access still requires a restricted entry configured on the computer and browser pairing. H5 is not a second app: it has no native scanner, push notifications, SecureStore, or OS-level background activities, but it can display and control tasks running on the computer.

## Choose an access method

| Need | Entry |
| --- | --- |
| Continue full sessions, approve permissions, and upload material | EchoFlow app |
| Temporary access or a device where installing the app is inconvenient | Desktop-hosted H5 (`/m/`) |
| Quick task submission, reminders, and lightweight approvals | A configured [IM adapter](../im/index.md) |

See [desktop remote access](../desktop/remote.md) for enabling connections on the computer, browser pairing, and the remote entry. See [IM integrations](../im/index.md) for platform credentials, pairing codes, and access boundaries. This page covers user operations and support limits; development, Expo configuration, platform differences, and build commands belong in `mobile/README.md` at the repository root.

## Work on this phone

The Android ARM64 standalone development APK from GitHub Actions uses a test signature. Check the release notes for features available in each public build.

1. A fresh install opens the **此手机** (This phone) workspace. Enter your task and an optional project name. Leave the name blank to use the default project. The app remembers your last device. When viewing a computer, tap **返回本机** to switch back.
2. Open **设置 → 模型配置** (Settings → Model configuration) at the top right. To add a provider, select OpenAI Chat, Responses, or Anthropic, then enter a service URL, model ID, and API key. Tap **保存并使用**. Online models require a network connection and receive the conversation and relevant file contents.
3. If you send before setting up a model, the app opens the same settings. Save, return to the workspace, review the draft and send it. Resume existing sessions under **最近** (Recent) or **项目** (Projects). Projects, model configuration, and sessions stay in private app storage. Export any files you need before uninstalling.
4. Tap the device name at the top left to select a paired computer or choose **添加电脑** (Add computer) to scan a code. Each device keeps its own projects, sessions, and running tasks. Keep the app in the foreground for local work. If Android stops it, reopen the session to check progress.

## Distribution and availability

| How to open EchoFlow AgentMates on your phone | Availability | How to get started |
|---|---|---|
| Android app | Check the EchoFlow release page for availability | Use artifacts actually listed in [EchoFlow Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases/latest); upstream APKs are not an EchoFlow distribution channel |
| iPhone / iPad app | No EchoFlow distribution channel verified | This page does not link the upstream TestFlight group; use the phone browser instead |
| Phone browser (H5) | Available now | Select **Use phone browser** on the desktop, then enable the connection and scan as described in [desktop remote access](../desktop/remote.md) |

Use the corresponding EchoFlow release notes to determine mobile and desktop compatibility. The upstream desktop v0.7.6 requirement is not an EchoFlow minimum-version commitment and does not establish whether v0.7.4 is compatible. The interface is currently Chinese only.

## Capabilities and boundaries

The following describes the implementation at tag v0.7.7, not completed builds or device acceptance on every platform.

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

## Inspect Git and failed checks on your phone

First switch to the computer running the project. The 此手机 (This phone) workspace shows the local project directory but does not support Git, PR, or CI queries. On development builds with check details and log actions, tap a project's branch or worktree on the home screen. From a chat, open the session menu and tap the directory and branch row at the top. The phone interface uses Chinese labels.

:::steps
1. In **Git**, verify the repository, branch, commit and PR. Opening details requests PR and CI results. Tap **刷新** (Refresh) to check again. If GitHub CLI is missing or signed out, check the computer running the task.
2. Find a check with an eligible HTTPS link. In the native app, tap **打开日志** (Open log). In H5, tap **查看日志** (View log) first. After the branch and commit are verified, choose **打开日志** (Open log) or **复制链接** (Copy link). If opening fails, retry or long-press to copy the link.
3. For an open PR with failed check details, tap **复制修复说明** (Copy fix instructions). The text includes the repository, PR, branch, commit, failed checks and available log links. If copying fails, long-press to select the text. To ask the assistant for help, paste it into the intended chat, review it and send it yourself.
:::

Copying writes only to the clipboard. It sends no message, runs no command and makes no repository changes. Recheck the commit after switching computers, sessions or branches. Older hosts may only show the branch. When offline or without an available session, you can read existing information. Checks without log links still show their names and status.

## Connection and security

Start EchoFlow Desktop or the local service on your computer, then follow [desktop remote access](../desktop/remote.md) to enable LAN H5 or the remote connection and generate a QR code or pairing link. After scanning or pasting connection information into the native app, confirm the host and complete verification; remote pairing requires approving the device on the computer.

`127.0.0.1` and `localhost` in a QR code refer to the phone itself and usually cannot reach your computer from a physical phone. Use the computer's LAN address, VPN address, or HTTPS domain. Do not expose the desktop's primary service port directly to the Internet.

If your phone is lost or credentials may have leaked, revoke the paired device and rotate the relevant credentials on the computer. In v0.7.7, disabling LAN H5 or regenerating its token revokes existing connections and rejects later resume of detached streams. Re-enabling LAN H5 reuses the original token; regenerate it when rotation is needed. For immediate isolation, turn off LAN H5 and the remote entry. A network interruption or sleeping computer does not mean a task completed; check the session state after reconnecting.

### Changing networks or host addresses

When switching networks or returning to the foreground, let the app reconnect and check the session status. For remote access, a native app that supports address notices verifies the new address pushed by a paired computer. Wait while its home screen card says **正在验证新地址** (Verifying new address).

- If the notice expired or the address could not update, check that the computer is online and the phone has network access. Scan the new QR code if the connection still fails.
- If pairing at the new address fails, expires or is revoked, scan again and approve on the computer. Browser clients also need to pair again on a new domain.

## Support status

Code present in the repository, passing offline tests, simulator or device verification, and a store release are different levels of evidence. Available downloads and installable versions depend on actual EchoFlow release artifacts; an unpublished build configuration is not an installation promise. Native builds, notifications, background activities, camera access, and microphone permissions need separate verification on the relevant platform and version.
