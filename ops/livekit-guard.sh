#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# LiveKit guard — keeps the bundled voice server (zekktris-livekit) working.
#
#   ops/livekit-guard.sh                  one check (what cron runs every 5 min)
#   ops/livekit-guard.sh --dry-run        check and say what it would do; change nothing
#   ops/livekit-guard.sh --status         show the last check, without probing
#   ops/livekit-guard.sh --once           one check now, waiting for a running one
#   ops/livekit-guard.sh --restart-now [admin|manual]
#                                         restart it now (the admin panel's button)
#   ops/livekit-guard.sh --reset          forget strikes, the restart budget and
#                                         "gave up" (after fixing what caused them)
#
# Scheduled by ./scripts/doctor.sh --fix — on Unraid in a .cron file on the
# flash drive, because root's crontab there is emptied at every reboot:
#   */5 * * * * [ -f <repo>/ops/livekit-guard.sh ] && bash <repo>/ops/livekit-guard.sh >> /var/log/zk-livekit.log 2>&1 # zekktris-livekit
# (through bash: a push over SMB can land this file without its exec bit).
# ops/livekit-wan-watchdog.sh, which older cron lines still call, forwards here.
#
# WHY THIS EXISTS. Voice stopped working over time in ways nothing noticed:
#   * livekit-server STUN-discovers its public IP once, at start, and hands it
#     to every client for the life of the process. A WAN address change broke
#     every off-LAN call for three days (2026-09-04) before anyone noticed.
#   * The watchdog written for that then stopped working without a word —
#     once when log rotation took the line it read, and at every Unraid
#     reboot, which empties root's crontab.
#   * A hung SFU (running, not answering) was never restarted: Docker acts only
#     when the process exits, and LiveKit has no restart-on-unhealthy.
#   * Nothing restarted it otherwise. The image is pinned and the config is
#     bind-mounted, so updates never recreate it, and whatever builds up in a
#     long-running SFU was never cleared.
#
# WHAT IT DOES. A restart drops every call for a few seconds (the apps
# reconnect by themselves), so each rule is about paying that only when it
# buys something. At most one restart per check:
#   DOWN       no answer on :7880 in 2 checks running (3 tries, 10 s apart,
#              each): restart, calls or not — nobody can join or reconnect.
#   NOT READY  406 "Not Ready" (its stats went stale: hung, or starved of CPU
#              by a parity check or a backup) in 3 checks: restart once nobody
#              is in a call, or after 6 checks regardless.
#   PATH       the host reaches it but Caddy or the api cannot, in 2 checks:
#              restart once. The same failure after that is configuration, so
#              it stops and says so.
#   KEYS       the api's key/secret do not match the SFU's: never restarts
#              (`docker restart` keeps the old environment); says what to run.
#   WAN        the address STUN found at its start is no longer our WAN address
#              (two lookup services must agree): restart. If the new start
#              STUN-finds the same "wrong" address again (multi-WAN, CGNAT),
#              that pair is remembered and never restarted for again.
#   WEEKLY     after LIVEKIT_RESTART_EVERY_DAYS of uptime (or idle memory over
#              LIVEKIT_RESTART_RSS_MB): restart inside LIVEKIT_RESTART_WINDOW,
#              only with nobody in a call, nobody joining in the last 10 min,
#              15 min of quiet, and ops/livekit.yaml and the entrypoint
#              unchanged since it started. Never forced: a busy night waits.
#   BUDGET     restarts at least 30 min apart and at most 4 automatic ones a
#              day; past that it gives up, and says so, until a day passes or
#              --reset.
# It never acts on a container Docker is restarting (a crash loop is Docker's
# to retry — STUN unreachable at boot looks like this), on a stopped or
# missing one (stopping it was somebody's decision), within 3 minutes of a
# start, while the host agent runs a job, while an update or restore runs, or
# while $APPDATA_PATH/control/paused exists.
#
# WHAT A RESTART CANNOT FIX, so it never tries: router port forwarding,
# firewalls, CGNAT or double NAT; a pinned LIVEKIT_HOST after the LAN address
# changed; keys edited in .env but not applied (docker compose up -d livekit
# api); a bad ops/livekit.yaml; a host out of memory or disk.
#
# SETTINGS (.env, all optional):
#   LIVEKIT_GUARD=on|report|off          report = check and report, never restart
#   LIVEKIT_RESTART_EVERY_DAYS=7         0 = no weekly restart
#   LIVEKIT_RESTART_WINDOW=05:00-06:00   host-local time (doctor prints the zone)
#   LIVEKIT_RESTART_RSS_MB=1024          0 = no memory-based restart
#
# OUTPUT. $APPDATA_PATH/control/status/livekit.json on every check — what the
# admin panel and doctor read; codes, counts and times only, never keys or
# addresses. …/livekit-events.log: restarts, give-ups, mismatches, the first
# held preventive restart each night; durable, because /var/log is RAM on
# Unraid. And stdout, which cron appends to /var/log/zk-livekit.log: one line
# when something changes, plus a heartbeat a day — not a line every 5 minutes.
#
# Test hooks (never set in cron): ZK_GUARD_NOW=<epoch> fixes the clock,
# ZK_GUARD_NO_SLEEP=1 skips the waits between tries.
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

ME=livekit-guard
ROOT="$(cd "$(dirname "$0")/.." && pwd)" || exit 1
cd "$ROOT" || exit 1
SELF="$ROOT/ops/livekit-guard.sh"

CONTAINER="${LIVEKIT_CONTAINER:-zekktris-livekit}"
PROXY=zekktris-proxy
API=zekktris-api
STATE_FILE="$ROOT/.livekit-guard.state"
LOCK_FILE="$ROOT/.livekit-guard.lock"
# "<StartedAt> <IP>": what this start of the SFU advertises. Same file and
# format the WAN watchdog kept, which doctor and the upgrade guide read.
WAN_STATE="${LIVEKIT_WAN_STATE:-$ROOT/.livekit-wan.state}"

# The rules' numbers. Constants rather than settings on purpose: each one is
# part of the reasoning above, and an operator who wants fewer restarts has
# LIVEKIT_GUARD=report.
GRACE=180            # a fresh start gets 3 minutes before it is judged
TRIES=3              # probes per check…
TRY_GAP=10           # …this many seconds apart, so one slow answer is not a failure
HARD_CHECKS=2        # checks in a row without any answer → restart
SOFT_CHECKS=3        # checks in a row of 406 → restart once nobody is in a call…
SOFT_CHECKS_MAX=6    # …or after this many regardless
PATH_CHECKS=2        # checks in a row Caddy or the api cannot reach it → restart once
MIN_GAP=1800         # 30 minutes between restarts
DAY_CAP=4            # automatic restarts per rolling 24 h before giving up
MANUAL_GAP=120       # an admin/manual restart waits this long after any other
IDLE_FOR=900         # preventive: 15 minutes of nobody in a call
UPDATE_FRESH=10800   # an unfinished-update marker younger than 3 h = an update is running
EVENTS_MAX=262144    # the events log rotates at 256 KB, one older copy kept

usage() { sed -n '3,12p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

MODE=cron
REASON=manual
case "${1:-}" in
    "") ;;
    --dry-run) MODE=dry ;;
    --status) MODE=status ;;
    --once) MODE=once ;;
    --reset) MODE=reset ;;
    --restart-now)
        MODE=restart
        case "${2:-manual}" in
            admin|manual) REASON="${2:-manual}" ;;
            *) echo "$ME: --restart-now takes 'admin' or 'manual'" >&2; exit 64 ;;
        esac ;;
    -h|--help) usage 0 ;;
    *) echo "$ME: unknown option: $1 (see --help)" >&2; exit 64 ;;
esac

say()  { printf '%s\n' "$*"; }
logl() { printf '%s %s: %s\n' "$(date -Is)" "$ME" "$*"; }

# ── Time ────────────────────────────────────────────────────────────────────
NOW="${ZK_GUARD_NOW:-$(date +%s)}"
[[ "$NOW" =~ ^[0-9]+$ ]] || NOW="$(date +%s)"
iso()       { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
# Docker's StartedAt ("2026-12-08T13:14:25.123456789Z") as "2026-12-08
# 13:14:25", which GNU and busybox date both read (with -u, as UTC). Busybox
# reads neither the T nor the fraction, and an empty answer here meant "just
# started" forever on such a host: no strike was ever counted.
epoch_of()  { local s="${1%%.*}"; s="${s%Z}"; date -u -d "${s/T/ }" +%s 2>/dev/null; }
local_day() { date -d "@$1" +%F; }
nap()       { [[ "${ZK_GUARD_NO_SLEEP:-0}" == 1 ]] || sleep "$1"; }
dur() {
    local s="${1:-0}"
    [[ "$s" =~ ^[0-9]+$ ]] || { printf '?'; return; }
    if   (( s >= 86400 )); then printf '%dd %dh' $(( s / 86400 )) $(( s % 86400 / 3600 ))
    elif (( s >= 3600 ));  then printf '%dh %dm' $(( s / 3600 )) $(( s % 3600 / 60 ))
    elif (( s >= 60 ));    then printf '%dm' $(( s / 60 ))
    else printf '%ds' "$s"; fi
}

# ── Where it can run ────────────────────────────────────────────────────────
# Only on the Linux host that runs Docker itself. On Docker Desktop, colima or
# WSL the SFU's "host network" is a VM's: nothing here could probe it, and a
# guard that cannot see the thing it restarts must not restart it.
case "$(uname -s)/$(uname -r)" in
    Linux/*[Mm]icrosoft*|Linux/*WSL*|Linux/*linuxkit*) ON_HOST=0 ;;
    Linux/*) ON_HOST=1 ;;
    *) ON_HOST=0 ;;
esac
if [[ $ON_HOST -eq 0 ]]; then
    [[ $MODE == cron ]] || say "$ME: not a Linux Docker host — on Docker Desktop, colima and WSL the SFU runs inside a VM this cannot probe, so there is nothing to guard here."
    # An admin's restart did not happen: 69 so the agent reports it as failed
    # rather than done. Every other mode has simply nothing to check.
    [[ $MODE == restart ]] && exit 69
    exit 0
fi
if [[ "$(id -u)" != 0 && $MODE != status && $MODE != dry ]]; then
    say "$ME: run this as root (sudo): it restarts a container and shares its state with root's cron job."
    exit 77
fi

# ── Settings ────────────────────────────────────────────────────────────────
# KEY → its value in .env: the last assignment wins, as in compose; quotes and
# an unquoted trailing comment are stripped.
env_get() {
    local v
    v="$(grep -E "^[[:space:]]*$1=" "$ROOT/.env" 2>/dev/null | tail -1)" || true
    v="${v#*=}"
    v="${v%$'\r'}"
    case "$v" in
        \"*) v="${v#\"}"; v="${v%%\"*}" ;;
        \'*) v="${v#\'}"; v="${v%%\'*}" ;;
        *) v="$(printf '%s' "$v" | sed -E 's/[[:space:]]+#.*$//; s/[[:space:]]+$//')" ;;
    esac
    printf '%s' "$v"
}
# KEY → 0 when it is set to something non-empty. For the secret: the value is
# tested, never kept.
env_set() { [[ -n "$(env_get "$1")" ]]; }

APPDATA="$(env_get APPDATA_PATH)"
APPDATA="${APPDATA:-/mnt/user/appdata/zekktris}"
[[ "$APPDATA" == /* ]] || APPDATA="$ROOT/${APPDATA#./}"
CONTROL="$APPDATA/control"
STATUS_DIR="$CONTROL/status"
STATUS_FILE="$STATUS_DIR/livekit.json"
EVENTS="$STATUS_DIR/livekit-events.log"

# Settings problems are reported, never fatal: a typo must not switch the
# guard off.
NOTES=()
RE_DAYS='^[0-9]{1,4}(\.[0-9]{1,4})?$'
RE_WINDOW='^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)-(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$'
RE_INT='^[0-9]{1,7}$'
GUARD_MODE="${LIVEKIT_GUARD:-$(env_get LIVEKIT_GUARD)}"
GUARD_MODE="$(printf '%s' "$GUARD_MODE" | tr '[:upper:]' '[:lower:]')"
case "$GUARD_MODE" in
    on|report|off) ;;
    "") GUARD_MODE=on ;;
    *) NOTES+=("LIVEKIT_GUARD=$GUARD_MODE is not on, report or off — using on"); GUARD_MODE=on ;;
esac
EVERY_DAYS="${LIVEKIT_RESTART_EVERY_DAYS:-$(env_get LIVEKIT_RESTART_EVERY_DAYS)}"
EVERY_DAYS="${EVERY_DAYS:-7}"
if [[ ! "$EVERY_DAYS" =~ $RE_DAYS ]]; then
    NOTES+=("LIVEKIT_RESTART_EVERY_DAYS=$EVERY_DAYS is not a number of days — using 7")
    EVERY_DAYS=7
fi
EVERY_SECS="$(awk -v d="$EVERY_DAYS" 'BEGIN { printf "%d", d * 86400 }')"
WINDOW="${LIVEKIT_RESTART_WINDOW:-$(env_get LIVEKIT_RESTART_WINDOW)}"
WINDOW="${WINDOW:-05:00-06:00}"
if [[ ! "$WINDOW" =~ $RE_WINDOW ]]; then
    NOTES+=("LIVEKIT_RESTART_WINDOW=$WINDOW is not HH:MM-HH:MM — using 05:00-06:00")
    WINDOW=05:00-06:00
fi
RSS_LIMIT="${LIVEKIT_RESTART_RSS_MB:-$(env_get LIVEKIT_RESTART_RSS_MB)}"
RSS_LIMIT="${RSS_LIMIT:-1024}"
if [[ ! "$RSS_LIMIT" =~ $RE_INT ]]; then
    NOTES+=("LIVEKIT_RESTART_RSS_MB=$RSS_LIMIT is not a whole number of MB — using 1024")
    RSS_LIMIT=1024
fi
TZ_NAME="$(date +%Z | tr -cd 'A-Za-z0-9+_/-')"
TZ_OFFSET="$(date +%z | tr -cd '0-9+-')"

# ── The status file (shared with the api through the control folder) ───────
# shellcheck source=scripts/lib/livekit-status.sh
. "$ROOT/scripts/lib/livekit-status.sh"

print_status() {
    local j="$LKS_JSON" v up at sk adv due blk
    say "LiveKit guard — last check $(lk_dur "${LKS_AGE:-0}") ago ($(lk_local "$(lk_str "$j" checkedAt)"))"
    if [[ -n "${LKS_AGE:-}" ]] && (( LKS_AGE > 900 )); then
        say "  ! over 15 minutes ago: the guard is not running (cron gone after an Unraid reboot? sudo ./scripts/doctor.sh --fix)"
    fi
    sk="$(lk_str "$j" skipped)"
    say "  health:     $(lk_str "$j" health)${sk:+ — the check was skipped: $sk}   (LIVEKIT_GUARD=$(lk_str "$j" guard))"
    adv="$(lk_str "$j" advice)"
    [[ -n "$adv" ]] && say "  advice:     $adv"
    v="$(lk_str "$j" container)"
    up="$(lk_num "$j" uptimeSec)"
    [[ -n "$up" ]] && v="$v, up $(lk_dur "$up")"
    [[ -n "$(lk_num "$j" rssMb)" ]] && v="$v, $(lk_num "$j" rssMb) MB, $(lk_num "$j" threads) threads, $(lk_num "$j" openFiles) open files"
    say "  container:  ${v:-?}; Docker health: $(lk_str "$j" dockerHealth)"
    say "  probes:     host $(lk_str "$j" host) · proxy $(lk_str "$j" proxy) · api $(lk_str "$j" api)"
    if [[ "$(lk_bool "$j" known)" == true ]]; then
        say "  calls:      $(lk_num "$j" participants) in $(lk_num "$j" rooms) room(s); $(lk_num "$j" recentJoins) join(s) in the last 10 min"
    else
        say "  calls:      unknown (the api's voice-health check did not answer)"
    fi
    say "  WAN:        $(lk_str "$j" wan)"
    v="$(lk_num "$j" restarts24h) in 24 h ($(lk_num "$j" autoRestarts24h) automatic)"
    at="$(lk_str "$j" at)"
    if [[ -n "$at" ]]; then
        v="$v; last $(lk_local "$at") ($(lk_str "$j" reason)"
        if [[ "$(lk_bool "$j" ok)" == true ]]; then v="$v, came back)"; else v="$v, did NOT come back)"; fi
    fi
    say "  restarts:   $v"
    [[ "$(lk_bool "$j" gaveUp)" == true ]] && say "  GAVE UP:    until $(lk_local "$(lk_str "$j" gaveUpUntil)") — fix the cause, then: sudo bash $SELF --reset"
    due="$(lk_bool "$j" due)"
    blk="$(lk_str "$j" blockedBy)"
    v="every $(lk_num "$j" everyDays) days in $(lk_str "$j" window) $(lk_str "$j" tz) (UTC$(lk_str "$j" utcOffset)); "
    if [[ "$due" == true ]]; then
        v="${v}DUE ($(lk_str "$j" dueReason))${blk:+, held: $blk}"
    elif [[ -n "$(lk_str "$j" dueAt)" ]]; then
        v="${v}not due until $(lk_local "$(lk_str "$j" dueAt)")"
    else
        v="${v}not due"
    fi
    [[ "$(lk_bool "$j" overdue)" == true ]] && v="$v — OVERDUE"
    say "  preventive: $v"
    say "  files:      $STATUS_FILE"
    say "              $EVENTS"
    say "              /var/log/zk-livekit.log"
}
if [[ $MODE == status ]]; then
    if ! lk_status_read "$STATUS_FILE"; then
        say "No LiveKit guard status yet ($STATUS_FILE)."
        say "It appears after the first check: sudo bash $SELF --once (or sudo ./scripts/doctor.sh --fix, which also schedules it)."
        exit 1
    fi
    print_status
    exit 0
fi

# ── State between checks ────────────────────────────────────────────────────
S_HARD=0; S_SOFT=0; S_PATH=0; S_PATH_SIG=""; S_PATH_RESTART_SIG=""; S_PATH_STUCK=0
S_LAST_BUSY=0; S_IDLE_SINCE=0; S_LAST_OBS=0; S_DOCKER_RC=""
S_HISTORY=""; S_LAST_AT=0; S_LAST_REASON=""; S_LAST_OK=1
S_GAVE_UP_AT=0; S_WAN_PAIR=""; S_LOG_KEY=""; S_HEARTBEAT=""; S_BLOCK_NIGHT=""

# Parsed, never sourced: root reads this every five minutes, so only known
# keys with values of the expected shape are taken.
load_state() {
    [[ -f "$STATE_FILE" && ! -L "$STATE_FILE" ]] || return 0
    # history's length is checked apart from its pattern: musl's regex (Alpine)
    # caps a repeat count at 255, so {0,800} did not even compile there, and
    # every saved restart was dropped — the budget forgot them all.
    local k v re_n='^[0-9]{1,12}$' re_code='^[a-z:-]{0,40}$' re_hist='^[0-9a-z:,-]*$'
    local re_pair='^[0-9.>]{0,40}$' re_key='^[a-z0-9|:-]{0,200}$' re_day='^[0-9-]{0,10}$'
    while IFS='=' read -r k v; do
        case "$k" in
            hard|soft|path|pathStuck|lastRestartOk|lastBusyAt|idleSince|lastObservedAt|lastRestartAt|gaveUpAt|dockerRestartCount)
                [[ "$v" =~ $re_n ]] || continue ;;
            pathSig|pathRestartSig|lastRestartReason) [[ "$v" =~ $re_code ]] || continue ;;
            history) [[ "$v" =~ $re_hist && ${#v} -le 800 ]] || continue ;;
            wanPair) [[ "$v" =~ $re_pair ]] || continue ;;
            logKey) [[ "$v" =~ $re_key ]] || continue ;;
            heartbeatDay|blockNight) [[ "$v" =~ $re_day ]] || continue ;;
            *) continue ;;
        esac
        case "$k" in
            hard) S_HARD=$v ;;
            soft) S_SOFT=$v ;;
            path) S_PATH=$v ;;
            pathSig) S_PATH_SIG=$v ;;
            pathRestartSig) S_PATH_RESTART_SIG=$v ;;
            pathStuck) S_PATH_STUCK=$v ;;
            lastBusyAt) S_LAST_BUSY=$v ;;
            idleSince) S_IDLE_SINCE=$v ;;
            lastObservedAt) S_LAST_OBS=$v ;;
            dockerRestartCount) S_DOCKER_RC=$v ;;
            history) S_HISTORY=$v ;;
            lastRestartAt) S_LAST_AT=$v ;;
            lastRestartReason) S_LAST_REASON=$v ;;
            lastRestartOk) S_LAST_OK=$v ;;
            gaveUpAt) S_GAVE_UP_AT=$v ;;
            wanPair) S_WAN_PAIR=$v ;;
            logKey) S_LOG_KEY=$v ;;
            heartbeatDay) S_HEARTBEAT=$v ;;
            blockNight) S_BLOCK_NIGHT=$v ;;
        esac
    done < "$STATE_FILE"
}

# Written beside the file and renamed over it: a crash mid-write leaves the
# old state, and a symlink planted in its place is replaced, not followed.
save_state() {
    [[ $MODE == dry ]] && return 0
    local tmp
    tmp="$(mktemp "$STATE_FILE.XXXXXX" 2>/dev/null)" || { logl "ERROR: cannot write $STATE_FILE"; return 1; }
    {
        printf 'hard=%s\nsoft=%s\npath=%s\npathSig=%s\npathRestartSig=%s\npathStuck=%s\n' \
            "$S_HARD" "$S_SOFT" "$S_PATH" "$S_PATH_SIG" "$S_PATH_RESTART_SIG" "$S_PATH_STUCK"
        printf 'lastBusyAt=%s\nidleSince=%s\nlastObservedAt=%s\ndockerRestartCount=%s\n' \
            "$S_LAST_BUSY" "$S_IDLE_SINCE" "$S_LAST_OBS" "$S_DOCKER_RC"
        printf 'history=%s\nlastRestartAt=%s\nlastRestartReason=%s\nlastRestartOk=%s\ngaveUpAt=%s\n' \
            "$S_HISTORY" "$S_LAST_AT" "$S_LAST_REASON" "$S_LAST_OK" "$S_GAVE_UP_AT"
        printf 'wanPair=%s\nlogKey=%s\nheartbeatDay=%s\nblockNight=%s\n' \
            "$S_WAN_PAIR" "$S_LOG_KEY" "$S_HEARTBEAT" "$S_BLOCK_NIGHT"
    } > "$tmp" || { rm -f "$tmp"; return 1; }
    chmod 600 "$tmp" && mv -f "$tmp" "$STATE_FILE" && return 0
    rm -f "$tmp"
    return 1
}

# Atomic write of <file> from stdin (same reasons as save_state).
write_atomic() { # FILE MODE
    local tmp
    tmp="$(mktemp "$1.XXXXXX" 2>/dev/null)" || return 1
    if cat > "$tmp" && chmod "$2" "$tmp" && mv -f "$tmp" "$1"; then return 0; fi
    rm -f "$tmp"
    return 1
}

# ── Restart history: "<epoch>:<reason>,…" for the last 24 hours ─────────────
is_manual() { [[ "$1" == admin || "$1" == manual ]]; }
H_ALL=0; H_AUTO=0; H_LAST=0
hist_scan() {
    local e r kept="" entry
    H_ALL=0; H_AUTO=0; H_LAST=0
    for entry in ${S_HISTORY//,/ }; do
        e="${entry%%:*}"; r="${entry#*:}"
        [[ "$e" =~ ^[0-9]+$ ]] || continue
        (( NOW - e < 86400 )) || continue
        kept="${kept:+$kept,}$e:$r"
        H_ALL=$(( H_ALL + 1 ))
        is_manual "$r" || H_AUTO=$(( H_AUTO + 1 ))
        (( e > H_LAST )) && H_LAST=$e
    done
    S_HISTORY="$kept"
}
gave_up() { (( S_GAVE_UP_AT > 0 && NOW - S_GAVE_UP_AT < 86400 )); }
# Sets BUDGET to "" when an automatic restart may happen now, else to what
# stops it: gave-up, gap (30 min since the last one) or cap (4 today).
BUDGET=""
budget() {
    hist_scan
    BUDGET=""
    if gave_up; then BUDGET=gave-up
    elif (( H_LAST > 0 && NOW - H_LAST < MIN_GAP )); then BUDGET=gap
    elif (( H_AUTO >= DAY_CAP )); then BUDGET=cap
    fi
}

# ── Outputs ─────────────────────────────────────────────────────────────────
STATUS_OK=0
# The status folder is the api's to read and root's to write; agent.sh's
# rules for it apply here too. If it is not safe the checks still run —
# keeping voice up does not depend on the admin panel's view of it — but
# nothing is written there.
prepare_status_dir() {
    [[ -d "$APPDATA" ]] || return 0
    mkdir -p "$STATUS_DIR" 2>/dev/null || return 0
    # shellcheck source=scripts/lib/control-dir.sh
    . "$ROOT/scripts/lib/control-dir.sh"
    ZK_WHO=$ME control_dir_secure "$CONTROL" "$STATUS_DIR" && STATUS_OK=1
}

# A line for the durable events log (and, from cron, the /var/log one).
# Never an address or a key: the api can read this folder.
event() {
    local line
    line="$(iso "$NOW") $*"
    case $MODE in
        dry) say "  (would record) $line"; return 0 ;;
        cron|once) logl "$*" ;;
    esac
    [[ $STATUS_OK -eq 1 ]] || return 0
    if [[ -f "$EVENTS" ]] && (( $(stat -c %s "$EVENTS" 2>/dev/null || echo 0) > EVENTS_MAX )); then
        mv -f "$EVENTS" "$EVENTS.1" 2>/dev/null
    fi
    printf '%s\n' "$line" >> "$EVENTS" && chmod 644 "$EVENTS" 2>/dev/null
}

json_esc() { local s="${1//\\/\\\\}"; s="${s//\"/\\\"}"; printf '%s' "$s" | tr -d '\000-\037'; }
js() { if [[ -n "${1:-}" ]]; then printf '"%s"' "$(json_esc "$1")"; else printf null; fi; }
jn() { if [[ "${1:-}" =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; then printf '%s' "$1"; else printf null; fi; }
jb() { case "${1:-}" in true|1) printf true ;; false|0) printf false ;; *) printf null ;; esac; }
jt() { if [[ "${1:-}" =~ ^[0-9]+$ ]] && (( $1 > 0 )); then js "$(iso "$1")"; else printf null; fi; }

# ── This check's findings ───────────────────────────────────────────────────
HEALTH=unknown; SKIPPED=""; ACTION=none; ACTION_REASON=""; ADVICE=""
C_STATE=""; C_RESTARTING=false; C_STARTED=""; C_STARTED_EPOCH=""; C_UPTIME=""
C_DOCKER_RC=""; C_OOM=""; C_PID=""; C_HEALTH=""; P_RUNNING=0; A_RUNNING=0
RSS_MB=""; THREADS=""; OPEN_FILES=""
LK_BIND=""; LK_EXTERNAL=true; PROBE_URL="http://127.0.0.1:7880/"
PROBE_HOST=skipped; PROBE_PROXY=skipped; PROBE_API=skipped
OCC_KNOWN=false; ROOMS=""; PARTICIPANTS=""; PUBLISHERS=""; VOICE_STATES=""; RECENT_JOINS=""
WAN=skipped; WAN_ADVERTISED=""; WAN_CURRENT=""
UPDATE_UNFINISHED=false
P_DUE=false; P_DUE_REASON=""; P_DUE_AT=""; P_OVERDUE=false; P_BLOCKED=""; P_IN_WINDOW=false; P_NEXT_WINDOW=""
WANT=""; RESTART_TOOK=""
TMPD="$(mktemp -d "${TMPDIR:-/tmp}/zk-guard.XXXXXX")" || exit 1
trap 'rm -rf "$TMPD"' EXIT

dk() { timeout 20 docker "$@"; }

status_json() {
    local last=null
    if (( S_LAST_AT > 0 )); then
        last="{\"at\":$(jt "$S_LAST_AT"),\"reason\":$(js "$S_LAST_REASON"),\"ok\":$(jb "$S_LAST_OK")}"
    fi
    local next_auto=""
    (( H_LAST > 0 && NOW - H_LAST < MIN_GAP )) && next_auto=$(( H_LAST + MIN_GAP ))
    local until=""
    gave_up && until=$(( S_GAVE_UP_AT + 86400 ))
    printf '{"version":1,"checkedAt":%s,"checkedAtEpoch":%s,"guard":%s,"health":%s,"skipped":%s,"action":%s,"actionReason":%s,"advice":%s,' \
        "$(jt "$NOW")" "$NOW" "$(js "$GUARD_MODE")" "$(js "$HEALTH")" "$(js "$SKIPPED")" "$(js "$ACTION")" "$(js "$ACTION_REASON")" "$(js "$ADVICE")"
    printf '"container":%s,"dockerHealth":%s,"startedAt":%s,"uptimeSec":%s,"dockerRestartCount":%s,"oomKilled":%s,"rssMb":%s,"threads":%s,"openFiles":%s,' \
        "$(js "$C_STATE")" "$(js "$C_HEALTH")" "$(jt "$C_STARTED_EPOCH")" "$(jn "$C_UPTIME")" "$(jn "$C_DOCKER_RC")" "$(jb "$C_OOM")" \
        "$(jn "$RSS_MB")" "$(jn "$THREADS")" "$(jn "$OPEN_FILES")"
    printf '"probes":{"host":%s,"proxy":%s,"api":%s},' "$(js "$PROBE_HOST")" "$(js "$PROBE_PROXY")" "$(js "$PROBE_API")"
    printf '"occupancy":{"known":%s,"rooms":%s,"participants":%s,"publishers":%s,"voiceStates":%s,"recentJoins":%s},' \
        "$(jb "$OCC_KNOWN")" "$(jn "$ROOMS")" "$(jn "$PARTICIPANTS")" "$(jn "$PUBLISHERS")" "$(jn "$VOICE_STATES")" "$(jn "$RECENT_JOINS")"
    printf '"lastBusyAt":%s,"idleSince":%s,"strikes":{"hard":%s,"soft":%s,"path":%s},"wan":%s,"updateUnfinished":%s,' \
        "$(jt "$S_LAST_BUSY")" "$(jt "$S_IDLE_SINCE")" "$S_HARD" "$S_SOFT" "$S_PATH" "$(js "$WAN")" "$(jb "$UPDATE_UNFINISHED")"
    printf '"lastRestart":%s,"restarts24h":%s,"autoRestarts24h":%s,"nextAutoRestartAt":%s,"gaveUp":%s,"gaveUpUntil":%s,' \
        "$last" "$H_ALL" "$H_AUTO" "$(jt "$next_auto")" "$(gave_up && echo true || echo false)" "$(jt "$until")"
    printf '"preventive":{"everyDays":%s,"rssLimitMb":%s,"window":%s,"tz":%s,"utcOffset":%s,"inWindow":%s,"due":%s,"dueReason":%s,"dueAt":%s,"overdue":%s,"blockedBy":%s,"nextWindowAt":%s}}\n' \
        "$(jn "$EVERY_DAYS")" "$(jn "$RSS_LIMIT")" "$(js "$WINDOW")" "$(js "$TZ_NAME")" "$(js "$TZ_OFFSET")" "$(jb "$P_IN_WINDOW")" \
        "$(jb "$P_DUE")" "$(js "$P_DUE_REASON")" "$(jt "$P_DUE_AT")" "$(jb "$P_OVERDUE")" "$(js "$P_BLOCKED")" "$(jt "$P_NEXT_WINDOW")"
}

# One line: what an operator reading /var/log/zk-livekit.log needs.
summary() {
    local s
    case "$HEALTH" in
        ok)         s="ok — answering" ;;
        starting)   s="starting — up ${C_UPTIME:-?}s, not answering yet" ;;
        degraded)   s="degraded — answering, but host:$PROBE_HOST proxy:$PROBE_PROXY api:$PROBE_API" ;;
        down)       s="DOWN — no answer on $PROBE_URL ($PROBE_HOST; $S_HARD failed check(s) in a row, a restart after $HARD_CHECKS)" ;;
        crash-loop) s="crash loop — Docker keeps restarting $CONTAINER; left to Docker (docker logs --tail 50 $CONTAINER)" ;;
        stopped)    s="$CONTAINER is $C_STATE — left alone (start it: docker compose up -d livekit)" ;;
        missing)    s="no $CONTAINER container (create it: docker compose up -d livekit)" ;;
        auth)       s="the api's LiveKit key/secret do not match the SFU's — apply .env: docker compose up -d livekit api" ;;
        path)       s="Caddy or the api cannot reach LiveKit though the host can (proxy:$PROBE_PROXY api:$PROBE_API)" ;;
        wan)        s="WAN address changed — LiveKit advertises $WAN_ADVERTISED, the WAN address is $WAN_CURRENT" ;;
        external)   s="LIVEKIT_WS_URL points at an external SFU — nothing to guard" ;;
        voice-off)  s="no LiveKit key/secret in .env — voice is off, nothing to guard" ;;
        disabled)   s="LIVEKIT_GUARD=off — not checking" ;;
        *)          s="check skipped: $(skip_text)" ;;
    esac
    if [[ $OCC_KNOWN == true ]]; then s="$s; $PARTICIPANTS in calls"; fi
    [[ -n "$C_UPTIME" && $HEALTH != starting ]] && s="$s; up $(dur "$C_UPTIME")"
    [[ -n "$RSS_MB" ]] && s="$s; ${RSS_MB} MB"
    case "$WAN" in
        changed) [[ $HEALTH == wan ]] || s="$s; WAN changed ($WAN_ADVERTISED → $WAN_CURRENT)" ;;
        persistent-mismatch) s="$s; STUN address differs from the HTTP-seen WAN address (remembered, not restarting for it)" ;;
        lookup-failed) s="$s; WAN lookup failed" ;;
    esac
    [[ $S_PATH_STUCK -eq 1 ]] && s="$s; a restart did not fix the proxy/api path — configuration (host.docker.internal must be the docker0 address LiveKit listens on)"
    [[ $GUARD_MODE == report && -n "$WANT" ]] && s="$s; report mode: would restart ($WANT)"
    [[ $ACTION == waiting ]] && s="$s; restart ($ACTION_REASON) waits for the 30-minute gap"
    gave_up && s="$s; GAVE UP until $(date -d "@$(( S_GAVE_UP_AT + 86400 ))" '+%a %H:%M') — fix the cause, then: bash $SELF --reset"
    [[ $UPDATE_UNFINISHED == true ]] && s="$s; an update did not finish (./scripts/update.sh finishes it)"
    local n
    for n in ${NOTES[@]+"${NOTES[@]}"}; do s="$s; settings: $n"; done
    printf '%s' "$s"
}
skip_text() {
    case "$SKIPPED" in
        paused) printf 'paused (%s exists)' "$CONTROL/paused" ;;
        agent-job) printf 'the host agent is running a job' ;;
        update-running) printf 'an update or restore is running' ;;
        docker-unavailable) printf 'docker is not answering' ;;
        *) printf '%s' "${SKIPPED:-unknown}" ;;
    esac
}

# Everything a check ends with: the log line (only on a change, or the day's
# heartbeat), the state, the status file.
finish() {
    hist_scan
    [[ "$C_DOCKER_RC" =~ ^[0-9]+$ ]] && S_DOCKER_RC=$C_DOCKER_RC
    local key today
    key="$HEALTH|$SKIPPED|$WAN|$(gave_up && echo gave-up)|$S_PATH_STUCK"
    today="$(local_day "$NOW")"
    if [[ $MODE == cron ]]; then
        if [[ "$key" != "$S_LOG_KEY" ]]; then
            logl "$(summary)"
            S_HEARTBEAT=$today
        elif [[ "$S_HEARTBEAT" != "$today" ]]; then
            logl "heartbeat: $(summary)"
            S_HEARTBEAT=$today
        fi
        S_LOG_KEY=$key
    elif [[ $MODE == once ]]; then
        logl "$(summary)"
        S_LOG_KEY=$key
    fi
    save_state
    if [[ $MODE == dry ]]; then
        say "  decision:   $(dry_decision)"
        say "  status it would write ($STATUS_FILE):"
        say "  $(status_json)"
    elif [[ $STATUS_OK -eq 1 ]]; then
        status_json | write_atomic "$STATUS_FILE" 644 || logl "ERROR: cannot write $STATUS_FILE"
    fi
}
dry_decision() {
    if [[ -n "$SKIPPED" ]]; then printf 'a real check would stop here: %s' "$(skip_text)"
    elif [[ $ACTION == restarted ]]; then printf 'would restart %s now (%s)' "$CONTAINER" "$ACTION_REASON"
    elif [[ $ACTION == waiting ]]; then printf 'would restart (%s), but the last restart was under 30 min ago' "$ACTION_REASON"
    elif [[ $ACTION == gave-up ]]; then printf 'would restart (%s), but it has given up for today' "$ACTION_REASON"
    elif [[ $ACTION == held ]]; then printf 'report mode: would restart (%s)' "$ACTION_REASON"
    else printf 'nothing to do (%s)' "$HEALTH"; fi
}

# ── Facts ───────────────────────────────────────────────────────────────────
gather_facts() {
    local fmt out name st rs sa rc oom pid hs
    fmt='{{.Name}}|{{.State.Status}}|{{.State.Restarting}}|{{.State.StartedAt}}|{{.RestartCount}}|{{.State.OOMKilled}}|{{.State.Pid}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}'
    out="$(dk inspect -f "$fmt" "$CONTAINER" "$PROXY" "$API" 2>"$TMPD/inspect.err")"
    C_STATE=missing; C_RESTARTING=false; C_STARTED=""; C_STARTED_EPOCH=""; C_UPTIME=""
    C_DOCKER_RC=""; C_OOM=""; C_PID=""; C_HEALTH=""; P_RUNNING=0; A_RUNNING=0
    RSS_MB=""; THREADS=""; OPEN_FILES=""
    if [[ -z "$out" ]] && ! grep -qi 'no such' "$TMPD/inspect.err" 2>/dev/null; then
        C_STATE=unknown   # docker itself failed; that is not "missing"
        return
    fi
    while IFS='|' read -r name st rs sa rc oom pid hs; do
        case "${name#/}" in
            "$CONTAINER") C_STATE=$st; C_RESTARTING=$rs; C_STARTED=$sa; C_DOCKER_RC=$rc; C_OOM=$oom; C_PID=$pid; C_HEALTH=$hs ;;
            "$PROXY") [[ $st == running ]] && P_RUNNING=1 ;;
            "$API") [[ $st == running ]] && A_RUNNING=1 ;;
        esac
    done <<< "$out"
    [[ $C_RESTARTING == true ]] && C_STATE=restarting
    [[ $C_STATE == running ]] || return 0
    C_STARTED_EPOCH="$(epoch_of "$C_STARTED")"
    [[ -n "$C_STARTED_EPOCH" ]] && C_UPTIME=$(( NOW - C_STARTED_EPOCH ))
    (( ${C_UPTIME:-0} < 0 )) && C_UPTIME=0
    # Host /proc: the container's PID 1 is livekit-server itself (the
    # entrypoint execs it). Memory and open files are what tell a slow leak
    # from a healthy SFU, and they are what LIVEKIT_RESTART_EVERY_DAYS can be
    # tuned from later.
    if [[ "$C_PID" =~ ^[1-9][0-9]*$ && -r "/proc/$C_PID/status" ]]; then
        RSS_MB="$(awk '/^VmRSS:/ { printf "%d", $2 / 1024 }' "/proc/$C_PID/status" 2>/dev/null)"
        THREADS="$(awk '/^Threads:/ { print $2 }' "/proc/$C_PID/status" 2>/dev/null)"
        OPEN_FILES="$(find "/proc/$C_PID/fd" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')"
        [[ "$OPEN_FILES" == 0 ]] && OPEN_FILES=""   # unreadable rather than none
    fi
}

# Where port 7880 listens and whether STUN is used, from the container's OWN
# environment: after an edit to .env that was not applied yet, .env would
# send the probe to an address the running SFU never bound — and the restart
# that follows would not apply it either (docker restart keeps the old
# environment), so it would loop until it gave up. Only these two variables
# are pulled out by the template; LIVEKIT_KEYS never leaves the daemon.
container_env() {
    local out line
    if out="$(dk inspect -f '{{range .Config.Env}}{{if eq (index (split . "=") 0) "LIVEKIT_BIND_ADDRESSES" "LIVEKIT_RTC_USE_EXTERNAL_IP"}}{{println .}}{{end}}{{end}}' "$CONTAINER" 2>/dev/null)"; then
        LK_BIND=""; LK_EXTERNAL=true
        while IFS= read -r line; do
            case "$line" in
                LIVEKIT_BIND_ADDRESSES=*) LK_BIND="${line#*=}" ;;
                LIVEKIT_RTC_USE_EXTERNAL_IP=*) LK_EXTERNAL="${line#*=}" ;;
            esac
        done <<< "$out"
    else
        LK_BIND="$(env_get LIVEKIT_BIND_ADDRESSES)"
        LK_EXTERNAL="$(env_get LIVEKIT_USE_EXTERNAL_IP)"
    fi
    case "$(printf '%s' "${LK_EXTERNAL:-true}" | tr '[:upper:]' '[:lower:]')" in
        false|0|no|off) LK_EXTERNAL=false ;;
        *) LK_EXTERNAL=true ;;
    esac
    # The first address ops/livekit-entrypoint.sh bound (it writes the same
    # choice to /tmp/zk-probe-url for the compose healthcheck). Default and
    # "all" both include 127.0.0.1.
    local first
    first="$(printf '%s' "$LK_BIND" | tr ',' ' ' | awk '{ print $1 }')"
    case "$first" in
        ""|all|0.0.0.0) first=127.0.0.1 ;;
        "::") first="[::1]" ;;
        *:*) first="[$first]" ;;
    esac
    PROBE_URL="http://$first:7880/"
}

# ── Probes ──────────────────────────────────────────────────────────────────
# One GET of LiveKit's own health endpoint: 200 "OK", or 406 "Not Ready" when
# its node stats are more than 4 s old.
probe_host_once() {
    local code rc
    code="$(curl -sS -m "${1:-5}" -o "$TMPD/body" -w '%{http_code}' "$PROBE_URL" 2>/dev/null)"
    rc=$?
    case $rc in
        0) ;;
        7) echo refused; return ;;
        28) echo timeout; return ;;
        *) echo error; return ;;
    esac
    case "$code" in
        200) if grep -q OK "$TMPD/body" 2>/dev/null; then echo ok; else echo unexpected; fi ;;
        406) echo not-ready ;;
        *) echo unexpected ;;
    esac
}
# Up to 3 tries 10 s apart; the first answer wins. Any HTTP answer means the
# process is alive (soft); only no answer at all, every time, is hard.
probe_host() {
    local i r saw406=0 sawhttp=0 last=error
    for (( i = 1; i <= TRIES; i++ )); do
        r="$(probe_host_once 5)"
        if [[ $r == ok ]]; then PROBE_HOST=ok; return; fi
        [[ $r == not-ready ]] && saw406=1
        [[ $r == unexpected ]] && sawhttp=1
        last=$r
        (( i < TRIES )) && nap "$TRY_GAP"
    done
    if (( saw406 )); then PROBE_HOST=not-ready
    elif (( sawhttp )); then PROBE_HOST=unexpected
    else PROBE_HOST=$last; fi
}

# Caddy's own path to it: what every browser's and app's signalling rides.
probe_proxy() {
    [[ $P_RUNNING -eq 1 ]] || { PROBE_PROXY=unavailable; return; }
    local out rc
    out="$(timeout 20 docker exec "$PROXY" wget -q -O - -T 5 http://host.docker.internal:7880/ 2>&1)"
    rc=$?
    if (( rc == 0 )); then PROBE_PROXY=ok; return; fi
    case "$out" in
        *"Connection refused"*) PROBE_PROXY=refused ;;
        *"timed out"*) PROBE_PROXY=timeout ;;
        *" 406"*) PROBE_PROXY=not-ready ;;
        *"server returned error"*) PROBE_PROXY=ok ;;   # it answered: the path works
        *"bad address"*) PROBE_PROXY=dns ;;            # host.docker.internal missing
        *"is not running"*|*"No such container"*|*"not found"*) PROBE_PROXY=unavailable ;;
        *) if (( rc == 124 || rc == 125 || rc == 126 || rc == 127 )); then PROBE_PROXY=unavailable; else PROBE_PROXY=error; fi ;;
    esac
}

# The api's path, its key/secret, and who is in a call: one JSON line from
# apps/api/scripts/voice-health.ts, run inside the api container so the
# LiveKit secret never appears on this host's command line. An api that is
# down, or an image too old to have the script, is "unavailable" — and then
# occupancy is unknown, so no preventive restart happens (fail-safe).
probe_api() {
    [[ $A_RUNNING -eq 1 ]] || { PROBE_API=unavailable; return; }
    local out line sfu
    out="$(timeout 25 docker exec -u node -w /app/apps/api -e LOG_LEVEL=warn "$API" \
        node --import tsx/esm scripts/voice-health.ts 2>/dev/null)"
    line="$(printf '%s\n' "$out" | grep -E '^[[:space:]]*\{.*"sfu"[[:space:]]*:' | tail -1)"
    if [[ -z "$line" ]]; then PROBE_API=unavailable; return; fi
    sfu="$(lk_str "$line" sfu)"
    case "$sfu" in
        ok|auth|refused|timeout|http5xx|error|unconfigured) PROBE_API=$sfu ;;
        *) PROBE_API=error ;;
    esac
    # The api has no key/secret although .env does: .env was edited and the
    # api not recreated since.
    [[ "$(lk_bool "$line" configured)" == false ]] && PROBE_API=unconfigured
    ROOMS="$(lk_num "$line" rooms)"
    PARTICIPANTS="$(lk_num "$line" participants)"
    PUBLISHERS="$(lk_num "$line" publishers)"
    VOICE_STATES="$(lk_num "$line" voiceStates)"
    RECENT_JOINS="$(lk_num "$line" recentJoins)"
    if [[ $PROBE_API == ok && "$PARTICIPANTS" =~ ^[0-9]+$ && "$RECENT_JOINS" =~ ^[0-9]+$ ]]; then
        OCC_KNOWN=true
    fi
}

# Busy = someone in a call, or a voice_states row joined in the last 10 min
# (twice the join token's 5-minute TTL — covers people still connecting).
# Older ghost rows never count: LiveKit's own participant count is the
# authority. Unknown occupancy breaks the quiet streak.
track_occupancy() {
    if [[ $OCC_KNOWN != true ]]; then S_IDLE_SINCE=0; return; fi
    if (( PARTICIPANTS > 0 || RECENT_JOINS > 0 )); then
        S_LAST_BUSY=$NOW; S_IDLE_SINCE=0
    elif (( S_IDLE_SINCE == 0 )) || (( S_LAST_OBS > 0 && NOW - S_LAST_OBS > IDLE_FOR )); then
        # Quiet starts now — also after a gap with no observation at all,
        # since nobody can say what happened in it.
        S_IDLE_SINCE=$NOW
    fi
    S_LAST_OBS=$NOW
}

# ── WAN address ─────────────────────────────────────────────────────────────
is_ipv4() { [[ "${1:-}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }
# The externalIP of this start's "found external IP via STUN" line. --since
# keeps an earlier start's line (the log survives a restart) from answering.
stun_ip_since() {
    dk logs --since "$1" "$CONTAINER" 2>&1 \
        | grep -o '"externalIP": "[0-9.]*"' | grep -oE '[0-9]+(\.[0-9]+){3}' | tail -1
}
# THE LOG IS NOT A DURABLE SOURCE: LiveKit prints the line once, and compose
# rotates the logs (10 MB × 5), so on a busy server it is gone within days.
# It is read only while it is fresh — when the container has started since
# the file was written, the only moment the address can change.
advertised_ip() {
    local st="" ip="" found
    if [[ -f "$WAN_STATE" ]]; then read -r st ip < "$WAN_STATE" || true; fi
    if [[ "$st" == "$C_STARTED" ]] && is_ipv4 "$ip"; then printf '%s' "$ip"; return 0; fi
    found="$(stun_ip_since "$C_STARTED")"
    is_ipv4 "$found" || return 1
    remember_advertised "$C_STARTED" "$found"
    printf '%s' "$found"
}
remember_advertised() {
    [[ $MODE == dry ]] && return 0
    printf '%s %s\n' "$1" "$2" | write_atomic "$WAN_STATE" 644 || true
}
# Two independent services must AGREE: one flaky answer (a captive portal, a
# CDN's own address) would otherwise drop every call for nothing.
current_wan_ip() {
    local a b
    a="$(curl -4 -fsS -m 10 https://api.ipify.org 2>/dev/null | tr -d '[:space:]')"
    is_ipv4 "$a" || return 1
    b="$(curl -4 -fsS -m 10 https://ifconfig.me/ip 2>/dev/null | tr -d '[:space:]')"
    is_ipv4 "$b" || return 1
    [[ "$a" == "$b" ]] || return 1
    printf '%s' "$a"
}
check_wan() {
    if [[ $LK_EXTERNAL != true ]]; then WAN=not-used; return; fi
    if ! WAN_ADVERTISED="$(advertised_ip)"; then
        # Just started and not logged yet, or the line rotated away before
        # anything recorded it; the next start records it.
        WAN=unknown; return
    fi
    if ! WAN_CURRENT="$(current_wan_ip)"; then WAN=lookup-failed; return; fi
    if [[ "$WAN_ADVERTISED" == "$WAN_CURRENT" ]]; then WAN=ok
    elif [[ "$S_WAN_PAIR" == "$WAN_ADVERTISED>$WAN_CURRENT" ]]; then WAN=persistent-mismatch
    else WAN=changed; fi
}

# ── Weekly (preventive) restart ─────────────────────────────────────────────
minutes_of() { local h="${1%%:*}" m="${1##*:}"; echo $(( 10#$h * 60 + 10#$m )); }
window_eval() {
    local start end nowm today tomorrow
    P_IN_WINDOW=false; P_NEXT_WINDOW=""
    start="$(minutes_of "${WINDOW%%-*}")"
    end="$(minutes_of "${WINDOW##*-}")"
    nowm="$(minutes_of "$(date -d "@$NOW" +%H:%M)")"
    if (( start == end )); then P_IN_WINDOW=true
    elif (( start < end )); then (( nowm >= start && nowm < end )) && P_IN_WINDOW=true
    else (( nowm >= start || nowm < end )) && P_IN_WINDOW=true
    fi
    # When the window next opens (now, if it is open), in host-local time.
    today="$(date -d "$(date -d "@$NOW" +%F) ${WINDOW%%-*}" +%s 2>/dev/null)"
    tomorrow="$(date -d "$(date -d "@$(( NOW + 86400 ))" +%F) ${WINDOW%%-*}" +%s 2>/dev/null)"
    if [[ $P_IN_WINDOW == true ]]; then P_NEXT_WINDOW=$NOW
    elif [[ -n "$today" ]] && (( today > NOW )); then P_NEXT_WINDOW=$today
    else P_NEXT_WINDOW=${tomorrow:-}; fi
}
config_changed_since_start() {
    local f m
    [[ -n "$C_STARTED_EPOCH" ]] || return 1
    for f in "$ROOT/ops/livekit.yaml" "$ROOT/ops/livekit-entrypoint.sh"; do
        m="$(stat -c %Y "$f" 2>/dev/null)" || continue
        (( m > C_STARTED_EPOCH )) && return 0
    done
    return 1
}
preventive_eval() {
    window_eval
    [[ $C_STATE == running && -n "$C_UPTIME" ]] || return 0
    (( EVERY_SECS > 0 )) && P_DUE_AT=$(( C_STARTED_EPOCH + EVERY_SECS ))
    if (( EVERY_SECS > 0 && C_UPTIME >= EVERY_SECS )); then
        P_DUE=true; P_DUE_REASON=uptime
    elif (( RSS_LIMIT > 0 )) && [[ $OCC_KNOWN == true && -n "$RSS_MB" ]] && (( PARTICIPANTS == 0 && RSS_MB > RSS_LIMIT )); then
        # Memory counts only while idle: a busy SFU legitimately holds more.
        P_DUE=true; P_DUE_REASON=memory
    fi
    (( EVERY_SECS > 0 && C_UPTIME > 2 * EVERY_SECS )) && P_OVERDUE=true
    [[ $P_DUE == true ]] || return 0
    if [[ $GUARD_MODE != on ]]; then P_BLOCKED=report-only
    elif [[ $P_IN_WINDOW != true ]]; then P_BLOCKED=outside-window
    elif gave_up; then P_BLOCKED=gave-up
    elif [[ $PROBE_HOST != ok ]] || (( C_UPTIME < GRACE )); then P_BLOCKED=unhealthy
    elif [[ $OCC_KNOWN != true ]]; then P_BLOCKED=occupancy-unknown
    elif (( PARTICIPANTS > 0 )); then P_BLOCKED=participants
    elif (( RECENT_JOINS > 0 )); then P_BLOCKED=recent-joins
    elif (( S_IDLE_SINCE == 0 || NOW - S_IDLE_SINCE < IDLE_FOR )); then P_BLOCKED=recently-busy
    elif config_changed_since_start; then P_BLOCKED=config-changed; ADVICE="${ADVICE:-apply-config}"
    else
        budget
        [[ -n "$BUDGET" ]] && P_BLOCKED=budget
    fi
    note_preventive_held
    return 0
}
# Inside the window the first hold of the night is worth a durable line: it is
# how an operator learns the weekly restart keeps being skipped.
note_preventive_held() {
    [[ -n "$P_BLOCKED" && $P_BLOCKED != outside-window && $P_IN_WINDOW == true ]] || return 0
    local night
    night="$(local_day "$NOW")"
    if [[ "$S_BLOCK_NIGHT" != "$night" ]]; then
        event "preventive-held reason=$P_DUE_REASON blockedBy=$P_BLOCKED uptime=$(dur "$C_UPTIME")"
        S_BLOCK_NIGHT=$night
    fi
}
# The idle reading preventive_eval went by was taken before the WAN lookups
# (seconds, up to ~40 s with slow lookups and a log read), and a call that
# starts in that gap would be dropped by a restart nobody needed. So: ask the
# api once more, right before restarting. Anything but "still nobody, and
# nobody joining" holds it, as preventive_eval would have — a later check in
# the window tries again.
preventive_still_idle() {
    OCC_KNOWN=false; probe_api
    track_occupancy
    if [[ $OCC_KNOWN != true ]]; then P_BLOCKED=occupancy-unknown
    elif (( PARTICIPANTS > 0 )); then P_BLOCKED=participants
    elif (( RECENT_JOINS > 0 )); then P_BLOCKED=recent-joins
    else return 0; fi
    WANT=""; ACTION_REASON=""
    note_preventive_held
    return 1
}

# ── Health, strikes and the decision ────────────────────────────────────────
health_eval() {
    ADVICE=""
    case "$C_STATE" in
        running) ;;
        missing) HEALTH=missing; ADVICE="start-livekit"; return ;;
        restarting) HEALTH=crash-loop; ADVICE="check-logs"; return ;;
        unknown) HEALTH=unknown; SKIPPED=docker-unavailable; return ;;
        *) HEALTH=stopped; ADVICE="start-livekit"; return ;;
    esac
    case "$PROBE_HOST" in
        refused|timeout|error) HEALTH=down ;;
        *)
            if [[ $PROBE_API == auth || $PROBE_API == unconfigured ]]; then HEALTH=auth; ADVICE="apply-env"
            elif path_failure; then HEALTH=path
            elif [[ $PROBE_HOST != ok || $PROBE_PROXY == dns || $PROBE_PROXY == error || $PROBE_API == http5xx || $PROBE_API == error ]]; then HEALTH=degraded
            elif [[ $WAN == changed ]]; then HEALTH=wan
            else HEALTH=ok; fi ;;
    esac
    [[ $S_PATH_STUCK -eq 1 ]] && ADVICE="check-network"
    if (( ${C_UPTIME:-0} < GRACE )) && [[ $HEALTH != ok ]]; then
        HEALTH=starting
        # A fresh start that Docker made (its restart count went up) is the
        # process crashing, not starting.
        if [[ "$S_DOCKER_RC" =~ ^[0-9]+$ && "$C_DOCKER_RC" =~ ^[0-9]+$ ]] && (( C_DOCKER_RC > S_DOCKER_RC )); then
            HEALTH=crash-loop; ADVICE="check-logs"
        fi
    fi
    gave_up && ADVICE="${ADVICE:-reset-guard}"
    return 0
}
# The proxy or the api cannot connect at all while the host can.
path_failure() {
    [[ $PROBE_HOST == ok ]] || return 1
    [[ $PROBE_PROXY == refused || $PROBE_PROXY == timeout || $PROBE_API == refused || $PROBE_API == timeout ]]
}
path_signature() {
    local sig=""
    [[ $PROBE_PROXY == refused || $PROBE_PROXY == timeout ]] && sig="proxy-$PROBE_PROXY"
    [[ $PROBE_API == refused || $PROBE_API == timeout ]] && sig="${sig:+$sig:}api-$PROBE_API"
    printf '%s' "$sig"
}

count_strikes() {
    if [[ $C_STATE != running ]] || (( ${C_UPTIME:-0} < GRACE )); then
        # Nothing to strike: a fresh start or a container that is not running
        # starts the count again.
        S_HARD=0; S_SOFT=0; S_PATH=0
        return
    fi
    case "$PROBE_HOST" in refused|timeout|error) S_HARD=$(( S_HARD + 1 )) ;; *) S_HARD=0 ;; esac
    [[ $PROBE_HOST == not-ready ]] && S_SOFT=$(( S_SOFT + 1 )) || S_SOFT=0
    if path_failure; then
        local sig
        sig="$(path_signature)"
        if [[ "$sig" == "$S_PATH_SIG" ]]; then S_PATH=$(( S_PATH + 1 )); else S_PATH=1; S_PATH_SIG=$sig; fi
    elif [[ $PROBE_HOST == ok && $PROBE_PROXY != refused && $PROBE_PROXY != timeout ]]; then
        # The path works again: a later failure is a new incident.
        S_PATH=0; S_PATH_SIG=""; S_PATH_RESTART_SIG=""; S_PATH_STUCK=0
    fi
}

decide() {
    WANT=""
    [[ $C_STATE == running ]] && (( ${C_UPTIME:-0} >= GRACE )) || return 0
    if (( S_HARD >= HARD_CHECKS )); then WANT=down
    elif (( S_SOFT >= SOFT_CHECKS_MAX )); then WANT=not-ready
    elif (( S_SOFT >= SOFT_CHECKS )) && [[ $OCC_KNOWN == true ]] && (( PARTICIPANTS == 0 && RECENT_JOINS == 0 )); then WANT=not-ready
    elif (( S_PATH >= PATH_CHECKS )); then
        if [[ -n "$S_PATH_RESTART_SIG" && "$S_PATH_RESTART_SIG" == "$S_PATH_SIG" ]]; then
            if [[ $S_PATH_STUCK -ne 1 ]]; then
                S_PATH_STUCK=1
                ADVICE="check-network"
                event "path-stuck failure=$S_PATH_SIG — a restart did not fix it; this is configuration, not restarting again"
            fi
        else
            WANT=path
        fi
    elif [[ $WAN == changed ]]; then WANT=wan
    elif [[ $P_DUE == true && -z "$P_BLOCKED" ]]; then WANT=preventive
    fi
}

# ── Restarting ──────────────────────────────────────────────────────────────
# docker restart -t 5: LiveKit drains for the whole stop timeout while anyone
# is connected, so the default 10 s would only lengthen the outage. Then it
# waits up to 60 s for an answer on :7880 and (with STUN) for this start's
# discovered address. Returns 0 back and answering, 1 restart failed, 2
# restarted but not answering in time.
restart_sfu() {
    local reason="$1" rc i ok=0 stun="" t0 took applied=0
    RESTART_TOOK=""
    config_changed_since_start && applied=1
    ACTION_REASON=$reason
    if [[ $MODE == dry ]]; then ACTION=restarted; return 0; fi
    t0=$(date +%s)
    timeout 90 docker restart -t 5 "$CONTAINER" >/dev/null 2>&1
    rc=$?
    S_HISTORY="${S_HISTORY:+$S_HISTORY,}$NOW:$reason"
    S_LAST_AT=$NOW; S_LAST_REASON=$reason
    S_HARD=0; S_SOFT=0; S_PATH=0
    [[ $reason == path ]] && S_PATH_RESTART_SIG=$S_PATH_SIG
    if (( rc != 0 )); then
        S_LAST_OK=0; ACTION=restart-failed
        event "restart-failed reason=$reason exit=$rc"
        return 1
    fi
    ACTION=restarted
    # 60 seconds by the clock as well as by count: with a slow Docker each
    # look can take its full timeout, and this holds the lock meanwhile.
    local t1
    t1=$(date +%s)
    for (( i = 0; i < 30; i++ )); do
        gather_facts
        if [[ $C_STATE == running && "$(probe_host_once 3)" == ok ]]; then
            if [[ $LK_EXTERNAL != true ]]; then ok=1; break; fi
            stun="$(stun_ip_since "$C_STARTED")"
            if is_ipv4 "$stun"; then ok=1; break; fi
        fi
        (( $(date +%s) - t1 >= 60 )) && break
        nap 2
    done
    took=$(( $(date +%s) - t0 ))
    RESTART_TOOK=$took
    # From this start's own log, never "what it will probably advertise": on a
    # multi-WAN or CGNAT link those differ, and assuming would hide it.
    is_ipv4 "$stun" && remember_advertised "$C_STARTED" "$stun"
    if [[ $ok -eq 1 ]]; then
        S_LAST_OK=1
        event "restarted reason=$reason took=${took}s"
    else
        S_LAST_OK=0
        event "restarted reason=$reason but it was not answering after ${took}s"
    fi
    (( applied )) && event "note: that restart applied edits to ops/livekit.yaml or ops/livekit-entrypoint.sh made since its previous start"
    if is_ipv4 "$stun" && is_ipv4 "$WAN_CURRENT"; then
        if [[ "$stun" == "$WAN_CURRENT" ]]; then
            WAN=ok
        elif [[ $reason == wan ]]; then
            # STUN finds the same "wrong" address again after a fresh start:
            # this link reaches STUN and the HTTP lookups by different routes.
            # Restarting would never fix it, so this pair is never acted on
            # again (a different pair re-arms the rule).
            S_WAN_PAIR="$stun>$WAN_CURRENT"
            WAN=persistent-mismatch
            event "wan-persistent-mismatch — STUN still finds a different address than the WAN lookups after a fresh start (multi-WAN or CGNAT?); not restarting for this pair again"
            [[ $MODE == cron || $MODE == once ]] && logl "(the pair: STUN $stun, HTTP $WAN_CURRENT)"
        else
            WAN=changed
        fi
    fi
    (( ok )) && return 0
    return 2
}

# After a restart, look again so the status says how it came back.
recheck_after_restart() {
    [[ $MODE == dry ]] && return 0
    gather_facts
    if [[ $C_STATE == running ]]; then
        PROBE_HOST="$(probe_host_once 5)"
        probe_proxy
        OCC_KNOWN=false; probe_api
    fi
    # The new start's address, compared again: the status should not say
    # "skipped" for the WAN just because the restart was for something else.
    if [[ $PROBE_HOST == ok && ( $WAN == skipped || -z "$WAN_CURRENT" ) ]]; then check_wan; fi
    health_eval
    window_eval
}

# ── The check ───────────────────────────────────────────────────────────────
# lock_wait <seconds> <flock target…> → 0 locked, 1 still held at the deadline,
# 2 flock failed some other way. `flock -w` in a one-second loop of `flock -n`:
# busybox flock (Alpine-style hosts) has no -w and answers it with a usage
# error and exit 1 — the code of a held lock — so a check that used -w found
# the agent "busy" forever and --once / --restart-now always timed out.
lock_wait() {
    local secs="$1" rc
    shift
    while :; do
        flock -n "$@" 2>/dev/null
        rc=$?
        (( rc == 0 )) && return 0
        (( rc == 1 )) || return 2
        (( secs-- > 0 )) || return 1
        sleep 1
    done
}
take_lock() {
    exec 8>>"$LOCK_FILE" || { say "$ME: cannot open $LOCK_FILE"; exit 1; }
    if [[ $MODE == cron ]]; then
        flock -n 8 || exit 0   # the previous check is still running; it reports
    else
        lock_wait 120 8
        case $? in
            0) ;;
            1) say "$ME: another check held the lock for 2 minutes — try again shortly"; exit 75 ;;
            *) say "$ME: cannot lock $LOCK_FILE (flock failed)"; exit 1 ;;
        esac
    fi
}

if [[ $MODE == reset ]]; then
    take_lock
    prepare_status_dir
    load_state
    hist_scan
    say "Cleared: strikes (down $S_HARD, not-ready $S_SOFT, path $S_PATH$( (( S_PATH_STUCK )) && echo ', path stuck')), $H_ALL restart(s) from the last 24 h$(gave_up && echo ', the gave-up state')${S_WAN_PAIR:+, a remembered WAN mismatch}."
    S_HARD=0; S_SOFT=0; S_PATH=0; S_PATH_SIG=""; S_PATH_RESTART_SIG=""; S_PATH_STUCK=0
    S_HISTORY=""; S_GAVE_UP_AT=0; S_WAN_PAIR=""; S_LOG_KEY=""
    save_state || { say "Could not write $STATE_FILE."; exit 1; }
    event "reset by $(id -un) — strikes, restart budget, gave-up and remembered WAN mismatch cleared"
    say "The next check (within 5 minutes) starts from a clean slate."
    exit 0
fi

[[ $MODE == dry ]] || { take_lock; prepare_status_dir; }
load_state
if (( S_GAVE_UP_AT > 0 )) && ! gave_up; then
    S_GAVE_UP_AT=0
    event "gave-up-cleared — a day has passed; automatic restarts are allowed again"
fi
hist_scan

if [[ $MODE == dry ]]; then
    say "LiveKit guard — dry run: nothing is restarted or written."
    say "  settings:   LIVEKIT_GUARD=$GUARD_MODE; weekly: every $EVERY_DAYS days in $WINDOW $TZ_NAME (UTC$TZ_OFFSET); idle memory limit ${RSS_LIMIT} MB"
    for n in ${NOTES[@]+"${NOTES[@]}"}; do say "  ! $n"; done
fi

# What there is to guard at all.
if [[ -n "$(env_get LIVEKIT_WS_URL)" ]]; then
    HEALTH=external
    [[ $MODE == restart ]] && { say "This server uses an external LiveKit (LIVEKIT_WS_URL), so there is no bundled voice server to restart."; exit 69; }
    finish; exit 0
fi
if ! env_set LIVEKIT_API_KEY || ! env_set LIVEKIT_API_SECRET; then
    HEALTH=voice-off
    [[ $MODE == restart ]] && { say "Voice is off on this server (no LiveKit key/secret in .env), so there is nothing to restart."; exit 69; }
    finish; exit 0
fi
if [[ $GUARD_MODE == off && $MODE != restart ]]; then
    HEALTH=disabled
    finish; exit 0
fi

# Docker must answer, and must be the daemon of THIS kernel: a VM's daemon
# (Docker Desktop, colima) runs the SFU somewhere these probes do not reach.
if ! dinfo="$(dk info --format '{{.OperatingSystem}}|{{.KernelVersion}}|{{.Name}}' 2>/dev/null)" || [[ -z "$dinfo" ]]; then
    HEALTH=unknown; SKIPPED=docker-unavailable
    [[ $MODE == restart ]] && { say "Docker is not answering on this host, so nothing could be restarted."; exit 69; }
    finish; exit 0
fi
IFS='|' read -r d_os d_kernel d_name <<< "$dinfo"
if [[ "$d_os" == *"Docker Desktop"* || "$d_name" == colima* || "$d_kernel" != "$(uname -r)" ]]; then
    [[ $MODE == cron ]] || say "$ME: Docker runs in a VM here ($d_os) — the SFU is out of this host's reach, so there is nothing to guard."
    [[ $MODE == restart ]] && exit 69   # not restarted (see the host check above)
    exit 0
fi

# ── An admin's (or a person's) explicit restart ─────────────────────────────
# A person decided, so strikes, the 30-minute gap, the daily cap and "gave
# up" do not apply — only a 2-minute floor, so a double-click (or a button
# pressed while the last restart is still settling) cannot stack restarts. It
# counts toward the 30-minute gap of the automatic rules, but never toward
# their daily cap.
if [[ $MODE == restart ]]; then
    gather_facts
    container_env
    who="requested from the admin panel"; [[ $REASON == manual ]] && who="run by hand on the host"
    if [[ $C_STATE == missing ]]; then
        say "There is no $CONTAINER container to restart. Create it on the host: docker compose up -d livekit"
        exit 69
    fi
    if [[ $C_STATE == unknown ]]; then
        say "Docker did not answer, so nothing was restarted."
        exit 69
    fi
    if (( H_LAST > 0 && NOW - H_LAST < MANUAL_GAP )); then
        say "Not restarted: the voice server was restarted $(dur $(( NOW - H_LAST ))) ago and may still be settling. Try again after $(date -d "@$(( H_LAST + MANUAL_GAP ))" +%H:%M)."
        exit 75
    fi
    [[ $C_STATE == running ]] && probe_api
    say "Restarting the voice server ($CONTAINER), $who."
    if [[ $OCC_KNOWN == true ]] && (( PARTICIPANTS > 0 )); then
        say "$PARTICIPANTS people were in calls (${ROOMS:-?} room(s)); their apps reconnect by themselves, usually within 15 seconds."
    fi
    [[ $C_STATE == running ]] || say "It was $C_STATE; this starts it."
    if [[ $LK_EXTERNAL == true ]]; then WAN_CURRENT="$(current_wan_ip)" || WAN_CURRENT=""; fi
    restart_sfu "$REASON"
    rc=$?
    recheck_after_restart
    case $rc in
        0) say "Restarted in ${RESTART_TOOK:-?}s — LiveKit answers again$( [[ $LK_EXTERNAL == true ]] && echo ' and found its public address by STUN')." ;;
        1) say "The restart FAILED (docker restart did not complete). On the host: docker logs --tail 50 $CONTAINER" ;;
        *) say "It restarted but was not answering after a minute. On the host: docker logs --tail 50 $CONTAINER" ;;
    esac
    finish
    (( rc == 0 )) && exit 0
    exit 1
fi

# ── Not while something else is changing the stack ──────────────────────────
skip_check() {
    if [[ -e "$CONTROL/paused" ]]; then SKIPPED=paused; return 0; fi
    # The agent's lock, waited on briefly: its routine tick holds it for a
    # moment every minute, a real job (backup, update, restore) for minutes.
    # Not when the agent itself runs this (doctor --fix from the admin panel).
    # Only "still held" is a job: a flock that fails some other way says
    # nothing about the agent, and must not switch the guard off for good.
    if [[ "${ZK_IN_AGENT:-0}" != 1 && -e "$CONTROL/.agent.lock" ]]; then
        lock_wait 5 "$CONTROL/.agent.lock" true
        [[ $? -eq 1 ]] && { SKIPPED=agent-job; return 0; }
    fi
    if pgrep -f 'scripts/(update|restore)\.sh' >/dev/null 2>&1; then SKIPPED=update-running; return 0; fi
    # update.sh marks an update unfinished until the new code is healthy and
    # the stack started. A fresh marker is an update in flight (from another
    # shell); an old one is an update that stopped halfway, which must not
    # switch voice self-healing off for good — it is reported instead.
    local marker="$ROOT/.git/zekktris-update-unfinished" m
    if [[ -f "$marker" ]]; then
        m="$(stat -c %Y "$marker" 2>/dev/null || echo 0)"
        if (( NOW - m < UPDATE_FRESH )); then SKIPPED=update-running; return 0; fi
        UPDATE_UNFINISHED=true
    fi
    return 1
}
if skip_check; then
    HEALTH=unknown
    if [[ $MODE != dry ]]; then finish; exit 0; fi
    say "  (a real check would stop here: $(skip_text); the dry run carries on)"
    SKIPPED=""
fi

gather_facts
container_env
[[ $C_STATE == running ]] && probe_host
if [[ $C_STATE == running ]]; then
    probe_proxy
    probe_api
fi
track_occupancy
[[ $C_STATE == running && ( $PROBE_HOST == ok || $PROBE_HOST == not-ready ) ]] && check_wan
count_strikes
health_eval
preventive_eval
decide

if [[ $MODE == dry ]]; then
    say "  container:  $CONTAINER $C_STATE${C_UPTIME:+, up $(dur "$C_UPTIME") (since $C_STARTED)}; Docker health: ${C_HEALTH:-?}; restarts by Docker: ${C_DOCKER_RC:-?}"
    [[ -n "$RSS_MB" ]] && say "  process:    ${RSS_MB} MB resident, ${THREADS:-?} threads, ${OPEN_FILES:-?} open files"
    say "  probes:     host $PROBE_URL → $PROBE_HOST · proxy → $PROBE_PROXY · api voice-health → $PROBE_API"
    if [[ $OCC_KNOWN == true ]]; then
        say "  calls:      $PARTICIPANTS participant(s) in ${ROOMS:-?} room(s), $RECENT_JOINS join(s) in 10 min; quiet since $( (( S_IDLE_SINCE > 0 )) && date -d "@$S_IDLE_SINCE" +%H:%M || echo '—')"
    else
        say "  calls:      unknown (needs apps/api/scripts/voice-health.ts answering in the api container)"
    fi
    say "  WAN:        $WAN${WAN_ADVERTISED:+ (advertised $WAN_ADVERTISED${WAN_CURRENT:+, WAN $WAN_CURRENT})}"
    say "  strikes:    down $S_HARD/$HARD_CHECKS · not-ready $S_SOFT/$SOFT_CHECKS-$SOFT_CHECKS_MAX · path $S_PATH/$PATH_CHECKS (counted as if this were a real check)"
    say "  budget:     $H_ALL restart(s) in 24 h ($H_AUTO automatic of $DAY_CAP)$( gave_up && echo '; GAVE UP')"
    if [[ $P_DUE == true ]]; then
        say "  preventive: due ($P_DUE_REASON)${P_BLOCKED:+ — held: $P_BLOCKED}"
    else
        say "  preventive: not due$( [[ -n "$P_DUE_AT" ]] && echo " (due after $(date -d "@$P_DUE_AT" '+%a %b %d %H:%M %Z'))")"
    fi
fi

if [[ -n "$WANT" ]]; then
    ACTION_REASON=$WANT
    if [[ $GUARD_MODE != on ]]; then
        ACTION=held
    elif [[ $WANT == preventive ]]; then
        if preventive_still_idle; then
            restart_sfu preventive
            recheck_after_restart
        fi
    else
        budget
        case "$BUDGET" in
            gave-up) ACTION=gave-up ;;
            gap) ACTION=waiting ;;
            cap)
                S_GAVE_UP_AT=$NOW; ACTION=gave-up; ADVICE="reset-guard"
                event "gave-up reason=$WANT — $H_AUTO automatic restarts in 24 h did not fix it; no more until $(date -d "@$(( NOW + 86400 ))" '+%a %H:%M') or --reset"
                ;;
            *)
                # The addresses go to the host's log only, never to the
                # events log or the status file, which the api can read.
                [[ $WANT == wan && ( $MODE == cron || $MODE == once ) ]] && \
                    logl "WAN address changed: LiveKit advertises $WAN_ADVERTISED, the WAN address is $WAN_CURRENT — restarting it (calls drop for a few seconds)"
                restart_sfu "$WANT"
                recheck_after_restart
                ;;
        esac
    fi
fi

finish
if [[ $MODE == once ]]; then
    case "$HEALTH" in ok|starting|external|voice-off|disabled) gave_up || exit 0 ;; esac
    exit 1
fi
exit 0
