#!/bin/sh
cd "$(dirname "$(readlink -f "$0")")/.." || exit 1
app="$PWD/node_modules/electron/dist/electron"
pid=$(readlink "${XDG_CONFIG_HOME:-$HOME/.config}/flicky/SingletonLock")
pid=${pid##*-}
if [ -n "$pid" ] && [ "$(readlink "/proc/$pid/exe")" = "$app" ]; then
  kill -USR2 "$pid" && exit
fi
exec "$app" --ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3 . --chat
