---
title: 下载与安装
nav_title: 下载与安装
description: 下载 EchoFlow AgentMates 桌面端：macOS、Windows、Linux 安装包，无需另装 Node.js 或外部编程 Agent CLI，以及系统拦截安装时的处理办法。
order: 1
---

# 下载与安装

装完就能用，不需要另外安装 Node.js、Python 或任何外部命令行工具——CLI 内核和文件搜索用的 ripgrep 都已经打进安装包里了。

产品名称统一为 **EchoFlow AgentMates**。v0.9.1 正式版发布后，桌面版 v0.7.7 用户可以直接升级。升级前请保存工作，完全退出旧版并备份重要数据。保留旧目录，等迁移完成后核对项目、会话、模型设置和登录状态。

:::warning
桌面版 v0.8.0 已撤回。如果它无法启动，请完全退出程序，保留原安装目录和数据目录并备份重要资料。等发布页提供适合你电脑架构的 v0.9.1 正式版安装包后，直接覆盖升级。请勿降级到 v0.7.7。升级后打开旧会话，确认消息、附件和项目目录。
:::

### 找回旧版共享目录中的内容

v0.7.7 的默认目录可能与其他工具共用。首次启动会将能通过旧版索引核对的会话和子会话复制到应用数据目录，原会话文件保留。用过自定义目录的用户，请先核对「设置 → 数据与存储」中的实际位置。

如果旧版技能、子代理或项目记忆缺失，先退出应用，在用户主目录的 `.claude` 下找到自己的文件。核对来源和内容后，按相同的相对路径复制到应用数据目录。只复制需要的项目，遇到同名文件先比较并保留两份。

- 技能对应 `skills/<技能名>/`，包含 `SKILL.md` 和所需资源。子代理对应 `agents/<名称>.md`。
- 项目记忆对应 `projects/<旧项目目录>/memory/`。重启后在「设置 → 记忆」核对项目归属。如需让新会话继续使用它，参见[找回旧记忆](../internals/memory.md#找回旧记忆)。

保留共享目录中的 `settings.json` 和其他工具的文件。请勿整目录覆盖应用数据。

## 挑对安装包

从[下载页](https://agentmates.echoflow.cn/download)选择系统和处理器架构。也可以打开 [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases)，展开 **Assets** 查找对应安装包。如果只看到源码压缩包，请从列表中选择提供桌面安装包的版本。旧版安装包的文件名前缀可能不同。

| 你的系统 | 下载 |
|---|---|
| macOS，Apple 芯片（M 系列） | `EchoFlow-AgentMates-<版本>-mac-arm64.dmg` |
| macOS，Intel 芯片 | `EchoFlow-AgentMates-<版本>-mac-x64.dmg` |
| Windows x64 | `EchoFlow-AgentMates-<版本>-win-x64.exe` |
| Windows ARM64 | `EchoFlow-AgentMates-<版本>-win-arm64.exe` |
| Linux x64 | `EchoFlow-AgentMates-<版本>-linux-x86_64.AppImage`、`.deb` 或 `.rpm` |
| Linux ARM64 | `EchoFlow-AgentMates-<版本>-linux-arm64.AppImage`、`.deb` 或 `.rpm` |

不确定自己是哪种架构：macOS 看「关于本机」里的芯片型号，Windows 看「设置 → 系统 → 系统信息」里的系统类型。别只凭机器牌子猜。

名字以 `-update.zip` 结尾的文件和 `latest*.yml` 是应用自动更新用的，不用手动下载。按对应发布页选择与你系统架构匹配的文件。

## macOS

1. 双击 DMG。
2. 把应用拖进「应用程序」。
3. 从「应用程序」打开。

### 如果提示「已损坏，无法打开」

下载不完整或系统安全检查未通过都可能触发这个提示。请在 [GitHub Releases](https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases) 找到同一版本，核对签名说明和对应架构的 DMG。在终端输入 `shasum -a 256` 和一个空格，将 DMG 拖入终端后按回车，把结果与该附件的 SHA-256 逐字比对。

摘要不符时不要安装，请从正式发布页重新下载。摘要一致只能确认拿到了相同的文件，不能替代 Apple 签名或公证。未签名、未公证的应用仍可能被 macOS 拦截。若无法确认来源或系统仍阻止启动，请停止安装并查看[排查问题](./troubleshooting.md)。

## Windows

1. 先把正在运行的旧版本完全退出，包括系统托盘里的图标。
2. 双击 `.exe` 安装。
3. **不要**右键选「以管理员身份运行」——安装器是给当前用户装的，用管理员身份反而会让数据目录对不上。

未签名的安装包可能触发 SmartScreen 提示。核对同版本的发布说明和目标架构。在 PowerShell 中用 `Get-FileHash -Algorithm SHA256 -LiteralPath '安装包路径'` 计算摘要，和正式发布页的对应附件比对。来源不明、摘要不符或系统策略不允许时，请停止安装。

覆盖升级时安装器会检查旧安装目录里的用户数据。如果它提示「程序仍在运行」，退出主窗口和托盘图标，等几秒让后台的 sidecar、终端和 IM adapter 退干净，再重新运行安装器。保留旧安装目录。

如果提示旧版数据导入尚未完成，请先按[启动和恢复指引](./troubleshooting.md)备份新旧目录和迁移记录。

## Linux

:::warning 旧版自定义浏览器目录
如果 v0.7.7 只用 `--user-data-dir` 指定了浏览器目录，沿用旧命令后无法启动或看不到旧会话，请完全退出应用。备份指定目录、`~/.claude` 和默认数据目录（通常为 `~/.local/share/echoflow-code`），保留锁文件和迁移记录。

沿用原账户、`HOME` 和 XDG 设置，临时省略该参数及其路径启动 v0.9.1。在「设置 → 数据与存储」核对实际目录，再打开旧会话检查消息和附件。外部目录可能仍保存着唯一的浏览器配置和登录数据，请保留原目录。便携版或另设了应用存储路径的用户请沿用原有存储设置。
:::

**AppImage**（免安装，下载即用）：

```bash
chmod +x EchoFlow-AgentMates-<版本>-linux-x86_64.AppImage
./EchoFlow-AgentMates-<版本>-linux-x86_64.AppImage
```

启动失败并提示 FUSE 相关错误时，装一下运行库：Ubuntu 22.04 及更早用 `sudo apt install libfuse2`，24.04 及以后用 `libfuse2t64`。

**deb**（Ubuntu、Debian 等，装进系统菜单）：

```bash
sudo apt install ./EchoFlow-AgentMates-<版本>-linux-amd64.deb
```

**rpm**（Fedora、openSUSE 等）：

```bash
sudo dnf install ./EchoFlow-AgentMates-<版本>-linux-x86_64.rpm
```

ARM64 机器换成对应的 `Linux-arm64` 文件。

## 从源码跑

想改代码、调试内核，或者只想在终端里用 CLI，可以从源码起：

```bash
git clone https://github.com/LiuGuangHS/EchoFlow-AgentMates.git
cd EchoFlow-AgentMates
bun install
cp .env.example .env
./bin/agentmates
```

需要 [Bun](https://bun.sh) 和 Git。这条路只跑 CLI，桌面端的构建方式和本地服务参数见 [命令行](../cli/index.md)。

## 升级

**应用内更新。** Windows 和 Linux AppImage 用户可打开「设置 → 关于 → 应用更新」，点「检查更新」。对应平台提供更新时，下载完点「安装并重启」。未签名的 macOS 构建需要手动升级，且无法使用 Computer Use。deb 和 rpm 包请用系统包管理器升级。

在支持自动更新的 macOS 版本中，若界面显示「正在等待 macOS 确认更新」，稍后再点「检查更新」查看进度。等待期间只需提交一次安装请求。

更新前先把正在跑的会话停掉，未提交的代码存好。

下载卡住不动，多半是网络到不了 GitHub。同一个面板里有「高级更新代理」，可以切成系统代理或填一个本地 HTTP 代理地址（例如 `http://127.0.0.1:7890`）。这个代理只管应用自己的更新下载，不影响模型请求。

**手动换包。** 从 Releases 下载对应的安装包，按上面的平台步骤安装。先在[数据与存储](../desktop/settings.md)核对实际的数据位置。遇到迁移冲突时，保留旧目录和恢复记录，按提示处理。

:::warning
安装器的数据保护不等于备份。真正重要的东西请自己另存一份。
:::

## Code signing policy

Windows 安装包的签名范围、人工审批、责任角色和验证方法见 [Code signing policy](./code-signing.md)。在 SignPath Foundation 接入完成前，Windows Release 仍会明确标注为未签名；软件联网和本地数据处理方式见[隐私与联网说明](./privacy.md)。

## 装完之后

去 [连接模型服务](./models.md)。没接模型之前，应用能打开，但发不出任何一条消息。

装不上或者打不开，看 [装不上 / 打不开 / 连不上](./troubleshooting.md)。
