#!/bin/bash
# A made-up desktop for as long as a command runs, on a Linux computer that has neither a screen nor a sound card.
#   desk.sh x11 <command>        the older kind of screen (Xvfb), with a small window manager
#   desk.sh wayland <command>    the newer kind (sway), with two screens: one of 1600 x 900 and a square one of 800 x 800
# What is played is heard by nobody, but can be recorded from "ears.monitor".
set -euo pipefail
KIND=$1; shift
here=$(cd "$(dirname "$0")" && pwd)
# The programs of a desktop find each other over a bus of their own.
if [ -z "${ZK_DESK:-}" ]; then ZK_DESK=$KIND exec dbus-run-session -- "$0" "$KIND" "$@"; fi

until_it_works() { for _ in $(seq 100); do "$@" > /dev/null 2>&1 && return; sleep 0.1; done; echo "never worked: $*"; exit 1; }

ROOM=$(mktemp -d)
# A part of the desktop keeps a place in there that can't be deleted while it runs. It ends with the bus, after this.
trap 'kill $(jobs -p) 2> /dev/null; sleep 1; rm -rf "$ROOM" 2> /dev/null || true' EXIT
export XDG_RUNTIME_DIR=$ROOM XDG_CONFIG_HOME=$ROOM/config XDG_SESSION_TYPE=$KIND ZK_CHOICE=$ROOM/choice
LOG=${ZK_SEEN:-$ROOM}/desk-$KIND.txt
unset DISPLAY WAYLAND_DISPLAY

pipewire >> "$LOG" 2>&1 &
wireplumber >> "$LOG" 2>&1 &
pipewire-pulse >> "$LOG" 2>&1 &
until_it_works pactl info
pactl load-module module-null-sink sink_name=ears > /dev/null
pactl set-default-sink ears

if [ "$KIND" = x11 ]; then
  export DISPLAY=:99 XDG_CURRENT_DESKTOP=openbox
  Xvfb :99 -screen 0 1600x900x24 -nolisten tcp >> "$LOG" 2>&1 &
  until_it_works xdpyinfo
  openbox >> "$LOG" 2>&1 &
  xsetroot -solid '#2d6a4f'
else
  export XDG_CURRENT_DESKTOP=sway WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=2 WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1
  mkdir -p "$XDG_CONFIG_HOME/xdg-desktop-portal" "$XDG_CONFIG_HOME/xdg-desktop-portal-wlr"
  printf '[preferred]\ndefault=wlr\n' > "$XDG_CONFIG_HOME/xdg-desktop-portal/portals.conf"
  # Whoever wants to see a screen has to ask, and choose.sh answers in the place of a person.
  printf '[screencast]\nchooser_type=simple\nchooser_cmd=%s\n' "$here/choose.sh" > "$XDG_CONFIG_HOME/xdg-desktop-portal-wlr/config"
  sway --config "$here/sway.conf" >> "$LOG" 2>&1 &
  until_it_works sh -c "ls $ROOM/sway-ipc.*"
  export SWAYSOCK=$(ls "$ROOM"/sway-ipc.*) WAYLAND_DISPLAY=wayland-1
  until_it_works swaymsg --type get_outputs
fi
dbus-update-activation-environment --all

"$@"
