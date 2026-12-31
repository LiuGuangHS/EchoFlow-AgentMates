#!/bin/sh
# dpkg prerm and rpm preun also run during upgrades. Keep old shortcuts until uninstall.
case "$1" in
  remove|0) ;;
  *) exit 0 ;;
esac

name='@echoflowagentmates-desktop'
target="/opt/EchoFlow AgentMates/$name"
link=$(readlink "/usr/bin/$name") || exit 0
if [ "$link" = "/etc/alternatives/$name" ] && command -v update-alternatives >/dev/null 2>&1; then
  update-alternatives --remove "$name" "$target"
elif [ "$link" = "$target" ]; then
  rm -f "/usr/bin/$name"
fi
