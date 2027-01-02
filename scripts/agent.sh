#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Host-side runner for admin-triggered maintenance.
#
# Run from cron every minute (./scripts/doctor.sh --fix installs it; on Unraid
# in /boot/config/plugins/dynamix/zekktris.cron, which survives reboots):
#   * * * * * [ -f <repo>/scripts/agent.sh ] && bash <repo>/scripts/agent.sh >> /var/log/zk-agent.log 2>&1 # zekktris-agent
#
# Everything here, and every job it runs, goes through `bash` rather than the
# file's exec bit: this server's checkout is updated by a push over SMB, which
# can land a script without +x (scripts/lib/cron.sh, zk_cron_job).
#
# Pause it (and the LiveKit guard) during delicate maintenance with
#   touch $APPDATA_PATH/control/paused        …and rm it afterwards.
#
# WHY THIS EXISTS INSTEAD OF THE API RUNNING DOCKER ITSELF.
#
# The admin UI needs a button that takes a backup or updates the stack. Both
# need the host — pg_dump against the db container, and rebuilding the very
# container that would be serving the request. The obvious way is to give the
# API the Docker socket, but that is a root-equivalent handle on this machine
# reachable over HTTP: anything that can talk to the API can then start a
# privileged container and own the box.
#
# So the API only ever WRITES A REQUEST — a small JSON file naming one of the
# actions below. This script, running on the host with the privileges it
# already has, picks it up and runs the matching command.
#
# THE ALLOWLIST IS THE ENTIRE SECURITY BOUNDARY. Nothing from the request file
# is ever interpolated into a command; the action name only selects a branch of
# a fixed `case`. Adding a branch that takes an argument from the request would
# undo the whole point of this design.
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

# Root running git in a checkout the share's user owns: without this, git
# refuses, restart_stack can't find the unfinished-update marker, and the
# backups it starts record git_commit=unknown. lib/git-trust.sh says why the
# exception lives in the environment.
# shellcheck source=lib/git-trust.sh
. "$SCRIPT_DIR/lib/git-trust.sh"
zk_git_trust "$ROOT"

APPDATA="$(grep -E '^APPDATA_PATH=' .env 2>/dev/null | cut -d= -f2- | tr -d '"'"'"'\r' || true)"
APPDATA="${APPDATA:-/mnt/user/appdata/zekktris}"
CONTROL="$APPDATA/control"
REQ_DIR="$CONTROL/requests"
STATUS_DIR="$CONTROL/status"
LOCK="$CONTROL/.agent.lock"
mkdir -p "$REQ_DIR" "$STATUS_DIR"

# The api (uid 1000 inside its container) owns requests/ and nothing else here.
# Everything this script writes — the lock, the consumed request, status, logs —
# lives in folders only this script's user can change, or a symlink planted
# there would have root write through it to anywhere on the host. A folder
# someone else owns is taken over, and any symlink already in it removed, before
# use; then both are made readable by the api. ops/livekit-guard.sh, which
# writes its status here too, applies the same rules: lib/control-dir.sh.
# shellcheck source=lib/control-dir.sh
. "$SCRIPT_DIR/lib/control-dir.sh"
ZK_WHO=agent control_dir_secure "$CONTROL" "$STATUS_DIR" || exit 1

# One run at a time. A backup and an update overlapping would have them fighting
# over the same containers, and cron fires again while a long job is still going.
exec 9>"$LOCK"
flock -n 9 || exit 0

# ── Scheduled backups ───────────────────────────────────────────────────────
# Managed through the admin toggle, which is why every line we own carries a
# marker: crontab edits are somebody's whole machine, and this must only ever
# add or remove ITS OWN entries, never rewrite what else is in there. Where
# the lines go — root's crontab, or on Unraid a .cron file on the flash that
# survives reboots — is lib/cron.sh's business, shared with doctor.sh.
# shellcheck source=lib/cron.sh
. "$SCRIPT_DIR/lib/cron.sh"
SCHEDULE_DB="$(zk_cron_job '30 3 * * *' /var/log/zk-backup.log zekktris-backup "$SCRIPT_DIR/backup.sh" --no-uploads)"
SCHEDULE_FULL="$(zk_cron_job '0 4 * * 0' /var/log/zk-backup.log zekktris-backup "$SCRIPT_DIR/backup.sh")"

# Both places cron reads, so the toggle never shows "off" for lines that run.
schedule_enabled() { zk_cron_has zekktris-backup; }

schedule_on() {
    # Nightly database-only (seconds, ~12 MB) plus a weekly full one with
    # attachments. One cadence cannot be both cheap enough to run daily and
    # complete enough to rebuild from, so it is two.
    zk_cron_apply zekktris-backup "$SCHEDULE_DB" "$SCHEDULE_FULL"
    local rc=$?
    [[ -n "$ZK_CRON_NOTE" ]] && echo "$ZK_CRON_NOTE"
    [[ $rc -ne 1 ]]
}
schedule_off() {
    zk_cron_apply zekktris-backup
    local rc=$?
    [[ -n "$ZK_CRON_NOTE" ]] && echo "$ZK_CRON_NOTE"
    [[ $rc -ne 1 ]]
}

# The maintenance pause: while this file exists no request is run, and the
# LiveKit guard checks nothing. For an operator in the middle of something
# delicate (docs/server-upgrade-guide.md) — editing the crontab to pause the
# agent no longer reaches a line that lives in /etc/cron.d/root on Unraid.
PAUSED="$CONTROL/paused"

# Report the real state on EVERY tick, not just after a change — so the toggle
# reflects the schedule even if someone edited it by hand. Written while
# paused too: the agent is alive, it is only holding requests back.
write_schedule_status() {
    printf '{"enabled":%s,"nightly":"03:30 database-only","weekly":"Sun 04:00 full","paused":%s}\n' \
        "$(if schedule_enabled; then echo true; else echo false; fi)" \
        "$(if [[ -e "$PAUSED" ]]; then echo true; else echo false; fi)" \
        > "$STATUS_DIR/schedule.json"
    chmod 644 "$STATUS_DIR/schedule.json"   # read by the api, which is not root
}
write_schedule_status
[[ -e "$PAUSED" ]] && exit 0

# The plain "apply what is on disk" action: rebuild, then start the api first
# and the rest once it is healthy, as update.sh does (scripts/lib/start-stack.sh
# says why a single `up -d --build` is not enough).
restart_stack() {
    local COMPOSE="docker compose"
    docker compose version >/dev/null 2>&1 || COMPOSE="docker-compose"
    warn() { echo "! $*"; }
    # shellcheck source=lib/start-stack.sh
    . "$SCRIPT_DIR/lib/start-stack.sh" || return 1
    local gitdir
    gitdir="$(git -C "$ROOT" rev-parse --absolute-git-dir 2>/dev/null)" || gitdir=""
    build_images || return 1
    $COMPOSE up -d api || return 1
    if ! wait_for_api 90; then
        echo "the api did not come up healthy — check: $COMPOSE logs api --tail 80"
        return 1
    fi
    # The checkout's code has now passed the health gate, which finishes any
    # update.sh run that stopped halfway: from here on it is the code to fall
    # back to (as update.sh does at the same point), even if the rest of the
    # stack fails to start below. Left at the commit that update started from,
    # its next run would roll back past code that already ran healthy.
    if [[ -n "$gitdir" && -f "$gitdir/zekktris-update-unfinished" ]]; then
        git -C "$ROOT" rev-parse HEAD > "$gitdir/zekktris-update-unfinished"
    fi
    start_the_rest || return 1
    if [[ -n "$gitdir" ]]; then
        rm -f "$gitdir/zekktris-update-unfinished"
        git -C "$ROOT" rev-parse HEAD > "$gitdir/zekktris-update-healthy"
    fi
    return 0
}

shopt -s nullglob
for req in "$REQ_DIR"/*.json; do
    NAME="$(basename "$req" .json)"
    STARTED="$(date -Iseconds)"
    LOG="$STATUS_DIR/$NAME.log"

    # Consume the request FIRST. If the command below kills this script (or the
    # box reboots mid-run), a leftover request would otherwise re-run forever —
    # and a re-running RESTORE would be catastrophic. The body is kept aside so
    # the restore branch can still read its (pattern-validated) filename.
    #
    # A rename, not a copy: it moves the directory entry itself, so a request
    # that is a symlink (to /etc/shadow, say) is never read through, and once
    # it sits in the root-only folder the api can no longer swap it. Only a
    # plain file with one link is read; anything else is dropped unread.
    CONSUMED="$CONTROL/requests-consumed.json"
    mv -f "$req" "$CONSUMED" 2>/dev/null || { rm -f "$req"; continue; }
    if [[ -L "$CONSUMED" || ! -f "$CONSUMED" || "$(stat -c %h "$CONSUMED")" != "1" ]]; then
        rm -f "$CONSUMED"
        echo "$(date -Iseconds) agent: ignored $NAME.json — not a plain file"
        continue
    fi

    # Read the action with a strict pattern rather than a JSON parser: this runs
    # as root, and the less of an attacker-controlled file we interpret, the
    # better. Anything not matching exactly is ignored.
    ACTION="$(grep -oE '"action"[[:space:]]*:[[:space:]]*"[a-z-]{1,32}"' "$CONSUMED" 2>/dev/null \
              | head -1 | sed -E 's/.*"([a-z-]+)"$/\1/')"

    case "$ACTION" in
        backup)
            bash "$SCRIPT_DIR/backup.sh" --no-uploads > "$LOG" 2>&1
            RC=$?
            ;;
        backup-full)
            bash "$SCRIPT_DIR/backup.sh" > "$LOG" 2>&1
            RC=$?
            ;;
        update)
            # update.sh takes its own pre-update backup and rolls the code back
            # if the new build fails to build or its health checks; one that
            # stopped halfway is finished by the next update request.
            bash "$SCRIPT_DIR/update.sh" > "$LOG" 2>&1
            RC=$?
            ;;
        verify)
            # Prove the newest bundle would actually restore. This is the only
            # thing that turns "a backup exists" into "a backup is usable", and
            # it is read-only.
            NEWEST="$(ls -1t "$APPDATA"/backups/zekktris-*.tar.gz 2>/dev/null | head -1)"
            if [[ -z "$NEWEST" ]]; then
                echo "no backups to verify" > "$LOG"; RC=66
            else
                bash "$SCRIPT_DIR/restore.sh" --check "$NEWEST" > "$LOG" 2>&1
                RC=$?
            fi
            ;;
        restore)
            # DESTRUCTIVE — replaces the entire database with the bundle's.
            #
            # The filename comes from the request, which is the one place this
            # agent accepts caller-controlled input. It is matched against an
            # exact pattern and resolved strictly inside the backups directory,
            # so it cannot escape to another path or carry shell metacharacters.
            # Widening this pattern would hand the caller arbitrary arguments to
            # a root-run command; do not.
            FILE="$(grep -oE '"file"[[:space:]]*:[[:space:]]*"zekktris-[0-9]{8}-[0-9]{6}\.tar\.gz"' "$CONSUMED" 2>/dev/null | head -1 | sed -E 's/.*"(zekktris-[0-9]{8}-[0-9]{6}\.tar\.gz)"$/\1/')"
            TARGET="$APPDATA/backups/$FILE"
            if [[ -z "$FILE" || ! -f "$TARGET" ]]; then
                echo "restore refused: no such bundle (${FILE:-<none>})" > "$LOG"; RC=66
            else
                # --force because a live instance always has users; that guard
                # is what stops an ACCIDENTAL restore, and getting here means
                # the admin named this exact bundle on purpose.
                bash "$SCRIPT_DIR/restore.sh" --force "$TARGET" > "$LOG" 2>&1
                RC=$?
            fi
            ;;
        schedule-on)
            schedule_on > "$LOG" 2>&1; RC=$?
            write_schedule_status
            [[ $RC -eq 0 ]] && echo "scheduled: nightly database-only, weekly full" >> "$LOG"
            ;;
        schedule-off)
            schedule_off > "$LOG" 2>&1; RC=$?
            write_schedule_status
            [[ $RC -eq 0 ]] && echo "automatic backups disabled" >> "$LOG"
            ;;
        doctor)
            # --fix: creates missing directories, installs the cron entries
            # (on Unraid where they survive a reboot), runs one LiveKit guard
            # check (which restarts LiveKit only under the guard's own rules),
            # takes a first backup. Deliberately never rebuilds the stack —
            # that is update.sh, it is disruptive, and a health check that
            # redeploys production on its own initiative is worse than
            # whatever it was fixing. ZK_IN_AGENT tells the guard that the
            # agent lock it finds held is this job's own.
            ZK_IN_AGENT=1 bash "$SCRIPT_DIR/doctor.sh" --fix > "$LOG" 2>&1; RC=$?
            ;;
        livekit-restart)
            # Restart only the voice server, now. Nothing from the request is
            # used: the reason recorded is always "admin", and the guard keeps
            # its own floor (two minutes after any restart) so a double-click
            # cannot stack restarts. Every call drops for a few seconds; the
            # apps reconnect by themselves.
            if [[ -f "$ROOT/ops/livekit-guard.sh" ]]; then
                ZK_IN_AGENT=1 bash "$ROOT/ops/livekit-guard.sh" --restart-now admin > "$LOG" 2>&1; RC=$?
            else
                echo "ops/livekit-guard.sh is missing — update this server first" > "$LOG"; RC=69
            fi
            ;;
        restart)
            restart_stack > "$LOG" 2>&1; RC=$?
            ;;
        *)
            echo "ignored unknown action: ${ACTION:-<none>}" > "$LOG"
            RC=64
            ;;
    esac

    # Status is what the admin UI reads back. The log tail is included so a
    # failure explains itself in the UI instead of only in a file on the host.
    {
        printf '{"action":"%s","startedAt":"%s","finishedAt":"%s","exitCode":%d,"ok":%s,"output":' \
            "${ACTION:-unknown}" "$STARTED" "$(date -Iseconds)" "$RC" \
            "$(if [[ $RC -eq 0 ]]; then echo true; else echo false; fi)"
        tail -c 4000 "$LOG" 2>/dev/null | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null || echo '""'
        printf '}\n'
    } > "$STATUS_DIR/last.json"
    chmod 644 "$STATUS_DIR/last.json"
    echo "$(date -Iseconds) agent: ${ACTION:-unknown} exit=$RC"
done
