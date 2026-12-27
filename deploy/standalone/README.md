# EchoFlow 独立服务

以下命令从 `deploy/standalone` 执行。为服务准备专用 Linux 账户和独立数据目录。公开地址使用证书匹配的 HTTPS 域名。代理只连接本机网关 `127.0.0.1:17463`，主服务 `127.0.0.1:3456` 留给本机管理。网关请求上限 16 MiB，远程同步接口上限 2 MiB。

## 管理设备权限

配对不等于授权。先让已配对的桌面连接服务器，再在服务器本机执行以下命令。示例从仓库根目录执行，Compose 部署时在每条命令前加 `docker compose exec server`，命令行安装也可直接使用 `agentmates standalone` 代替 `sh deploy/standalone/run.sh`。

| 命令参数 | 作用 |
| --- | --- |
| `status` | 查已配对设备的名称和完整 ID |
| `grants` | 列出本次服务启动后连接过、目前仍有效的桌面设备 ID 及权限 |
| `grant-login ID` / `revoke-login ID` | 允许或撤销代为发起模型登录 |
| `grant-extensions ID` / `revoke-extensions ID` | 允许或撤销技能和受限 MCP 配置同步 |
| `grant-im ID` / `revoke-im ID` | 允许或撤销消息通道管理，实际运行还需开启消息服务 |

把 `ID` 换成目标设备的完整 ID。只开需要的权限，重新连接桌面刷新可用操作。命令中断或超时后，先用 `grants` 核对结果。服务重启后权限清空，重新连接再单独授权。撤销某一项权限不取消配对；要移除整台设备，请用 `revoke ID`。

## 消息通道

默认关闭。确认没有另一台桌面或服务器运行同一账号后，在服务环境中设置 `ENABLE_IM=1` 并重启，直接使用命令行时给 `standalone start` 添加 `--im`。源码部署须先在 `adapters/` 用 Bun 按锁文件安装依赖。服务只启动已配置的通道。

配对的桌面首次连接后，在服务器本机执行 `sh deploy/standalone/run.sh grant-im 设备ID`（从仓库根目录执行；Compose 在命令前加 `docker compose exec server`）。重新连接后点「状态」，勾选主机已配置的平台，再点「仅重启所选平台」。未选平台会停止，选择不改启动配置；旧版桌面仍可控制全部通道。远端不能读取或修改凭据。执行 `revoke-im 设备ID` 撤权。服务重启后需要重新授权。连接中或操作结果不明时先刷新状态，不要反复重启。

## Docker Compose

将 `.env.example` 复制到本地 `.env`，填写公开地址和宿主机证书、私钥的绝对路径。确保代理用户 UID 1000 能读取挂载的文件，私钥只授权给服务账户。证书更新后重新创建代理容器。

```sh
docker compose config --quiet
docker compose up -d --build --wait
docker compose exec server sh deploy/standalone/run.sh health
docker compose exec server sh deploy/standalone/run.sh pair
docker compose exec server sh deploy/standalone/run.sh status
```

将配对链接粘贴到桌面端「远程主机 → 添加主机」。在 `status` 核对设备名和请求 ID，使用相同命令前缀执行 `approve ID` 或 `reject ID`。用 `revoke ID` 撤销设备，`rotate ID` 撤销后重新配对。启动链接会被丢弃，按需生成的链接五分钟内单次有效。

Nginx 与服务共用网络命名空间，仅发布 HTTPS 443。只读容器的可写位置为 `/state` 和临时目录，项目工作区放在持久卷内。Caddy 模板可替换 Nginx，需使用相同网络命名空间、证书路径和 8443 监听端口。Caddy 自动管理 WebSocket 升级。两者都使用外部签发的证书。

如需注入模型凭据，将文件作为额外 Compose secret 挂载给 server，在其 environment 中设置 `ANTHROPIC_API_KEY_FILE` 指向容器内路径。systemd 使用同名变量指向服务账户可读的私有文件。密钥文件放在构建上下文之外。

### 升级与恢复

先保留旧镜像和停服快照。每次使用唯一标签、备份文件和恢复卷名，备份文件保存在受保护的位置。以下示例使用 Bash，任一步失败即停止。

```bash
set -eu
umask 077
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup="$HOME/echoflow-$stamp.tar"
docker image tag "$(docker compose images -q server)" "echoflow-rollback:$stamp"
docker compose stop
docker compose run --rm --no-deps -T --entrypoint tar server -C /state -cf - . >"$backup"
tar -tf "$backup" >/dev/null
docker compose up -d --build --wait
```

升级失败时，回到旧版部署目录，使用上一步记录的 `stamp` 和 `backup`。先停服，将快照恢复到新的空卷，保留故障卷供调查。

```bash
docker compose down
export SERVER_IMAGE="echoflow-rollback:$stamp"
export STATE_VOLUME="echoflow-restore-$stamp"
docker compose run --rm --no-deps -T --entrypoint tar server -C /state -xf - <"$backup"
docker compose up -d --no-build --wait
```

恢复后将选定的 `SERVER_IMAGE`、`STATE_VOLUME` 写入本地 `.env`，供后续运行使用。

## Linux 用户服务

每版使用独立、保留原件的完整发行目录，提前准备与锁文件一致的依赖及 Bun 1.4.3。使用专用非 root 账户和已运行的 systemd 用户管理器。需退出登录后继续运行时由主机管理员为该账户启用 linger。

创建权限为 0600 的 `~/.config/echoflow-server/server.env`，填写 `PUBLIC_URL=https://你的域名`。运行 `bash install.sh`。脚本引用当前发行目录，将 Bun 和单元文件保存在版本目录中；升级和回滚都需要保留原发行目录。另行在同机配置 HTTPS 代理，按模板将 443 转发到 8443 或调整 TLS 监听端口及证书路径。

```sh
systemctl --user status echoflow-server.service
base="$HOME/.local/share/echoflow-server"
CLAUDE_CONFIG_DIR="$base/state/data" BUN_BIN="$base/current/bun" \
  sh "$base/current/app/deploy/standalone/run.sh" pair
```

在新发行目录重复运行安装脚本时会停服，将状态备份至 `~/.local/share/echoflow-server/backups/`。启动后检查本机授权和网关身份。健康失败时恢复上版程序及数据，失败时的状态保留在备份下的 `failed-state`。配置文件和外部项目目录由管理员单独备份。
