# shellcheck shell=bash
# ─────────────────────────────────────────────────────────────────────────────
# One setting in .env, read and written. Sourced by the scripts next to this
# folder, which run in the one that .env is in.
# ─────────────────────────────────────────────────────────────────────────────

# env_val NAME → as .env has it; nothing if it isn't there.
# What stands behind a closing quote, or behind a blank and a #, is a comment.
env_val() {
    grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- |
        sed -E -e 's/^("[^"]*").*/\1/' -e "s/^('[^']*').*/\1/" -e "/^[\"']/!s/[[:space:]]+#.*//" | tr -d '"'"'"' \r' || true
}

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
