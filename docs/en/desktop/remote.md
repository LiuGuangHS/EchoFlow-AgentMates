---
title: "Remote access: mobile app, H5, and IM"
nav_title: Remote access
description: Enable LAN H5 on the desktop, pair remote browsers, and configure access away from home.
order: 9
---

# Mobile App, H5, and IM

A task is running on your computer and you want to check on it, or add one more instruction, from your phone. Open **Phone connection** in the desktop's left sidebar, or go to **Settings → Phone connection**. Once you enable the connection, scan the QR code on Android or iPhone to open the session in your browser.

The public Android app pairs with a computer by QR code. On [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases), check whether **Assets** lists an APK for your chosen release. If the iPhone or iPad TestFlight invitation under **Phone connection** says **Not open yet**, use your browser for now. See [Mobile overview](../mobile/index.md) for installation options and feature differences.

**Use phone browser** selects **Same Wi-Fi**. You still need to read the notice and enable the connection yourself. Connect directly when your phone and computer share a trusted Wi-Fi network. Use **Cloudflare remote connection** below over cellular data or another Wi-Fi network. Neither method needs another VPN app on the phone.

Keep the computer on, awake, and running EchoFlow AgentMates. Tasks always execute on the computer. Cloudflare Tunnel provides connectivity while away; the mobile app and browser let you check tasks and respond to approvals.

To receive approval, completion, and error alerts from your computer after leaving the app, grant notification permission and wait for the app to register with the computer. Open 设置 → 通知 (Settings → Notifications) and check that 「电脑推送」 (push from your computer) is enabled. If your iPhone uses the Expo relay, the computer needs access to `exp.host`. On Android, 「正在值守」 (on duty) requires a background connection to the computer and works without Google services. On Xiaomi, Huawei, OPPO, vivo, and similar phones, you may also need to tap 「允许后台运行」 (allow background running), allow EchoFlow AgentMates to auto-start in system settings, and lock it in recent apps.

To chat from an IM app, go to **Settings → IM Adapters**; setup for all eight platforms lives in the [messaging guide](../im/index.md).

To connect from another computer, see [Remote hosts](./remote-hosts.md). Use **Share this computer** in the desktop app or [deploy a standalone server](./standalone.md) on Linux.

## Send a location from Android to your desktop

These steps apply to Android candidate builds with the shared workspace. Select a paired computer in the top bar and open a session on that computer. Both LAN and remote connections require a desktop version that supports handoff. Your phone sends only the location. When you open the send panel, the computer prepares that location. It stays valid for up to 5 minutes from that point.

:::steps
1. Choose a location on your phone.
   - **Session or message**. Tap **Send to desktop** beside the folder in the session tab bar. Keep **Current session** selected or pick a question or reply under **Recent messages**.
   - **File line**. Open **Files** in the tab bar. Preview a project text file, tap **Send to desktop** at the bottom, and enter a **Line number**.
   - **Uncommitted changes**. Tap **Changed files → Send to desktop** below the file tree and check **Review of uncommitted changes**.
2. Check the computer name and destination, then tap **Send**.
3. Bring the desktop app to the foreground. Check the session or path in the **From phone** banner below the tabs. Click **Open** to go there or × to dismiss the request.
:::

If the phone says **No confirmation received**, check the banner and current session on the selected computer before deciding whether to resend. If the location expired or the content changed, select the session or message again on the phone. For code, refresh the file or changes list before selecting the location again. If handoff is unavailable, check the connection and desktop version.

## Keep this computer awake

Remote access and remote hosts require this computer to stay awake. Open **Settings → General → Prevent Sleep → Prevent system sleep while running tasks** (off by default). While EchoFlow AgentMates is running tasks or waiting for approval, the computer stays awake and the **display can still turn off**. System sleep settings return when tasks finish or the app quits. Full system sleep interrupts tunnels and sessions.

## H5 Access

### Turning it on

1. Open **Phone connection** in the desktop's left sidebar, or go to **Settings → Phone connection**.
2. Select **Use phone browser**, or choose **Same Wi-Fi**.
3. Turn on **Enable local connection** and confirm after reading the warning.
4. Scan the QR code with your phone camera and open it in your usual Safari, Chrome, or system browser. You can also copy the launch URL to your own device.

If an older configuration has no saved token, click **Generate token** to show a new QR code.

The scanned link carries the server address and token. Scan with your phone camera and open it in your usual Safari, Chrome, or system browser. After successful verification, when the browser allows local storage, the connection is stored in that browser's localStorage and the token is removed from the address bar. Scanning again or opening a bookmark reconnects automatically, and the token is used only for the same server. Temporary network failures do not forget pairing; choose **Retry** to use the saved credential. When the browser restricts storage or a write fails, the verified current connection still works, but a refresh or reopening may require reconnecting. A revoked or regenerated token requires a fresh QR code.

![A sample H5 phone-browser conversation showing completed release notes in Chinese](../../images/app/en/h5-session.webp)

The screenshot uses sample conversations and local test data, not a live model run or a native phone app capture.

### The token is the credential

Anyone holding that link can reach what your desktop exposes. So:

- Never paste a link containing the token into a group chat, a public issue, a log screenshot, or any public page.
- Only enable it on networks you trust. Outside your LAN, use **Cloudflare remote connection** below for HTTPS and individual device pairing.
- If you suspect a leak, click **Regenerate token**. The old QR code and old token stop working immediately. Turning H5 off and on again does *not* rotate the token.

Turn it off when you're not using it. That immediately rejects remote access while keeping the token, so the same one still works next time.

:::warning
H5 is off by default, and it isn't a public service. Confirm you're on a network you trust before enabling it.
:::

### Access host and fixed port

**Access host / IP** takes your computer's current LAN IP, e.g. `192.168.1.20`, on the current service port. After switching Wi-Fi or unplugging Ethernet the old IP may no longer be yours; the page notices and offers the working one.

LAN H5 also accepts a full URL with the corresponding **Allowed origins** configuration. That remains the existing H5 token access mode. To connect the mobile app or browser from another network, use **Cloudflare remote connection** below and let the desktop connect its separate, restricted gateway instead of mapping the desktop's main service port.

Usually you can turn on the connection and scan without entering an IP or port. Open **Advanced connection settings** only when you need a manual override. A **fixed port** here keeps the LAN address stable or works with a LAN firewall or reverse proxy. The port must be between 1024 and 65535, and the change takes effect after a restart — the page tells you which port is currently live in the meantime. It is independent of the remote entry's local port below.

### Locking your phone won't kill the task

That's what **Disconnect grace** is for: when your phone locks, backgrounds the tab, or drops off the network briefly, **a running task is not stopped**. It finishes in the background and the result is waiting when you reconnect.

Only when a task is idle *and* nothing is connected does the CLI process stop, after the grace period. The default is 30 seconds and the valid range is 5 seconds to 24 hours. Raise it — say to 600 — if you're operating remotely for a while.

### What works on a phone

A phone or tablet browser opens the EchoFlow AgentMates mobile task panel. Home lists tasks under Recent and by project. You can start tasks, continue conversations, handle tool approvals, answer questions, and review plans. You can also check Agent Teams (plan review, member progress and run logs), context usage, changes and file previews, scheduled tasks, background activity, and this computer’s defaults for new tasks.

Compared with the app, a browser has no push notifications, lock-screen live activities or system permission settings, and cannot add or switch to another computer: the page only connects to the computer that served it. **Download file** in the file preview saves the file to the phone instead of the app's share sheet. Voice input needs HTTPS, so it is unavailable on a LAN `http://` address but works over the remote connection. A computer driven by a mouse or trackpad, including a laptop with a touch screen, still gets the desktop interface in a wide window.

Providers and API keys, MCP, skills and plugins, and configuration import remain on the computer. The desktop workspace, embedded terminal, native "open with", Computer Use authorization, and the desktop pet are not part of H5. Remote terminal execution is deferred: the current terminal is owned by Electron and requires a separate device-authorized transport with reconnect and revocation support.

## Cloudflare remote connection

Away from home or the office, use **Cloudflare** to connect to this computer. The desktop manages the connector automatically; neither the phone app nor the browser needs another VPN app. Requests pass through Cloudflare to the separate, restricted gateway in EchoFlow AgentMates. Your computer still handles pairing, access authorization, and task execution.

**Phone connection** opens on **Away from home → Quick connection**. Selecting a method only shows its settings. Access stays off until you enable it and confirm the notice.

### Quick connection: no account or domain

1. Open **Phone connection** in the desktop sidebar and keep **Away from home → Quick connection** selected.
2. Click **Enable connection**. Read and confirm the access notice the first time.
3. Wait for preparation, connection, and the public-entry check. When **Connection ready** appears, a pairing QR code is shown automatically. No terminal command or address entry is needed.
4. Scan with your phone camera or the EchoFlow AgentMates app. Browser users should open the link in their usual Safari, Chrome, or system browser.
5. Check and approve the phone on your computer. After pairing, view tasks and respond to approvals from the phone.

Quick connection assigns a temporary `https://random-name.trycloudflare.com` address. Rebuilding the tunnel changes the address. Browser clients need a fresh scan. A paired native app that receives an address notice will [verify the new address](../mobile/index.md) first. Scan again if recovery fails. A brief interruption on the same tunnel allows reconnection. For a stable address, use a fixed domain. See the [Quick Tunnel guide](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).

**Connection ready** means the computer verified the public entry. Your phone's network still needs its own check: turn off Wi-Fi and scan over cellular data.

### Fixed domain: use a tunnel you create

This method requires a Cloudflare account and a domain already added to Cloudflare. EchoFlow AgentMates runs the connector; you create the tunnel and its hostname route in Cloudflare.

1. In **Phone connection → Away from home**, choose **Fixed domain**.
2. Click **Open Cloudflare**. Under **Networking → Tunnels**, create a tunnel. Cloudflare then shows install commands; copy any one of them. **Do not run these commands in a terminal**: EchoFlow AgentMates includes the connector, and `cloudflared service install` would add a system service that starts with the computer.
3. Back in EchoFlow AgentMates, paste the copied command into **Tunnel Token**. The page takes the token out of the command and shows the tunnel ID it found, so you can compare it with the Tunnel ID in Cloudflare. Click **Enable connection**. The status changes to **Waiting for a Cloudflare route**, Cloudflare's Connection Status shows the tunnel as connected, and **Continue** becomes available.
4. In Cloudflare, click **Continue** and add a **Published application**. Choose a hostname such as `phone.example.com`, and enter the local address shown in EchoFlow AgentMates as the **Service URL** exactly as shown, normally `http://127.0.0.1:17463`. Keep `http://`; do not change it to `https://` or add a path.
5. Once it is saved, EchoFlow AgentMates picks up the hostname and checks the entry. When the check succeeds, scan with your phone and approve pairing on the computer.

Enable the connection on the desktop first. Once the Cloudflare wizard sees the connector online, configure the route. By default, EchoFlow AgentMates finds the hostname whose Service URL points to the local gateway. To specify an origin, use **Settings → Remote hosts → Share this computer**. If verification fails, check that the domain matches your tunnel route. See the [Cloudflare setup guide](https://developers.cloudflare.com/tunnel/get-started/).

EchoFlow AgentMates saves only the token from the command and never runs the command. The token is saved only on this computer and is never returned to the settings field. Leave the field blank to keep a saved token, or paste a new command to replace it. If you have left Cloudflare's creation page, click **Add a replica** on the tunnel's page to copy a command again. With the hostname unchanged and the phone authorization still valid, the phone can reuse its saved connection after the desktop restarts and the tunnel resumes.

### Network proxy and connection failures

Cloudflare connections follow the saved mode in **Settings → Network** (or **Settings → General → Network** — both edit the same settings): Direct, System proxy, or Manual proxy. Connection setup and the public-entry check use the same selection. After changing the proxy, turn the remote connection off and on again.

- **Direct** bypasses system and inherited proxy settings.
- **System proxy** follows the current OS proxy or PAC rules.
- **Manual proxy** uses the HTTP/HTTPS proxy address you enter, including its authentication details when required.

The computer's proxy handles its connection to Cloudflare; it does not enable a VPN on your phone. The phone network must still be able to reach the assigned public hostname. Test Cloudflare with the actual mobile carriers and networks you use in China.

| Symptom | What to check |
|---|---|
| Connection keeps waiting or reports a network error | The computer's network, saved proxy mode, and proxy availability; restart the connection after changing settings |
| Proxy connection failed | Proxy address, port, credentials, and whether it allows Cloudflare connections; provider-specific proxy settings are separate from the global network proxy |
| "Edge node TLS handshake failed" (`edge-tls`) | A proxy or security tool is doing TLS sniffing/decryption (for example Clash sniffer or v2rayN/xray sniffing) and rewriting the tunnel SNI `h2.cftunnel.com` or `*.argotunnel.com`. Switch sniffing to route-only mode (such as `routeOnly`) or disable TLS decryption, and make sure `region*.argotunnel.com:7844` is forwarded properly. The tunnel uses HTTP/2 to edge TCP port `7844`, not port 443 |
| Cloudflare rejected the Tunnel Token | The token belongs to another tunnel, was rotated, or the tunnel was deleted. Click **Add a replica** on the tunnel's page and paste the new command |
| Stuck on Waiting for a Cloudflare route | Add a Published application in the tunnel's Routes whose Service URL matches the local address in EchoFlow AgentMates. Also check that you pasted the command for the same tunnel |
| Fixed domain fails | Whether DNS for the HTTPS hostname has taken effect, and whether the computer's network and proxy work |
| Computer says ready but phone cannot open the entry | Test the hostname on cellular data, and confirm the computer is running, online, and awake |
| Old quick address stops working after restart | Check address verification on the native app's computer card. Scan the new code in a browser or if recovery fails. Use a fixed domain for a stable address |
| No system notification while backgrounded | In 设置 (Settings), check 「提醒我」 (Reminders) and 「勿扰时段」 (Quiet hours). Expand 「通知」 (Notifications), look for 「通知已就绪」 (ready), follow any prompts, then tap 「测试通知」 (Test notification). If the test covers only phone notifications, delivery from the computer is still unverified. |

The official connector's data connection uses outbound port `7844`. Restricted networks or proxies may block it. Choosing HTTP/2 does not change that data connection to port `443`. See [Cloudflare connection troubleshooting](https://developers.cloudflare.com/tunnel/troubleshooting/).

### Direct connections and coming back to the app

The phone app connects through Cloudflare first, then tries to set up a **direct connection** (P2P) to the computer in the background. On the same Wi-Fi, or when the network allows it (for example when both ends have working IPv6), requests and sessions switch to the direct path, which is usually much faster than going around through Cloudflare. If no direct path works, the app simply stays on Cloudflare. There is nothing to configure. The chat menu shows whether the app is on a LAN direct connection, a direct connection, or Cloudflare.

- Direct connections are on by default. Turn off **Allow direct phone connections (P2P)** under **Phone connection → Away from home** to disable them. Only paired phones can use them, with exactly the same authorization and features as through Cloudflare.
- Paired phones can see this computer's LAN and public IP addresses.
- The connection details are exchanged through the Cloudflare gateway; EchoFlow AgentMates runs no relay server of its own. The data channel is encrypted by WebRTC (DTLS).
- To find a working public path, the computer and the phone ask the public STUN servers of Cloudflare (`stun.cloudflare.com`), Xiaomi (`stun.miwifi.com`), and Google (`stun.l.google.com`) for their own public addresses. These servers can see both ends' public IP addresses, but none of the session content. Turn direct connections off if you do not want that.
- The status line under the switch shows how direct connections stand on the computer's side: **Direct connections are off** means the switch is off or remote connection is not turned on; **Preparing direct connections** means the direct-connection component is starting, which it does whenever the remote connection turns on or reconnects; **Direct connections are ready** means phones can switch to a direct connection at any time; **Direct connections could not start** means the computer's direct-connection component failed to start or stopped unexpectedly. It retries on its own and pauses after several failures in a row until the remote connection is turned on again or reconnects. Meanwhile phones keep working through Cloudflare.
- Browsers always go through Cloudflare. Direct connections need a phone app version that includes the direct-connection module; older versions keep working through Cloudflare.

When you come back to the app after it was in the background, the phone was locked, or the network changed, it first checks whether the existing connection still works and keeps using it if so. If it dropped, the app picks the conversation up where it left off and receives only what it missed, without reloading the whole history, and a drop of a few seconds shows no warning. The computer keeps a disconnected phone's recent output for about 3 minutes, during which the session is not treated as closed; after that the app resyncs, again reading only what is new.

### Pairing, turning off, and restoring

A QR pairing secret is valid for five minutes and one use. Phone credentials are valid for 30 days by default. Do not share the code. Revoke an individual phone or turn off the connection to disconnect remote access immediately. Tasks that already started continue running.

The phone app stores credentials in system secure storage; browsers use a secure cookie. Authorization is not shared across browsers, private windows, or domains. If a QR scanner opens its own embedded browser, switch to your usual browser before pairing. Expired or revoked authorization requires pairing again; the current implementation does not automatically extend the 30-day lifetime.

**Restore connection when the desktop starts** is off by default. It restores an approved Cloudflare connection. A new quick tunnel gets a new address. A fixed-domain tunnel keeps its address. Keep the computer powered on, online and awake.

After upgrading an old remote configuration, access will not start automatically. Choose a Cloudflare method, enable it, and pair using a new code. LAN settings, computer conversations, and user data are retained.

Phone pairing and access restrictions still apply. Traffic passes through Cloudflare; HTTPS protects transport but does not provide end-to-end encryption. The remote entry supports the provider and General settings described above, together with conversation files and review APIs. Desktop-only capabilities remain on the computer.

## IM Adapters

**Settings → IM Adapters** supports eight platforms: WeChat, DingTalk, WhatsApp, Telegram, Feishu, WeCom, QQ, and Slack. Platform credential setup, pairing codes, allowed project directories, permission approval, and troubleshooting are maintained in the [messaging guide](../im/index.md).
