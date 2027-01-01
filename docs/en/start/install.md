---
title: Download and install
nav_title: Install
description: Download the EchoFlow AgentMates desktop app for macOS, Windows and Linux. No separate Node.js or external coding-agent CLI install needed, plus what to do when the OS blocks the installer.
order: 1
---

# Download and install

Install and go. You don't need Node.js, Python, or any external CLI tool — the CLI engine and the ripgrep binary used for file search are both bundled inside the installer.

The product is now called **EchoFlow AgentMates**. Once the stable v0.9.1 installer is available, you can upgrade directly from desktop v0.7.7. Save your work, quit the app completely and back up important data first. Keep the previous directories until migration completes and you have checked your projects, sessions, model settings and sign-in state.

:::warning
Desktop v0.8.0 has been withdrawn. If it fails to start, quit the app completely. Keep the original installation and data directories and back up important files. Once the release page lists a stable v0.9.1 installer for your processor, upgrade in place. Avoid downgrading to v0.7.7. Reopen an existing chat to check its messages, attachments and project directory.
:::

### Recover files from the old shared directory

The v0.7.7 default directory could be shared with other tools. On first launch, the app copies conversations it can verify against the old index, including their subagent histories. The original transcripts stay in place. If you used a custom directory, check the actual path under **Settings → Data & Storage**.

If skills, agents or project memories are missing, quit the app and find your files under `.claude` in your home directory. Review their source and contents, then copy the individual items to the same relative paths under the app's data directory. If a name already exists, compare the files and keep both copies.

- For a skill, copy `skills/<name>/` with its `SKILL.md` and resources. For an agent, copy `agents/<name>.md`.
- For a project memory, copy `projects/<old-project-directory>/memory/`. Restart and verify the project under **Settings → Memory**. To use that memory in new chats, see [Memory](../internals/memory.md).

Leave the shared `settings.json` and other tools' files in place. Avoid replacing the entire app data directory.

## Pick the right package

Choose your OS and CPU on the [download page](https://agentmates.echoflow.cn/en/download). You can also expand **Assets** on [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases). If a release contains only source archives, look for a release with a desktop installer. Older builds may use a different filename prefix.

| Your system | Download |
|---|---|
| macOS, Apple Silicon (M series) | `EchoFlow-AgentMates-<version>-mac-arm64.dmg` |
| macOS, Intel | `EchoFlow-AgentMates-<version>-mac-x64.dmg` |
| Windows x64 | `EchoFlow-AgentMates-<version>-win-x64.exe` |
| Windows ARM64 | `EchoFlow-AgentMates-<version>-win-arm64.exe` |
| Linux x64 | `EchoFlow-AgentMates-<version>-linux-x86_64.AppImage`, `.deb` or `.rpm` |
| Linux ARM64 | `EchoFlow-AgentMates-<version>-linux-arm64.AppImage`, `.deb` or `.rpm` |

Not sure which architecture you have? On macOS check the chip listed in "About This Mac"; on Windows check the system type under Settings → System → About. Don't guess from the brand of the machine.

Files ending in `-update.zip` and the `latest*.yml` files are used by the app's own updater. You don't need to download them. Select files from the corresponding release page for your system and CPU architecture.

## macOS

1. Open the DMG.
2. Drag the app into Applications.
3. Launch it from Applications.

### If macOS says the app is damaged

An incomplete download or a failed security check can cause this warning. Find the matching version on [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases). Check the signing information and the DMG for your processor. In Terminal, type `shasum -a 256` followed by a space, drag the DMG into the window and press Return. Compare the result with the SHA-256 for that exact asset.

If the digest differs, do not install the file. Download it again from the official release. A match confirms that the bytes are the same; it does not replace Apple signing or notarization. macOS may still block an unsigned, unnotarized app. If you cannot verify the source or macOS still blocks launch, stop and see [Troubleshooting](./troubleshooting.md).

## Windows

1. Fully quit any running copy of the old version, including the system tray icon.
2. Double-click the `.exe`.
3. **Don't** right-click and choose "Run as administrator" — the installer is per-user, and running it elevated puts your data directory in the wrong place.

SmartScreen may warn about an unsigned installer. Check the release notes and target architecture. In PowerShell, run `Get-FileHash -Algorithm SHA256 -LiteralPath 'path to installer'` and compare the digest with the matching asset on the official release page. Stop if you cannot verify the source, the digest differs or your system policy blocks installation.

When upgrading in place, the installer inspects user data in the old install directory. If it reports that the program is still running, quit the main window and the tray icon, give the background sidecar, terminal, and IM adapter processes a few seconds to exit, then run the installer again. Don't delete the old install directory by hand first.

If the installer reports a pending import, follow the [startup and recovery guide](./troubleshooting.md) to back up both sets of directories and the migration records before proceeding.

## Linux

:::warning Custom browser directories in v0.7.7
If you used only `--user-data-dir` to set your browser profile in v0.7.7 and the old command fails to start the app or your chats are missing, quit completely. Back up the specified directory, `~/.claude` and the default data directory (usually `~/.local/share/echoflow-code`), including lock files and migration records.

Use the same account, `HOME` and XDG settings. Temporarily omit that option and its path when launching v0.9.1. Check the paths under **Settings → Data & Storage**, then open an old chat to verify its messages and attachments. Keep the external directory, which may hold the only copy of your browser profile and sign-in data. If you use a portable installation or a separate app storage override, keep your existing storage settings.
:::

**AppImage** (no installation, just run it):

```bash
chmod +x EchoFlow-AgentMates-<version>-linux-x86_64.AppImage
./EchoFlow-AgentMates-<version>-linux-x86_64.AppImage
```

If it fails with a FUSE-related error, install the runtime: `sudo apt install libfuse2` on Ubuntu 22.04 and earlier, `libfuse2t64` on 24.04 and later.

**deb** (Ubuntu, Debian and similar; installs into your application menu):

```bash
sudo apt install ./EchoFlow-AgentMates-<version>-linux-amd64.deb
```

**rpm** (Fedora, openSUSE and similar):

```bash
sudo dnf install ./EchoFlow-AgentMates-<version>-linux-x86_64.rpm
```

On ARM64 machines, use the corresponding `Linux-arm64` file.

## Running from source

If you want to modify the code, debug the engine, or just use the CLI in a terminal:

```bash
git clone https://github.com/LiuGuangHS/EchoFlow-AgentMates.git
cd EchoFlow-AgentMates
bun install
cp .env.example .env
./bin/agentmates
```

Requires [Bun](https://bun.sh) and Git. This runs the CLI only; for building the desktop app and configuring the local server, see [Command line](../cli/index.md).

## Updating

**In-app updates.** On Windows or Linux AppImage, open Settings → About → App Updates and select “Check now”. If an update is available for your platform, download it and select “Install and restart”. Unsigned macOS builds require manual updates and cannot use Computer Use. Update deb and rpm packages with your system package manager.

On macOS builds that support automatic updates, you may see a message that the app is waiting for macOS to confirm the update. Select **Check now** again later to see the status. Submit the installation request only once.

Before updating, stop any running sessions and save uncommitted work.

If the download stalls, you probably can't reach GitHub. The same panel has an "Advanced update proxy" setting where you can switch to the system proxy or enter a local HTTP proxy address (`http://127.0.0.1:7890`, for instance). This proxy only affects the app's own update downloads — it has no effect on model requests.

**Manual replacement.** Download the installer from Releases and follow the steps for your platform. Check the actual location in [Data and storage](../desktop/settings.md) first. If migration reports a conflict, keep the old directory and recovery records and follow the prompts.

:::warning
The installer's data protection is not a backup. Keep your own copy of anything you can't afford to lose.
:::

## Code signing policy

See the [Code signing policy](./code-signing.md) for the Windows signing scope, manual approval, responsible roles, and verification steps. Until SignPath Foundation onboarding is complete, Windows releases remain explicitly identified as unsigned. See [Privacy and network access](./privacy.md) for network and local-data behavior.

## Next

Go to [Connect a model](./models.md). Until a model is connected, the app opens but can't send a single message.

If it won't install or won't open, see [Won't install, won't open, won't connect](./troubleshooting.md).
