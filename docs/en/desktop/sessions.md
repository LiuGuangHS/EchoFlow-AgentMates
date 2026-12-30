---
title: Sessions, permissions, and review
nav_title: Sessions
description: The EchoFlow AgentMates session screen: a session from first question to reviewed diff, the five permission modes, what to press when the agent asks, and how to undo a turn.
order: 1
---

# Sessions, permissions, and review

A session is one complete collaboration: you describe what you want, EchoFlow AgentMates reads files, runs commands, and edits code, and every step stays in the conversation where you can go back and check it. This page explains what each part of the session screen does.

## Starting a session

Click **New session** in the sidebar, or press `⌘N` (`Ctrl+N` on Windows and Linux). The empty session asks you for exactly one thing: a project directory. After that you can start typing — the model and permission mode come from your defaults in Settings.

Each session opens as a tab, and you can run many side by side. A dot on the tab means that session is still running; closing a running tab asks whether you want to **Keep running** or **Stop and close**, and **Stop and close** also stops the background tasks that session still has running.

When a session is stopped on a permission request, a question or a plan review and needs you, the dot on its tab becomes an amber warning triangle, and so does its row in the sidebar. It stays until you have dealt with it, whether or not system notifications are on. When so many tabs are open that some scroll out of view, the scroll arrow on that side gets an amber dot, and the number button on the right of the tab bar shows how many other sessions are waiting; press it to jump to the next one. In the [phone workspace](../mobile/index.md), a dot on the sidebar button means another session is waiting, and its row in the sidebar carries the triangle.

Closing a tab never deletes the session; it stays in the sidebar. Right-click any tab and choose **Reopen Closed Tab** to bring back the session tabs closed since the app started, most recent first. If tabs keep piling up, set **Session tabs to keep** (5, 8, 12 or 20) under **Settings → General → Tabs**: whenever you open another session, and right when you lower the limit, the tabs over it close on their own, starting with the one you looked at least recently, while tabs that are running, waiting for you, or hold an unsent message are kept. The same section can turn off **Restore tabs on launch** so the app always starts with an empty tab bar. Both keep the old behavior by default.

If you see **Could not save tab settings**, the change did not take effect. If you just downgraded, reopen the newer version that saved the settings. Older versions will not overwrite a format they do not recognize.

The small line under the session title is metadata: project path, branch, model. A session is bound to one directory — to work on a different project, start a new session.

## Handle requests in Task view

:::steps
1. Expand the desktop sidebar and click the bell at the top for **Task view**. Click a session under **Waiting for you** to open its first request. Look for **Pinned sessions** at the top of the list.
2. For multiple requests in one session, click the task actions button on the right of the row. Pick a numbered item such as **Answer question**, **Review permission**, **Review execution plan**, or **Review team plan**. Read the card before responding.
3. To come back later, choose **Remind in 15 minutes** or **Remind in an hour** from the same menu. To cancel early, find the row under **Snoozed** or **Pinned sessions**, click its alarm clock, and choose **Cancel reminder**. A new request can alert you sooner.
4. Click a session under **Ready to review** to see its [workspace comments](./workspace.md#return-to-the-diff-to-verify-a-change). If the session also has pending requests, choose **Review comments** from its task actions menu. To check work finished in the past 48 hours, click a session under **Recently completed**.
:::

## Combine expertise

In a standard session using the bundled engine on your local desktop, click **Expertise** (the layers icon) in the composer. Select any combination of Research, Coding, Data analysis, and Professional writing. One assistant applies the relevant methods together. In the compact composer, a count appears beside the icon only when at least one area is selected.

:::steps
1. Choose **Presets → Reproduce a paper** to select Research, Coding, and Data analysis together.
2. Suggestions below the new session composer follow your selection. Type “Table 2, second row” and click **Reproduce a figure or table**. The draft now asks for the data split, code revision, metrics, and a comparison of published and measured values. Attach your paper and project files, review the draft, and click **Run**.
3. To draft the methods section, keep Research, add Professional writing, and uncheck the other two. Click **Reset to general** to clear all selections.
:::

**Reuse a combination.** Choose **Presets → Save as preset** and give it a name. Under **My presets**, click a name to apply it or the pencil to edit the selection or delete it. Edits apply the next time you choose the preset.

**Set defaults.** Open **New session defaults** to save the current selection for the project or globally. A manual choice takes precedence, followed by the project default, the global default, and finally General. A manual choice stays with the same draft when you switch projects. To start a project in General, click **Reset to general**, then **Set as project default**. **Remove project default** restores inheritance from the global setting.

Reopening a session restores its last selection. Changes apply to your next new message. Queued messages and edited resends use the original message’s selection. Older messages use General.

Expertise guides the assistant’s choice of evidence and verification steps. You manage plugins, skills, and tool permissions separately. For additional roles, choose an [expert or team](./skills.md). The selector is available in local standard main sessions. Lean mode, external engines, side chats, team member sessions, and remote clients are currently outside its scope.

### Check a reply

When the reply finishes, the desktop app checks it locally using the expertise selected for that message. Expand **Checked** or **Review needed** below the reply to see the details. Proportions, length, and commands can appear together alongside a separate citation check.

- **Data analysis** recalculates counts paired with a percentage. For example, the panel shows `12/40 = 30%` for a reply reporting `12/40 (35%)`. It compares at the precision reported. Check the underlying data and choice of denominator against the source.
- **Professional writing** compares the prose with a single explicit upper bound in your request, such as “at most 100 words” or “up to 200 characters.” Character counts exclude whitespace. The app skips the length check for replies containing code blocks, tables, or block quotes.
- **Coding** matches commands in inline code against exact Bash and PowerShell calls in the current turn. It shows whether the most recent call reported an error and whether files were edited after it started. It can also flag a missing command record after an edit. Inspect the output to assess test coverage.

If a check flags an issue, click **Draft a revision request** to append the findings to the composer. Review the draft before clicking **Run**.

### Check research citations

With **Research** selected, **Check citations** below a finished reply compares common DOIs and web links locally. It looks in your message, numbered file text, text returned by the web fetch tool, and search result links from that turn. References found only in your message stay on the review list. A partial-results notice indicates that some text was unavailable or exceeded the scan limit.

If the reply omits all DOIs and web links but the tools returned identifiable DOIs, expand **DOIs in this turn’s sources** to inspect candidate papers and their sources. Click **Draft a source request** to ask for supporting references.

:::steps
1. Expand **Check citations**. Click a file and line number to open the source. For an unmatched DOI, the panel suggests a comparison when exactly one DOI in the material differs by a single character in the suffix. It also flags links whose displayed DOI differs from the target.
2. Click **Look up in Crossref** beside the cited DOI or a suggested match to compare registered titles and years when available. Each lookup sends only the selected DOI to Crossref. Check the original paper to establish whether it supports the claim.
3. If any citations need review, choose **Copy citations for review** to get the list, or **Draft follow-up** to append the discrepancies and any retrieved metadata to your current draft. Review it and click **Run** to send it with the currently selected expertise.
:::

## Reading the conversation

![An example conversation in the welcome project, with project history](../../images/app/en/session-main.webp)

Several kinds of cards appear as the agent works:

- **Tool cards** — reading files, searching, running commands. Consecutive operations of the same kind collapse into one line, like "Read 6 files" or "edited 3 files"; expand it to see the details. Skim them normally, open them when something goes wrong.
- **Thinking blocks** — the reasoning before it acts, labelled **Thinking** while it runs and **Thought** once done. Collapsed by default.
- **Parallel agents** — when the agents in a group have different statuses, the collapsed header shows counts such as “1 failed · 1 running”. Expand the group to see each task and result.
- **File edits** — shown as an inline diff right in the conversation, so you don't have to look anywhere else.
- **File links** — Right-click a Markdown link to a workspace file in a reply, or focus it and press `Shift+F10`. Even for formats without a preview, such as `.parquet`, you can **Copy path** once the workspace confirms the file. On the local desktop, **Reveal in File Manager** takes you to the file.
- **Input request** — when it's genuinely unsure it asks, with buttons for the likely answers plus a free-text box.
- **Images** — a local image a reply references with Markdown image syntax is shown right in the conversation, and it doesn't have to be inside the project: an absolute path, one starting with `~/`, a Windows `C:\...` path or a `file:///...` URL all work (for images under your home directory or the temporary directories). Pictures the agent looked at with a tool such as Read also appear as thumbnails under that tool call, without expanding it. Click any of them to zoom and drag; in the desktop app the viewer has **Open in system app** at the bottom right, which opens the original file. When you use the app from a browser (H5), pictures referenced by path don't load yet; the thumbnails of pictures the agent read with a tool are not affected.

In a long conversation, `⌘F` opens find-in-page and jumps between matches in the current session. `⌘K` is global search across every session you've ever had.

## The permission prompt: which button?

In the default permission mode, the agent stops and asks before editing a file or running a risky command. The dialog previews the change, then offers three buttons:

- **Allow** — just this once. The same operation will ask again next time.
- **Allow for session** — stop asking for this kind of operation in this session. It resets when the session closes.
- **Deny** — don't run it. The agent gets the refusal and tries another approach.

When in doubt, pick **Allow** — being asked a few extra times costs nothing. If you can't tell what it's about to do, click **Show full input** to see the raw arguments.

If image processing fails, the question card keeps your answer and attachments so you can check them and submit again. If the approval outcome is unknown, wait for the session to sync. On touch screens, the approval bar prioritizes other requests you can act on.

### The five permission modes

![The five permission modes in the composer](../../images/app/en/permission-modes.webp)

The permission button in the composer toolbar sets the overall strictness:

| Mode | What it does |
|---|---|
| Ask permissions | Confirm file edits and higher-risk commands when CLI asks |
| Auto accept edits | The agent writes to disk without asking |
| Auto mode | The agent reviews tool calls and runs actions it considers safe |
| Plan mode | Architecture and reasoning only, no files |
| Bypass permissions | Full tool access for shell and file system |

**Auto mode** and **Bypass permissions** each require a one-time confirmation. In Plan mode the agent produces a plan without touching files; when it's done you get a "Ready to code?" prompt where you can approve the plan or send it back for changes.

The permission mode is locked while a turn is running and unlocks when the turn finishes.

:::warning
**Bypass permissions** hands over your shell and your entire file system. Use it only in an isolated environment you can restore.
:::

## Undoing a turn

After each turn that changes files, a card appears in the conversation reading "**{n} files changed**", listing every file that turn touched. It offers two actions:

- **Undo current turn** — roll back the latest reply and restore the files it changed.
- **Roll back to before this turn** — for older turns: rewind both the conversation and the files to that checkpoint.

Both ask for confirmation first, where you choose between rolling back **code and conversation together** or **the conversation only** (leaving the files on disk untouched).

For a text-only turn, or a failed turn that made no file changes, no empty file card is shown. A lightweight **Roll back conversation** action appears below the response instead. It rewinds the session to before that turn, refills the original prompt, and leaves files on disk untouched.

Checkpoints capture the files the agent changed through its editing tools. **Files written by shell commands are not checkpointed** — `npm install`, `rm`, or a command redirecting into a file cannot be undone. On such a turn the card and the confirmation name the tools that went unrecorded; undo still works, but it only restores the files it lists. Use git for anything you need a guaranteed way back from.

If the file checkpoint is incomplete and the original message can still be verified, choose **Roll back conversation only**. A large history, a changed target, or a session still shutting down can block a rewind. Wait for the session to stop, reopen the preview and check the affected turns and files. Save any edits made since the preview before deciding whether to restore files.

### Editing a message and running it again

To reword a prompt and run it again (a truncated reply, a request that missed a constraint), hover one of your own messages and click the pencil, **Edit and resend**. The message turns into an editor in place. Its attachments and references stay as chips you can remove. Enter sends (following your send-key setting) and Esc cancels. Cancelling leaves the session untouched.

The messages you can edit are the same turns you can roll back: completed turns, including failed or interrupted ones. Editing is not offered while the agent is running, while background tasks run, in subagent or team-member sessions, or in a side chat.

Sending rewinds the session to before that message and then sends the edited text, using exactly the rollback described above:

- For the latest turn with no restorable file changes, the conversation is rolled back and the edit sent without asking.
- For an older message, the confirmation says how many later turns will be deleted.
- When files changed from that turn on and can be restored, choose **Roll back code and conversation and send** or **Roll back conversation only and send** (files on disk stay as they are). With an incomplete file checkpoint, only the second is offered.

If the preview expires, the editor keeps your draft. If the rollback succeeded but sending failed, refresh the history and check the draft in the composer before sending manually. If a file restore fails, check the workspace and any backup locations shown in the error.

Editing a message from before a context compaction rewinds past the compaction, so the rerun works from the full original context.

## The Activity panel

The first button on the right of the tab bar opens the Activity panel, which lists everything running in parallel for this session:

- **Tasks** — the to-do list the agent maintains for itself, with "Task progress 3/7" at the top.
- **SubAgents** — the agents it delegated to. Open one to read its full transcript.
- **Background tasks** — commands and workflows running in the background; each can be stopped individually. When one finishes, the agent is notified and carries on, and its reply appears in the conversation as usual.
- **Team** — when an Agent Team is in play, one row per member, and you can message a member directly.

Tool activity from background subagents bubbles up here too, so you don't have to wait for one to finish to see what it's doing.

Team members retry on their own when the model service drops a stream, rate-limits, or returns a 5xx; the member row shows "Auto-retry 2/5" and neither you nor the lead has to step in. When the retries run out, or the error needs you (an expired API key, an empty balance, a used-up subscription limit), the row shows "Error" and the lead is told. Once the problem is fixed, tell the lead to continue: it gets the list of members that stopped on an error and wakes each one, which picks up from its saved conversation without redoing finished work. The Stop button halts the whole team, and the lead stops acting on its members' reports, without losing progress: your next message to the lead tells it which members stopped on which tasks, and it decides from your words whether they carry on. You can also message a member directly; it picks up from its saved conversation, and the same goes for a member marked "Stopped". Switching the model or permission mode doesn't interrupt the team, and after an app restart the team is still there — message a member to continue. Deleting the session or running `/clear` ends the team.

## Trajectory: what actually happened, step by step

Switch **Chat / Trajectory** next to the session title to **Trajectory** and the same session turns into a ledger, one line per event, with your composer and draft still in place. Lines run in order, with "Turn N" marked on the left:

- **System** — the system prompt sent to the model. The first one is "Initial system prompt"; after that, "System prompt updated" or "Tools updated" appears whenever the prompt or the tool catalog changes.
- **User** — your messages, including ones queued while a turn was running.
- **Context** — what the harness injected: the skill list, a SKILL.md loaded when a skill was invoked, CLAUDE.md and the date, todo reminders, memories, hook output, plan-mode reminders, compaction summaries, and so on.
- **Assistant** — one line per model response, with that call's input / output tokens and approximate duration on the right. A response that only called tools shows "(tool calls only)".
- **Tool** — one line per tool call, as "name arguments → result". Failed calls are red.

The minimap at the top lays the loaded trajectory out in three lanes — input, model, tools — and clicking anywhere jumps to that line. With **Size by duration** on, slow calls take up more width. The toolbar also folds every turn, hides tool calls, and searches.

Click any line to open its details on the right: overview, preview, input / result, and the raw record. A system line shows the full system prompt, the tool catalog, and a diff against the previous version. An Agent tool line offers **View subagent trajectory**, which opens the subagent's own ledger. **Locate in chat** jumps back to the message in the conversation; in the other direction, hovering a tool card in the chat shows a button that jumps straight into the trajectory.

With Agent Trace enabled in **Settings → General**, assistant lines also get a **Raw request** tab showing the request that call actually sent and the response it got back — useful when a provider returns an error.

## What the composer can do

![The slash-command panel that opens when you type `/`](../../images/app/en/composer-slash.webp)

- **`/` slash commands** — type `/` for the command panel. `/status` for session state and usage, `/context` for context breakdown, `/compact` to compress, `/review` to review changes, `/commit`, `/memory` to open project memory, `/doctor` to open the diagnostics check.
- **`@` file and session references** — type `@` to search files and past sessions. Files are attached as paths; sessions appear as clickable references.
- **Attachments** — click `+`, drag files in, or paste a screenshot. Images, PDFs, and directories all work.
- **Context usage ring** — Click the ring to check the context window and session usage. The details show the amount and currency when the runtime reports a charge. Calculations using known rates are labeled as estimates. Missing prices appear as unknown. Your model provider's bill determines the actual charge.
- **Model and effort** — switch models at any time. Effort has five levels — low, medium, high, xhigh, max — and models that don't support a level ignore it.
- **Location** — shows the current project and branch. In a Git project you can switch branches here, or turn on **Isolated worktree** to keep an experiment off your main branch. See [Workspace](./workspace.md).

Enter sends and Shift+Enter inserts a newline by default; **Settings → General** can swap that to `Ctrl/Cmd+Enter`. `⌘.` stops the current generation.

## Referencing sessions and delegating work

Type `@`, select a past session, and explain what to reuse: for example, “Use the conclusions from @Login design to add a sign-out flow.” A reference does not copy the full history or generate a summary. The agent reads a page of the referenced conversation when needed and can request more pages. Click a reference in a message to open its source. Referencing a session does not message it or restart its work.

To work in parallel, ask: “Create two independent sessions: one to review the API and one to review the tests. Share findings and report back here.” The agent can use these tools:

| Tool | Purpose |
|---|---|
| `ListSessions` | Find existing sessions |
| `ReadSession` | Read conversation content in pages |
| `CreateSession` | Create an independent session and assign work |
| `SendSessionMessage` | Send a message to another session |
| `WaitSessions` | Wait for task status changes |

New sessions appear in the session list and can be opened for direct follow-up. The collaboration panel shows members and messages, with links to each conversation. Queued, accepted, and consumed messages represent delivery stages, not successful task completion.

Each collaboration group runs up to three worker sessions at a time; additional workers wait in the queue. The root coordinating session itself does not count toward those three worker slots. Manual messages to queued workers follow the same limit: when all slots are occupied, the request returns `SESSION_WORKER_CAPACITY` and the assignment stays queued.

Practical boundaries enforced in code:

- **Which sessions can it read?** Members of the same collaboration group, sessions that have exchanged collaboration messages with this one, and sessions you explicitly reference here with `@`. `ListSessions` searches titles, IDs, and project paths, not conversation text. It counts and pages only sessions within that scope.
- **Who can it message?** Only group members or sessions with an existing collaboration message history. An `@` reference alone is read-only. For example, this chat can read the referenced login design, but asking that session to do more work through `SendSessionMessage` is rejected (403).
- **Capacity stalls (`capacity_blocked`):** When the caller of `WaitSessions` is itself a worker inside a collaboration group (not the root session), all 3 worker slots (including its own current turn) are occupied, and the awaited target is still queued, `WaitSessions` returns immediately with `waitReason: "capacity_blocked"`. **Repeated waiting does not release capacity.** The fix is to end the current turn so its slot frees up; queued sessions then start automatically and report completion or blockage on their own.
- **Timeout bounds:** `WaitSessions` waits 30 seconds by default. Values under 10,000 ms (10 s) are clamped to 10 s and reported as clamped; values above 300,000 ms (300 s) are rejected by schema validation. If collaboration state already advanced past `afterRevision`, it returns immediately.
- **Bounded history reads:** `ReadSession` returns at most 10 messages per call and passes an older-page `cursor` only when the user explicitly asks for older messages — it is not designed to paginate through an entire transcript.

New workers in Git projects use separate worktrees. Outside Git, they use the specified directory, so simultaneous edits to the same file still need coordination. Include necessary background in each task prompt: new workers do not automatically inherit the coordinator’s full history.

**Stop group** cancels unconsumed messages and queued assignments, stops the whole group, and prevents completion reports from waking it automatically. To continue a member, open its session and send a new user message; this does not resume the entire group. The ordinary Stop button stops only the current session. Each session still applies its own permissions, and a peer message cannot grant approval on your behalf.

Collaboration is limited to local sessions managed by this desktop app. It does not connect to EchoFlow AgentMates or Codex sessions on other machines.

## Forking a conversation

Choose **Fork a new conversation** on an eligible message. The new session inherits the conversation through that message. Later replies and compaction summaries stay with the original. If the history changes during the fork, refresh it and select the message again. Forks share files with the original session. Use a [separate worktree](./workspace.md) to isolate edits.
