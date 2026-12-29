#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")/../.."
unset CALLER_DIR
export ECHOFLOW_SKIP_DOTENV=1
: "${CLAUDE_CONFIG_DIR:?Set a dedicated data directory}"
bun=${BUN_BIN:-bun}
entry=src/server/standalone.ts
gateway_port=${GATEWAY_PORT:-17463}
case "${1:-start}" in
  start|health)
    if [ -n "${CLAUDE_H5_DIST_DIR:-}" ] && [ -f "$CLAUDE_H5_DIST_DIR/../.installing" ]; then
      # Pin the candidate, even if a rollback later redirects current.
      ECHOFLOW_STANDALONE_INSTALL_MARKER=$(readlink -f "$CLAUDE_H5_DIST_DIR/../.installing")
      # Only the installer can release this candidate. Never clear an orphan on restart.
      if flock -n 8 8<"$ECHOFLOW_STANDALONE_INSTALL_MARKER" && [ -f "$ECHOFLOW_STANDALONE_INSTALL_MARKER" ]; then
        echo 'Incomplete standalone activation. Re-run install.sh or restore the previous release and backup.' >&2
        exit 1
      fi
      export ECHOFLOW_STANDALONE_INSTALL_MARKER
    fi
    ;;
esac
case "${1:-start}" in
  start)
    : "${PUBLIC_URL:?Set PUBLIC_URL to the external HTTPS origin}"
    if [ -n "${ANTHROPIC_API_KEY_FILE:-}" ]; then
      ANTHROPIC_API_KEY=$(cat "$ANTHROPIC_API_KEY_FILE")
      test -n "$ANTHROPIC_API_KEY"
      export ANTHROPIC_API_KEY
    fi
    set --
    if [ "${ENABLE_IM:-0}" = 1 ]; then set -- --im; fi
    exec "$bun" --no-env-file --no-install "$entry" start "$@" --host 127.0.0.1 --port "${SERVER_PORT:-3456}" \
      --gateway-port "$gateway_port" --public-url "$PUBLIC_URL" >/dev/null
    ;;
  wait)
    for attempt in $(seq 1 30); do
      if sh deploy/standalone/run.sh health 2>/dev/null; then exit 0; fi
      sleep 1
    done
    exit 1
    ;;
  health)
    status=$("$bun" --no-env-file --no-install "$entry" status)
    printf '%s' "$status" | GATEWAY_PORT="$gateway_port" "$bun" --no-env-file --no-install -e '
      const status = await Bun.stdin.json()
      if (!status.enabled || status.port !== Number(process.env.GATEWAY_PORT)) process.exit(1)
      const origin = "http://127.0.0.1:" + status.port
      const options = { proxy: false, redirect: "error", signal: AbortSignal.timeout(3000) }
      const response = await fetch(origin + "/health", options)
      const health = await response.json()
      if (!response.ok || health.status !== "ok" || !health.gatewayId || health.gatewayId !== status.gatewayId) process.exit(1)
      const page = await fetch(origin + "/remote", options)
      if (!page.ok || !page.headers.get("content-type")?.startsWith("text/html")) process.exit(1)
      let entry
      await new HTMLRewriter().on("script[type=module][src]", {
        element(script) { entry = script.getAttribute("src") }
      }).transform(page).text()
      if (!entry) process.exit(1)
      const asset = new URL(entry, page.url)
      if (asset.origin !== origin || !asset.pathname.startsWith("/assets/")) process.exit(1)
      const script = await fetch(asset, { ...options, method: "HEAD" })
      if (!script.ok || !script.headers.get("content-type")?.startsWith("text/javascript") ||
          !(Number(script.headers.get("content-length")) > 0)) process.exit(1)'
    ;;
  *)
    exec "$bun" --no-env-file --no-install "$entry" "$@"
    ;;
esac
