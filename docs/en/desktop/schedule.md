---
title: Scheduled tasks
nav_title: Scheduled tasks
description: Schedule a conversation to continue later, edit recurring plans, and read actual execution results.
order: 5
---

# Scheduled tasks

Save instructions to run at a specified time. A task can continue an existing chat or open a new chat on each run. Task cards in chat and the **Scheduled** sidebar page manage the same plans.

## Create from chat or the task page

In a standard desktop conversation, describe the work and time:

```text
Tomorrow at 9 am Beijing time, continue reviewing yesterday's commits in this chat. Report only evidence-backed findings.
Review this project every weekday at 9 am, opening a new chat each time.
```

You can also use the built-in `/schedule`, for example `/schedule show this chat's scheduled tasks`. No additional skill installation is required. A successful creation produces a task card with the name, schedule, and status. Choose **Open task** to edit it. A task is created only after a successful result.

Alternatively, open **Scheduled → + New task** in the sidebar. Tasks created there default to opening a new chat each time; tasks created in conversation default to continuing that conversation.

:::warning
Keep the computer running the task awake. For local tasks, keep the desktop app open. For remote tasks, keep the service running on the selected host.

If the computer sleeps, the app closes, or the target chat is busy, enabled schedules with a valid time zone catch up once when the service is running and the chat is free, even if several intervals were missed.

Legacy cron uses the local clock of the device running the task. It skips matching minutes while the device sleeps or the service is offline. If the scheduler finds the linked chat busy at a matching minute, it remembers the first due time and combines later triggers into one run when the chat is free. The wait survives a restart. Editing, pausing, or deleting the legacy plan clears the wait, as does an accepted manual run.
:::

## Time and execution location

- **Name, description, and instructions** — use a recognizable name; description is optional. Specify the work and expected output. A task that opens a new chat especially needs self-contained instructions.
- **Frequency** — once, every N minutes, every N hours, daily, weekdays, specific days, monthly, or a custom five-field cron expression (minute, hour, day, month, weekday). On desktop, open the menu and use the arrow keys to browse. Enter confirms a choice. Esc closes just the menu and keeps your edits.
- **Time zone** — type a city such as `New York` and press Enter to select `America/New_York`. You can also type an ID such as `Asia/Shanghai` directly. Esc closes the suggestions and keeps your input. Choose **Save changes** to apply it.
- **One-time date** — choose **Once** and enter a valid future date and time in that zone. If an older task shows **Invalid time zone** or **Invalid date**, open the task, correct the field and save. The scheduler skips the damaged plan and continues running other tasks.
- **Continue a chat** — select a target under **Run in**. The task uses that chat's model, permissions, and workspace.
- **Start a new chat on each run** — each run gets an independent conversation. Configure its model, workspace, and optional isolated worktree. Tasks created from a chat inherit default runtime settings from their source chat. For tasks created independently on the task page, check the model, directory, and permissions shown in the editor.
- **Independent task (existing settings)** — upgrades preserve older tasks' standalone execution. They are not automatically attached to a chat. Their previous full-permissions setting remains unchanged; you can explicitly change the execution mode to continue a chat or open new chats.

The working directory is the starting location, not a file-access sandbox. An isolated worktree separates the Git working copy; it is not a permission boundary.

## Continue from the last reviewed commit

To pick up weekend commits in a [daily code review](../cases/daily-review.md#pick-up-on-monday-where-fridays-review-ended), enable **Incremental Git review**.

:::steps
1. Check the project and local branch on the computer running the task. In the task editor, choose **Continue a chat** or **Start a new chat on each run**. Check the workspace and select **Incremental Git review**. This option is available for chat tasks running on a computer.
2. Set **Local branch** to an existing branch on that computer, such as `main`. Leave **Start after commit SHA** blank to review just the branch tip on the first run. To continue after a commit you’ve already reviewed, enter its full 40- or 64-character SHA. The review starts with the next commit.
3. Describe what to check in **Task instructions**. The scheduler adds the range. Save the task, choose **Run now**, and confirm. In **Logs**, check the branch, range, and commit count. Choose **View conversation** when a chat is linked.
:::

Each run takes up to 100 commits in first-parent order, oldest first. Merge commits are compared with their first parent. The next run picks up the remaining commits.

**Reviewed through** in the editor advances only after the host receives a review report and checks that the full SHA on the last line of the reply matches the last commit in the batch. For both manual and scheduled runs, **Skipped · No new commits** produces a log entry without sending a chat message or notification.

**Changing chats or projects.** After a confirmed run, switching chats, subdirectories, or linked worktrees in the same repository preserves progress for the same branch and starting commit. Changing the branch, starting commit, or repository (including a separate clone) starts a new range.

**Needs attention.** Automatic delivery pauses if the starting or last reviewed commit falls outside the first-parent history or the host cannot confirm the result. Check the logs and any linked chat. Find the last commit on the current branch you can verify was fully reviewed. Edit the task, check the branch, enter that commit’s full SHA as the starting point, confirm the progress reset, and choose **Save changes**. A blank starting point resets the first run to the latest commit only.

## Edit a legacy cron schedule

An older cron task can run just once at the next match. When a schedule uses device time, editing its run time or linking a chat preserves the device clock and the original one-time or repeating behavior. Leave the schedule in place if you only need to change the name or description.

Choose **Set time zone** to switch from device time to a specific zone. If **Review schedule** opens when you save, compare the zones, rules and frequency. **A one-time cron task can become a repeating task.** To run just once, choose **Once** and set a date. Choose **Confirm** to apply the new schedule, or cancel and choose **Use device time** to restore your previous settings.

For custom cron, check weekday numbers and steps. Device time uses `0` for Sunday. In a named zone, `7` also means Sunday. A day or month step of `*/2` matches 2, 4, 6 and so on under the original rule, and 1, 3, 5 and so on under the new rule. If you specify both a day of the month and a weekday, both must match.

## Cards and markers in chat

- Creating, viewing, or updating a task produces a chat card. Cards and the task list share the same editor. Save any changes to instructions, timing, or notifications before pausing or resuming the task. Delete tasks from the task list menu.
- Chats with attached plans show a clock in the sidebar. Hover to see the task count, next run, or paused state. Older hosts may omit the next run. In that case, check the schedule on the device running it. Run history remains available after a one-time task finishes or a task is deleted.
- When a plan with a specified time zone is due, the task list and chat clock show **Waiting for the scheduler**. Once the host confirms the chat is busy, they show **Session busy · Run deferred** and the original scheduled time. If several runs are deferred, the clock shows the earliest one.
- When a task fires, the chat shows a dedicated **Sent by scheduled task** introduction with its name and time. Select it to open the task. This provenance remains visible after reopening the conversation.
- Deleting a task preserves its previous chat card and execution records. It prevents future runs and does not undo completed actions.

## Read execution results

Open **Logs** on the task page to see running, completed, failed, or timed-out runs and their duration. Read the output summary, or choose **View conversation** when a chat is linked.

If you move a task to a different chat, runs already accepted keep their original task name, instructions, and chat in the log. Later runs use the new settings.

Choose **Run now** and confirm to perform the same actions as a scheduled run. **Once a one-time task starts early, it will not run again at the scheduled time, even if the early run fails.** After the host confirms startup, check the logs for the final result.

If another window changes the task during confirmation, check the latest state and select the action again. If the chat is busy or the task is already running, **Run now** starts no new run. If you disconnect or cannot tell whether the task started, check the logs on the original host before retrying.

You can also ask in chat:

```text
List my scheduled tasks.
Read the latest result for daily-code-review. If it failed, explain why.
The last result was truncated; read the remaining output.
```

The assistant reads saved execution records and output rather than inferring a result from the task instructions. A running task or an empty history is not proof of success. Long output can be read in further pages. Results remain queryable from retained execution records after a plan is deleted.

## Notification preferences

In the editor, enable **Push notification on completion**. Select one or more channels from Desktop, Feishu (including Lark), and Telegram, then choose when to receive notifications.

| Preference | Behavior |
| --- | --- |
| Important updates | Notify for meaningful changes, completion, failure, or required user action; unchanged checks can stay silent |
| Every completed run | Notify after every run ends, including failures |
| Failures only | Notify on failure or timeout |
| Off | Send no task notifications; results remain available in chat and logs |

Tasks created in conversation default to **Important updates** and desktop notifications. Explicit requests to disable them are preserved. Older tasks retain their existing notification settings. Enable **Settings → General → System Notifications** and grant OS permission. Clicking a desktop notification opens the chat linked to that run, or the Scheduled page if the run has no chat.

If a messaging channel shows **Not configured**, check its bot credentials and recipients. Choose the domain for your tenant, `open.feishu.cn` for Feishu or `open.larksuite.com` for Lark. Use positive integer user IDs for Telegram. Notifications can include task output or error details. The host combines valid recipients from **Paired Users** and **Allowed Users** and sends to each ID once per channel. [Settings → IM Adapters](../im/index.md)

If the app closes after a chat task finishes but before it sends a reminder, the host checks the plan and recipients on restart. It sends only reminders recorded as awaiting submission. If delivery is unknown after a disconnect, the host will not resend automatically. Check the destination chat first.

## Practical tips

1. Trial a narrowly defined task and inspect its output before choosing a repeat frequency.
2. Trialing a one-time task performs real work too. **Run now** is not a side-effect-free preview.
3. Frequent runs increase model use. Start routine reviews at once a day.
4. If a task fails, its target chat is deleted, or its workspace is unavailable, inspect the logs before retrying to avoid repeating completed external actions.
