---
title: Sign in to EchoFlow SiHub
nav_title: EchoFlow SiHub
description: Sign in to EchoFlow SiHub Main and Dedicated independently, choose free or paid models, manage API keys, and adjust one chat or set a default.
order: 3
---

# Sign in to EchoFlow SiHub

Open **Settings → Model Settings** in the [desktop app](./install.md). **EchoFlow SiHub Main and Dedicated have independent sign-ins.** You can use a different account on each. [Sign in to Main](#sign-in-to-the-main-site) to use your free allowance or Main balance, or [sign in to Dedicated](#sign-in-to-the-dedicated-line) with your Dedicated account.

## Sign in to the main site

:::steps
1. On **EchoFlow SiHub Main**, click **Sign in for free models** and sign in on the embedded Main page. New users can [register in the Main console](https://api.echoflowai.cc/console/personal).
2. The app verifies your Main account, closes the embedded page, and checks your device eligibility and remaining allowance. If eligible, it prepares an API key and syncs the free models.
3. Once the app verifies the account and model, it automatically opens a chat draft without changing your default model. Review the text and project already in the draft before sending.
:::

If the app restores a previous Main sign-in, check the account before selecting **Use free models** or **Start chat** in the free models section. To use another Main account, choose **More actions → Switch account** and confirm the account in your system browser.

To sign in without activating free models, click **Sign in to Main** to use the embedded page or choose **More actions → Sign in with browser only** to use your system browser. You can click **Use free models** later.

To use your system browser, choose **More actions → Sign in with browser for free models**. The primary button opens your browser directly when embedded sign-in is unavailable. Check your account and approve the desktop request (`desktop-auth`) on Main. **If you land on the Main dashboard**, return to the app, click **Continue authorization**, and approve the original request in the same browser. Start a new sign-in if the request expires.

### Manual binding

Under **More actions** on Main, choose **Manual binding (advanced)**. Enter your Main user ID and system access token. Copy the ID from your profile in the console and generate the token under **Security settings → System access token**. Choose **Update token** to replace it.

The system access token verifies your account and lets the app read the list of call tokens. Free models also require a valid Main sign-in session and device verification. If prompted, sign in through the browser or embedded page.

## Check limited-time models on the main site

**Limited-time benefits · free models** shows the available models, remaining requests for today, and daily and per-minute limits. Click **Refresh benefits** to check the allowance or **Sync new models** when more models become available.

- **Free models** use your daily free allowance. The chat stops when it runs out. You can continue when the allowance renews.
- Under **Paid main models**, choose **Use paid models** to charge messages to your Main account balance. If **Add Model** opens, choose the API format that matches the provider's protocol and fill in the model mapping before saving. Running out of free requests never triggers a switch to paid models.

### When the app creates an API key

The first time you use free models or enable paid models on Main, the app looks for a usable key bound to that account and configuration or an existing app key for this device. If needed, it checks the account's key list before creating an API key for this device. **Signing in alone, browsing content, and refreshing status do not create a key.**

New app keys use automatic routing and have no expiry, per-key quota, or model restrictions. The Main account and service still determine model access, free allowances, and pricing. If a key you selected stops working, check it or select another in **Advanced settings**.

## Sign in to the dedicated line

:::steps
1. On **EchoFlow SiHub Dedicated**, click **Sign in and start**. Your system browser opens the Dedicated authorization page. The app uses OAuth with PKCE.
2. Check the Dedicated account and requested permissions. These cover your profile and email, usage, balance or subscription, offline renewal, and access to a long-lived API key.
3. Approve access and return to the app. It automatically retrieves a channel key, syncs the available models, and opens a draft after verification. Messages use your Dedicated account's quota or balance.
:::

## Choose a model for this chat or set a default

Once signed in, click **Adjust** and choose a **Model for this chat**. You can also change the reasoning effort if the model supports it.

- Click **Start chat** to use your selection for this draft.
- Click **Set as default model for new chats** to use the selected model in future chats. The reasoning effort you chose applies to this chat alone.

## Advanced configuration

Open **Advanced settings** for the relevant account. Search by name or last digits, or filter by model group.

- **Main API keys** appear as call tokens in older versions. An entry named `echoflow-code` may be an app key from an earlier release. Check usage, create an API key, or choose **Edit API key** to adjust the name, model group, and routing priority. Click **Use for free models** to select a specific key for free requests. Manage limits and expiry in the Main console.
- **Dedicated personal API keys** are managed separately from the OAuth channel key. Click **Add personal API key**, enter a key from the Dedicated console, and choose **Verify and configure**. You can rename a key or remove it locally. Removal also deletes its linked providers on this device. The remote key stays active.

Select a key to configure the channel model. For a Main key, use **Advanced setup** to choose the API format and model mapping. After saving, click **Test** in the provider list. See [Connect a model](./models.md#after-saving).

The main site's [experts, connectors, and examples](../desktop/skills.md) require a usable Main API key on this device. Dedicated OAuth covers Dedicated services only.

## Switch accounts or sign out

Open **More actions** (…) for the relevant account. After **Switch account**, check the account and available models. Reauthorizing or signing out invalidates the previous authorization. Check the last task's result before continuing.

- On **Main**, click **Unbind** to disconnect the account. Saved providers can continue using valid call tokens. Revoke keys in the Main console to disable them.
- On **Dedicated**, click **Sign out** to stop using the authorized channel. Personal keys keep working. If you signed out locally only, revoke access under **Authorized apps** in the Dedicated console. You can refresh an older Dedicated sign-in separately or verify the account and choose **Disconnect legacy account**.

### Where credentials are stored

- `echoflow-account.json` stores account and call token information for each site. It may contain a manually bound system access token and full API keys in plain text.
- `echoflowsihub-app-oauth.json` stores Dedicated access and refresh tokens. The app keeps the issued channel key in memory and retrieves it again after a restart using a valid authorization.

Upgrading moves a legacy single account to its recorded site, defaulting to Main if unspecified. The earlier `qingyun-account.json` stays in place. Sign in again or use manual binding if needed. Protect these files and any `.bak-before-migration-*` backups. Exclude them from diagnostic reports.

## Troubleshooting

- **Main lists the key but this device lacks the full value.** Find the entry under **Advanced settings**, choose **Link existing API key**, and enter the full key. The app verifies ownership before storing it locally. **Reset API key** immediately invalidates the previous key. Update other apps that use it.
- **Key creation or reset is unconfirmed.** Refresh the account and check the key list in the Main console first. If the key exists, link it and retry setup to avoid creating a duplicate.
- **The browser did not appear during Dedicated sign-in.** Click **Reopen browser** in the desktop app to continue the same authorization. If the app cannot open the system browser, set a default browser and sign in again.
- **The Dedicated authorization page reports a failed application request.** Check whether the browser has returned you to the app. If the app is still waiting, review the browser prompt. After a timeout, sign in again and confirm on the new page.
- **Authorization succeeded but model sync failed.** Click **Retry** to resume syncing. If sign-in or a default model change is unconfirmed, reload the account or settings first.
- **The previous model is unavailable.** Refresh the list, choose an available model, and save it. If the account has no available models, refresh later or switch accounts.

:::info Other access methods
You can use official accounts, third-party API keys, a custom API, local models, and Magpie alongside SiHub. Models and services are offered only where the laws and regulations of your region permit them. Check your local compliance requirements and availability before use.
:::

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
