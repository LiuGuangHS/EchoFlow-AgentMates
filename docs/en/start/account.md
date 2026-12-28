---
title: Sign in to EchoFlow SiHub
nav_title: EchoFlow SiHub
description: Authorize EchoFlow SiHub Dedicated or choose a call token on the main site, then save and test your model configuration.
order: 3
---

# Sign in to EchoFlow SiHub

Open **Settings → Model Settings**. The dedicated line syncs models after you approve access. On the main site, you can select or create a call token.

## Before you start

- Use an account for your chosen line. Register for the main site at the [EchoFlow console](https://api.echoflowai.cc/console/personal). Check your balance or subscription before using paid models.
- The desktop app installed — see [Download and install](./install.md)

:::info Other access methods
Official accounts, third-party API keys, local models, and Magpie are parallel alternatives; see [Connect a model](./models.md). Models and services are offered only where the laws and regulations of your region permit them. Check your local compliance requirements and availability before use.
:::

## Sign in to the dedicated line

Click **Sign in** under **EchoFlow SiHub Dedicated** and sign in on the SiHub page that opens. The app requests permission to read your profile and email, obtain a long-lived API key, check app spending and your balance or subscription, and refresh access offline. Using models in your group may incur charges.

Approve access and return to the desktop app. After the models sync, open **Default model** to review or change the selection. If authorization succeeds but syncing fails, click **Retry**. To disable the issued key, revoke access under **Authorized apps** in the dedicated console.

If you cancel and start again, approve access on the new page. A late response from the previous page cannot replace the new sign-in. If only the model sync failed, use **Retry** without authorizing again.

## Sign in to the main site

:::steps
1. **Sign in**

   Click **Sign in to Main** in the EchoFlow SiHub area. Complete sign-in inside Settings. A third-party identity provider may open its own authorization window. The main site account panel shows your user ID, username, balance, and last refresh time. Select **Cancel** or press Esc to leave the sign-in page.

   No account yet? Click **Console** beside the sign-in button to register. Site sign-in uses your existing session without first generating a system access token.

2. **Choose or create a call token**

   The card lists call tokens with their names, masked key previews, and quota state. If none are usable, click **Create token**. If the result is uncertain, check the console's token list before creating another. To change quota or expiry, or to check usage, click **Console**.

   Tokens already used by a configuration are marked **Added** and cannot be selected again.

3. **Configure and save a model**

   Select a token to open the **Add Model** dialog. The base URL follows the token's line, and the API key field shows only a masked preview. Choose model mapping, API format, and advanced parameters, then click **Add**. The configuration appears in the model list only after you add it; closing the dialog leaves nothing behind.

4. **Verify, test, and start a session**

   Back in the model configuration list, confirm the base URL belongs to the intended line and the main model is the model ID you want. Click **Test**, confirm **① Connectivity** passes, then click **Set default**.

   Then go to [Run your first session](./first-session.md). A passing test proves reachability and authentication; the real check is a task that actually edits a file.
:::

## Check limited-time models on the main site

After signing in to the main site, open **Limited-time benefits · free models** to check available models, remaining daily quota, and rate limits. If your account qualifies during an active offer, look for the models in the session picker. Refresh an empty list or choose another configured model. The dedicated line has its own settings.

## Advanced configuration

### Switching lines: main site and dedicated line

Find both sign-in options in Model Settings.

| Line | URL | When to pick it |
|---|---|---|
| **Main site** | `https://api.echoflowai.cc` | The default. Use this most of the time |
| **Dedicated line** | `https://expapi.echoflowai.cc` | Try it when the main site is unstable or slow |

**The two lines sign in independently and their credentials never overwrite each other.** You can sign in with one account on the main site and a different one on the dedicated line, then create a configuration for each.

### Actions on a signed-in line

- **Refresh** — pull the balance and token list again. When the credential has expired, the panel asks you to sign in again.
- **Sign in to EchoFlow SiHub** — the desktop app tries to restore the session on restart. Sign in again if the credential expires or the session cannot be restored.
- **Update token** — expand the credential form and replace the system access token.
- **Disconnect** — clear the account and the site’s sign-in state for this line in the desktop app. To revoke a call token already issued by the gateway, revoke it separately in the console. **It affects only the selected line**; the other one is untouched.

### Manual binding

In the local desktop app, you can also expand **Manual binding (advanced)** and enter the **user ID** and **system access token**:

1. Copy the user ID from your console profile page.
2. Generate the system access token under Security settings → System access token → Generate token. The field is masked; click the eye icon to reveal it.

Remote browser connections can read account information. Use the desktop app to bind an account or update credentials.

### Tokens and API keys are different

This is the easiest thing to mix up, so it gets its own section:

- **System access token** — belongs to the account and proves "this account is you". After manual binding, the desktop app uses it to read the account and token list.
- **Call token (API key)** — belongs to one configuration; it is the credential actually sent with model calls.

**The desktop app shows only a masked API key preview by default.** You select a token ID; tests, creation, and updates are done server-side by "account + token ID" and are forced onto the endpoint that token belongs to. You can select the token from the list without revealing or copying its full key.
- Rotating a configuration's token needs no pasted secret — just a different token ID.
- A main-site account's tokens can only create main-site configurations; they never leak onto the dedicated line.

### Where credentials are stored

`echoflow-account.json` stores the line and user ID, along with the username, balance, token list, and refresh time when available. Manual binding saves the system access token in this file. The file may also contain full call-token keys in plain text.

`echoflowsihub-app-oauth.json` stores access and refresh tokens for dedicated line authorization. The desktop app keeps the issued channel key in memory and retrieves it again after a restart using your authorization. Treat account files and any `.bak-before-migration-*` copies as credentials. Exclude them from diagnostic reports.

### Upgrading from an older version

A single account from an older `echoflow-account.json` moves to the slot for its recorded line. An account without a line marker defaults to the main site.

If you have only the retired `qingyun-account.json`, the app leaves that file in place. To use the account, sign in or bind manually on the desired line.

## Troubleshooting

**The sign-in page closed before my account appeared.** If the request was already submitted when you cancelled, sign-in can still complete. If the result is uncertain, wait for the panel to reread the selected line and check the user ID. Sign in again only if the account you want is still missing.

**Balance is missing after signing in.** Click **Refresh**. Balance may not have synced right after sign-in; the panel shows "never synced" until it does.

**It says the sign-in has expired.** Click **Sign in to EchoFlow SiHub** to sign in again. If you use manual binding, generate a fresh system access token in the console and use **Update token**.

**The token list is empty.** This account has no call tokens yet. Click **Create token** above the list; it appears there as soon as it is created, with no refresh needed.

**I want another access method.** EchoFlow SiHub coexists with official accounts, third-party API keys, local models, and Magpie; switch between them in the model configuration list at any time. See [Connect a model](./models.md).

:::cards
- **[Connect a model](./models.md)**

  Official accounts, third-party API keys, local models, and Magpie.

- **[Run your first session](./first-session.md)**

  The first thing after setting up an account.

- **[Settings reference](../desktop/settings.md)**

  The other switches in Model Settings.

- **[Troubleshoot by symptom](./troubleshooting.md)**

  What to check when sign-in fails.
:::
