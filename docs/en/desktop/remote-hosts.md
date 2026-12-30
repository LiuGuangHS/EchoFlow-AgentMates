---
title: Remote hosts
nav_title: Remote hosts
description: Connect a desktop to a shared computer or standalone Linux server and grant access to provider sign-in, skills, MCP and messaging per device.
order: 10
---

# Remote hosts

The desktop app can connect to another computer running EchoFlow AgentMates or to a [standalone Linux server](./standalone.md). Tasks, commands and file operations run on the selected host. For a phone or web browser, see [Phone connection](./remote.md).

This guide includes features in development. Available controls depend on the client and host versions. Pair first, then grant access as needed.

## What it can and cannot do

| Capability | Scope |
|---|---|
| Remote workspace | Switch to the host's session interface; tasks, files, and commands run on the host computer |
| Pairing and host list | Save multiple hosts, rename or remove them, and switch between a host and This computer |
| Sync to host | Preview and manually select model providers, skills, MCP servers, and general settings to copy |
| Sign in to model providers | Claude, ChatGPT, Grok, and DeepSeek; tokens are exchanged and stored on the remote host |
| Messaging services | Check status and use available reconnect or restart actions on a desktop-managed host or a standalone server started with `--im` |
| Remote browser view | Watch and take over tabs. The host can separately authorize the browser toggle |
| Access limits | Configure messaging accounts, project access and the target browser on the host. Desktop pairing requires HTTPS. Remote desktop mouse and keyboard input is blocked |

## Prerequisites and network requirements

Install the desktop app on the connecting computer. Keep the host running, online and awake. A desktop host can prevent sleep during tasks under **Settings → General**. See [Remote access](./remote.md) for details.

Desktop pairing accepts only `https://<host>/remote#pair=<one-time-code>`. Point the Cloudflare tunnel or your HTTPS reverse proxy to the restricted gateway (default `127.0.0.1:17463`). Keep the main service port (default `3456`) local. HTTP links for LAN browser access cannot pair a desktop.

## Step 1: Create a pairing link on the host

On a **desktop host**, switch to This computer and open **Settings → Remote hosts → Share this computer**. You can also use **Settings → Phone connection → Away from home**.

:::steps
1. Choose **Quick connection** for temporary use. For a stable address, [configure a fixed domain](./remote.md) with a Cloudflare tunnel.
2. For a fixed domain, you can enter the public HTTPS origin under **Share this computer**. Leave the field blank for automatic discovery. If verification fails, check the domain and the tunnel's Service URL against the local gateway.
3. Enable the connection. Once the endpoint is verified, click **Copy pairing link** next to the QR code.
:::

For a **standalone server**, run [`pair` on the server](./standalone.md).

The pairing code is valid for **5 minutes and can be used only once**. It shares the same pairing material as the QR code. Do not post the link in public chats or issues.

## Step 2: Pair and switch from the other computer

:::steps
1. Open **Settings → Remote hosts** on the client. Enter a **Host name**, paste the full pairing link and click **Request pairing**.
2. On a desktop host, check the device name under **Share this computer** or **Phone connection** and click **Approve**. On a standalone server, use `status` to find the pending request, then `approve ID` or `reject ID` with the request ID.
3. After pairing, click **Switch hosts**. Verify the name and address at the top before opening a session. You can use **Manage hosts** or **Return to this computer** at any time.
:::

Device credentials last **30 days** by default. Pair again after expiry or revocation. The client saves credentials in secure system storage. If you see **This session only**, you will need to pair again after quitting the app.

Switching hosts keeps running local tasks and services active. If you quit while connected to a remote host and local phone-tunnel auto-start is off, the app connects directly to the remote host on the next cold start. Renaming changes only the display name. If the address changes, pair with a new link and switch manually.

When the host address changes, paste the new link and check the address next to the input before requesting pairing. If the old connection drops while approval is pending, you do not need to submit the request again. Cancel explicitly to stop pairing. Credentials for the old address are not forwarded to the new one.

## Permissions for paired devices

Connect the desktop client once. On a desktop host, open **Settings → Remote hosts → Paired device permissions** and check the device name and ID. On a standalone server, use `standalone grants` locally to identify active devices and follow the [permission table](./standalone.md).

- **Sign in to a provider** (`login`) allows provider sign-in on the host.
- **Restart messaging services** (`im`) allows viewing and managing configured channels.
- **Sync extensions** (`extensions`) allows transfer of skills and restricted MCP configurations.

Grant each permission separately as needed after pairing. **Restarting the host service clears all grants.** Reconnect after changing grants to refresh available actions. Revoking a device closes its active connections. The host authorizes browser toggles separately under [Browser Use](./settings.md).

## Sync local settings to a remote host

On the client, open **Manage hosts → Sync selected items → Select**. Verify the destination and preview. Check ordinary entries and click **Sync selected items**. Matching names on the host are preserved by default. Selecting a third-party provider copies its API key to the host, so verify that you trust the destination.

| Type | What can sync | Skipped or shown as "Sync unavailable for this item" |
|---|---|---|
| Model providers | Third-party providers with an explicit API key and a public `https://` base URL | Official OAuth accounts, Ollama / LM Studio, Magpie, built-in providers, private or loopback URLs, and `http://` URLs |
| Skills | Batch sync a single `SKILL.md` (up to 512 KiB). The host reinstalls market skills from their source. Confirm directories with scripts or attachments separately | Missing extension access, linked files or oversized directories |
| MCP servers | Preflight restricted user-level STDIO commands or HTTP/SSE servers on public HTTPS endpoints | Tokens, authentication headers, `headersHelper`, private endpoints or unsupported arguments and environment variables |
| General settings | Interface language, output style, message send behavior, thinking toggle, workflow keyword trigger, and auto-question | Default permission mode, effort level, and default working directory are not synced |

The preview loads the catalog in pages. Select up to **100 items** per batch. For ordinary skills, only selected skill contents are sent to the host. Select a skill again if you edit it after previewing. For market skills, the host checks the source, publisher, and version. If the source is incomplete or the version has changed, review the installation in the market.

After an interruption, check the result for each item. Click **Select** to check the same host again and retry only items that failed or did not run. If a request was submitted but the result is unknown, check the destination first. A matching name does not prove the contents match. Do not resend the whole batch.

After rate limiting, you can reselect an item only if the host confirms it did not execute the request. A proxy error or a missing response still requires checking the destination. The client does not retry automatically.

### Sync a skill directory

Check the skill name, review the scripts and attachments, then click **Sync skill**. The directory needs a nonempty `SKILL.md` at its root. Limits are 256 files and subdirectories combined and 4 MiB of file contents. If names conflict, compare versions before choosing **Replace remote version**. After an interruption, **Retry** checks progress first. Select the skill again after a version change or a canceled replacement. While access and versions still match, **Roll back** restores the version you replaced.

To update a skill with the same name later, select it again and compare the versions. Permission to replace one version does not carry over to future updates.

### Preflight an MCP configuration

**Run preflight** sends the restricted configuration to the host and runs the command or connects to the service there. STDIO permits selected non-sensitive environment variables such as `LANG` and `LOG_LEVEL`. HTTP/SSE permits specific `Accept-Language` values. Set up any credentials directly on the destination host.

Check the command, dependencies, network and connection results. After the checks pass, add the configuration. For a conflict, review the changed fields before confirming **Replace configuration**. Run preflight again if confirmation expires or the configuration changes.

Within 15 minutes of syncing, **Undo sync** can restore the previous configuration or remove an addition. If the connection drops, reconnect to the same host from the same device and click **Select** again. Hosts that support recovery show any undo actions still available. If the host service restarts, extension access is revoked or the configuration version changes, review the current configuration on the host.

## Sign in to model providers on the remote host

:::steps
1. Grant the client `login` access. Connect and open **Manage hosts → Sign in to a provider**, or use **Settings → Model Settings → Sign in to a provider** in the remote workspace.
2. Choose Claude, ChatGPT, Grok or DeepSeek. Click **Sign in to a provider** and authorize in the client browser. Keep the panel open until the result appears. The client receives the callback and the host exchanges and stores the token.
3. To open a browser yourself, choose **Sign in manually** and copy the authorization link. If the browser cannot return automatically, paste the full callback URL or `code#state` from this attempt and press Enter.
:::

If the browser runs on a third computer, you can run `ssh -N -L PORT:127.0.0.1:PORT user@desktop` there before opening the link. Use the port shown in the panel in both places. Here `desktop` is the desktop client that started sign-in. Close the tunnel when done.

If the callback is rejected, check that it belongs to the current attempt. Start again after cancellation or expiry. The token exchange uses the host's network settings. If the outcome is unclear, check sign-in status on the host before retrying.

## Remote messaging and browser control

Click **Status** under **Manage hosts → Messaging services** to see available channels. On a standalone server, [enable messaging](./standalone.md) first. Manage accounts, credentials and project access on the host itself.

- On supported standalone servers, checking status reveals **Reconnect … only** for each configured platform. Choose the affected platform to keep the others running. If the result is unclear, refresh status and wait for the platform to come online. If remote controls offer only a group restart, check the desktop host's local [WeChat settings](../im/wechat.md) for a separate reconnect action.
- **Restart messaging services** restarts the whole group. On standalone servers offering **Restart selected only**, unselected platforms stop. The selection applies only to this run.
- **Browser view** lets you watch, take over and return tabs. The host can authorize a device to toggle an approved browser. Choose the target browser locally on the host. See [Workspace](./workspace.md) for live windows and connection recovery.

## Troubleshooting

| Message or symptom | Cause and fix |
|---|---|
| Link invalid or no approval request | Generate a fresh link and paste it in full, including `/remote#pair=…`. Check **Share this computer** on a desktop or `status` on a server |
| Cannot connect | Check that the host is online, the HTTPS certificate matches and the proxy forwards WebSockets. Pair again if a quick connection changes domain |
| Incompatible host protocol | Check both versions and use a client and host with compatible protocols |
| Could not save pairing details securely | Configure or unlock the system keyring, such as GNOME Keyring or KWallet, then pair again |
| Missing sign-in, sync or messaging controls | Check the device credential, host support and permissions, then reconnect. Check skill and MCP limits as well |

For remote entry security details, see [Phone and IM relay](./remote.md) and [Troubleshoot by symptom](../start/troubleshooting.md).
