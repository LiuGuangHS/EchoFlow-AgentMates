---
title: Set up a daily code review
nav_title: Daily review
description: Create a scheduled task that reports findings, run it immediately, and inspect the result in the logs.
order: 4
---

# Set up a daily code review

If you want a quick look at yesterday's changes when you open your computer, save a review prompt as a scheduled task. Run it manually first, then let it repeat on workdays.

## Before you start

- Connect a model and choose a project whose Git history you can inspect.
- This [scheduled task](../desktop/schedule.md) runs on your computer. Keep the desktop app open and the computer awake. If you miss several weekdays, the review catches up at most once when the computer is back and the chat is free. Legacy cron uses the local time of the device running the task and skips missed minutes.
- Open a chat in the target project and check its model, workspace, and permission settings. This example uses **Continue a chat**, inheriting those settings without granting additional permissions.

## Steps

1. Open **Scheduled → + New task** in the sidebar. Name it `daily-code-review` and describe it as “Review commits from the last 24 hours on workdays.”
2. Choose **Continue a chat** and select that project chat under **Run in**. Set **Frequency** to **Weekdays (Mon–Fri)**. Check **Run time** and **Time zone**, for example `09:00` and `Asia/Shanghai`. Leave notifications off for the first run. Afterwards, choose **Important updates** and desktop or messaging channels.
3. Paste the prompt into **Task instructions**. For the first trial, you can change “last 24 hours” to a range you know contains a commit.

```text
Review only commits in this repository from the last 24 hours. Do not edit files, commit code, or install dependencies.
List the commits you actually found first. If there are none, say “no commits to review.”
For each possible issue give the file and line, the trigger, the impact, and a way to verify it. Do not list issues without evidence.
End with three lines: scope reviewed, number of findings, and the one thing I should handle first.
If you cannot read Git history or run a check, state why. Never call a check “passed” if you did not run it.
```

4. Choose **Create task**. Find `daily-code-review` in the task list, choose **Run now**, and confirm. Check the status and summary in **Logs**. Once the run ends, select **View conversation** to verify the commands and findings.
5. If the report is vague, edit the instructions to name the directories or risks that matter. Select **Save changes** before trying again. Leave the task enabled once the result is useful.

## Expected result

The first run leaves a status and result in the logs, and a **Sent by scheduled task** introduction in the original chat. The report should cite traceable findings, explicitly say there were no commits, or say it found no issues. “Code quality looks good” alone is not verifiable.

You can also create the task directly in that chat: “Review using the instructions above every weekday at 9 am, continuing here.” Successful creation produces an editable card and a sidebar clock. Later, ask “Read the latest result for daily-code-review” to retrieve the actual execution record without finding the log yourself.

## Pick up on Monday where Friday’s review ended

To cover the whole weekend, switch the task above to tracking commits. Suppose the local `main` branch has a first-parent history of `A → B → C`. You reviewed A on Friday, then B and C landed over the weekend.

:::steps
1. Edit `daily-code-review` and select **Incremental Git review**. Set **Local branch** to `main` and **Start after commit SHA** to A’s full SHA. The first run reviews B and C. Leaving the field blank reviews just C on that run.
2. Change the description to “Continue reviewing main on workdays.” Replace **Task instructions** with “Review only the specified batch of commits. Keep the review read-only. For each finding, give the file, line, trigger, impact, and a way to verify it. Say explicitly if you find no issues.” Choose **Save changes**.
3. Choose **Run now** and confirm. Check **Logs** for `A..C` (shown with abbreviated SHAs) and a count of two commits. After confirmation, reopen the task and look for C under **Reviewed through**.
4. Run it again with no further commits to see **Skipped · No new commits**. For a backlog over 100 commits, each run takes up to 100, oldest first.
:::

Switching chats, subdirectories, or linked worktrees in the same repository keeps confirmed progress for the same branch and starting point. Changing repositories, branches, or starting points restarts the review. If you see **Needs attention**, check the logs and linked chat to verify the result and range. Then follow the [scheduled task guide](../desktop/schedule.md#continue-from-the-last-reviewed-commit) to choose a starting point and confirm the reset.

## Acceptance and common snags

- Check that cited commits belong to the intended repo and time or commit range. Open one cited file to verify the location and finding.
- If nothing runs, check that the app is open, the computer awake, and the task enabled. Verify the scheduled time and time zone and check whether the chat is busy. If you disconnect during a trial, check the logs before retrying.
- This example repeats on weekdays. If you choose **Once** instead, starting the task early cancels the run at the original time.
- “Review only” is a prompt instruction, not a permission boundary. Continuing a chat preserves its permissions; older independent tasks retain their previous full-permissions mode. A working directory is not a security sandbox. Inspect the actual tool calls on the first run.
- Frequent runs increase model use; start with once a day. The [scheduled task reference](../desktop/schedule.md) explains every field and log action.
