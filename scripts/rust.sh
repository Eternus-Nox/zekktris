#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# How much of the server runs in Rust: all that is ready for it, or nothing.
#
#   ./scripts/rust.sh status    what does now, and how it goes
#   ./scripts/rust.sh on        all that is ready
#   ./scripts/rust.sh off       nothing: Node does everything, as it used to
#
# Two programs. The gateway holds the apps' live connections (docs/GATEWAY.md).
# zk-server stands in front of the api, answers more than half of its routes and
# passes the rest on (rust/docs/server.md). While it runs it compares its answers
# with Node's, and where the two differ people get Node's.
#
# Switching takes some seconds, in which the apps reconnect by themselves. Nothing
# that is stored is touched, and calls go on. If something doesn't come up, this
# puts everything back.
#
# scripts/update.sh says `on` once by itself. What was decided here stays, over
# updates too. It is in .env: COMPOSE_PROFILES and RUST_AREAS.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

if [[ -t 1 ]]; then
    BOLD="$(printf '\033[1m')"; GREEN="$(printf '\033[32m')"
    YELLOW="$(printf '\033[33m')"; RED="$(printf '\033[31m')"; RESET="$(printf '\033[0m')"
else
    BOLD=""; GREEN=""; YELLOW=""; RED=""; RESET=""
fi
step() { echo "${BOLD}▶${RESET} $*"; }
ok()   { echo "  ${GREEN}✓${RESET} $*"; }
warn() { echo "  ${YELLOW}!${RESET} $*"; }
fail() { echo "  ${RED}✗${RESET} $*" >&2; exit 1; }

if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then COMPOSE="docker-compose"
else fail "Docker Compose is not installed"; fi
[[ -f .env ]] || fail "no .env here — run ./install.sh first"

# shellcheck source=lib/start-stack.sh
. "$SCRIPT_DIR/lib/start-stack.sh"
# shellcheck source=lib/env-file.sh
. "$SCRIPT_DIR/lib/env-file.sh"

# The shell's own would win over .env, for this script but for nothing else.
unset COMPOSE_PROFILES RUST_AREAS

gateway() { bash "$SCRIPT_DIR/gateway.sh" "$@"; }
gateway_is_on() { [[ ",$(env_val COMPOSE_PROFILES)," == *",gateway,"* ]]; }
in_api() { $COMPOSE exec -T api wget -qO- -T 10 "http://127.0.0.1:3000$1" 2>/dev/null; }
# What zk-server says about itself. Nothing: it isn't there.
report() { in_api /health/rust | grep -E 'answered in Rust|^!' || true; }

restart_api() {
    $COMPOSE up -d --no-deps api && wait_for_api 120
}

# Something that it answers, that both answer, and that Node does. An answer that
# differs is no reason to go back: people get Node's, and `status` tells of it.
looks_right() {
    [[ -n "$(report)" ]] || { warn "the Rust server doesn't run: $COMPOSE logs api"; return 1; }
    if ! in_api /api/v1/instance/info >/dev/null || ! in_api /health/ready >/dev/null; then
        warn "it runs, but the api can't be reached through it"; return 1
    fi
}

status() {
    local fine=0 said
    gateway status || fine=1
    said="$(report)"
    if [[ -z "$said" ]]; then
        case "$(env_val RUST_AREAS)" in
            '' | off) ok "Node answers all requests" ;;
            *)  warn "RUST_AREAS=$(env_val RUST_AREAS) in .env, but Node answers everything: the Rust server needs the gateway, or it kept failing ($COMPOSE logs api | grep zk-server)"
                fine=1 ;;
        esac
    elif [[ "$said" == *$'\n!'* ]]; then
        warn "${said%%$'\n'*}"
        sed -n 's/^! /      /p' <<<"$said"
        warn "people got Node's answer there, so nothing is broken. These lines are for whoever works on it."
    else
        ok "$said"
    fi
    return $fine
}

on() {
    local areas profiles gateway_was_on=0
    areas="$(env_val RUST_AREAS)"
    profiles="$(env_val COMPOSE_PROFILES)"
    if gateway_is_on; then gateway_was_on=1
    # A switch that was broken off. Nothing was decided by that.
    elif [[ "$areas" == all ]]; then areas=""; fi
    set_env RUST_AREAS all
    # The gateway's own switch restarts the api, which reads both then.
    if [[ $gateway_was_on == 0 ]]; then
        gateway rust && looks_right && return
    else
        step "Starting the Rust server in front of the api"
        restart_api && looks_right && return
    fi
    warn "going back"
    set_env RUST_AREAS "$areas"
    if [[ $gateway_was_on == 0 ]] && gateway_is_on; then gateway node; else restart_api; fi
    if [[ "$(env_val COMPOSE_PROFILES)" != "$profiles" ]]; then # the gateway was on trial
        set_env COMPOSE_PROFILES "$profiles"
        $COMPOSE up -d --no-deps gateway api proxy
    fi
    fail "That didn't work. Everything is as it was before."
}

off() {
    set_env RUST_AREAS off
    if [[ "$(env_val COMPOSE_PROFILES)" == *gateway* ]]; then
        gateway node
    else
        step "Restarting the api without the Rust server"
        restart_api || fail "the api did not come up: $COMPOSE logs api"
    fi
}

case "${1:-}" in
    status) status ;;
    on) on; status ;;
    off) off; status ;;
    *) sed -n '3,20p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
