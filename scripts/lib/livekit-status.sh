# shellcheck shell=bash
# ─────────────────────────────────────────────────────────────────────────────
# Reading the LiveKit guard's status file ($APPDATA_PATH/control/status/
# livekit.json, written by ops/livekit-guard.sh on every check) from the
# shell. Sourced by scripts/doctor.sh and by the guard's own --status.
#
# No jq: Unraid does not ship it, and this has to work on the box it reports
# on. The guard writes the file as ONE line in which every key is unique
# across the whole document (nested objects included), which is what lets a
# sed pattern pick a value out reliably. Keep it that way when adding fields.
# ─────────────────────────────────────────────────────────────────────────────

# lk_str JSON KEY / lk_num JSON KEY / lk_bool JSON KEY → the value, or nothing
# when the key is absent or null.
lk_str()  { sed -nE 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p' <<<"$1" | head -1; }
lk_num()  { sed -nE 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*(-?[0-9]+(\.[0-9]+)?).*/\1/p' <<<"$1" | head -1; }
lk_bool() { sed -nE 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*(true|false).*/\1/p' <<<"$1" | head -1; }

# lk_status_read FILE → 0 with LKS_JSON (the document) and LKS_AGE (seconds
# since that check; empty if unknown) set; 1 when there is no readable status.
lk_status_read() {
    LKS_JSON=""
    LKS_AGE=""
    [[ -r "$1" ]] || return 1
    LKS_JSON="$(head -c 65536 "$1" 2>/dev/null | head -1)"
    [[ "$LKS_JSON" == \{* ]] || { LKS_JSON=""; return 1; }
    local at
    at="$(lk_num "$LKS_JSON" checkedAtEpoch)"
    # shellcheck disable=SC2034  # read by the caller
    [[ "$at" =~ ^[0-9]+$ ]] && LKS_AGE=$(( $(date +%s) - at ))
    return 0
}

# lk_dur SECONDS → "3d 4h", "2h 5m", "4m", "45s".
lk_dur() {
    local s="${1:-0}"
    [[ "$s" =~ ^[0-9]+$ ]] || { printf '?'; return; }
    if   (( s >= 86400 )); then printf '%dd %dh' $(( s / 86400 )) $(( s % 86400 / 3600 ))
    elif (( s >= 3600 ));  then printf '%dh %dm' $(( s / 3600 )) $(( s % 3600 / 60 ))
    elif (( s >= 60 ));    then printf '%dm' $(( s / 60 ))
    else printf '%ds' "$s"; fi
}

# lk_local ISO → that moment in this host's local time ("Tue 05:00 CET"), or
# the ISO text itself where date cannot parse it (BSD date on a Mac).
lk_local() {
    [[ -n "${1:-}" ]] || return 0
    date -d "$1" '+%a %b %d %H:%M %Z' 2>/dev/null || printf '%s' "$1"
}
