#!/bin/sh
# The WAN watchdog grew into ops/livekit-guard.sh (the WAN check is one of its
# rules). Cron lines installed before that still call this path, so it forwards
# — old servers get the guard on their next update, with no reinstall. Through
# bash, so a checkout that lost the new file's exec bit still runs it.
exec bash "$(dirname "$0")/livekit-guard.sh" "$@"
