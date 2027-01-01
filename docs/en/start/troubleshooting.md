---
title: Won't install, won't open, won't connect
nav_title: Troubleshooting
description: Organized by symptom — install failures, blank window, model 401s, stuck sessions, port conflicts, phone access.
order: 4
---

# Won't install, won't open, won't connect

Find your symptom below. Each entry is "what you see → why → what to do".

First, one check: make sure you're on the latest stable build from [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases/latest). A lot of problems on older versions are already fixed.

## Won't install

### macOS says the app is damaged and can't be opened

**Why** — An incomplete download or a failed security check can cause this warning. macOS may block an unsigned, unnotarized app. The message alone cannot tell you whether the file is intact.

**What to do** — Follow [Download and install](./install.md) to check the official release, version, processor architecture and file digest. Download the DMG again if the download was incomplete. If macOS still blocks it, stop the installation and record the OS version, filename and full warning. Do not run third-party scripts to unblock it.

### Windows shows a SmartScreen warning

**Why** — SmartScreen may warn you about an unsigned installer.

**What to do** — Check the signing information, filename and digest on the official release page. Stop if you cannot verify the source, the digest differs or your system policy blocks installation.

### The Windows installer says the program is still running

**Why** — The old version's main process, sidecar, embedded terminal, or IM adapter hasn't fully exited, so the installer won't overwrite it.

**What to do**

1. Quit the main window, and quit the tray icon too.
2. Give background processes a few seconds to exit.
3. Still stuck? End any remaining EchoFlow AgentMates processes in Task Manager; installed versions may still show a legacy product name.
4. Run the installer again. **Don't** use "Run as administrator", and **don't** manually delete data from the old install directory.

### The Linux AppImage does nothing when I run it

**Why** — Usually a missing execute bit, or missing FUSE.

**What to do** — Run `chmod +x <name>.AppImage` first. If you still get a FUSE error, install `libfuse2` on Ubuntu 22.04 and earlier, or `libfuse2t64` on 24.04 and later.

## Won't open

### Nothing happens when I launch it

**Why** — Most often the wrong CPU architecture: `macOS-Intel` on Apple Silicon, or `Windows-x64` on ARM64 Windows.

**What to do** — Re-check your architecture against [Download and install](./install.md) and reinstall the right package. An old version still running in the background can also block startup, so quit everything first.

### The window opens but stays blank

**Why** — The interface assets didn't load, usually after an interrupted upgrade or because a graphics driver issue prevented the renderer process from starting.

**What to do**

1. Fully quit the app (not just close the window) and reopen it.
2. If the screen stays blank, quit the app completely. Confirm the [actual data location](../desktop/settings.md), including any custom or portable directory. Back up your data and follow the [installation guide](./install.md). Desktop v0.8.0 has been withdrawn. Upgrade in place once the release page lists the stable v0.9.1 installer. Avoid downgrading.
3. Still blank after that, it's failing during startup. File an issue at [GitHub Issues](https://github.com/LiuGuangHS/EchoFlow-AgentMates/issues) with your OS version, CPU architecture, and installer filename.

:::warning
Keep the current data directory, legacy directories and migration records. Other apps may share `~/.claude`, and backing up only that directory may miss sessions and settings.
:::

### The installer asks me to finish recovery or the app reports an unavailable data directory

Quit the app from the tray, close the CLI and stop background services using the same directory. Keep the installation directory. Back up the old and new data directories, lock files and migration records, then retry with the original launch options. If `Finish storage recovery`, `PROFILE_CONFLICT` or `Unknown storage process receipt` persists, keep those files and send the maintainers your OS version, processor architecture, app version and redacted error message. Leave locks, receipts and directories intact.

### Windows reports an unfinished import

Pause the upgrade if you see `Windows profile import is pending` or `Windows indexed sessions changed after snapshot`. The first message means an import is unfinished. The second means the app cannot verify that the copied sessions match the original files.

1. Quit the tray app, the CLI and background services using the same directories. Keep your existing installation and any pre-upgrade backups.
2. Copy the old and new data directories to a separate location, including lock files, migration records and database companion files. Check the app directories used under `%LOCALAPPDATA%` and `%APPDATA%`, `%USERPROFILE%\.claude`, and any custom or portable directories.
3. Send the maintainers the old and new versions, system architecture, the step that failed and the redacted error message. Keep the original names and directory structure for review. Leave `pending.json` and the index intact and keep the session files separate.

### My session list is empty after updating

**Why** — The local index may be rebuilding, or the app may have opened a different data directory. On Windows, another independent installation can delay the first import of sessions split across legacy directories. The app can still start.

**What to do** — Check the [actual data location](../desktop/settings.md), then open Settings → Diagnostics → Local index and let indexing finish. Rebuild the index if you see a degraded source or error code. This updates the current index; it does not import older directories. If history is still missing, keep both sets of directories and the migration records, and contact the maintainers. Do not merge or overwrite files manually.

## Model 401s and connection failures

### 401 / 403 / "API Key invalid"

**Why** — The auth method doesn't match the provider, or the key itself is wrong.

**What to do** — Open Settings → Providers, edit the entry, and check in order:

1. Is **Base URL** the API root rather than the marketing site?
2. Is **Auth Variable** correct? Third-party Anthropic-compatible services almost always want `Bearer Token (ANTHROPIC_AUTH_TOKEN)`; only direct Anthropic access uses `API Key (ANTHROPIC_API_KEY)`. If unsure, try both.
3. Did the **API Key** pick up stray whitespace, or has it expired or run out of credit?
4. Save, click "Test", and verify with a fresh session once it passes.

Don't hand-edit `settings.json` for any of this — changes made in the app sync automatically.

### 404, or "model not found"

**Why** — A duplicated path segment in the URL, or a model ID borrowed from another platform.

**What to do** — Check the base URL for repetition (if it already ends in `/anthropic`, don't append `/v1/messages`). Use the exact model ID string from the provider's console, not the product name.

For local models (LM Studio / Ollama), **do not append `/v1` to the base URL** — that's the single most common source of 404s.

### 400, or "unsupported parameter"

**Why** — A third-party gateway is rejecting beta-shaped API requests, or the model doesn't support `tool_reference`.

**What to do** — Edit the provider and check "Disable experimental beta headers". If that isn't enough, turn off "Enable Tool Search". Both switches exist for exactly these gateways.

### Signed in, but the model I want isn't in the selector

**Why** — Which models you see is determined by your account entitlements, region, and plan — not by the app.

**What to do** — Refresh the provider status and reopen the model selector. If it's still missing, trust the provider's own console over anything else.

### It talks endlessly but never edits a file

**Why** — The model's tool-calling isn't strong enough to sustain an agent workflow. Small local models do this a lot.

**What to do** — Try a model with solid function-calling support. Also confirm you aren't in Plan mode, which forbids touching files by design.

### OAuth sign-in hangs

**Why** — The authorization callback isn't reaching the running app.

**What to do** — Keep the app running through the whole flow; complete the authorization in your system browser with the same account; disable proxies and blocking extensions; and check that your system clock is correct, since a skewed clock breaks the handshake. If the browser never opens, click "Copy authorization link" and paste it manually.

## Sessions that hang

### It spins forever without producing anything

**Why** — Could be a network hiccup, or an upstream that never properly closed the response.

**What to do** — In this order; don't jump straight to restarting:

1. Wait ten or fifteen seconds in case it's transient.
2. Click stop, or press `Cmd/Ctrl + .`.
3. Open the activity panel and check the real state of background tasks and subagents — a quiet main conversation doesn't mean the background is idle.
4. Switch to another session and back to rule out a stale view.
5. If none of that helps, fully quit and reopen the app.
6. Copy the error summary from Settings → Diagnostics.

### I can't change permission mode mid-session

**Why** — This is deliberate. Changing permissions mid-turn would leave the UI showing something different from what's enforced.

**What to do** — Wait for the turn to end, or stop it first, then switch.

### I denied an edit and I'm not sure whether the file changed

**Why** — Denied writes never reach the disk, but what the UI displays and what's on disk are separate things.

**What to do** — Run `git status` and `git diff` before shipping. Disk and Git are the source of truth.

## Port conflicts

**What you see** — H5 won't load, or the local service doesn't come up after launch.

**Why** — The local server defaults to port `3456`. If something else already holds that port, the service moves elsewhere or fails to start.

**What to do** — Open Settings → Phone connection → Same Wi-Fi, expand "Advanced connection settings", and read "Current port" — it may have already moved, leaving your old QR code pointing at the wrong place. If you need a stable LAN address (for a bookmark or a reverse proxy), set "Fixed port" here, anywhere in 1024–65535. Port changes apply after restarting the app. This port is independent of the local gateway port used for Cloudflare remote connections.

## Phone won't connect

**What you see** — Scanning the QR code opens nothing, or you get an unauthorized error.

**Why** — Same-Wi-Fi connections use a LAN address and access token. Cloudflare remote connections use a public address and individual device pairing. First identify your connection method, then check its address, network, and authorization.

**What to do** — Open Settings → Phone connection and check the method you are using.

### Same Wi-Fi

1. Is "Enable local connection" actually switched on?
2. Does "Access host / IP" still match your computer's current network interface? It changes when you switch Wi-Fi.
3. Does the port in the QR code match "Current port"?
4. Are the phone and computer on the same local network?
5. Does your firewall allow that port?
6. Has the token been regenerated? **The moment you regenerate it, every old QR code is dead.**

If you changed the fixed port, restart the app and use the new QR code.

### Cloudflare remote connection

1. Does the desktop show "Connection ready"? For a network or proxy error, check the computer's network and Settings → Network (also editable under Settings → General → Network). Turn the connection off and on again after changing settings.
2. Can the phone's current network open the assigned public hostname? Verification on the computer does not prove the phone's network can reach it. Turn off the phone's Wi-Fi and test over cellular data. Keep the computer running, online, and awake.
3. For initial pairing, use the full `https://host/remote#pair=one-time-code` link. It works once within five minutes. A rebuilt quick tunnel gets a new address. In the native app, check [address verification on the computer card](../mobile/index.md) first. Scan the new code if recovery fails or you use a browser.
4. After the phone requests pairing, have you approved that device on the computer? Browser users should open the link in their usual browser. Authorization is not shared across browsers or private windows.

Quick connection needs no account or domain; the desktop manages the connector. Fixed-domain setup, full instructions, and security boundaries are in [Phone and IM handoff](../desktop/remote.md).

### Does locking my phone kill a running task?

No. A brief disconnect doesn't stop work in progress — it finishes in the background and you'll see the result when you reconnect. Only when a task is already idle *and* no client is connected does the disconnect grace timer stop the corresponding CLI (30 seconds by default).

That's not a promise it will never drop, though. System sleep, process exit, proxy failures, and service restarts all still end the connection.

## Remote hosts won't connect (desktop-to-desktop)

**Symptom** — A pairing link is rejected, pairing has expired, or a connected host refuses sync or messaging controls. Full guide: [Remote hosts](../desktop/remote-hosts.md).

**What to do** — Check in this order:

1. **Link format rejected.** Use a complete `https://<host>/remote#pair=…` link. Copy it from **Settings → Remote hosts → Share this computer** on a desktop host or run `pair` locally on a [standalone server](../desktop/standalone.md).
2. **Expired code or no approval.** Links work once within five minutes. Click **Approve** under **Share this computer** or **Phone connection**. On a standalone server, check pending requests with `status` and run `approve ID` with the request ID.
3. **Pairing expired message:** Device credentials last 30 days. Pair again if one expired or was revoked on the host.
4. **Incompatible host protocol:** App versions are too far apart. Update both computers to the same recent release.
5. **This session only.** Pair again after quitting the app. To save the credential, configure and unlock your system keyring.
6. **Skill or MCP sync unavailable.** Enable **Sync extensions** first. Select and confirm a skill directory with scripts or attachments separately. MCP requires a successful host preflight. Configure authentication headers and secrets directly on the host.
7. **Extension sync, provider sign-in or messaging controls stopped working.** Restarting the host service clears permissions. Connect first, then check device permissions in **Remote hosts** or run `standalone grants` on a standalone server. Reconnect the client after renewing access.
8. **Missing browser or messaging controls.** Authorize browser toggles separately on the host. Messaging requires `im` access. Start standalone servers with `--im` or `ENABLE_IM=1`. Click **Status** first. Older hosts may offer only a group restart.
9. **Quick Tunnel unreachable after rebuild:** Rebuilding a Quick Tunnel changes its domain. Copy the new link from the host's Mobile connection page and pair again; named tunnels keep their address.
10. **Edge TLS handshake failure:** See the TLS-sniffing proxy note under Cloudflare above — turn off proxy TLS decryption or switch sniffing to route-only mode.

### I scanned the IM QR code but my contacts still can't talk to it

Scanning only binds the platform account; it doesn't authorize everyone who can message you. Each person still has to send the one-time pairing code generated in the desktop app, or be added to the allowlist. With both empty, access is denied by default. Per-platform differences are in [IM integrations](../im/index.md).

## Computer Use does nothing

**What you see** — You ask it to click something or control another app, and it says it can't, or simply doesn't move.

**Why** — Since v0.7.7, Computer Use has used native components on macOS, Windows, and Linux. You do not need Python or a virtual environment. A missing component, missing OS permissions, or lack of access to the target app's desktop can prevent actions.

**What to do** — Open **Settings → Computer Use** and check the native runtime status. If a component is missing, update or reinstall the full app and select **Recheck Status**. Turn on **Enabled** and confirm the one-time consent for all supported apps. Make sure the target app is running, then check your platform.

- **macOS** requires version 14.4 or later. Unsigned and ad-hoc signed builds fail the runtime signature check. For missing permissions, reopen the permission card, grant Accessibility and Screen Recording under **System Settings → Privacy & Security**, then recheck. If the permissions still appear missing, fully quit and reopen EchoFlow AgentMates.
- **Windows** requires the signed-in user's interactive desktop. Unlock the desktop and restore minimized target windows. The UAC secure desktop is inaccessible. If background typing fails, try setting the control's value through UI Automation. Simulated typing requires the foreground keyboard.
- **Linux** requires the same graphical session as the target app. Launch EchoFlow AgentMates in that session, check the AT-SPI accessibility service, then recheck the runtime. AT-SPI can operate supported controls on both X11 and Wayland. If an ordinary app needs physical pointer input, switch to X11.

Full details in [Computer Use](../desktop/computer-use.md).

## Still stuck

Go to Settings → Diagnostics:

1. Click "Copy issue report" for a structured snapshot of the current state.
2. Search [GitHub Issues](https://github.com/LiuGuangHS/EchoFlow-AgentMates/issues) for the same problem before opening a new one.
3. If the report alone isn't enough to diagnose it, click "Export Bundle" and attach that too.

Including these makes a fix much faster: app version, OS and CPU architecture, installer filename, which kind of provider you're using (**never paste an API key**), the shortest reproduction steps, the full error text, and whether the problem is in the desktop app, on the phone, or in the CLI.

:::warning
Diagnostic reports make a real effort to omit chat content, file contents, full environment variables, and API keys — but they can still include local paths and provider hostnames. **Read one before you share it.**
:::
