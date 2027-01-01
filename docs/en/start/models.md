---
title: Connect a model
nav_title: Connect a model
description: Connect official accounts, EchoFlow SiHub, OpenRouter and other APIs or local models, select a model and configure auto-compaction.
order: 2
---

# Connect a model

Connect a model before starting a session. You can keep multiple connections and choose a model for each chat.

Open **Settings → Model Settings** and choose an access method based on the account, key, or local service you already have:

| Access method | What you need | Where to start |
|---|---|---|
| **EchoFlow SiHub Main** | A Main account | **Sign in for free models**, or sign in first and choose paid models |
| **EchoFlow SiHub Dedicated** | A Dedicated account | **Sign in and start** |
| **Official account** | A Claude, ChatGPT, Grok, or DeepSeek account | The corresponding card under **Official sign-in** |
| **API key** | A key issued by a provider console | **Add Model** at the top right |
| **Local model** | LM Studio or Ollama running on this computer | The matching preset in **Add Model** |
| **Magpie** | Magpie running on this computer | The detection banner under **API Key** |

For connections created with **Add Model**, see **After saving** to test the connection and optionally set a default.

## EchoFlow SiHub

Main and Dedicated have independent sign-ins. You can keep both connected and choose which account or allowance to use for each chat.

- **Free models on Main** — Click **Sign in for free models** and sign in on the embedded Main page. You can also choose your system browser under **More actions**. The app checks your device eligibility and free allowance. The chat stops when the allowance runs out.
- **Paid main models** — After signing in to Main, select **Use paid models** to send messages against your Main account balance. The first time you use Main models, the app creates an API key if needed. It has no expiry, per-key quota, or model restrictions.
- **Dedicated** — Click **Sign in and start** and approve OAuth access with PKCE in your system browser. The app automatically retrieves a channel key. Messages use your Dedicated account's quota or balance.

Once the app confirms your account and model, it automatically opens a chat draft without changing your default. Click **Adjust** to choose a model and, where supported, the reasoning effort for this draft. Click **Start chat** to use that selection. Only **Set as default model for new chats** changes the default model.

In **Advanced settings**, manage Main API keys, model groups, and routing priority, or add a Dedicated personal API key. You can still edit and test saved key configurations. Check the provider after switching accounts, even when model names match. For sign-in only, manual binding, model mapping, and sync retries, see [Sign in to EchoFlow SiHub](./account.md).

> Models and services are offered only where the laws and regulations of your region permit them. Check your local compliance requirements and availability before use.

## Sign in with an official account

Open the **Official sign-in** tab and find the card for your account.

| Card | What you need |
|---|---|
| **Claude Official** | A Claude.ai account (Pro / Max subscription, or an API account with credit) |
| **ChatGPT Official** | A ChatGPT account, via OpenAI OAuth |
| **Grok Official** | An xAI account, via official Grok OAuth |
| **DeepSeek Account** | A DeepSeek platform account, billed to the account balance; no API key |

Select a card to make it the default; only the default card expands its sign-in area. Click its sign-in button. A risk notice explains the platform's restrictions on third-party OAuth use and the possibility of account restrictions. After reading it, click **I understand, continue**. Your system browser opens the provider's authorization page; complete it with the same account and the browser hands you back to the app, where the card now reads as signed in.

Three things to watch for:

- Leave EchoFlow AgentMates running for the whole flow — the callback has to land in the running app.
- On the ChatGPT, Grok, and DeepSeek cards, click "Copy authorization link" if the browser doesn't open by itself.
- Proxies and blocking browser extensions can intercept either the authorization page or the local callback. Turn them off before retrying.

Which models you get afterwards depends on your account tier and entitlements, not on the app. A model name appearing in documentation doesn't mean your account can call it.

After sign-in, **OAuth model mapping** appears under the default card. Choose the actual OAuth model behind each alias from the signed-in account's available list. Use **Refresh model list** to pull it again, then **Save model mapping**.

## Connect a third-party provider with an API key

With an API key in hand, this is the fastest route. Click **Add Model**, pick something under **Preset**, and the base URL and default models are filled in for you — all you supply is the key.

The presets available in your version appear under **Add Model**.

- **EchoFlow SiHub** — connect directly with a Main API key. To use the free allowance, choose **Sign in for free models** on Main instead.
- **DeepSeek** · **Zhipu GLM** · **Kimi** · **MiniMax** — model vendors; the base URLs point at each one's Anthropic-compatible endpoint.
- **OpenCode Go** — an aggregator for models from several vendors.
- **OpenRouter** — select this preset manually and use your own OpenRouter API key.
- **LM Studio** · **Ollama** — local models; see the next section.
- **Custom API** — anything not listed above.

When a preset has a signup page for API keys, a "Get API Key" button appears under the key field.

Prefilled model IDs are a starting point. To choose another, enter the base URL and key, then click **Fetch models** beside Model Mapping and pick from the live upstream list. If the provider publishes no model list endpoint, enter the exact ID from its console.

OpenCode Go chooses the protocol from the model ID prefix, so its preset fixes **API Format**. If a request fails with HTTP 400 due to tool or reasoning parameters, try **Disable experimental beta headers** before switching models.

### Use OpenRouter

:::steps
1. Open **Settings → Model Settings → Add Model** and choose **OpenRouter**. Keep the preset base URL `https://openrouter.ai/api` and Anthropic Messages format.
2. Click **Get API Key** and enter a separate key issued by OpenRouter. Use **Fetch models** to select an available model or enter its full ID, keeping the vendor prefix such as `anthropic/`.
3. Test the connection and add the configuration. Click **Set default** separately if you want new sessions to use it. You can keep using existing custom configurations.
:::

## Local models

To spend nothing and stay offline, run a model server on your machine and point the app at it.

**LM Studio**: load a model, start the local server, then choose the `LM Studio` preset in **Add Model** with base URL `http://localhost:1234`.

**Ollama**: run `ollama serve`, choose the `Ollama` preset, and use base URL `http://localhost:11434`.

Check two things when connecting:

1. **Do not append `/v1` to the base URL.** Both of these expose an Anthropic-compatible protocol and the app uses that path. Adding `/v1` gives you a straight 404.
2. **Configure the context window to match what the model actually supports.** 200K is not a universal minimum. The window needs to hold the system prompt, tool definitions, loaded Skills, and current task. A smaller window may not fit that content, and longer tasks trigger compaction more often. Set the server's actual window in LM Studio or Ollama's model settings; do not declare a value beyond what it supports.

Whether a local model can complete an agent workflow depends on its tool-calling ability, API compatibility, configuration, and task. If it outputs text without calling tools, inspect the requests, responses, and tool configuration rather than inferring the cause from model size alone.

## Magpie

[Magpie](https://usemagpie.ai) is a local gateway: the API keys, subscriptions, local models and routing groups you set up in it are served to every agent from one address. If you already use Magpie, there is nothing to enter twice here.

1. Open Magpie. "Magpie is running on this computer" appears at the top of the API Key list in Model Settings; click "Connect".
2. Pick a main model and click "Connect and make default". No key, no address.

Once connected, the composer's model picker lists every Magpie model, and each conversation can switch at any time. Each model's context length and reply limit come straight from Magpie, so the compaction point and the context percentage follow the model. A model Magpie gives no context length for (common for local models) is counted as 200K; set its length in Magpie. Compaction happens when the context is nearly full by default; to save usage, choose "At 272K" under the Magpie configuration's "Edit".

While Magpie is closed, the configuration shows "Not running" and sending a message tells you to open Magpie; it never switches to another configuration on its own.

How the Magpie address is resolved:

- Set the `MAGPIE_ADDR` environment variable to point at a custom gateway URL (for example another machine's Magpie on your LAN, such as `http://192.168.1.50:<port>`). It takes priority over default-port detection.
- Without `MAGPIE_ADDR`, auto-discovered records **without an API key** follow local Magpie's port. Change Magpie's port and the next check follows it; if a previously discovered local port stops responding, discovery can fall back to the currently detected local address.
- **A Magpie configuration with an API key (or an explicit non-default base URL) stays pinned to its saved address** and does not drift with port discovery — so a remote or authenticated gateway is not hijacked by a temporary local Magpie process.

## Configuration field reference

![Add Model dialog: DeepSeek preset, base URL, empty API key, and model mapping](../../images/app/en/settings-provider-add.webp)

**Configuration name** (required) — how this configuration appears in the list. A preset fills it in; rename it to something you'll recognize, like "DeepSeek — work account".

**Base URL** (required) — the provider's API root, not its marketing site. Presets get this right. When entering it yourself, watch for duplicated path segments: if the URL already ends in `/anthropic`, don't also append `/v1/messages`.

**API Key** (required except for local models) — Copy it from the provider's console and check for extra spaces. The key authenticates requests to the configured endpoint. Manually [syncing a third-party provider to a remote host](../desktop/remote-hosts.md) also transfers the selected configuration's key. Call tokens linked through an EchoFlow SiHub account show only a masked preview.

**Model Mapping** — five slots, each taking a **model ID**, not a product name:

- **Main Model** (required) — the model used for conversation. It must support tool calling.
- **Fable Model** — leave blank to let the runtime choose; it does not follow the main model.
- **Haiku Model** — leave blank to follow the main model. This slot handles lightweight work like title generation and file summaries; mapping it to a cheap small model saves real money.
- **Sonnet Model / Opus Model** — leave blank to follow the main model. Fill these in only when you actually want tiering.

Each slot has a `1M` checkbox. Tick it only if that model genuinely supports a one-million-token context window. A wrong tick prevents auto-compaction and lets requests hit the provider's hard context limit.

**Notes** — a line for yourself, e.g. "expires end of month". Doesn't affect any request.

**API Format** — Seven options, chosen to match the protocol served by your provider's endpoint:

| Option | What it does |
|---|---|
| Anthropic Messages (native) | Direct Anthropic-compatible API, no protocol translation |
| OpenAI Chat Completions (proxy) | Standard OpenAI `/chat/completions`, translated by a local loopback proxy |
| OpenAI Responses API (proxy) | OpenAI Responses endpoint, translated by the local proxy |
| Google Gemini API (via proxy) | Native Google Gemini API, translated by the local proxy |
| Google Vertex AI (via proxy) | Google Cloud Vertex AI endpoint, translated by the local proxy |
| Azure OpenAI (via proxy) | Azure OpenAI deployment endpoint, translated by the local proxy |
| AWS Bedrock Converse (via proxy) | AWS Bedrock Converse endpoint, translated by the local proxy |

All six non-native formats are translated by a loopback proxy the app starts on your computer — you do not run a separate proxy service. If you override a preset's default protocol, **the Base URL above still holds the preset's URL**; the dialog warns you to confirm that URL actually serves the new protocol and to edit it if needed. When a preset chooses the protocol by model ID, such as OpenCode Go, the field is fixed and read-only.

**Auth Variable** — decides how your key is transmitted. Five options:

| Option | When to use it |
|---|---|
| API Key (`ANTHROPIC_API_KEY`) | Direct Anthropic API access, sends an `x-api-key` header |
| Bearer Token (`ANTHROPIC_AUTH_TOKEN`) | Nearly all third-party Anthropic-compatible services, sends `Authorization: Bearer` |
| Bearer + Empty API_KEY | Ollama, LM Studio and similar, which must not fall back to an Anthropic key |
| Write token to both variables | Services like Hugging Face Router that check both |
| Write dummy to both variables | Local vLLM-style services that only need placeholder auth |

Presets pick the right one. If you're guessing, start with Bearer Token and switch to API Key if you get a 401. This field appears only for the native Anthropic format (proxied formats build upstream auth inside the local translation proxy).

**Enable Tool Search** (off by default) — loads MCP tools and part of the tool definitions on demand, saving schema tokens on the first turn. It depends on both the model and final upstream supporting `tool_reference`; incompatible providers may return HTTP 400. **Enable it only after confirming both ends support it.**

**Disable experimental beta headers** — sets `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` for this provider. Some third-party gateways error out on beta-shaped API requests; checking this stops the headers being sent. **Try this first when you see a 400 or an "unsupported parameter" error.**

**Context and auto-compact** — expand **Advanced** to enter each model's real context window. Presets fill these automatically; edit them only when the provider changes limits or you use a custom model ID.

**Network proxy** — affects only this configuration's upstream requests. **Follow global** uses Settings → Network (also under Settings → General → Network), **Direct** ignores system and global proxies, and **Manual** uses the address entered here.

You can click **Test Connection** before **Add**.

## After saving

On desktop versions that save settings together, edits to custom JSON are saved with the existing provider's form. The environment variables and budgets generated from the model configuration in the preview take effect when that provider is active. If you see a conflict, keep a copy of your edits, refresh the list, and reopen the provider to compare your changes with the latest values before saving.

If the save succeeded but the refresh failed, reload the page to see the saved configuration. If you added Magpie and the default model could not be confirmed, close the dialog, refresh, and check the existing entry before adding it again.

Back in the model configuration list, on the entry you just created:

:::steps
1. Click "Test". Anthropic-native providers run one step, "① Connectivity"; OpenAI formats add "② Proxy pipeline". Both must pass.
2. Click **Set default** if you want new sessions to use it.
3. Multiple configurations can be dragged to reorder. Order only affects how the list is displayed.
:::

Start a session and open the model picker at the bottom right of the composer. Search by name and check the source, capabilities and reasons a model is unavailable. Use ↑ / ↓ to move between available options, Home / End to jump to the first or last, Enter to select and Esc to close. Finish composing text in your input method first. The adjacent control sets reasoning effort.

## Auto-compaction and truncated responses

On desktop versions with these options, open **Settings → General → Agent preferences**.

- **Auto-compaction threshold (%)** accepts whole numbers from 1 to 100. For example, `80` targets 80% of the current model's usable context after reserving space for the summary. A safety margin may trigger compaction earlier. A valid `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` takes precedence. Clear the field and save to restore the default threshold.
- **Retry truncated responses** offers Auto, On and Off. When a reply reaches its output limit, supported models can retry once with a higher limit. This may increase usage. The setting applies to individual replies independently of context compaction.

## Usage and quotas

Open session usage details to see the last turn's time to first output and generation speed. Activity estimates costs locally using known prices, including separate estimates for standard and fast modes on Fable 5.2. An unknown price leaves a gap in the estimate and should never be counted as free. For supported accounts, **Provider quota** shows data returned by the provider. Check the provider's bill for actual charges.

:::tip
A passing test isn't a guarantee. It proves the endpoint is reachable and the credentials work — not that the model can sustain tool calls and long context. The real check is asking for a task that edits a file, and seeing whether it actually does.
:::

Getting a 401, a connection failure, or an empty model list? See the model section of [Won't install, won't open, won't connect](./troubleshooting.md).

With a model connected, go [run your first session](./first-session.md).
