---
title: WhatsApp Integration
nav_title: WhatsApp
description: Scan from Linked devices on your phone to attach the Desktop app as a logged-in WhatsApp Web device.
order: 5
---

# WhatsApp Integration

For users outside mainland China: no Meta developer account is required, and one QR scan lets your personal WhatsApp number drive the Desktop app. In exchange, this is a WhatsApp Web linked-device login rather than the official Cloud API — no official SLA, template messages, or broadcast capability. It handles personal private chats only, not groups, channels, or status. Permission approval is text replies.

## This is not "creating a bot"

What the integration really does is attach the Desktop app as one more logged-in Web device on your WhatsApp account. So there is no Meta for Developers app, no WhatsApp Business Account, and no Phone Number ID, access token, webhook URL, or message template review.

The person on the other side is talking to the WhatsApp account you bound, not to a separately created bot.

For customer service, template messages, an official SLA, or broadcasting, you would need the official Cloud API instead, which is a separate implementation. See the [Linked Devices help page](https://faq.whatsapp.com/1317564962315842/) and the [WhatsApp Cloud API overview](https://developers.facebook.com/docs/whatsapp/cloud-api/overview).

## Bind the account

1. Open **Settings → IM Adapters** and select the **WhatsApp** tab.
2. Select **Scan to Bind**.
3. On your phone, open **WhatsApp → Settings → Linked devices**.
4. Scan the QR code shown in Desktop.
5. Wait for the status to read **WhatsApp is bound**.

The host saves the login state automatically. A successful rescan clears pairings and retains **Allowed Users**. Review that list before switching accounts. The default login folder is in the active data directory.

```text
<active data directory>/whatsapp-auth/default
```

That directory is equivalent to a credential that can send and receive messages as you. Do not share it and do not commit it.

## Authorize a sender

Paired senders and those listed under **Allowed Users** can chat directly. Other contacts can use a pairing code.

1. Back at the top of the page, under **Pairing**, select **Generate Code**.
2. From the account you want to authorize, send the six-character code to the bound account in a private chat.
3. Once paired, the sender appears under **Paired Users** and the host records their JID.

You can also enter the exact JID used by the private chat under **Allowed Users** and select **Save**. Some JIDs end in `@lid`. If you are unsure, use a pairing code. A phone-based JID looks like this.

```text
15551234567@s.whatsapp.net
```

Codes are valid for 60 minutes, work once, and are invalidated when a new one is generated.

## Commands

- `/start` or `/help` — show help and available commands
- `/projects` — list recent projects and switch
- `/status` — current project, model, and run state
- `/new [project]` — start a new session or switch projects
- `/clear` — clear context, keep the project binding
- `/stop` — stop the current generation

## Approval and reply behavior

Use the options in the text prompt. Reply with a number only when one approval is pending. For multiple requests, use a command with the full request ID.

- `1` or `/allow <requestId>` — allow once
- `2` or `/always <requestId>` — allow matching requests for this session when offered
- `3` or `/deny <requestId>` — deny

The adapter does not rely on repeatedly editing one message for token-level streaming: a short status message is sent while the agent thinks, completed text is split into platform-sized messages, and Markdown image output is recognized and sent as an image message.

## Unbind

Select **Unbind WhatsApp account** and check the account in the dialog before confirming. Linking again invalidates an earlier confirmation, even for the same account. If the removal is unconfirmed, refresh Settings and check the current binding.

Unbinding the account clears both WhatsApp user lists and attempts to clean up the current binding's managed login directory. Login files in unmanaged directories are preserved. Scan again to reconnect.

To revoke one person's access, select **Unbind** under **Paired Users** and confirm. If their JID also appears in **Allowed Users**, remove it there and select **Save**.

## Development

Desktop manages messaging services. On a standalone server, enable messaging explicitly. When running the adapter separately, use only one instance per account.

```bash
cd adapters
bun install
bun run whatsapp
```

If you set `WHATSAPP_AUTH_DIR`, point it to the complete account folder inside the active data directory. Desktop QR login requires a managed account folder directly under `whatsapp-auth/`. The following overrides are optional.

```bash
export WHATSAPP_ACCOUNT_JID="15551234567@s.whatsapp.net"
export ADAPTER_SERVER_URL="ws://127.0.0.1:3456"
```

## Troubleshooting

**The adapter reports no bound account.** Complete QR binding in Desktop first; `bun run whatsapp` has no login UI of its own.

**Still unauthorized after binding.** Check the sender's JID in **Allowed Users** or send a valid pairing code privately from the sender's account.

**WhatsApp reports a logout.** Unbind in Settings and scan again. Removing the device under **Linked devices** on your phone also logs it out.

## Source

`index.ts`, `protocol.ts`, `session.ts`, and `media.ts` under `adapters/whatsapp/`, plus `pairing.ts`, `session-store.ts`, and `ws-bridge.ts` under `adapters/common/`.
