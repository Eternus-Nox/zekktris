#!/bin/sh
# Commands for whoever runs the server, inside the api container:
#
#   docker compose exec api zekktris <command> [options]
set -eu
command="${1:-}"
case "$command" in
    create-admin | check | reencrypt-fields | vapid-keys | voice-health | migrate)
        # In Rust where the rest of the server is (scripts/rust.sh).
        case "${RUST_AREAS:-}" in all | alone) exec zk-server "$@" ;; esac
        shift
        exec node "/app/bin/$command.js" "$@"
        ;;
    *)
        cat >&2 <<'HELP'
zekktris create-admin --email you@example.com   make or promote an admin
zekktris check [--settings]                     what the server checks at every start; or .env alone
zekktris vapid-keys                             a new key pair for browser notifications
zekktris reencrypt-fields                       after FIELD_ENCRYPTION_KEY changed
zekktris migrate                                bring the database up to date (the server does it at every start)
zekktris voice-health                           what ops/livekit-guard.sh asks
HELP
        exit 2
        ;;
esac
