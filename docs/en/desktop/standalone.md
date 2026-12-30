---
title: Deploy a standalone server
nav_title: Deploy a standalone server
description: Run the EchoFlow AgentMates server on headless Linux, pair the desktop app over HTTPS, and grant each device access to provider sign-in, extension sync, and messaging.
order: 11
---

# Deploy a standalone server

To keep tasks and files on a Linux server, use a source version that includes `deploy/standalone`. The desktop app runs on the connecting computer. If the host already runs the desktop app, you can [share that computer](./remote-hosts.md) directly.

## Prepare an HTTPS endpoint

Use a dedicated Linux account, a separate data directory and a certificate matching your domain. Set `PUBLIC_URL` to the HTTPS origin the desktop can reach, such as `https://agent.example.com`. Omit paths, query parameters and pairing codes.

Expose only HTTPS. Forward traffic, including WebSocket upgrades, to the restricted gateway at `127.0.0.1:17463` on the same machine. Keep the main service at `127.0.0.1:3456` local. Choose one of the following ways to start the server.

## Docker Compose

:::steps
1. From the repository root, enter `deploy/standalone`. For a new setup, use `.env.example` to create `.env`. Set `PUBLIC_URL` and the absolute host paths to the certificate chain (`TLS_CERT_FILE`) and private key (`TLS_KEY_FILE`). The proxy user (UID 1000) needs read access.
2. In that directory, run the following commands in order to validate the configuration, start the service, check the local gateway and request a one-time pairing link.
:::

```sh
docker compose config --quiet
docker compose up -d --build --wait
docker compose exec server sh deploy/standalone/run.sh health
docker compose exec server sh deploy/standalone/run.sh pair
```

The image builds the remote workspace for you. In addition to the gateway identity, `health` checks `/remote` and its entry script so a missing page does not go unnoticed until after pairing.

Use the same prefix for management commands, for example `docker compose exec server sh deploy/standalone/run.sh status`. The wrapper discards the startup link. Use the link printed by `pair`.

The bundled Nginx proxy shares the server's network namespace. Host port 443 maps to container port 8443. If using `caddy/Caddyfile.example`, keep the same network namespace, certificate mounts and listening port. Store projects under the persistent `/state` volume. The `health` command checks the local service and gateway identity. Connect from the desktop to verify public TLS and WebSocket access.

## systemd user service

Prepare a separate source directory for each version, with dependencies matching the lockfiles and Bun 1.4.3. As a non-root user with an active systemd user manager, create `~/.config/echoflow-server/server.env` with mode `0600`. Set `PUBLIC_URL=https://agent.example.com` using your own domain. Configure an HTTPS proxy on the same host. Forward 443 to the template's 8443 listener or adjust the listener and certificate paths.

You also need Node.js and the desktop dependencies (run `bun install --frozen-lockfile --ignore-scripts` in `desktop/`). The installer builds the remote workspace first. If the build fails, the running version stays in place.

Run the installer from `deploy/standalone`. The `ef` function below calls the installed wrapper. Use it in the same shell for subsequent commands such as `ef status`.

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

Keep the source directory in place. The installer links to it. To keep the service running after logout, have the host administrator enable lingering for the account.

## Run directly from source

:::steps
1. Get the source using the [CLI setup guide](../cli/index.md). From the repository root, run `bun install --frozen-lockfile` with Bun 1.4.3.
2. With Node.js installed (for example, 22.12 or a later 22.x release), run the commands below to build the remote workspace in `desktop/dist`. Skip the build if you already have the output for this version. If it is elsewhere, set the `CLAUDE_H5_DIST_DIR` environment variable to the absolute path of the directory containing both `index.html` and `assets/` before starting the server.
:::

```sh
cd desktop
bun install --frozen-lockfile --ignore-scripts
node ./node_modules/vite/bin/vite.js build
cd ..
```

From the repository root, start the service in the foreground with a dedicated data directory. Replace the example URL with the HTTPS origin you configured on the proxy.

```sh
export CLAUDE_CONFIG_DIR="$HOME/echoflow-server-data"
export ECHOFLOW_SKIP_DOTENV=1
./bin/agentmates standalone start --public-url https://agent.example.com
```

In a second terminal, use the same account, return to the repository root and repeat both `export` commands above. If you started with `--data-dir` or `--gateway-port`, set `CLAUDE_CONFIG_DIR` or `GATEWAY_PORT` to the corresponding value before running the check.

```sh
sh deploy/standalone/run.sh health
```

The local gateway should redirect `/` to `/remote`. A 200 response from `/health` is possible even when workspace files are missing. The script exits with code 0 after verifying the gateway identity, the `/remote` page and its entry script under `/assets/`. For a blank page or a 404, check the output directory and files first, then verify HTTPS and WebSocket access from the client.

Check the service with `./bin/agentmates standalone status` and get a fresh link with `./bin/agentmates standalone pair`. Management commands also accept the same absolute `--data-dir`. Check `standalone --help` for commands in your version.

## Pair and grant access

Use the command prefix for your deployment with each subcommand below.

:::steps
1. Run `pair`. On the client, open **Settings → Remote hosts**, enter a host name and the full link, and request pairing. Share the link privately. It works once within five minutes.
2. Run `status`. Check the device name and **request ID** under `pending`, then run `approve ID` or `reject ID`. Generate another link if the first was used or expired.
3. On the client, click **Switch** to connect. Run `grants` and match the active device to `devices` in `status`. Substitute its **device ID** for `ID` in the table.
:::

| Permission | Grant | Withdraw |
|---|---|---|
| Provider sign-in | `grant-login ID` | `revoke-login ID` |
| Skill and MCP sync | `grant-extensions ID` | `revoke-extensions ID` |
| Messaging status and controls | `grant-im ID` | `revoke-im ID` |

`grants` lists devices that have connected since startup and still have valid credentials, with each device's permissions. For example, when running from source, use `./bin/agentmates standalone grants` to inspect them and `./bin/agentmates standalone grant-login ID` to grant sign-in to one device. Withdrawing an individual grant keeps the device paired.

If a change times out or its result is unclear, check `grants` before retrying. Reconnect the client and open **Manage hosts** for [sign-in, sync and messaging controls](./remote-hosts.md).

- If the device is missing, switch the desktop to this host and connect first. **Restarting the server clears all grants.** Reconnect devices with valid credentials and renew the permissions they need. If commands are missing, check the versions of the running server and management CLI.
- If a device credential expires or is revoked, pair again. `revoke ID` disconnects and revokes the entire device. `rotate ID` revokes the old device first, then prints a new link. Approve the new request separately.
- If saving the revocation fails, the device is disconnected but its previous credential could work again after a restart. Fix the storage issue, retry `revoke` with the same device ID, then check that the device has disappeared from `status`.
- A desktop host authorizes browser toggles separately. These three grants confer no desktop input control.

## Optional messaging

Messaging starts disabled. Configure channels on the host first and run each account on a single instance. Set `ENABLE_IM=1` in the Compose `.env` or systemd `server.env`, then recreate the Compose service or restart the user service. For a direct launch, add `--im` to `standalone start`. Source deployments also need the locked dependencies in `adapters/`.

Once the server starts, run `grant-im ID` for the connected device. Reconnect the client and click **Status** under **Manage hosts → Messaging services** to see which platforms are configured and which are online. To recover one platform, use its individual reconnect action. With **Restart selected only**, unselected platforms stop. This selection applies only to the current run.

## Upgrade and recover

Keep the previous version and stop the service before taking a snapshot. Back up configuration, certificates and external projects separately. With Compose, retain the previous image and verify the `/state` archive. If the upgrade fails, stop the services and restore the snapshot into a new empty volume. Set `SERVER_IMAGE` and `STATE_VOLUME` to the previous image and restored volume, then run `docker compose up -d --no-build --wait`. Keep the failed volume for inspection.

For systemd, rerun the installer from the new version's directory. It backs up state under `~/.local/share/echoflow-server/backups/` and attempts to restore the previous program and data if startup fails. See `deploy/standalone/README.md` in the matching source version for backup and restore commands. Check service health, reconnect and verify permissions after recovery.
