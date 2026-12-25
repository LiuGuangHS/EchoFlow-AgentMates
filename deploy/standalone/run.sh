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
      const response = await fetch("http://127.0.0.1:" + status.port + "/health", {
        proxy: false, redirect: "error", signal: AbortSignal.timeout(3000)
      })
      const health = await response.json()
      if (!response.ok || health.status !== "ok" || !health.gatewayId || health.gatewayId !== status.gatewayId) process.exit(1)'
    ;;
  *)
    exec "$bun" --no-env-file --no-install "$entry" "$@"
    ;;
esac
