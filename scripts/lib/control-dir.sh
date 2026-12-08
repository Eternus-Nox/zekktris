# shellcheck shell=bash
# ─────────────────────────────────────────────────────────────────────────────
# The host control folder ($APPDATA_PATH/control) is shared with the api
# container, which mounts all of it. Sourced by scripts/agent.sh and
# ops/livekit-guard.sh, both run as root from cron, which set ZK_WHO (the name
# their log lines carry) first.
#
# The api (uid 1000 inside its container) owns requests/ and nothing else here.
# Everything the root-run scripts write — the agent's lock and consumed
# request, status files, logs — lives in folders only root (or the user they
# run as) can change, or a symlink planted there would have root write through
# it to anywhere on the host. A folder someone else owns (install.sh run as a
# normal user, then the agent from root's crontab) is taken over, and any
# symlink already in it removed, before use.
# ─────────────────────────────────────────────────────────────────────────────

# control_dir_secure DIR… → 0 once every DIR is a real directory owned by root
# or by the user running this, and readable by the api (0755) whatever umask
# cron gave us; 1 with the reason on stderr otherwise.
control_dir_secure() {
    local dir owner
    for dir in "$@"; do
        if [[ -L "$dir" || ! -d "$dir" ]]; then
            echo "$(date -Iseconds) ${ZK_WHO:-zekktris}: refusing to run — $dir must be a real directory, not a link" >&2
            return 1
        fi
        owner="$(stat -c %u "$dir")"
        if [[ "$owner" != "0" && "$owner" != "$(id -u)" ]]; then
            if [[ "$(id -u)" != "0" ]] || ! chown root:root "$dir"; then
                echo "$(date -Iseconds) ${ZK_WHO:-zekktris}: refusing to run — $dir belongs to uid $owner;" \
                     "it must belong to the user this runs as (only requests/ belongs to the api)" >&2
                return 1
            fi
            find "$dir" -mindepth 1 -maxdepth 1 -type l -delete
            echo "$(date -Iseconds) ${ZK_WHO:-zekktris}: took ownership of $dir (was uid $owner)"
        fi
    done
    # The api walks through control/ to requests/ and reads status/.
    chmod 755 "$@"
}
