#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Check that this instance is actually set up, and repair what can be repaired.
#
#   ./scripts/doctor.sh          report only, changes nothing
#   ./scripts/doctor.sh --fix    repair what is safely repairable
#
# Exits non-zero when something is still wrong after the run, so it works as a
# cron health check and not only as something you type after noticing trouble.
#
# EVERY CHECK HERE IS A FAILURE THAT ALREADY HAPPENED. None of it is
# hypothetical hardening:
#
#   * FCM_* sat in .env for months while docker-compose never passed them to
#     the api, so every Android push registration 503'd and no Android device
#     could receive anything. Nothing logged it.
#   * LiveKit resolves its public IP once at startup and caches it forever; a
#     WAN change silently broke voice for every off-LAN user for three days.
#   * The watchdog for that then vanished at every Unraid reboot (root's
#     crontab lives in RAM there) while the admin panel still looked fine.
#   * There were no backups at all, because the thing named "instance backup"
#     captures configuration and not data.
#   * A full disk took out Bash itself mid-session.
#
# What --fix will NOT do: rebuild or restart the stack. That is update.sh's
# job, it is disruptive, and a health check that redeploys production on its
# own is a worse problem than anything it would fix. The one restart --fix can
# cause is LiveKit's, by running one check of ops/livekit-guard.sh — under
# that guard's own rules (repeated failures, 30 minutes apart, a daily cap),
# which is also what it runs every five minutes from cron.
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

FIX=0
[[ "${1:-}" == "--fix" ]] && FIX=1

# The same exception for git's ownership guard that update.sh and the agent
# use, so this reports what THEY will see. lib/git-trust.sh says why. Without
# --fix this changes nothing, so it never falls back to the global git config.
# shellcheck source=lib/git-trust.sh
. "$SCRIPT_DIR/lib/git-trust.sh"
if [[ "$FIX" == "1" ]]; then zk_git_trust "$ROOT"; else zk_git_trust "$ROOT" --no-write; fi

if [[ -t 1 ]]; then
    BOLD="$(printf '\033[1m')"; GREEN="$(printf '\033[32m')"
    YELLOW="$(printf '\033[33m')"; RED="$(printf '\033[31m')"; RESET="$(printf '\033[0m')"
else
    BOLD=""; GREEN=""; YELLOW=""; RED=""; RESET=""
fi
PROBLEMS=0
FIXED=0
ok()    { echo "  ${GREEN}✓${RESET} $*"; }
bad()   { echo "  ${RED}✗${RESET} $*"; PROBLEMS=$((PROBLEMS+1)); }
warn()  { echo "  ${YELLOW}!${RESET} $*"; }
fixed() { echo "  ${GREEN}✚${RESET} FIXED: $*"; FIXED=$((FIXED+1)); }
head2() { echo; echo "${BOLD}$*${RESET}"; }

if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then COMPOSE="docker-compose"
else COMPOSE=""; fi

APPDATA="$(grep -E '^APPDATA_PATH=' .env 2>/dev/null | cut -d= -f2- | tr -d '"'"'"'\r' || true)"
APPDATA="${APPDATA:-/mnt/user/appdata/zekktris}"

# shellcheck source=lib/env-file.sh
. "$SCRIPT_DIR/lib/env-file.sh"
# The bundled SFU is in use unless LIVEKIT_WS_URL points voice elsewhere.
BUNDLED_SFU=1
[[ -n "$(env_val LIVEKIT_WS_URL)" ]] && BUNDLED_SFU=0
GUARD="$ROOT/ops/livekit-guard.sh"
# Where the LiveKit guard can work — the test it applies itself (ops/livekit-
# guard.sh, "Where it can run"): the Linux host whose kernel runs Docker. On
# WSL, Docker Desktop or colima the SFU sits in a VM, and the guard exits
# without a word, so scheduling it there, or reporting that it never ran, is a
# problem nothing can fix. Docker not answering is not a VM: the guard runs
# and reports that.
guard_host() {
    case "$(uname -s)/$(uname -r)" in
        Linux/*[Mm]icrosoft*|Linux/*WSL*|Linux/*linuxkit*) return 1 ;;
        Linux/*) ;;
        *) return 1 ;;
    esac
    local info os kernel name
    info="$(timeout 20 docker info --format '{{.OperatingSystem}}|{{.KernelVersion}}|{{.Name}}' 2>/dev/null)" || return 0
    [[ -n "$info" ]] || return 0
    IFS='|' read -r os kernel name <<< "$info"
    [[ "$os" == *"Docker Desktop"* || "$name" == colima* || "$kernel" != "$(uname -r)" ]] && return 1
    return 0
}
GUARD_HOST=0
guard_host && GUARD_HOST=1

# ── Host ────────────────────────────────────────────────────────────────────
head2 "Host"
if [[ -z "$COMPOSE" ]]; then bad "docker compose not found"; else ok "docker compose: $COMPOSE"; fi

# Git's ownership guard. On an Unraid share the files belong to the share's
# uid while this runs as root, so git refuses every command with a "dubious
# ownership" fatal. The scripts carry their own exception (above), which a
# reboot cannot undo; `git config --global` alone can't be the fix, because
# Unraid forgets root's home at every reboot. The error is captured, not piped
# into grep: under pipefail that pipeline failed even on a match.
if GIT_ERR="$(LC_ALL=C git rev-parse HEAD 2>&1 >/dev/null)"; then
    ok "git can read this repository"
elif zk_git_is_ownership_error "$GIT_ERR"; then
    # Only git older than 2.38 gets here: it ignores the scripts' exception.
    if [[ "$FIX" == "1" ]]; then
        bad "git refuses this directory (another user owns it) — updates cannot run. Allow it for root: git config --global --add safe.directory '$(pwd -P)' (Unraid forgets it at reboot)"
    else
        bad "git refuses this directory (another user owns it) and is too old for the scripts' own exception — run with --fix, which adds it to the global git config"
    fi
else
    bad "not a usable git repository — updates cannot run (git said: ${GIT_ERR%%$'\n'*})"
fi

# Cron, the agent's jobs and this script all run our scripts through bash, so
# one that lost its exec bit — a push over SMB does that — still runs. Only a
# person typing ./scripts/… notices, and --fix puts the bit back for them.
NOEXEC=()
while read -r mode _ _ f; do
    [[ "$mode" == 100755 && -f "$f" && ! -x "$f" ]] && NOEXEC+=("$f")
done < <(git ls-files -s 'scripts/*.sh' 'ops/*.sh' install.sh 2>/dev/null)
if [[ ${#NOEXEC[@]} -gt 0 ]]; then
    if [[ "$FIX" == "1" ]] && chmod +x "${NOEXEC[@]}" 2>/dev/null; then
        fixed "restored the exec bit on ${NOEXEC[*]}"
    else
        warn "no exec bit on ${NOEXEC[*]} (a push over SMB drops it) — scheduled and admin jobs run them through bash anyway; for ./scripts/…: chmod +x ${NOEXEC[*]}"
    fi
fi

FREE_G=$(df -Pk / 2>/dev/null | awk 'NR==2{printf "%d", $4/1048576}')
if [[ -n "${FREE_G:-}" ]] && [[ "$FREE_G" -lt 5 ]]; then
    bad "only ${FREE_G}G free on / — builds need ~3G and a full disk takes the box down"
else
    ok "disk: ${FREE_G:-?}G free"
fi

# Where Docker keeps its images: docker.img on Unraid.
DOCKER_DIR="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
DOCKER_FREE_G=$(df -Pk "${DOCKER_DIR:-/var/lib/docker}" 2>/dev/null | awk 'NR==2{printf "%d", $4/1048576}')
if [[ -n "${DOCKER_FREE_G:-}" ]]; then
    if [[ "$DOCKER_FREE_G" -lt 6 ]]; then
        warn "Docker has only ${DOCKER_FREE_G}G left for images, and a build needs about 5 — 'docker image prune' and 'docker builder prune' free what nothing uses"
    else
        ok "Docker's own storage: ${DOCKER_FREE_G}G free"
    fi
fi

# ── Directories the containers bind-mount ───────────────────────────────────
head2 "Directories"
for d in "$APPDATA/uploads" "$APPDATA/backups" "$APPDATA/control/requests" "$APPDATA/control/status"; do
    if [[ -d "$d" ]]; then
        ok "$(basename "$(dirname "$d")")/$(basename "$d")"
    elif [[ "$FIX" == "1" ]] && mkdir -p "$d" 2>/dev/null; then
        fixed "created $d"
    else
        bad "missing: $d"
    fi
done

# ── Cron ────────────────────────────────────────────────────────────────────
head2 "Scheduled jobs"
# Where the lines live and why there are two places (root's crontab, or on
# Unraid a .cron file on the flash): scripts/lib/cron.sh.
# shellcheck source=lib/cron.sh
. "$SCRIPT_DIR/lib/cron.sh"
# The agent's own entry cannot be installed from the admin UI — the request
# would be picked up by the agent that is not running. This script runs on the
# host, so it is the one place that CAN bootstrap it.
JOB_NAMES=(zekktris-agent)
JOB_LINES=("$(zk_cron_job '* * * * *' /var/log/zk-agent.log zekktris-agent "$SCRIPT_DIR/agent.sh")")
JOB_DESCS=("maintenance agent (admin buttons)")
# It lives in ops/, not scripts/ — doctor once looked in the wrong place and
# silently skipped installing it, which is precisely the sort of quiet gap
# this script exists to catch. Older installs call it by its previous name,
# ops/livekit-wan-watchdog.sh, which forwards to it; --fix rewrites the line.
# Not where it cannot work (guard_host).
if [[ -f "$GUARD" && $GUARD_HOST -eq 1 ]]; then
    JOB_NAMES+=(zekktris-livekit)
    JOB_LINES+=("$(zk_cron_job '*/5 * * * *' /var/log/zk-livekit.log zekktris-livekit "$GUARD")")
    JOB_DESCS+=("LiveKit guard (voice self-healing)")
fi
# Backup lines belong to the admin panel's toggle (agent.sh): they are carried
# over — on Unraid, to where they survive a reboot — and rewritten in one way
# only: the toggle's shape from before every line ran through bash,
# "[ -x P ] && P …", which skips its job silently once the exec bit is gone,
# becomes "[ -f P ] && bash P …", schedule and flags untouched.
#
# On Unraid the lines saved in the .cron file count too, applied or not. A boot
# where update_cron did not run leaves them out of /etc/cron.d/root, and a
# rewrite of that file from the active lines alone deleted the schedule from
# the flash for good.
bash_shape() {
    local re='^(.*)\[ -x ([^ ]+) \] && ([^ ]+)( .*)?$'
    if [[ "$1" =~ $re && "${BASH_REMATCH[2]}" == "${BASH_REMATCH[3]}" ]]; then
        printf '%s[ -f %s ] && bash %s%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[4]}"
    else
        printf '%s' "$1"
    fi
}
BACKUP_ACTIVE=(); BACKUP_SAVED=(); BACKUP_LINES=()
while IFS= read -r l; do
    [[ -n "$l" ]] && BACKUP_ACTIVE+=("$l")
done < <(zk_cron_lines zekktris-backup | awk '!seen[$0]++')
if zk_cron_persistent; then
    while IFS= read -r l; do
        [[ -n "$l" ]] && BACKUP_SAVED+=("$l")
    done < <(zk_cron_saved_lines zekktris-backup | awk '!seen[$0]++')
fi
while IFS= read -r l; do
    [[ -n "$l" ]] && BACKUP_LINES+=("$l")
done < <(for l in ${BACKUP_ACTIVE[@]+"${BACKUP_ACTIVE[@]}"} ${BACKUP_SAVED[@]+"${BACKUP_SAVED[@]}"}; do
             bash_shape "$l"; echo
         done | awk 'NF && !seen[$0]++')
BACKUP_STATE=off
if [[ ${#BACKUP_LINES[@]} -gt 0 ]]; then
    BACKUP_STATE=ok
    # Saved on the flash, but not among what cron runs.
    for l in ${BACKUP_SAVED[@]+"${BACKUP_SAVED[@]}"}; do
        printf '%s\n' ${BACKUP_ACTIVE[@]+"${BACKUP_ACTIVE[@]}"} | grep -qxF -- "$l" || BACKUP_STATE=unapplied
    done
    if [[ $BACKUP_STATE == ok ]]; then
        if [[ "$(zk_cron_lines zekktris-backup | grep -c .)" -gt ${#BACKUP_ACTIVE[@]} ]]; then
            BACKUP_STATE=duplicate
        elif zk_cron_persistent; then
            for l in ${BACKUP_ACTIVE[@]+"${BACKUP_ACTIVE[@]}"}; do
                grep -qxF -- "$l" "$ZK_CRON_SYSTAB" 2>/dev/null || BACKUP_STATE=volatile
            done
        fi
    fi
    if [[ $BACKUP_STATE == ok ]]; then
        for l in ${BACKUP_ACTIVE[@]+"${BACKUP_ACTIVE[@]}"}; do
            [[ "$(bash_shape "$l")" == "$l" ]] || BACKUP_STATE=outdated
        done
    fi
fi

JOB_STATES=()
NEEDS_FIX=0
for i in "${!JOB_NAMES[@]}"; do
    JOB_STATES[i]="$(zk_cron_state "${JOB_NAMES[i]}" "${JOB_LINES[i]}")"
    [[ "${JOB_STATES[i]}" == ok ]] || NEEDS_FIX=1
done
[[ "$BACKUP_STATE" == ok || "$BACKUP_STATE" == off ]] || NEEDS_FIX=1

CRON_RC=-1
if [[ "$FIX" == "1" && "$NEEDS_FIX" == "1" ]]; then
    APPLY_NAMES="${JOB_NAMES[*]}"
    APPLY_LINES=("${JOB_LINES[@]}")
    if zk_cron_persistent || [[ "$BACKUP_STATE" == duplicate || "$BACKUP_STATE" == outdated ]]; then
        APPLY_NAMES="$APPLY_NAMES zekktris-backup"
        APPLY_LINES+=(${BACKUP_LINES[@]+"${BACKUP_LINES[@]}"})
    fi
    zk_cron_apply "$APPLY_NAMES" "${APPLY_LINES[@]}"
    CRON_RC=$?
fi

# Why a scheduled line runs nothing at all, when it does not: its script is
# not there (moved?), or the line runs the script on its exec bit — the shapes
# from before every line went through bash — and the bit is gone.
cron_dead() {
    local line p
    line="$(zk_cron_lines "$1" | head -1)"
    p="$(grep -oE '/[^ ]+\.sh' <<< "$line" | head -1)"
    [[ -n "$p" ]] || return 1
    if [[ ! -f "$p" ]]; then echo "a script that does not exist (moved?)"
    elif [[ "$line" != *"&& bash "* && ! -x "$p" ]]; then echo "a script without its exec bit, so it never runs"
    else return 1; fi
}
cron_report() { # <name> <state> <description>
    local why
    case "$2" in
        ok) ok "$3" ;;
        missing) bad "$3 is not scheduled" ;;
        duplicate) warn "$3 is scheduled more than once — every run happens twice (--fix keeps one)" ;;
        outdated)
            if why="$(cron_dead "$1")"; then bad "$3 is scheduled for $why — --fix rewrites the line"
            else warn "$3 is scheduled with an older line (--fix rewrites it)"; fi ;;
        volatile) bad "$3 is in root's crontab, which Unraid empties at every reboot (--fix moves it to $ZK_CRON_FILE)" ;;
        unapplied) bad "$3 is saved in $ZK_CRON_FILE but cron is not running it (update_cron did not run at this boot?) — --fix applies it" ;;
    esac
}
fix_verb() {
    case "$1" in
        missing) echo "scheduled" ;;
        duplicate) echo "removed the duplicate line" ;;
        outdated) echo "rewrote its cron line" ;;
        volatile) echo "moved to $ZK_CRON_FILE, which survives reboots" ;;
        unapplied) echo "applied from $ZK_CRON_FILE" ;;
    esac
}
for i in "${!JOB_NAMES[@]}"; do
    if [[ $CRON_RC -eq 0 && "${JOB_STATES[i]}" != ok ]]; then
        fixed "${JOB_DESCS[i]}: $(fix_verb "${JOB_STATES[i]}")"
    elif [[ $CRON_RC -eq 2 && "${JOB_STATES[i]}" != ok ]]; then
        bad "${JOB_DESCS[i]} runs now, but $ZK_CRON_NOTE"
    else
        cron_report "${JOB_NAMES[i]}" "${JOB_STATES[i]}" "${JOB_DESCS[i]}"
    fi
done
[[ $CRON_RC -eq 1 ]] && bad "could not update the schedule: $ZK_CRON_NOTE"
case "$BACKUP_STATE" in
    off) warn "automatic backups are off (turn on in Admin → Backup & Maintenance)" ;;
    ok) ok "automatic backups" ;;
    *)
        if [[ $CRON_RC -eq 0 ]]; then fixed "the backup schedule: $(fix_verb "$BACKUP_STATE")"
        elif [[ $CRON_RC -eq 2 ]]; then bad "the backup schedule runs now, but $ZK_CRON_NOTE"
        else cron_report zekktris-backup "$BACKUP_STATE" "the backup schedule"; fi ;;
esac
if zk_cron_persistent; then
    if [[ -f "$ZK_CRON_FILE" ]] && { [[ $CRON_RC -eq 0 ]] || [[ $CRON_RC -eq -1 && $NEEDS_FIX -eq 0 ]]; }; then
        ok "kept across reboots: $ZK_CRON_FILE (Unraid loads it into $ZK_CRON_SYSTAB at boot)"
    fi
elif [[ -f "$ZK_CRON_UNRAID" ]]; then
    warn "Unraid without $ZK_CRON_UPDATE: these jobs vanish at every reboot — see docs/SELF-HOSTING.md, \"Voice self-healing\""
fi
# A pause left behind turns off the admin buttons AND voice self-healing.
if [[ -e "$APPDATA/control/paused" ]]; then
    bad "the host agent and the LiveKit guard are paused ($APPDATA/control/paused) — when the maintenance is done: rm $APPDATA/control/paused"
fi

# ── Stack ───────────────────────────────────────────────────────────────────
head2 "Services"
if [[ -n "$COMPOSE" ]]; then
    SERVICES="api db cache proxy"
    [[ "$BUNDLED_SFU" == "1" ]] && SERVICES="$SERVICES livekit"
    for svc in $SERVICES; do
        if $COMPOSE ps "$svc" --format '{{.State}}' 2>/dev/null | grep -q running; then
            ok "$svc running"
        else
            bad "$svc is NOT running"
        fi
    done
    # The Rust gateway, where it is switched on, and whether proxy, api and .env
    # agree on who holds the live connections.
    if GATEWAY_SAYS="$(bash scripts/gateway.sh status 2>&1)" && ! grep -q '!' <<<"$GATEWAY_SAYS"; then
        ok "$(sed -n 's/^ *[^a-zA-Z]*//p' <<<"$GATEWAY_SAYS" | head -1)"
    else
        bad "live connections (scripts/gateway.sh status):"
        sed 's/^/      /' <<<"$GATEWAY_SAYS"
    fi
    if $COMPOSE exec -T api wget -qO- http://127.0.0.1:3000/health >/dev/null 2>&1; then
        ok "api health check passes"
    else
        bad "api is not answering /health"
    fi
    # The Rust server in front of it, where it is switched on (scripts/rust.sh).
    # If it keeps failing the api goes on without it, and if one of its answers
    # isn't what Node says people get Node's: nobody would notice either.
    case "$(env_val RUST_AREAS)" in
        '' | off) ;;
        *)  if ! RUST_SAYS="$($COMPOSE exec -T api wget -qO- http://127.0.0.1:3000/health/rust 2>/dev/null)"; then
                warn "RUST_AREAS is set, but the Rust server is not in front of the api: it needs the Rust gateway (scripts/gateway.sh status), or it kept failing (docker compose logs api | grep zk-server). Once more: ./scripts/rust.sh on"
            else
                while IFS= read -r line; do
                    case "$line" in
                        '! '*) echo "      ${line#! }" ;;
                        *': nothing is wrong') ok "$line" ;;
                        *' in Rust'*) warn "$line" ;;
                    esac
                done <<<"$RUST_SAYS"
            fi ;;
    esac

    # The bug that hid for months: set in .env, never passed to the process.
    #
    # Only meaningful with the api UP and those keys actually configured.
    # Reporting a tick when neither is true would be the worst failure a health
    # check can have — asserting something is fine without having tested it,
    # which is how the FCM gap survived so long in the first place.
    CONFIGURED_KEYS=""
    for k in FCM_PROJECT_ID FCM_CLIENT_EMAIL FCM_PRIVATE_KEY; do
        [[ -z "$(env_val "$k")" ]] || CONFIGURED_KEYS="$CONFIGURED_KEYS $k"
    done
    if [[ -z "$CONFIGURED_KEYS" ]]; then
        warn "no FCM_* in .env — skipped the container env check"
    elif ! $COMPOSE ps api --format '{{.State}}' 2>/dev/null | grep -q running; then
        warn "api not running — could not check that FCM_* reaches it"
    else
        MISSING_ENV=""
        for k in $CONFIGURED_KEYS; do
            LEN=$($COMPOSE exec -T api sh -c "printenv $k 2>/dev/null | wc -c" 2>/dev/null | tr -d '[:space:]')
            [[ "${LEN:-0}" -gt 1 ]] || MISSING_ENV="$MISSING_ENV $k"
        done
        if [[ -n "$MISSING_ENV" ]]; then
            bad "set in .env but NOT reaching the api container:$MISSING_ENV (rebuild: ./scripts/update.sh)"
        else
            ok "push credentials reach the api container"
        fi
    fi
fi

# ── Client IP ───────────────────────────────────────────────────────────────
# Compares what Cloudflare says the visitor's address is (Cf-Connecting-Ip)
# with what Caddy resolved and forwarded to the API (client_ip). They must be
# equal. When they are not, every per-IP control — rate limits, bans, the
# sessions list — is keyed on the proxy hop instead of the person. That
# happened twice: first against Cloudflare edge IPs, then, after the fix,
# against the tunnel connector's Docker gateway (172.19.0.1) — every user on
# one address, and no error anywhere.
#
# Only meaningful with EDGE_PROXY=cloudflare. Without it Caddy trusts no proxy
# and a Cf-Connecting-Ip header in the log is just something a client sent.
head2 "Client IP"
EDGE_PROXY="$(env_val EDGE_PROXY)"
if [[ "${EDGE_PROXY:-none}" != "cloudflare" ]]; then
    # Captured, not piped into grep -q: grep stopping at the first match kills
    # `docker logs` with SIGPIPE, and pipefail then reads the match as a miss.
    PROXY_LOG="$(docker logs --tail 300 zekktris-proxy 2>&1 || true)"
    if grep -q '"Cf-Warp-Tag-Id"' <<<"$PROXY_LOG"; then
        warn "requests are arriving through a Cloudflare Tunnel but EDGE_PROXY is not 'cloudflare' — every visitor shares the tunnel's address (set EDGE_PROXY=cloudflare in .env, then: docker compose up -d proxy)"
    else
        ok "Caddy is the edge (EDGE_PROXY=${EDGE_PROXY:-none}); visitor addresses come from the connection itself"
    fi
elif [[ -n "$COMPOSE" ]] && docker inspect zekktris-proxy >/dev/null 2>&1; then
    LINE="$(docker logs --tail 300 zekktris-proxy 2>&1 | grep '"Cf-Connecting-Ip"' | tail -1)"
    if [[ -z "$LINE" ]]; then
        warn "no Cloudflare-fronted request in the recent proxy log to check"
    else
        SEEN="$(printf '%s' "$LINE" | grep -o '"client_ip": "[^"]*"' | head -1 | sed -E 's/.*: "([^"]*)"/\1/')"
        CF="$(printf '%s' "$LINE" | grep -o '"Cf-Connecting-Ip": \["[^"]*"' | head -1 | sed -E 's/.*\["([^"]*)"/\1/')"
        if [[ -n "$CF" && "$SEEN" == "$CF" ]]; then
            ok "the API sees the real visitor address ($CF)"
        else
            bad "Caddy resolves visitors to $SEEN but Cloudflare says $CF — per-IP limits and bans are keyed on the proxy, not the person (rebuild proxy: docker compose build proxy && docker compose up -d proxy)"
        fi
    fi
else
    warn "proxy container not found — skipped the client-IP check"
fi

# ── Push ────────────────────────────────────────────────────────────────────
head2 "Push"
if [[ -n "$(env_val FCM_PROJECT_ID)" ]]; then
    # Asked in the container: the server itself may have no Node.
    FCM="$($COMPOSE exec -T api zk-server check --settings 2>/dev/null | grep -A1 'FCM / Android' | sed -n '2s/^ *//p' || true)"
    case "$FCM" in
        configured) ok "FCM configured — Android push is on" ;;
        '') warn "FCM: the api could not be asked" ;;
        *) bad "FCM: $FCM" ;;
    esac
else
    warn "FCM not configured — Android push is off"
fi

# ── LiveKit ─────────────────────────────────────────────────────────────────
head2 "Voice"
# What ops/livekit-guard.sh found at its last check (it writes this every five
# minutes; the admin panel reads the same file). Reading it — not probing
# again — is what tells a running guard from one whose cron line is gone,
# the failure that left a WAN change unrepaired after every Unraid reboot.
# shellcheck source=lib/livekit-status.sh
. "$SCRIPT_DIR/lib/livekit-status.sh"
LK_STATUS="$APPDATA/control/status/livekit.json"
LK_EVENTS="$APPDATA/control/status/livekit-events.log"

voice_report() {
    if ! lk_status_read "$LK_STATUS"; then
        if [[ -f "$GUARD" ]]; then
            bad "the LiveKit guard has never run (sudo ./scripts/doctor.sh --fix schedules it and runs it once)"
        else
            bad "ops/livekit-guard.sh is missing — voice is not being looked after"
        fi
        return
    fi
    local j="$LKS_JSON" h up rss facts blk every win at r24
    if [[ -z "$LKS_AGE" || "$LKS_AGE" -gt 900 ]]; then
        bad "LiveKit guard not running — its last check was $(lk_dur "${LKS_AGE:-0}") ago (cron missing after an Unraid reboot? sudo ./scripts/doctor.sh --fix; its log: /var/log/zk-livekit.log)"
        warn "what it last saw: $(lk_str "$j" health), $(lk_local "$(lk_str "$j" checkedAt)")"
        return
    fi
    case "$(lk_str "$j" guard)" in
        off) warn "the LiveKit guard is switched off (LIVEKIT_GUARD=off in .env) — nothing restarts a hung SFU or follows a WAN change"; return ;;
        report) warn "the LiveKit guard only reports (LIVEKIT_GUARD=report) — it never restarts LiveKit" ;;
    esac

    h="$(lk_str "$j" health)"
    up="$(lk_num "$j" uptimeSec)"
    rss="$(lk_num "$j" rssMb)"
    facts=""
    [[ -n "$up" ]] && facts="up $(lk_dur "$up")"
    [[ -n "$rss" ]] && facts="$facts, ${rss} MB, $(lk_num "$j" openFiles) open files"
    [[ "$(lk_bool "$j" known)" == true ]] && facts="$facts; $(lk_num "$j" participants) in calls"
    case "$h" in
        ok) ok "LiveKit answers (checked $(lk_dur "$LKS_AGE") ago)${facts:+ — $facts}" ;;
        starting) ok "LiveKit has just started${facts:+ — $facts}" ;;
        degraded) warn "LiveKit answers but something is off (host $(lk_str "$j" host), proxy $(lk_str "$j" proxy), api $(lk_str "$j" api))${facts:+ — $facts}" ;;
        down) bad "LiveKit is not answering on port 7880 — the guard restarts it after 2 failed checks in a row (docker logs --tail 50 zekktris-livekit)" ;;
        crash-loop) bad "LiveKit keeps crashing and Docker keeps restarting it — docker logs --tail 50 zekktris-livekit (STUN unreachable at boot, a bad ops/livekit.yaml, or port 7880/7881/7882 already taken)" ;;
        stopped) bad "LiveKit is stopped ($(lk_str "$j" container)); the guard leaves a stopped SFU alone — start it: docker compose up -d livekit" ;;
        missing) bad "there is no zekktris-livekit container — create it: docker compose up -d livekit" ;;
        auth) bad "the api's LiveKit key/secret do not match the SFU's (.env edited but not applied?) — apply it: docker compose up -d livekit api" ;;
        path)
            if [[ "$(lk_str "$j" advice)" == check-network ]]; then
                bad "Caddy or the api cannot reach LiveKit though the host can, and a restart did not fix it — host.docker.internal must be the docker0 address LiveKit listens on (LIVEKIT_BIND_ADDRESSES; docs/SELF-HOSTING.md)"
            else
                bad "Caddy or the api cannot reach LiveKit though the host can (proxy: $(lk_str "$j" proxy), api: $(lk_str "$j" api)) — the guard restarts it once"
            fi ;;
        wan) bad "LiveKit advertises an old WAN address — off-LAN calls fail until it restarts (the guard does that unless its restart budget is spent)" ;;
        unknown) warn "the LiveKit guard skipped its last check: $(lk_str "$j" skipped)" ;;
        *) warn "LiveKit guard: $h" ;;
    esac

    case "$(lk_str "$j" wan)" in
        ok)
            local adv=""
            [[ -f "$ROOT/.livekit-wan.state" ]] && read -r _ adv < "$ROOT/.livekit-wan.state"
            ok "LiveKit advertises the current WAN address${adv:+ ($adv)}" ;;
        persistent-mismatch) warn "LiveKit's STUN address differs from the WAN address seen over HTTP even after a restart (multi-WAN or CGNAT?) — the guard does not restart for it" ;;
        lookup-failed) warn "could not confirm the WAN address (the two lookup services disagreed or did not answer)" ;;
        unknown) warn "LiveKit's advertised address is not known (its startup log rotated away before it was recorded); the next restart records it" ;;
        not-used) ok "media address pinned (LIVEKIT_USE_EXTERNAL_IP=false), no WAN check needed" ;;
    esac

    at="$(lk_str "$j" at)"
    r24="$(lk_num "$j" restarts24h)"
    if [[ "$(lk_bool "$j" gaveUp)" == true ]]; then
        bad "the LiveKit guard gave up: $(lk_num "$j" autoRestarts24h) automatic restarts in 24 h did not fix it — find the cause ($LK_EVENTS), then: sudo bash $GUARD --reset"
    elif [[ "${r24:-0}" -gt 2 ]]; then
        bad "LiveKit was restarted $r24 times in the last 24 h — something keeps breaking it (see $LK_EVENTS)"
    elif [[ -n "$at" ]]; then
        ok "last restart: $(lk_local "$at") ($(lk_str "$j" reason))$( [[ "$(lk_bool "$j" ok)" == false ]] && echo ' — it did NOT come back')"
    fi

    every="$(lk_num "$j" everyDays)"
    win="$(lk_str "$j" window) $(lk_str "$j" tz) (UTC$(lk_str "$j" utcOffset))"
    blk="$(lk_str "$j" blockedBy)"
    if [[ "$every" == 0 && "$(lk_num "$j" rssLimitMb)" == 0 ]]; then
        ok "preventive restarts are off (LIVEKIT_RESTART_EVERY_DAYS=0, LIVEKIT_RESTART_RSS_MB=0)"
    elif [[ "$(lk_bool "$j" overdue)" == true ]]; then
        warn "preventive restart overdue (up $(lk_dur "$up"), due every $every days in $win) — held by: ${blk:-?}"
    elif [[ "$(lk_bool "$j" due)" == true ]]; then
        ok "preventive restart due ($(lk_str "$j" dueReason)) — in the next quiet $win${blk:+; now held by: $blk}"
    else
        ok "preventive restart every $every days in $win, only while nobody is in a call$( [[ -n "$(lk_str "$j" dueAt)" ]] && echo "; next due $(lk_local "$(lk_str "$j" dueAt)")")"
    fi
    [[ "$blk" == config-changed ]] && warn "ops/livekit.yaml or ops/livekit-entrypoint.sh changed since LiveKit started; the preventive restart waits for you to apply it: docker compose restart livekit"
    [[ "$(lk_bool "$j" updateUnfinished)" == true ]] && warn "an update did not finish — ./scripts/update.sh finishes it"
    return 0
}

if [[ "$BUNDLED_SFU" == "0" ]]; then
    ok "voice uses an external SFU (LIVEKIT_WS_URL) — there is no bundled LiveKit to look after"
elif [[ -z "$(env_val LIVEKIT_API_KEY)" || -z "$(env_val LIVEKIT_API_SECRET)" ]]; then
    warn "no LiveKit key/secret in .env — voice is off (./install.sh generates them)"
elif [[ $GUARD_HOST -eq 0 ]]; then
    warn "the LiveKit guard runs only on a Linux Docker host — here (WSL, Docker Desktop or colima) LiveKit runs inside a VM it cannot reach, so it is not scheduled"
else
    # The running test compares the VALUE: `docker inspect` succeeds for a
    # stopped container too, so its exit status only says the container exists.
    if [[ "$(docker inspect -f '{{.State.Running}}' zekktris-livekit 2>/dev/null)" != "true" ]]; then
        warn "zekktris-livekit is not running (details below)"
    fi
    # --fix runs one guard check now, sharing the guard's lock, strikes and
    # restart budget — instead of this script restarting LiveKit on its own
    # say-so, which it once did on a single WAN lookup.
    if [[ "$FIX" == "1" && -f "$GUARD" ]]; then
        LK_BEFORE=""
        lk_status_read "$LK_STATUS" && LK_BEFORE="$(lk_str "$LKS_JSON" at)"
        LK_OUT="$(bash "$GUARD" --once 2>&1)"
        LK_RC=$?
        if lk_status_read "$LK_STATUS"; then
            LK_AFTER="$(lk_str "$LKS_JSON" at)"
            [[ -n "$LK_AFTER" && "$LK_AFTER" != "$LK_BEFORE" ]] && fixed "the LiveKit guard restarted LiveKit ($(lk_str "$LKS_JSON" reason))"
        fi
        [[ $LK_RC -eq 75 || $LK_RC -eq 77 ]] && warn "the LiveKit guard could not run now: $(tail -1 <<<"$LK_OUT")"
    fi
    voice_report
fi

# ── Backups ─────────────────────────────────────────────────────────────────
head2 "Backups"
# backup.sh wrote to <repo>/backups until it was pointed at the folder
# everything reads from. Bundles left there are invisible to the admin page,
# verify and restore.
if [[ -d "$ROOT/backups" && ! "$ROOT/backups" -ef "$APPDATA/backups" ]]; then
    LEGACY="$(ls -1 "$ROOT"/backups/zekktris-*.tar.gz 2>/dev/null | wc -l | tr -d ' ')"
    [[ "$LEGACY" -gt 0 ]] && warn "$LEGACY older bundle(s) in $ROOT/backups — move them to $APPDATA/backups so the admin page, verify and restore can see them"
fi
NEWEST="$(ls -1t "$APPDATA"/backups/zekktris-*.tar.gz 2>/dev/null | head -1)"
if [[ -z "$NEWEST" ]]; then
    if [[ "$FIX" == "1" ]]; then
        bash "$SCRIPT_DIR/backup.sh" --no-uploads >/dev/null 2>&1 && fixed "took a first backup" \
            || bad "no backups exist and taking one failed"
    else
        bad "NO BACKUPS EXIST — nothing here is recoverable"
    fi
else
    AGE_H=$(( ( $(date +%s) - $(stat -c %Y "$NEWEST" 2>/dev/null || stat -f %m "$NEWEST") ) / 3600 ))
    if [[ "$AGE_H" -gt 36 ]]; then
        bad "newest backup is ${AGE_H}h old — the schedule may not be running"
    else
        ok "newest backup ${AGE_H}h old"
    fi
    # `head -c 5` closes the pipe as soon as it has its bytes, killing tar with
    # SIGPIPE — and under `pipefail` that made the whole test fail, reporting a
    # perfectly good 1.1 GB bundle as unusable. A health check that cries wolf
    # about the backups is worse than one that stays quiet, so the tar segment
    # is allowed to die: what matters is the five bytes, not how tar exited.
    MAGIC="$({ tar -xzOf "$NEWEST" db.dump 2>/dev/null || true; } | head -c 5)"
    if [[ "$MAGIC" == "PGDMP" ]]; then
        ok "newest bundle's dump header is valid"
    else
        bad "newest bundle does not look like a usable backup (./scripts/restore.sh --check)"
    fi
fi

# ── Verdict ─────────────────────────────────────────────────────────────────
echo
if [[ "$PROBLEMS" -eq 0 ]]; then
    echo "${GREEN}${BOLD}All checks passed${RESET}${FIXED:+ (repaired $FIXED)}"
    exit 0
fi
echo "${RED}${BOLD}$PROBLEMS problem(s) remaining${RESET}${FIXED:+, repaired $FIXED}"
[[ "$FIX" == "1" ]] || echo "Re-run with --fix to repair what is safely repairable."
exit 1
