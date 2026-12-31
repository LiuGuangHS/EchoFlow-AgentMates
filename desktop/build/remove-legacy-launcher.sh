#!/bin/sh
# dpkg prerm and rpm preun also run during upgrades. Keep old shortcuts until uninstall.
case "$1" in
  remove|0) ;;
  *) exit 0 ;;
esac

remove_launcher() {
  name=$1
  target=$2
  link=$(readlink "/usr/bin/$name") || return 0
  if [ "$link" = "/etc/alternatives/$name" ] && command -v update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove "$name" "$target"
  elif [ "$link" = "$target" ]; then
    rm -f "/usr/bin/$name"
  fi
}

remove_launcher '@echoflowagentmates-desktop' '/opt/EchoFlow AgentMates/@echoflowagentmates-desktop' || exit 1
dir='/opt/EchoFlow Code'
old="$dir/echoflow-code"
if [ ! -L "$dir" ] && [ "$(readlink "$old")" = '/opt/EchoFlow AgentMates/echoflow-agentmates-desktop' ]; then
  remove_launcher echoflow-code "$old" || exit 1
  rm -f "$old"
  rmdir "$dir" 2>/dev/null || true
fi
