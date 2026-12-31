#!/bin/sh
# dpkg configures after unpack. RPM must wait until the old postun has run.
dir='/opt/EchoFlow Code'
old="$dir/echoflow-code"
next='/opt/.echoflow-code-0.7.7-upgrade'
target='/opt/EchoFlow AgentMates/echoflow-agentmates-desktop'
[ "$(readlink "$next")" = "$target" ] || exit 0
if [ -L "$dir" ] || [ -e "$old" ] || [ -L "$old" ] || [ ! -x "$target" ]; then
  rm -f "$next"
  exit 0
fi
[ -d "$dir" ] || mkdir "$dir" || exit 1
mv -nT "$next" "$old" || exit 1
[ "$(readlink "$old")" = "$target" ] || exit 0

# A surviving alternatives registration or direct link now works again.
# RPM can also have removed the entire registration.
bin='/usr/bin/echoflow-code'
if [ ! -e "$bin" ] && [ ! -L "$bin" ] && ! command -v echoflow-code >/dev/null 2>&1; then
  ln -sT "$old" "$bin"
fi
