---
title: Workspace
nav_title: Workspace
description: The EchoFlow AgentMates workspace: list the files changed this turn, review syntax-highlighted diffs line by line, leave comments, and preview the edited page in the built-in browser.
order: 2
---

# Workspace

The conversation tells you what the agent said. The workspace tells you what it actually changed. It's a panel on the right that you can pull out next to the conversation, so you never have to switch windows.

## Opening it

Click **Show Workspace** on the right of the tab bar. Click it again to collapse. Drag the panel's left edge to resize.

The empty panel offers **Side chat**, **Review**, **Terminal**, **Browser**, and **Files**. Each opens in its own tab. Use the `+` at the top to add more tabs and switch between tools.

## Review: choose a comparison

![The Review file tree showing untracked working-tree files in the example project](../../images/app/en/workspace-changes.webp)

Open **Review** and use **Comparison** in the toolbar to choose the changes you want to inspect:

- **Unstaged / Staged / All uncommitted** — the corresponding changes in the current working directory.
- **Branch / Compare branch…** — differences against the selected branch.
- **View commit…** — enter a commit reference to inspect that commit's changes.

Use **Toggle file tree** to show the files changed in the selected comparison. Each row includes a status and line counts; select a file to see its diff. The image above shows untracked files in the example project. The diff below shows the frozen before/after snapshot of a recorded turn, not a `HEAD` commit.

If the folder is not a Git repository, the **Review** entry explains why it is unavailable.

## Check the branch, PR and CI

In the project sidebar, click **Check PR and CI** for the current session's branch, commit and check summary. The sidebar queries on demand. For individual checks, open **Review** in the workspace, click **Check PR and CI** and expand **Check details**. Click **Cancel** to stop a query.

Click **View log** when a link is available. For an open PR with failures, use **Copy investigation task draft**. Verify the PR and commit, then paste and send the draft yourself. Query again after switching branches or seeing a commit mismatch. The host needs access to GitHub and a signed-in GitHub CLI. See [Mobile app](../mobile/index.md) for phone controls.

## Files tabs

**Files** is a separate tab for browsing the project directory and previewing individual files. Use its search box to filter file names, or choose **Open file in tab** from a review. Open tabs work like editor tabs: switch between them as needed.

Any file can have its path copied, or be pushed back into the composer as context with **Add to chat**.

If you right-click a file link in an assistant reply and see an unsupported file type notice, the menu won’t launch an external app. Check the path and extension in **Files**.

### Previewing PDFs, Word, Excel, and images

Reports, papers, and spreadsheets the agent produces no longer need another app to read. Select one in a Files tab, or click a link or file card that points at it in the conversation, and it opens right in the workspace:

- **PDF** — scrolls continuously and zooms, with selectable text. It opens fitted to the panel width.
- **Word (`.docx`)** — shows the text and basic layout. Equations and some shapes do not appear, and a note above the preview says so; when you need the exact layout, use **Open in system app** to open the original.
- **Excel (`.xlsx`, `.xlsm`, `.xls`)** — one tab per worksheet, with each cell shown as Excel formats it. Charts, images, and formulas are not shown. A sheet shows at most its first 5,000 rows and 100 columns, and says so when it is cut off.
- **Images** — fitted to the window, with zoom and drag. Hold `⌘` / `Ctrl` and scroll, or pinch on a trackpad, to zoom; double-click to switch between **Fit to window** and 100%.

**Open in system app** at the top of the preview hands the original file to your system's default program. Files that are too large (PDFs over 100 MB, Word or Excel over 30 MB) and password-protected PDFs are not previewed; open them with the system app the same way. So are documents outside the workspace.

When the agent rewrites a file you are previewing, the preview refreshes in place. If the file is caught half-written and cannot be read, the last good version stays on screen with a note that the refresh failed.

## Diff review: leaving a note on a line

![A frozen recorded-turn diff adding a Language line to the example file](../../images/app/en/workspace-diff.webp)

The diff keeps old and new lines with syntax highlighting. The toolbar lets you switch between **Unified diff** and **Split diff** and enable word wrap. When you finish a file, use **Mark as viewed**. To leave feedback, use line-level comments:

:::steps
1. On desktop, hover over the line and click the **+** that appears over the line number to open the comment box.
2. To comment on a range, hold `Shift` and click the first and last line. The selection must stay on one side of the diff and inside one hunk.
3. Describe what you want changed there and click **Submit**.
4. The comment goes back into the composer along with the file path, line numbers, and the code itself. Add comments on other lines, check each card’s old or new side, snapshot, quote, and question, then remove any extras and send the rest together.
:::

This is far more precise than describing "the null check in that one function" in prose.

If the agent changes the file while you're writing a comment, the panel tells you the diff has updated and asks you to reselect — that's there to stop a comment from landing on the wrong lines.

### Return to the diff to verify a change

:::steps
1. Expand **Review → Review comments** to check delivery. **Delivered** means the message arrived. Look for **Ready to verify** after that turn finishes. If you see **Awaiting receipt** or **Delivery unknown**, let the chat reconnect and check the original message and reply before deciding whether to resend.
2. In the sidebar’s [Task view](./sessions.md#handle-requests-in-task-view), click the session under **Ready to review**. If it’s still under **Waiting for you**, choose **Review comments** from its task actions menu. In **Review comments**, click the file path and line number to return to the diff. Expand **Original quote** to compare the code you sent.
3. After you click **Refresh**, the comment follows the quoted lines only if they match exactly once on the same side of the same file. For **Outdated location**, compare the original quote manually. Select the lines again to point to a new location.
4. To ask another question, click **Follow up**, enter your question, and click **Add to chat draft**. Check the new version and send it. Once you’ve verified the change, click **Mark resolved**.
:::

You can send selections and comments from **Files** as chat context. Only diff comments added in **Review** on desktop track verification status. The window keeps that status in memory for each session. After reloading the window or restarting the app, check the chat history for what you sent.

:::tip
Denied tool calls never reach disk, so they do not create file changes to review. Even so, give `git diff` one last read before you ship.
:::

## Isolated worktree: keeping experiments caged

The **Location** control in the composer offers **Isolated worktree**. Turn it on and the session gets its own Git worktree; everything the agent does happens there, and your current branch and working directory are untouched.

When it earns its keep:

- You want the agent to attempt a big rewrite you may not keep.
- Your working directory has uncommitted changes, so Git would block a branch switch.
- The branch you want is already checked out in another worktree.

The temporary worktree is cleaned up when you're done. History stays readable, but to continue you'll need a new session in the original project — the app tells you when that's the case.

## Built-in browser

![The built-in browser displaying a local static bilingual welcome-page example](../../images/app/en/workspace-preview.webp)

The screenshot uses a local static demo page and a sample conversation to show the browser beside the chat. It does not represent a live model run.

Open a **Browser** tab from the empty workspace panel or the `+` menu at the top, then type a local dev address or any URL. It stays in its own tab alongside **Files** and **Review**. Three buttons here exist specifically so the agent can see what you see:

- **Capture** — send the current rendering back into the conversation.
- **Pick element** — click an element on the page; its selector, position, and a screenshot go to the agent as context. This saves an enormous amount of back-and-forth on styling.
- **Zoom** — change the preview scale to check responsive layouts.

Logins and cookies in this browser are real, same as any browser. Before you demo or screenshot anything publicly, switch to a page that doesn't require signing in.

## Watch live and replay browser activity

While the session is using a browser, click **Watch live** on the browser activity card. Local desktop tasks also offer **Open in separate window**. To interact, check that the view is live, click **Take over tab** and use **Return control** when finished.

The view pauses if disconnected. Wait for automatic reconnection or click **Reconnect**. Verify the page state before taking over again. Input from the interruption is never replayed. After a run, **Replay** shows saved frames and the action timeline in read-only mode. Expired recordings may have no frames left.
