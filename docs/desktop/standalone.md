---
title: 部署独立服务
nav_title: 部署独立服务
description: 在无图形桌面的 Linux 上独立部署 EchoFlow AgentMates 服务，通过 HTTPS 网关配对桌面端，并为每台设备设置模型登录、扩展同步和消息管理权限。
order: 11
---

# 部署独立服务

想让任务和文件留在 Linux 服务器上，可以从包含 `deploy/standalone` 的源码版本启动独立服务，在另一台电脑用桌面端连接。服务器无需运行桌面应用。已有桌面应用的电脑可直接[共享本机](./remote-hosts.md)。

## 准备 HTTPS 入口

准备专用 Linux 账户、独立数据目录和证书匹配的域名。`PUBLIC_URL` 填桌面端能访问的 HTTPS 根地址，例如 `https://agent.example.com`，不带路径、参数或配对码。

只对外开放 HTTPS。代理要支持 WebSocket 升级，把流量转给同机受限网关 `127.0.0.1:17463`。主服务 `127.0.0.1:3456` 仅供本机使用。下列三种启动方式任选一种。

## Docker Compose

:::steps
1. 从仓库根目录进入 `deploy/standalone`。首次按 `.env.example` 创建 `.env`，填写 `PUBLIC_URL`、证书链 `TLS_CERT_FILE` 和私钥 `TLS_KEY_FILE`。后两项填宿主机绝对路径，确保代理用户（UID 1000）可读。
2. 在该目录依次运行下面的命令，检查配置、启动服务、检查本机网关并生成一次性配对链接。
:::

```sh
docker compose config --quiet
docker compose up -d --build --wait
docker compose exec server sh deploy/standalone/run.sh health
docker compose exec server sh deploy/standalone/run.sh pair
```

镜像构建时会生成远程工作区，不需要事先在宿主机打包。除网关身份外，`health` 还会检查 `/remote` 和页面入口脚本，避免配对成功后只能看到空白页。

后续命令用同一前缀，例如 `docker compose exec server sh deploy/standalone/run.sh status`。启动脚本会丢弃启动时的链接，请使用 `pair` 输出的链接。

随附的 Nginx 和服务共用网络，宿主机 443 映射到容器 8443。换用 `caddy/Caddyfile.example` 时保留同一网络、证书挂载和监听端口。容器内的项目也要放到持久卷 `/state` 下。`health` 校验本机服务与网关身份，公网证书和 WebSocket 还需从客户端连接确认。

## systemd 用户服务

在独立版本目录准备与锁文件一致的依赖和 Bun 1.4.3。以运行了 systemd 用户管理器的普通账户创建 `~/.config/echoflow-server/server.env`，权限设为 `0600`，写入 `PUBLIC_URL=https://agent.example.com`（改成自己的域名）。在同机单独配置 HTTPS 代理，按模板把 443 转到 8443 或调整监听端口和证书路径。

还需准备 Node.js 和桌面端依赖（在 `desktop/` 执行 `bun install --frozen-lockfile --ignore-scripts`）。安装脚本先构建本版本的远程工作区，构建失败不会切换正在运行的版本。

从 `deploy/standalone` 安装并检查服务。下例用 `ef` 调用该版本的脚本，后续可在同一终端运行 `ef status` 等命令。

```sh
bash install.sh
systemctl --user status echoflow-server.service
base="$HOME/.local/share/echoflow-server"
ef() {
  CLAUDE_CONFIG_DIR="$base/state/data" BUN_BIN="$base/current/bun" \
    sh "$base/current/app/deploy/standalone/run.sh" "$@"
}
ef health
ef pair
```

安装脚本会引用当前源码目录，请保留它。需要退出登录后继续运行时，请管理员为该账户开启 linger。

## 从源码直接运行

:::steps
1. 按 [CLI 安装与启动](../cli/index.md) 获取源码，在仓库根目录用 Bun 1.4.3 执行 `bun install --frozen-lockfile`。
2. 准备 Node.js（例如 22.12 或更新的 22.x 版本），运行下方命令，将远程工作区构建到 `desktop/dist`。已有同版本产物时可跳过构建。若放在其他位置，启动前将环境变量 `CLAUDE_H5_DIST_DIR` 设为同时包含 `index.html` 和 `assets/` 的目录绝对路径。
:::

```sh
cd desktop
bun install --frozen-lockfile --ignore-scripts
node ./node_modules/vite/bin/vite.js build
cd ..
```

在仓库根目录用独立的数据目录启动前台服务。将示例地址换成已配置 HTTPS 代理的域名。

```sh
export CLAUDE_CONFIG_DIR="$HOME/echoflow-server-data"
export ECHOFLOW_SKIP_DOTENV=1
./bin/agentmates standalone start --public-url https://agent.example.com
```

另开终端，用同一账户进入仓库根目录，重复上面的两条 `export` 命令。若启动时指定了 `--data-dir` 或 `--gateway-port`，检查前将 `CLAUDE_CONFIG_DIR` 或 `GATEWAY_PORT` 设为对应值。

```sh
sh deploy/standalone/run.sh health
```

本机网关的 `/` 应重定向到 `/remote`。`/health` 返回 200 时，工作区仍可能缺少文件。脚本会核对网关身份、`/remote` 页面和 `/assets/` 下的入口脚本，全部通过时退出码为 0。若页面空白或返回 404，先核对产物目录和文件，再从客户端验证 HTTPS 和 WebSocket 连接。

用 `./bin/agentmates standalone status` 查状态，`./bin/agentmates standalone pair` 生成新链接。管理命令也可指定相同的 `--data-dir` 绝对路径。用 `standalone --help` 核对本版本提供的命令。

## 配对和授权

以下表格只列子命令，执行时加上所选部署方式的前缀。

:::steps
1. 用 `pair` 取得链接，在客户端 **设置 → 远程主机** 填主机名称和完整链接，申请配对。链接五分钟内单次有效，请私下传递。
2. 用 `status` 核对 `pending` 中的设备名和**请求 ID**，执行 `approve ID` 或 `reject ID`。链接已用或过期就重新生成。
3. 客户端点 **切换主机**，首次连上后再查 `grants`。用 `status` 中的 `devices` 对照活跃设备的**设备 ID**，用它替换下表中的 `ID`。
:::

| 需要的权限 | 授予 | 撤回 |
|---|---|---|
| 登录模型服务 | `grant-login ID` | `revoke-login ID` |
| 同步技能和 MCP | `grant-extensions ID` | `revoke-extensions ID` |
| 查看和管理消息平台 | `grant-im ID` | `revoke-im ID` |

`grants` 列出本次服务启动后连接过且凭据仍有效的设备及各自权限。例如，直接从源码运行时用 `./bin/agentmates standalone grants` 查看，用 `./bin/agentmates standalone grant-login ID` 只授予指定设备登录权限。撤回单项权限保留设备配对。

命令超时或结果不明时先查 `grants`，再决定是否重试。客户端重新连接后到 **管理主机** 查看[登录、同步和消息操作](./remote-hosts.md)。

- 设备未列出时，先让桌面端切换到这台主机并连接。**服务重启后授权清空**，仍有效的设备重新连接后按需授权。旧版缺少命令时核对正在运行的服务与管理命令的版本。
- 设备凭据过期或已撤销时重新配对。`revoke ID` 撤销整个设备并断开连接。`rotate ID` 先撤销旧设备，再生成新链接，新请求仍需批准。
- 如果撤销时提示保存失败，该连接已经断开，但旧凭据在服务重启后可能重新生效。先修复存储问题，再用同一设备 ID 重试 `revoke`，并用 `status` 确认设备已从列表消失。
- 浏览器开关由桌面主机另行授权。服务器上的这三项权限都不授予桌面操控权。

## 可选的消息平台

默认关闭。先在主机配置通道，确认同一账号只由一个实例运行。Compose 在 `.env`、systemd 在 `server.env` 加入 `ENABLE_IM=1` 后重新创建服务或重启用户服务。直接启动时给 `standalone start` 加 `--im`。源码运行还需在 `adapters/` 按锁文件准备依赖。

服务启动后为已连接设备执行 `grant-im ID`。客户端重新连接，在 **管理主机 → 消息平台** 点 **状态**，核对哪些平台已配置、哪些已在线。仅重连一个故障平台时请用该平台的重连操作。**仅重启所选平台** 会停止未勾选的平台，本次选择不改启动配置。

## 升级与恢复

升级前保留旧版本，停服备份数据，另存配置、证书和卷外项目。Compose 保留旧镜像并验证 `/state` 备份可读。升级失败时先停服，把备份恢复到新空卷，用 `SERVER_IMAGE` 和 `STATE_VOLUME` 指向旧镜像和恢复卷，再用 `docker compose up -d --no-build --wait` 启动。保留故障卷。

systemd 从新版本目录再次执行安装脚本，脚本会备份状态到 `~/.local/share/echoflow-server/backups/`，升级启动失败时尝试恢复上一版和数据。具体备份与还原命令见同版源码的 `deploy/standalone/README.md`。恢复后查健康状态，重新连接并核对设备权限。
