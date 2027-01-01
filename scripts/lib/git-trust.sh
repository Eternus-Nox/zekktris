# shellcheck shell=bash
# ─────────────────────────────────────────────────────────────────────────────
# Let this checkout's own scripts run git in it whoever owns the files.
#
# Git refuses every command in a repository whose folder belongs to another
# user ("detected dubious ownership"). On an Unraid share that is the normal
# state: the files belong to the share's user, and update.sh, doctor.sh, the
# agent and backups run as root. Git's own advice, `git config --global --add
# safe.directory …`, writes root's ~/.gitconfig, and on Unraid root's home
# lives in RAM, so that fix is gone after the next reboot and every update
# fails again. It did, on 2026-12-11.
#
# So the exception goes in the environment instead: GIT_CONFIG_COUNT and
# friends are git's "command" scope, which safe.directory honours from git
# 2.38 on (tested: 2.39, 2.40, 2.45, 2.49 and 2.50 honour it, 2.36 doesn't).
# It reaches only the script that sources this and the commands it starts,
# and nothing is written anywhere. Trusting the checkout these scripts run
# from widens nothing: running them as root already runs this checkout's code.
#
# Both spellings of the folder are listed. Git compares the folder it finds by
# walking up from the physical working directory, and before 2.46 it compared
# the text as is, so a symlinked path matches only in its resolved form.
#
# Older git reads safe.directory only from the system and global files, so
# when git still refuses after that, this folder is added to the global file,
# as git's own message suggests. After a reboot wipes it, the next run of any
# of these scripts adds it again. Pass --no-write from runs that promise to
# change nothing (doctor.sh without --fix, update.sh --check): they get the
# environment exception only.
#
# git is asked in the C locale because only its English wording is matched:
# "dubious ownership" from 2.35.4/2.36.2/2.37.1 on, "unsafe repository" in
# the releases before.
# ─────────────────────────────────────────────────────────────────────────────

zk_git_trust() { # <dir> [--no-write]
    local n="${GIT_CONFIG_COUNT:-0}" d physical err
    [[ "$n" =~ ^[0-9]+$ ]] || n=0
    physical="$(cd "$1" 2>/dev/null && pwd -P)" || physical=""
    for d in "$1" "$physical"; do
        [[ -n "$d" ]] || continue
        export "GIT_CONFIG_KEY_$n=safe.directory" "GIT_CONFIG_VALUE_$n=$d"
        n=$((n + 1))
    done
    # An exec bit that came or went (a push over SMB, doctor.sh --fix) is no edit.
    export "GIT_CONFIG_KEY_$n=core.fileMode" "GIT_CONFIG_VALUE_$n=false"
    export GIT_CONFIG_COUNT="$((n + 1))"

    [[ "${2:-}" == "--no-write" ]] && return 0
    command -v git >/dev/null 2>&1 || return 0
    err="$(LC_ALL=C git -C "$1" rev-parse --git-dir 2>&1 >/dev/null)" && return 0
    case "$err" in
        *"dubious ownership"*|*"unsafe repository"*)
            # The path git checks is the physical one (it walks up from
            # getcwd), so that is the one to add.
            if git config --global --add safe.directory "${physical:-$1}" 2>/dev/null; then
                echo "note: $(git --version 2>/dev/null) ignores the per-script exception, so ${physical:-$1} was added to safe.directory in the global git config" >&2
            fi ;;
    esac
    return 0
}

# Whether git's complaint is the ownership guard, in either wording.
zk_git_is_ownership_error() { # <git's error text, from LC_ALL=C>
    case "$1" in
        *"dubious ownership"*|*"unsafe repository"*) return 0 ;;
    esac
    return 1
}
