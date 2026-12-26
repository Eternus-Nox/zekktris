# shellcheck shell=bash
# ─────────────────────────────────────────────────────────────────────────────
# One setting in .env, read and written. Sourced by scripts/gateway.sh,
# scripts/rust.sh and scripts/update.sh, which run in the folder it is in.
# ─────────────────────────────────────────────────────────────────────────────

# env_val NAME → as .env has it; nothing if it isn't there.
env_val() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"' \r' || true; }

# set_env NAME VALUE: in place, and only that line.
set_env() {
    local tmp; tmp="$(mktemp .env.new.XXXXXX)"
    chmod 600 "$tmp"
    if grep -qE "^$1=" .env; then
        sed "s|^$1=.*|$1=$2|" .env > "$tmp"
    else
        cat .env > "$tmp"
        [[ -z "$(tail -c1 .env)" ]] || echo >> "$tmp"
        echo "$1=$2" >> "$tmp"
    fi
    # Written into the file that is there: it keeps its owner and its rights.
    cat "$tmp" > .env
    rm -f "$tmp"
}
