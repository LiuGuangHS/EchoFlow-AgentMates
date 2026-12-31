#!/bin/sh
# Remember only a live 0.7.7 launcher before the old package removes its files.
case "$1:$2" in
  upgrade:0.7.7|upgrade:0.7.7-*|2:*) ;;
  *) exit 0 ;;
esac

dir='/opt/EchoFlow Code'
old="$dir/echoflow-code"
[ ! -L "$dir" ] && [ -f "$old" ] && [ ! -L "$old" ] && [ -x "$old" ] || exit 0
link=$(readlink '/usr/bin/echoflow-code') || exit 0
if [ "$link" = '/etc/alternatives/echoflow-code' ]; then
  link=$(readlink "$link") || exit 0
fi
[ "$link" = "$old" ] || exit 0

# Keep the old package directory removable during unpack.
next='/opt/.echoflow-code-0.7.7-upgrade'
target='/opt/EchoFlow AgentMates/echoflow-agentmates-desktop'
[ -e "$next" ] || [ -L "$next" ] || ln -sT "$target" "$next"
