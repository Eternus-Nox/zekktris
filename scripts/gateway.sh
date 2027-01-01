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
# `docker compose up -d` works too, with a longer gap. zk-server, which answers
# requests in Rust, needs the gateway: scripts/rust.sh switches both.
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
unset COMPOSE_PROFILES
profiles() { env_val COMPOSE_PROFILES; }
set_profiles() { set_env COMPOSE_PROFILES "$1"; }
# The list without the gateway's two names.
without() { profiles | tr ',' '\n' | grep -vxE 'gateway|gateway-canary' | grep . | paste -sd, - || true; }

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
    { $COMPOSE up -d --no-deps api && wait_for_api 120; } \
        || fail "the api did not come up ($COMPOSE logs api). Once the cause is fixed: $COMPOSE up -d"
    $COMPOSE up -d --no-deps proxy || fail "the proxy did not start. Once the cause is fixed: $COMPOSE up -d"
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
        [[ "$before" != *gateway-canary* ]] || $COMPOSE up -d --no-deps gateway || true
        fail "the gateway did not become healthy. Everything is as it was."
    fi
    step "Handing the live connections over"
    # The api right after the proxy: until it restarts, it believes that everybody has left.
    if ! { $COMPOSE up -d --no-deps proxy && $COMPOSE up -d api && wait_for_api 120 \
        && in_proxy wget -qO- http://gateway:4000/health/ready >/dev/null; }; then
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
    case "$(env_val RUST_AREAS)" in
        all | alone) warn "Node does everything for now. The next update tries again, or: ./scripts/rust.sh on" ;;
        *) warn "the api holds the live connections for now. Once the cause is fixed: $0 rust" ;;
    esac
    return 1
}

case "${1:-}" in
    status) status ;;
    verify) verify ;;
    rust) to_rust; status ;;
    node)
        # zk-server needs the gateway: whoever takes back one takes back both.
        case "$(env_val RUST_AREAS)" in all | alone) exec bash "$SCRIPT_DIR/rust.sh" off ;; esac
        to_node; status ;;
    *) sed -n '3,18p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
