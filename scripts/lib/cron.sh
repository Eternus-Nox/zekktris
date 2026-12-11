# shellcheck shell=bash
# ─────────────────────────────────────────────────────────────────────────────
# Zekktris's own scheduled jobs: the maintenance agent, the LiveKit guard and
# the scheduled backups. Sourced by scripts/doctor.sh and scripts/agent.sh.
#
# Every line we own ends in a marker comment ("# zekktris-agent", …). A
# crontab is the whole machine's, so these functions only ever add, replace or
# remove lines carrying our markers — never anything else in there.
#
# WHY TWO PLACES. On a normal Linux host the lines live in root's crontab
# (`crontab -`). On Unraid that crontab lives in RAM and is EMPTIED AT EVERY
# REBOOT, which is how the LiveKit watchdog quietly disappeared: nothing put
# it back, the admin panel still said the agent was running, and the next WAN
# address change broke every off-LAN call until someone restarted LiveKit by
# hand. Unraid's own way to keep a job is a .cron file on the flash drive:
# /usr/local/sbin/update_cron concatenates /boot/config/plugins/*/*.cron into
# /etc/cron.d/root, at boot and whenever it is run. So on Unraid our lines go
# into /boot/config/plugins/dynamix/zekktris.cron — written only when its
# content changes, to spare the flash — and come OUT of root's crontab, where a
# second copy would run every job twice.
#
# READING ALWAYS LOOKS AT BOTH root's crontab and /etc/cron.d/root. A check that
# reads only one reports a scheduled job as missing, or a missing one as
# scheduled, depending on which of the two installed it.
#
# The paths are variables so a test can point them at a scratch directory.
# ─────────────────────────────────────────────────────────────────────────────

ZK_CRON_FILE="${ZK_CRON_FILE:-/boot/config/plugins/dynamix/zekktris.cron}"
ZK_CRON_SYSTAB="${ZK_CRON_SYSTAB:-/etc/cron.d/root}"
ZK_CRON_UPDATE="${ZK_CRON_UPDATE:-/usr/local/sbin/update_cron}"
ZK_CRON_UNRAID="${ZK_CRON_UNRAID:-/etc/unraid-version}"

# The file starts with an empty line on purpose: update_cron concatenates every
# plugin's .cron file, and one whose last line has no newline would otherwise
# run straight into ours.
ZK_CRON_HEADER="# Zekktris host jobs: the maintenance agent, the LiveKit guard and scheduled
# backups. Written by scripts/doctor.sh --fix and the admin panel's backup
# toggle (scripts/lib/cron.sh); Unraid copies it into /etc/cron.d/root at boot."

# zk_cron_persistent → 0 on Unraid with update_cron, where our lines belong in
# the .cron file on the flash rather than in root's (volatile) crontab.
zk_cron_persistent() { [[ -f "$ZK_CRON_UNRAID" && -x "$ZK_CRON_UPDATE" ]]; }

# zk_cron_job "<schedule>" <log> <name> <script> [arg…] → one cron line.
# The -f test keeps it silent while the script is unreachable — on Unraid the
# repository sits on the array, and cron starts running the .cron file at boot,
# before the array does (or while it is stopped).
#
# The script runs through bash, never on its exec bit: this server's checkout
# is updated by a push over SMB, which can land a file without +x. A line that
# tested -x then skipped the job silently, every time — no run, no log, while
# the line itself still looked right.
zk_cron_job() {
    local sched="$1" log="$2" name="$3" script args=""
    shift 3
    script="$(printf '%q' "$1")"
    shift
    [[ $# -gt 0 ]] && args=" $*"
    printf '%s [ -f %s ] && bash %s%s >> %s 2>&1 # %s' "$sched" "$script" "$script" "$args" "$log" "$name"
}

# Root's crontab, or nothing when there is none. Fails (1) when one exists but
# cannot be read: rewriting it from an empty read would wipe the operator's
# own entries, which is the one thing these functions must never do.
_zk_cron_read_crontab() {
    local out msg
    if out="$(crontab -l 2>/dev/null)"; then
        printf '%s' "$out"
        return 0
    fi
    msg="$(crontab -l 2>&1 >/dev/null)"
    case "$msg" in
        *"no crontab"*|*"No such file"*) return 0 ;;
    esac
    return 1
}

# Every line cron actually runs, from both places (comments left out).
_zk_cron_active() {
    { crontab -l 2>/dev/null || true; cat "$ZK_CRON_SYSTAB" 2>/dev/null || true; } \
        | grep -v -e '^[[:space:]]*#' -e '^[[:space:]]*$' || true
}

# zk_cron_lines <name> → the active lines carrying "# <name>", from both places.
# A line present in both is printed twice, because cron runs it twice.
zk_cron_lines() { _zk_cron_active | grep -E "# ${1}[[:space:]]*\$" || true; }

# zk_cron_has <name> → 0 when at least one active line carries the marker.
zk_cron_has() { [[ -n "$(zk_cron_lines "$1")" ]]; }

# zk_cron_saved_lines <name> → the lines carrying "# <name>" in the Unraid
# .cron file, applied or not. What a boot without update_cron — or a fallback
# that only reached root's (RAM) crontab, then a reboot — leaves out of
# /etc/cron.d/root is still here, and a rewrite that only knew the active
# lines would delete it from the flash for good.
zk_cron_saved_lines() {
    grep -v -e '^[[:space:]]*#' -e '^[[:space:]]*$' "$ZK_CRON_FILE" 2>/dev/null \
        | grep -E "# ${1}[[:space:]]*\$" || true
}

# zk_cron_state <name> [<wanted line>] → prints one of, worst first:
#   missing    not scheduled at all
#   duplicate  scheduled more than once (every run happens twice)
#   volatile   Unraid only: in root's crontab, which the next reboot empties
#   outdated   scheduled, but not as <wanted line> (an older path or flags)
#   ok         scheduled once, as wanted, where it survives a reboot
zk_cron_state() {
    local lines count
    lines="$(zk_cron_lines "$1")"
    if [[ -z "$lines" ]]; then echo missing; return; fi
    count="$(printf '%s\n' "$lines" | grep -c .)"
    if [[ "$count" -gt 1 ]]; then echo duplicate; return; fi
    if zk_cron_persistent && ! grep -qxF -- "$lines" "$ZK_CRON_SYSTAB" 2>/dev/null; then
        echo volatile; return
    fi
    if [[ -n "${2:-}" && "$lines" != "$2" ]]; then echo outdated; return; fi
    echo ok
}

# _zk_cron_merge <text> <pattern>… -- [<line>…] → <text> without the lines that
# match any pattern, followed by the new lines.
_zk_cron_merge() {
    local text="$1"
    shift
    local -a pats=()
    while [[ $# -gt 0 && "$1" != "--" ]]; do pats+=(-e "$1"); shift; done
    shift
    if [[ -n "$text" ]]; then printf '%s\n' "$text" | grep -Ev "${pats[@]}" || true; fi
    if [[ $# -gt 0 ]]; then printf '%s\n' "$@"; fi
}

# Replace the marked lines in root's crontab. Writes only when that changes it.
_zk_cron_apply_crontab() {
    local cur new
    if ! cur="$(_zk_cron_read_crontab)"; then
        ZK_CRON_NOTE="could not read root's crontab, so it was left alone"
        return 1
    fi
    new="$(_zk_cron_merge "$cur" "$@")"
    [[ "$new" == "$cur" ]] && return 0
    if printf '%s\n' "$new" | crontab -; then
        ZK_CRON_CHANGED=1
        return 0
    fi
    ZK_CRON_NOTE="crontab refused the new table"
    return 1
}

# Replace the marked lines in the Unraid .cron file, apply it with update_cron
# and check that cron really has them; then take them out of root's crontab.
_zk_cron_apply_unraid() {
    local -a pats=() lines=()
    while [[ $# -gt 0 && "$1" != "--" ]]; do pats+=("$1"); shift; done
    shift
    lines=("$@")
    local cur body new line missing=0
    cur="$(cat "$ZK_CRON_FILE" 2>/dev/null || true)"
    # The file is ours: the header is rewritten every time, anything else
    # without one of our markers is kept as it is.
    body="$(printf '%s\n' "$cur" | grep -v -e '^[[:space:]]*#' -e '^[[:space:]]*$' || true)"
    body="$(_zk_cron_merge "$body" "${pats[@]}" -- ${lines[@]+"${lines[@]}"})"
    new=""
    [[ -n "$body" ]] && new="$(printf '\n%s\n%s' "$ZK_CRON_HEADER" "$body")"

    if [[ "$new" != "$cur" ]]; then
        if [[ -z "$new" ]]; then
            rm -f "$ZK_CRON_FILE"
        elif ! { mkdir -p "$(dirname "$ZK_CRON_FILE")" \
                 && printf '%s\n' "$new" > "$ZK_CRON_FILE.new" \
                 && mv -f "$ZK_CRON_FILE.new" "$ZK_CRON_FILE"; } 2>/dev/null; then
            rm -f "$ZK_CRON_FILE.new" 2>/dev/null
            ZK_CRON_NOTE="could not write $ZK_CRON_FILE — kept in root's crontab, which the next reboot empties"
            _zk_cron_apply_crontab "${pats[@]}" -- ${lines[@]+"${lines[@]}"}
            return 2
        fi
        ZK_CRON_CHANGED=1
        "$ZK_CRON_UPDATE" >/dev/null 2>&1
    fi

    for line in ${lines[@]+"${lines[@]}"}; do
        grep -qxF -- "$line" "$ZK_CRON_SYSTAB" 2>/dev/null || missing=1
    done
    if [[ $missing -eq 1 ]]; then
        # Written earlier but never applied: update_cron did not run at this
        # boot (Unraid 6.12.4 had that bug inside a VM). Apply it now.
        "$ZK_CRON_UPDATE" >/dev/null 2>&1
        missing=0
        for line in "${lines[@]}"; do
            grep -qxF -- "$line" "$ZK_CRON_SYSTAB" 2>/dev/null || missing=1
        done
    fi
    if [[ $missing -eq 1 ]]; then
        # Cron does not have them, so put them where it certainly looks — they
        # run from now until the next reboot, and the next --fix tries again.
        ZK_CRON_NOTE="update_cron did not put them in $ZK_CRON_SYSTAB — kept in root's crontab until the next reboot"
        _zk_cron_apply_crontab "${pats[@]}" -- "${lines[@]}"
        return 2
    fi
    # Cron has them from the flash now; a copy in root's crontab would run
    # every job a second time.
    _zk_cron_apply_crontab "${pats[@]}" --
}

# zk_cron_apply "<name> [<name>…]" [<line>…]
#   Every scheduled line carrying one of the markers is replaced by the given
#   lines; with no lines they are removed. On Unraid this edits the .cron file
#   (only if its content changes) and runs update_cron; elsewhere root's
#   crontab. Sets ZK_CRON_CHANGED (1 when anything was rewritten) and
#   ZK_CRON_NOTE (why it fell short). Returns 0 when done, 2 when the lines
#   only made it into root's crontab on Unraid (they run, but not after a
#   reboot), 1 when nothing could be written.
zk_cron_apply() {
    local names="$1" name
    shift
    local -a pats=()
    for name in $names; do pats+=("# ${name}[[:space:]]*\$"); done
    # shellcheck disable=SC2034  # both are read by the caller
    ZK_CRON_CHANGED=0
    # shellcheck disable=SC2034
    ZK_CRON_NOTE=""
    if zk_cron_persistent; then
        _zk_cron_apply_unraid "${pats[@]}" -- "$@"
    else
        _zk_cron_apply_crontab "${pats[@]}" -- "$@"
    fi
}
