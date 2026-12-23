#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Who holds the apps' live connections: the api, or the Rust gateway.
#
#   ./scripts/gateway.sh status    who does now, and whether everything agrees
#   ./scripts/gateway.sh rust      the gateway (rust/crates/zk-gateway)
#   ./scripts/gateway.sh node      the api, as without this option
#
# Either way the apps reconnect by themselves within a few seconds. Nothing that
# is stored is touched, and calls go on. If the gateway doesn't come up, this
# puts everything back. The why and the numbers: docs/GATEWAY.md.
#
# The switch is COMPOSE_PROFILES in .env. Editing it by hand and running
# `docker compose up -d` works too, with a longer gap.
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

# COMPOSE_PROFILES as .env has it. The shell's own would win over .env, for this
# script but for nothing else.
unset COMPOSE_PROFILES
profiles() { grep -E '^COMPOSE_PROFILES=' .env | tail -1 | cut -d= -f2- | tr -d '"'"'"' \r' || true; }

# set_profiles LIST: in place, and only that line.
set_profiles() {
    local tmp; tmp="$(mktemp .env.gateway.XXXXXX)"
    chmod 600 "$tmp"
    if grep -qE '^COMPOSE_PROFILES=' .env; then
        sed "s|^COMPOSE_PROFILES=.*|COMPOSE_PROFILES=$1|" .env > "$tmp"
    else
        cat .env > "$tmp"
        [[ -z "$(tail -c1 .env)" ]] || echo >> "$tmp"
        echo "COMPOSE_PROFILES=$1" >> "$tmp"
    fi
    # Written into the file that is there: it keeps its owner and its rights.
    cat "$tmp" > .env
    rm -f "$tmp"
}
# The list without the gateway's two names.
without() { profiles | tr ',' '\n' | grep -vxE 'gateway|gateway-canary|' | paste -sd, - || true; }

gateway_state() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' zekktris-gateway 2>/dev/null || echo absent; }
wait_for_gateway() {
    for _ in $(seq 1 45); do
        [[ "$(gateway_state)" == healthy ]] && return 0
        # Ends as soon as it starts: a wrong setting, as a rule. It says which.
        [[ "$(docker inspect -f '{{.RestartCount}}' zekktris-gateway 2>/dev/null || echo 0)" -lt 5 ]] || return 1
        sleep 2
    done
    return 1
}
in_proxy() { $COMPOSE exec -T proxy "$@" 2>/dev/null; }

status() {
    local want caddy api
    want="$(profiles)"
    caddy="$(in_proxy printenv GATEWAY_PROFILE | tr -d '\r' || true)"
    api="$($COMPOSE exec -T api printenv GATEWAY 2>/dev/null | tr -d '\r' || true)"
    if [[ ",$caddy," == *",gateway,"* ]]; then
        ok "the Rust gateway holds the live connections ($(gateway_state))"
    elif [[ ",$caddy," == *",gateway-canary,"* ]]; then
        ok "the api holds them, except for the addresses in GATEWAY_CANARY_IPS (gateway: $(gateway_state))"
    else
        ok "the api holds the live connections"
    fi
    # .env may have changed with only some of them restarted.
    [[ "$caddy" == "$want" ]] || warn "the proxy still runs with COMPOSE_PROFILES='$caddy', .env says '$want': $COMPOSE up -d"
    [[ "$api" == "$want" ]] || warn "the api still runs with COMPOSE_PROFILES='$api', .env says '$want': $COMPOSE up -d"
    if [[ ",$caddy," == *",gateway,"* && "$(gateway_state)" != healthy ]]; then
        warn "the gateway isn't healthy, so the apps get no live updates. Go back with: $0 node"
        docker logs --tail 5 zekktris-gateway 2>&1 | sed 's/^/      /'
        return 1
    fi
}

to_node() {
    step "Handing the live connections to the api"
    set_profiles "$(without)"
    # The api first: people stay on the gateway until it is ready for them.
    $COMPOSE up -d --no-deps api
    wait_for_api 120 || fail "the api did not come up: $COMPOSE logs api"
    $COMPOSE up -d --no-deps proxy
    # `up` doesn't stop a service whose profile is off.
    docker rm -f zekktris-gateway >/dev/null 2>&1 || true
    ok "the api holds them now"
}

to_rust() {
    in_proxy grep -q GATEWAY_PROFILE /etc/caddy/Caddyfile \
        || fail "this proxy was built before the option existed. Run ./scripts/update.sh first. Nothing was changed."
    step "Building the gateway (some minutes, the first time)"
    COMPOSE_PROFILES=gateway $COMPOSE build gateway || fail "the build failed. Nothing was changed."
    local before; before="$(profiles)"
    local rest; rest="$(without)"
    set_profiles "${rest:+$rest,}gateway"
    step "Starting it"
    if ! { $COMPOSE up -d --no-deps gateway && wait_for_gateway; }; then
        docker logs --tail 15 zekktris-gateway 2>&1 | sed 's/^/      /' || true
        docker rm -f zekktris-gateway >/dev/null 2>&1 || true
        set_profiles "$before"
        fail "the gateway did not become healthy. Everything is as it was."
    fi
    step "Handing the live connections over"
    $COMPOSE up -d --no-deps proxy
    # Right away: until it restarts, the api believes that everybody has left.
    $COMPOSE up -d api
    if ! wait_for_api 120 || ! in_proxy wget -qO- http://gateway:4000/health/ready >/dev/null; then
        warn "something didn't come up, going back"
        to_node
        fail "the live connections are with the api again. $COMPOSE logs may say why."
    fi
    ok "the Rust gateway holds them now"
}

# After an update or any other start of everything (scripts/lib/start-stack.sh).
verify() {
    [[ ",$(profiles)," == *",gateway,"* ]] || return 0
    step "Waiting for the gateway"
    # Started once more by itself: something else may have kept it from starting.
    if $COMPOSE up -d --no-deps gateway && wait_for_gateway; then ok "it is healthy"; return 0; fi
    warn "the Rust gateway did not come up:"
    docker logs --tail 15 zekktris-gateway 2>&1 | sed 's/^/      /' || true
    to_node
    warn "the api holds the live connections for now. Once the cause is fixed: $0 rust"
    return 1
}

case "${1:-}" in
    status) status ;;
    verify) verify ;;
    rust) to_rust; status ;;
    node) to_node; status ;;
    *) sed -n '3,17p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
