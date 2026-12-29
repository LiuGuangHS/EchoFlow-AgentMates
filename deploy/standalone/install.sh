#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
  echo "$*" >&2
  exit 1
}

[[ $EUID != 0 ]] || fail 'Run as the dedicated service user'
source_root=$(cd "$(dirname "$0")/../.." && pwd -P)
cd "$source_root"
unset CALLER_DIR
base="$HOME/.local/share/echoflow-server"
config="$HOME/.config/echoflow-server/server.env"
unit=echoflow-server.service
unit_path="$HOME/.config/systemd/user/$unit"
[[ -s $config ]] || fail "Prepare $config with PUBLIC_URL first"
[[ -f $source_root/src/server/standalone.ts && -d $source_root/node_modules ]] ||
  fail 'Use a prepared release directory with frozen dependencies'
[[ -f $source_root/desktop/node_modules/vite/bin/vite.js ]] && command -v node >/dev/null ||
  fail 'Prepare frozen desktop dependencies and Node.js for the remote workspace'
bun=${BUN_BIN:-$(command -v bun)}
[[ -x $bun ]] || fail 'Bun 1.4.3 required'
[[ $("$bun" --version) == 1.4.3 ]] || fail 'Bun 1.4.3 required'
bun=$("$bun" --no-env-file --no-install -e 'console.log(process.execPath)')
[[ -x $bun ]] || fail 'Bun executable unavailable'
mkdir -p "$base/releases" "$base/backups" "$(dirname "$unit_path")"
exec 9>"$base/install.lock"
flock -n 9 || fail 'Another upgrade is running'
previous=
if [[ -L $base/current ]]; then
  previous=$(readlink -f "$base/current")
  [[ -d $previous/app && -f $unit_path ]] || fail 'Incomplete previous release'
elif [[ -e $base/current || -e $unit_path || -L $unit_path ]]; then
  fail 'Existing unmanaged service'
fi

release=$(mktemp -d "$base/releases/release.XXXXXXXX")
if ! (cd desktop && node ./node_modules/vite/bin/vite.js build --outDir "$release/workspace") ||
   [[ ! -s $release/workspace/index.html ]]; then
  rm -rf -- "$release"
  fail 'Remote workspace build failed; the current service was not changed'
fi
backup="$base/backups/${release##*/}"
mkdir "$backup"
ln -s "$source_root" "$release/app"
install -m 0755 "$bun" "$release/bun"
install -m 0600 "$source_root/deploy/standalone/systemd/$unit" "$release/$unit"

activate() {
  ln -s "$1" "$backup/$2"
  mv -Tf "$backup/$2" "$base/current"
  install -m 0600 "$1/$unit" "$unit_path.next.$$"
  mv -Tf "$unit_path.next.$$" "$unit_path"
  systemctl --user daemon-reload
}

was_running=false
started=false
rollback() {
  trap - EXIT
  trap '' HUP INT TERM
  echo "Upgrade failed. Recovery files: $backup" >&2
  if [[ $started == true ]]; then
    systemctl --user stop "$unit" || fail 'Stop failed. Restore the backup after stopping the service.'
    cp -a "$backup/state" "$backup/restored-state"
    mv "$base/state" "$backup/failed-state"
    mv "$backup/restored-state" "$base/state"
  fi
  if [[ -n $previous ]]; then
    # A failed or interrupted stop can leave the old unit in place but inactive.
    if [[ $base/current -ef $release ]]; then
      activate "$previous" restore
      if [[ $previous_enablement == disabled ]]; then
        systemctl --user disable "$unit"
      fi
      systemctl --user reset-failed "$unit"
    fi
    if [[ $was_running == true ]]; then
      systemctl --user start "$unit"
    fi
  else
    if [[ -f $unit_path ]]; then
      systemctl --user disable "$unit"
      unlink "$unit_path"
    fi
    if [[ -L $base/current ]]; then unlink "$base/current"; fi
    systemctl --user daemon-reload
  fi
  exit 1
}

mkdir -p "$base/state"
if [[ -n $previous ]]; then
  ln -s "$previous" "$backup/previous"
  active_state=$(systemctl --user show --property=ActiveState --value "$unit")
  case "$active_state" in
    active|activating|reloading|refreshing) was_running=true ;;
    inactive|failed|deactivating) ;;
    *) fail 'Cannot determine previous service state' ;;
  esac
  previous_enablement=$(systemctl --user show --property=UnitFileState --value "$unit")
fi
trap rollback EXIT
trap 'exit 1' HUP INT TERM
if [[ -n $previous ]]; then
  systemctl --user stop "$unit"
fi
if ! cp -a "$base/state" "$backup/state"; then
  fail 'Backup failed'
fi
# The candidate must not consume tasks from a snapshot we can still restore.
exec 8>"$release/.installing"
flock -n 8
activate "$release" next
systemctl --user enable "$unit"
started=true
systemctl --user start "$unit"
# ExecStartPost has passed. Removal commits the release even if the unlink
# process then exits abnormally: a task may already have consumed its turn.
trap '' HUP INT TERM
if ! unlink "$release/.installing" && [[ -e $release/.installing ]]; then
  fail 'Cannot activate the standalone scheduler'
fi
trap - EXIT HUP INT TERM
echo "Service started. Backup: $backup"
