#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Update this instance to the latest committed code — safely.
#
#   ./scripts/update.sh            back up, pull, rebuild, health-gate, roll back on failure
#   ./scripts/update.sh --check    report what an update WOULD bring, change nothing
#   ./scripts/update.sh --no-backup    skip the pre-update backup (don't)
#   ./scripts/update.sh --to 3d47c852  that version instead of the latest: the way back
#
# WHY THIS IS A HOST SCRIPT AND NOT AN ADMIN BUTTON.
#
# Updating means rebuilding and replacing the very container that would be
# serving the request, which a container cannot do to itself cleanly. Doing it
# from the API would need the Docker socket — a root-equivalent handle on the
# host, reachable over HTTP.
#
# And migrations apply themselves at boot. A one-click update in the admin UI
# would therefore run schema changes against production with nobody looking:
# migration 0123 alters the messages table. That is a thing to do deliberately,
# after a backup, with the output in front of you — which is what this is.
#
# The safety net is the health gate. If the new build fails its startup checks
# the previous image is put back automatically, because an instance that is
# down after an update is far worse than one that is merely out of date. A
# build that fails puts the previous code back without restarting anything,
# and an update that stopped halfway is picked up again by the next run.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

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

MODE="update"; DO_BACKUP=1; TO=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --check) MODE="check"; shift ;;
        --no-backup) DO_BACKUP=0; shift ;;
        --to) TO="${2:-}"; [[ -n "$TO" ]] || fail "--to which version?"; shift 2 ;;
        -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) fail "unknown argument: $1" ;;
    esac
done

# Git refuses a checkout owned by another user, the normal state of an Unraid
# share (this runs as root); lib/git-trust.sh says why the exception lives in
# the environment. Exported, so backup.sh, run below, inherits it. --check
# promises to change nothing, so it never falls back to the global git config.
# shellcheck source=lib/git-trust.sh
. "$SCRIPT_DIR/lib/git-trust.sh"
if [[ "$MODE" == "check" ]]; then zk_git_trust "$ROOT" --no-write; else zk_git_trust "$ROOT"; fi

command -v docker >/dev/null 2>&1 || fail "docker not found in PATH"
if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then COMPOSE="docker-compose"
else fail "docker compose not found"; fi

# wait_for_api and why the api is started before the rest. Read now, before
# the merge below can change or (on a rollback) remove it.
# shellcheck source=lib/start-stack.sh
. "$SCRIPT_DIR/lib/start-stack.sh"
# shellcheck source=lib/env-file.sh
. "$SCRIPT_DIR/lib/env-file.sh"

# What is ready of the server in Rust takes over, once: where nobody has decided
# about that yet (scripts/rust.sh). It is no reason for an update to fail.
rust_once() {
    [[ -f "$SCRIPT_DIR/rust.sh" ]] || return 0
    local how=on
    case "$(env_val RUST_AREAS),$(env_val COMPOSE_PROFILES)," in
        *,gateway-canary,*) return 0 ;; # the gateway is on trial: that comes first
        all,*,gateway,* | all,gateway,* | alone,*,gateway,* | alone,gateway,*) return 0 ;; # it runs
        alone,*) how=alone ;;           # the gateway didn't come up the last time
        ,* | all,*) ;;                  # not decided, or the switch didn't get to its end
        *) return 0 ;;                  # off, or names of areas
    esac
    echo
    step "Switching the server to Rust (back with ./scripts/rust.sh off)"
    bash "$SCRIPT_DIR/rust.sh" "$how" || warn "Node does everything, as before. The next update tries again."
}

# ── What would change ───────────────────────────────────────────────────────
step "Checking for updates"
# The error is captured rather than piped into grep: under pipefail a pipeline
# takes git's failure even when grep matches, so the ownership case was never
# recognised and always fell through to the vaguer message below.
if ! GIT_ERR="$(LC_ALL=C git rev-parse HEAD 2>&1 >/dev/null)"; then
    if zk_git_is_ownership_error "$GIT_ERR"; then
        fail "git refuses this directory because another user owns it ($ROOT). Allow it for root with:
      git config --global --add safe.directory '$(pwd -P)'
    (Unraid forgets that setting at every reboot)"
    fi
    fail "not a usable git repository: $ROOT
    git said: ${GIT_ERR%%$'\n'*}"
fi
CURRENT="$(git rev-parse HEAD)"
# Where an update that moved the code started from, until it ends healthy or
# rolled back. Inside .git, so it is neither tracked nor a local edit.
UNFINISHED="$(git rev-parse --git-path zekktris-update-unfinished)"
# What came up healthy last: the way back, for a run that can't go it by itself.
LAST_HEALTHY="$(git rev-parse --git-path zekktris-update-healthy)"
# Where no update has written that down yet, it is what lay here when the image that
# runs was built. Since then more than one version can have been pushed.
if [[ "$MODE" != check && ! -f "$LAST_HEALTHY" && ! -f "$UNFINISHED" && "$(api_health)" == healthy ]]; then
    BUILT="$({ docker inspect --format '{{.Created}}' "$(docker inspect --format '{{.Image}}' zekktris-api)" || true; } 2>/dev/null)"
    git rev-parse -q --verify "@{$BUILT}" > "$LAST_HEALTHY" 2>/dev/null || rm -f "$LAST_HEALTHY"
fi

# Puts the code at a commit. --keep, never --hard: it moves only the files that
# differ and keeps the operator's own edits to others. Git tells an edit by more
# than the contents, and on a share (Unraid's /mnt/user, or one written to over
# the network) that can change by itself, so it looks at the files anew first.
code_at() {
    git update-index -q --refresh >/dev/null 2>&1 || true
    git reset --keep "$1" >/dev/null
}

# TWO TOPOLOGIES, and this box is the second one.
#
# A clone that PULLS has an upstream to fetch from. But this checkout IS the
# origin — the development machine pushes straight into it (receive.
# denyCurrentBranch=updateInstead), so the working tree is already whatever was
# last pushed and there is nothing upstream to fetch. Fetching from a
# non-existent remote was a hard failure at the first step.
DEPLOY_ONLY=0
CAME_FROM=""
if [[ -n "$TO" ]]; then
    git rev-parse -q --verify "$TO^{commit}" >/dev/null || fail "there is no version $TO here"
    [[ "$MODE" != "check" ]] || { git --no-pager log --oneline "$TO..HEAD" | sed 's/^/    without /'; exit 0; }
    CAME_FROM="$(git rev-parse --short HEAD)"
    code_at "$TO" || fail "could not put the code at $TO. Check 'git status'. Nothing was changed."
    rm -f "$UNFINISHED"
    # Before there was that script nothing compared what Rust answers with Node.
    # A decision against it stays, for the way forward. Later versions may still
    # need Node.
    if [[ ! -f "$SCRIPT_DIR/rust.sh" ]]; then
        case "$(env_val RUST_AREAS)" in '' | off | none) ;; *) set_env RUST_AREAS "" ;; esac
    elif [[ "$(env_val RUST_AREAS)" == alone ]] && ! grep -q 'rust.sh alone' "$SCRIPT_DIR/rust.sh"; then
        set_env RUST_AREAS all
    fi
    CURRENT="$(git rev-parse HEAD)"
    DEPLOY_ONLY=1
elif ! git remote get-url origin >/dev/null 2>&1; then
    DEPLOY_ONLY=1
    ok "no upstream — this checkout receives pushes directly"
elif ! git fetch --quiet origin 2>/dev/null; then
    DEPLOY_ONLY=1
    warn "upstream unreachable — deploying the working tree as it stands"
fi

if [[ "$DEPLOY_ONLY" == "1" ]]; then
    TARGET="$CURRENT"
    ok "deploying $(git rev-parse --short HEAD)"
    # Which migrations are on disk but not yet applied is the API's business —
    # it runs them at boot and its startup checks are the gate. What can be said
    # here is which ones arrived recently, so a schema change is not a surprise.
    RECENT="$(git log --since='7 days ago' --name-only --pretty=format: -- packages/db/migrations/ 2>/dev/null | grep '\.sql$' | sort -u || true)"
    if [[ -n "$RECENT" ]]; then
        warn "migrations added in the last 7 days (applied at boot, NOT undone by a rollback):"
        echo "$RECENT" | sed 's/^/      /'
    fi
else
    TARGET="$(git rev-parse origin/master)"
    # An update that stopped after the code moved (the run was killed, or the
    # rest of the stack did not start) left the checkout at its target, which
    # would read as "already up to date" from then on while the containers ran
    # something else. The marker says where it got to: the commit it started
    # from until the api is healthy on the new code, that new commit after.
    PREV="$(cat "$UNFINISHED" 2>/dev/null || true)"
    if [[ -n "$PREV" ]] && git merge-base --is-ancestor "$PREV" HEAD 2>/dev/null; then
        PREV="$(git rev-parse "$PREV")"
        if [[ "$PREV" != "$CURRENT" ]]; then
            # Stopped before the new code passed the health gate: start from
            # where that update started, so this run finishes it and can still
            # roll back to there.
            CURRENT="$PREV"
            warn "the update from $(git rev-parse --short "$CURRENT") did not finish — $([[ "$MODE" == check ]] && echo "the next update picks it up again" || echo "picking it up again")"
        elif [[ "$CURRENT" == "$TARGET" ]]; then
            # The api passed the health gate on this code; only starting the
            # rest of the stack is left. Nothing to rebuild or roll back.
            if [[ "$MODE" == "check" ]]; then
                warn "the last update did not finish starting the stack — the next update does that"
                exit 0
            fi
            step "Finishing the last update: starting the rest of the stack"
            start_the_rest || fail "the rest of the stack did not start. Fix the error above, then run the update again."
            echo "$CURRENT" > "$LAST_HEALTHY"
            ok "${BOLD}Updated to $(git rev-parse --short HEAD) and healthy.${RESET}"
            rust_once
            rm -f "$UNFINISHED"
            exit 0
        fi
        # Otherwise the api is healthy on HEAD and there is more upstream: an
        # ordinary update from HEAD, which starts the whole stack anyway.
    fi
    if [[ "$CURRENT" == "$TARGET" ]]; then
        ok "already up to date ($(git rev-parse --short HEAD))"
        exit 0
    fi
    echo
    git --no-pager log --oneline "$CURRENT..$TARGET" | sed 's/^/    /'
    echo
fi

# Migrations are the part that cannot be rolled back by swapping an image, so
# call them out separately and loudly.
PENDING_MIGRATIONS="$(git diff --name-only "$CURRENT..$TARGET" -- packages/db/migrations/ 2>/dev/null | grep -c '\.sql$' || true)"
if [[ "${PENDING_MIGRATIONS:-0}" -gt 0 ]]; then
    warn "${PENDING_MIGRATIONS} new migration(s) — these apply at boot and a rollback of the image does NOT undo them"
    git diff --name-only "$CURRENT..$TARGET" -- packages/db/migrations/ | grep '\.sql$' | sed 's/^/      /'
fi

# Local edits to tracked files — ops/livekit.yaml asks for one, and compose or
# Caddyfile tweaks are common — survive the update and a rollback, EXCEPT in a
# file the update itself changes: git would refuse the merge halfway through,
# so say which files up front instead.
LOCAL_EDITS="$(git diff --name-only HEAD 2>/dev/null || true)"
if [[ -n "$LOCAL_EDITS" ]]; then
    CLASHES="$(comm -12 <(echo "$LOCAL_EDITS" | sort) <(git diff --name-only "$CURRENT" "$TARGET" | sort))"
    if [[ -n "$CLASHES" ]]; then
        echo "$CLASHES" | sed 's/^/      /'
        fail "these files have local edits AND are changed by the update. Save your
    changes (git diff > ~/zekktris-local.patch), then 'git checkout -- <file>' or
    'git stash', update, and re-apply them."
    fi
    ok "local edits kept across the update: $(echo "$LOCAL_EDITS" | tr '\n' ' ')"
fi

# Trusting Cloudflare's client-IP header is opt-in (EDGE_PROXY). An install
# behind a Cloudflare Tunnel that has not opted in would, after this update, see
# every visitor as the tunnel's address — and rate-limit and ban them as one.
EDGE_WARNING=""
EDGE_PROXY_SET="$(env_val EDGE_PROXY)"
if [[ "${EDGE_PROXY_SET:-none}" != "cloudflare" ]] \
    && grep -q '"Cf-Warp-Tag-Id"' <<<"$(docker logs --tail 300 zekktris-proxy 2>&1 || true)"; then
    EDGE_WARNING="requests arrive through a Cloudflare Tunnel but .env does not set EDGE_PROXY=cloudflare — add it, then: $COMPOSE up -d proxy"
    warn "$EDGE_WARNING"
fi

# A build needs room where Docker keeps its images. On Unraid that is docker.img,
# which can be full while the disks are not.
DOCKER_DIR="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
DOCKER_FREE_G="$(df -Pk "${DOCKER_DIR:-/var/lib/docker}" 2>/dev/null | awk 'NR==2{printf "%d", $4/1048576}' || true)"
if [[ -n "$DOCKER_FREE_G" ]] && (( DOCKER_FREE_G < 6 )); then
    ROOM="Docker has only ${DOCKER_FREE_G}G left for images, and a build needs about 5.
    'docker image prune' and 'docker builder prune' free what nothing uses"
    if (( DOCKER_FREE_G < 3 )) && [[ "$MODE" != "check" ]]; then fail "$ROOM. Nothing was changed."; fi
    warn "$ROOM."
fi

if [[ "$MODE" == "check" ]]; then
    echo
    ok "Check only. Nothing was changed."
    exit 0
fi

# ── Back up first ───────────────────────────────────────────────────────────
if [[ "$DO_BACKUP" == "1" ]]; then
    # A stopped stack still has a database volume worth protecting — a
    # migration applies at boot, and "the stack was down" is no reason to skip
    # the safety net. backup.sh needs the db container, so start just that one
    # and wait, rather than refusing to run or silently backing up nothing.
    if ! $COMPOSE ps db --format '{{.State}}' 2>/dev/null | grep -q running; then
        step "Starting the database for the pre-update backup"
        $COMPOSE up -d db >/dev/null 2>&1 || fail "could not start the db service"
        for _ in $(seq 1 30); do
            $COMPOSE exec -T db pg_isready -U commune >/dev/null 2>&1 && break
            sleep 1
        done
    fi
    step "Taking a pre-update backup"
    # Database + config only: it is seconds rather than minutes, and a schema
    # migration is what an update can damage, not the attachments on disk. (One
    # did move attachments into other folders; docs/SELF-HOSTING.md section 6
    # says what that means for restoring this backup.)
    # Through bash, not the exec bit, which a push over SMB can drop — and a
    # backup.sh that "failed" that way would refuse every update.
    if bash "$SCRIPT_DIR/backup.sh" --no-uploads >/dev/null 2>&1; then
        ok "backup taken"
    elif $COMPOSE exec -T db psql -U commune -d commune -tAc 'select 1' >/dev/null 2>&1; then
        fail "pre-update backup failed — refusing to update without one"
    else
        # A database with nothing in it yet (first run on a fresh volume) has
        # nothing to lose, and demanding a backup of it would block the very
        # first deploy. Anything else is a real failure and stops above.
        warn "no database to back up yet — continuing (first deploy)"
    fi
else
    warn "skipping the pre-update backup (--no-backup)"
fi

# ── Update ──────────────────────────────────────────────────────────────────
if [[ "$DEPLOY_ONLY" == "0" ]]; then
    step "Pulling $TARGET"
    echo "$CURRENT" > "$UNFINISHED"
    git merge --ff-only origin/master || fail "cannot fast-forward — the working tree has diverged; resolve it by hand"
fi

# What to build: the Rust gateway too, where it is switched on (docs/GATEWAY.md).
# Asked again after a rollback, whose code may not know it.
services() { echo api proxy; $COMPOSE config --services 2>/dev/null | grep -x gateway || true; }

step "Rebuilding"
# shellcheck disable=SC2046  # several words on purpose
if ! build_images $(services); then
    # Nothing has been restarted, so the previous build is still what runs.
    echo
    if [[ "$DEPLOY_ONLY" == "1" ]]; then
        # This run deploys the checkout as it stands, so there is no earlier
        # commit here to go back to, but nothing was restarted either.
        fail "The build failed. Nothing was restarted, so the previous build is still running.
    Don't run '$COMPOSE up -d' by hand until a build succeeds: an image that finished
    building is already tagged with the new code. Fix the error above (a network failure, a
    full disk, or less than 1.5 GB of free memory), then run this again."
    fi
    # The code goes back too: left at $TARGET, every later run would find it
    # already up to date and never build it again.
    code_at "$CURRENT" || fail "The build failed, and the code could not be rolled back (git reset --keep $CURRENT failed).
    Nothing was restarted. Check 'git status'; the next update run tries again."
    rm -f "$UNFINISHED"
    # A service that finished building before the failure is already tagged
    # with the new code, and the next plain `up -d` would start it. Build the
    # previous code again (from cache, mostly) so the tags match what runs.
    step "Restoring the previous images (from the build cache, mostly)"
    # shellcheck disable=SC2046
    build_images $(services) >/dev/null 2>&1 \
        || warn "could not rebuild the previous images; do not run '$COMPOSE up -d' by hand before the next update"
    fail "Update failed: the build did not complete. Nothing was restarted and the code is back
    at $(git rev-parse --short HEAD). Fix the error above (a network failure, a full disk, less
    than 1.5 GB of free memory, or a setting the new docker-compose.yml requires in .env),
    then run the update again."
fi

# The api alone first (scripts/lib/start-stack.sh says why); the proxy and the
# rest follow once it is healthy. A failure here is not fatal: the wait below
# then fails too, and that is what rolls back.
step "Restarting the api"
API_STARTED=1
$COMPOSE up -d api || API_STARTED=0

step "Waiting for startup checks (up to about 3 minutes)"
HEALTHY=0
if [[ "$API_STARTED" == "1" ]] && wait_for_api 90; then HEALTHY=1; fi

if [[ "$HEALTHY" == "1" ]]; then
    # From here on the new code is the one to fall back to, never what this
    # update started from: it has passed the health gate.
    [[ "$DEPLOY_ONLY" == "1" ]] || echo "$TARGET" > "$UNFINISHED"
    step "Starting the rest of the stack"
    # The update stays marked unfinished here, so running it again finishes it.
    start_the_rest || fail "the api is healthy on the new code, but the rest of the stack did not start.
    Fix the error above, then run the update again (it only starts the rest)."
    git rev-parse HEAD > "$LAST_HEALTHY"
    echo
    ok "${BOLD}Updated to $(git rev-parse --short HEAD) and healthy.${RESET}"
    # --to moved this checkout. Where nothing can be pulled, an update without --to
    # stays at the version it finds here, so say how to get away from it again.
    [[ -z "$CAME_FROM" || "$CAME_FROM" == "$(git rev-parse --short HEAD)" ]] ||
        ok "The version you came from again:  bash $0 --to $CAME_FROM"
    [[ -z "$EDGE_WARNING" ]] || warn "$EDGE_WARNING"
    rust_once
    # Only now: a switch that was cut off is finished by the next run too.
    rm -f "$UNFINISHED"
    exit 0
fi

# ── Roll back ───────────────────────────────────────────────────────────────
# The code goes back. Any migration that already ran does NOT — which is why
# the backup above is not optional and why new migrations are called out before
# anything is touched.
if [[ "$DEPLOY_ONLY" == "1" ]]; then
    # It doesn't go back by itself: this run deploys the checkout as it stands.
    # In the push topology the code DID move (the push moved it), so don't call
    # it unchanged; rebuilding the same tree would only fail the same way.
    BEFORE="$(cat "$LAST_HEALTHY" 2>/dev/null || git rev-parse -q --verify '@{1}' 2>/dev/null || true)"
    BACK=""
    [[ -z "$BEFORE" || "$BEFORE" == "$CURRENT" ]] || BACK="
    The version before it again:  bash $0 --to $(git rev-parse --short "$BEFORE")"
    echo
    fail "The rebuild of $(git rev-parse --short HEAD) did not come up healthy, and the api is now
    running it.$BACK
    Why it didn't:  $COMPOSE logs api --tail 80
    Once the cause is fixed, start it with:  $COMPOSE up -d"
fi

# Kept: they are gone once the previous build takes over. The reason is said
# again at the end, where it isn't buried under the rebuild. The api prints
# every startup check, so that is the ones that failed, not the last lines.
NEW_BUILD_LOG="$($COMPOSE logs api --tail 40 2>&1 | sed 's/^/      /' || true)"
warn "the new build did not come up healthy. Its last log lines:"
printf '%s\n' "$NEW_BUILD_LOG" >&2
warn "rolling the code back to $CURRENT"
# The operator's uncommitted edits stay: the check above guarantees that they
# are in files the update didn't change.
code_at "$CURRENT" || fail "could not roll the code back (git reset --keep $CURRENT failed).
    The code is still at $TARGET. Check 'git status', then roll back by hand."
rm -f "$UNFINISHED"
# shellcheck disable=SC2046
if ! { build_images $(services) && $COMPOSE up -d api && wait_for_api 90 && start_the_rest; }; then
    echo
    fail "Update failed. The code is back at $(git rev-parse --short HEAD), but the previous build did not come up
    healthy either. Check: $COMPOSE logs api --tail 80
    Once the cause is fixed, start it with: $COMPOSE up -d
    Migrations that had already applied stay, and the previous version is meant to run on them.
    If it can't, the pre-update backup is there: docs/SELF-HOSTING.md section 6 before restoring it."
fi
echo
WHY="$(grep -A1 '✗' <<<"$NEW_BUILD_LOG" || true)"
WHY="${WHY:-$(tail -n 10 <<<"$NEW_BUILD_LOG")}"
fail "Update failed and was rolled back. What the new build said:
$(cut -c1-300 <<<"$WHY")
Migrations that had already applied stay, and the previous version is meant to run on them.
If it doesn't work, the pre-update backup is there: docs/SELF-HOSTING.md section 6 before restoring it."
