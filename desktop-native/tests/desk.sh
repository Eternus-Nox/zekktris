#!/bin/bash
# A made-up desktop for as long as a command runs, on a Linux computer that has neither a screen nor a sound card.
#   desk.sh x11 <command>        the older kind of screen (Xvfb), with a small window manager
#   desk.sh gnome <command>      GNOME on the newer kind (Wayland), with two screens: 1600 x 900, and a square one of 800 x 800.
#                                If Xwayland is installed, older programs find the other kind there as well, as with people
# What is played is heard by nobody, but can be recorded from "ears.monitor". What is played to "mouth" comes out of the
# microphone.
set -euo pipefail
KIND=$1; shift
# The programs of a desktop find each other over a bus of their own.
if [ -z "${ZK_DESK:-}" ]; then ZK_DESK=$KIND exec dbus-run-session -- "$0" "$KIND" "$@"; fi

until_it_works() { for _ in $(seq 300); do "$@" > /dev/null 2>&1 && return; sleep 0.1; done; echo "never worked: $*"; exit 1; }

ROOM=$(mktemp -d)
# A part of the desktop keeps a place in there that can't be deleted while it runs. It ends with the bus, after this.
trap 'kill $(jobs -p) 2> /dev/null; sleep 1; rm -rf "$ROOM" 2> /dev/null || true' EXIT
export XDG_RUNTIME_DIR=$ROOM XDG_CONFIG_HOME=$ROOM/config
LOG=${ZK_SEEN:-$ROOM}/desk-$KIND.txt
unset DISPLAY WAYLAND_DISPLAY

# Two programs would make this folder in the same moment, and one of them gives up then.
mkdir -m 700 "$ROOM/pulse"
pipewire >> "$LOG" 2>&1 &
wireplumber >> "$LOG" 2>&1 &
pipewire-pulse >> "$LOG" 2>&1 &
until_it_works pactl info
for name in ears mouth; do pactl load-module module-null-sink sink_name=$name > /dev/null; done
pactl load-module module-remap-source master=mouth.monitor source_name=microphone source_properties=device.description=Microphone > /dev/null
pactl set-default-sink ears
pactl set-default-source microphone

if [ "$KIND" = x11 ]; then
  export DISPLAY=:99 XDG_SESSION_TYPE=x11 XDG_CURRENT_DESKTOP=openbox
  Xvfb :99 -screen 0 1600x900x24 -nolisten tcp >> "$LOG" 2>&1 &
  until_it_works xdpyinfo
  openbox >> "$LOG" 2>&1 &
  xsetroot -solid '#2d6a4f'
  # Shows the notifications. A click on one counts as it does on other desktops.
  mkdir -p "$XDG_CONFIG_HOME/dunst"
  printf '[global]\nfont = Sans 12\nwidth = 400\nmouse_left_click = do_action, close_current\n' > "$XDG_CONFIG_HOME/dunst/dunstrc"
  dunst >> "$LOG" 2>&1 &
else
  export XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=GNOME
  mkdir -p "$XDG_CONFIG_HOME/xdg-desktop-portal"
  printf '[preferred]\ndefault=gnome\n' > "$XDG_CONFIG_HOME/xdg-desktop-portal/portals.conf"
  gsettings set org.gnome.shell welcome-dialog-last-shown-version 999
  gsettings set org.gnome.desktop.session idle-delay 0
  gsettings set org.gnome.desktop.notifications show-banners false
  # As on every Ubuntu: a place for icons beside the clock, and windows that snap to the edges.
  gsettings set org.gnome.shell enabled-extensions "['$(basename /usr/share/gnome-shell/extensions/*appindicator*)']"
  gsettings set org.gnome.mutter edge-tiling true
  command -v Xwayland > /dev/null && OLDER= || OLDER=--no-x11
  # "Unsafe" lets a script move the mouse and take pictures, which GNOME lets nobody do otherwise.
  gnome-shell --headless $OLDER --unsafe-mode --virtual-monitor 1600x900 --virtual-monitor 800x800 --wayland-display wayland-zk > >(tee "$ROOM/said" >> "$LOG") 2>&1 &
  export WAYLAND_DISPLAY=wayland-zk
  if [ -z "$OLDER" ]; then
    until_it_works grep 'public X11 display' "$ROOM/said"
    DISPLAY=$(sed -n 's/.*public X11 display \(:[0-9]*\).*/\1/p' "$ROOM/said")
    # It lets in only who knows the word in this file.
    XAUTHORITY=$(echo "$ROOM"/.mutter-Xwaylandauth.*)
    export DISPLAY XAUTHORITY
  fi
  dbus-update-activation-environment --all
  # It begins with the view of all windows. A person would leave it with a click.
  until_it_works sh -c "gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method org.gnome.Shell.Eval 'Main.layoutManager._startingUp ? early : Main.overview.hide()' | grep '^(true'"
fi
dbus-update-activation-environment --all

"$@"
