# Self-Hosting Zekktris

A complete, copy-paste guide to running your own Zekktris instance with Docker
Compose. The whole stack — web app, API, database, cache, and (optionally)
voice — comes up with one command.

---

## What you're running

One `docker compose` stack:

| Service | What it is |
| --- | --- |
| `proxy` | Caddy — serves the web app + API, and gets HTTPS automatically |
| `api` | the Zekktris server |
| `gateway` | the apps' live connections ([`RUST.md`](RUST.md)) |
| `db` | Postgres 16 |
| `cache` | Redis 7 |
| `livekit` | voice/video SFU (bundled, on by default) |

All your data lives in one folder on the host (`APPDATA_PATH`), and
`./scripts/backup.sh` turns it into a single restorable bundle (§7).

---

## Prerequisites

- A Linux server with **Docker** and the **Docker Compose v2** plugin:
  ```bash
  docker --version && docker compose version
  ```
  If missing, install it from your distribution's packages or
  [docs.docker.com/engine/install](https://docs.docker.com/engine/install/).
  (`./install.sh` can also run Docker's convenience script for you, but only
  if you say yes — it runs a downloaded script as root.)
- **openssl** (almost always preinstalled): `command -v openssl`
- Optional but recommended: a **domain name** (e.g. `chat.example.com`) with a
  DNS **A record** pointing at the server's public IP, and ports **80** + **443**
  open. You need this for real HTTPS.

---

## 1. Get the code onto the server

```bash
git clone https://github.com/Eternus-Nox/zekktris.git
cd zekktris
```

(A git checkout is what `./scripts/update.sh` updates later.)

---

## 2. First run (one command)

```bash
./install.sh            # or: --domain chat.example.com | --ip | --lan
```

The installer:
- asks how people will reach the server (a domain, just your public IP, or
  your home network only) and works out the network side (LAN address, public
  IP, carrier-grade NAT, UPnP port forwarding, ufw/firewalld),
- creates `.env` from the template and **fills in fresh random secrets**
  (database password, JWT and field-encryption keys, LiveKit and Web-Push keys),
- creates the data folder (`APPDATA_PATH` — `<repo>/data` by default,
  `/mnt/user/appdata/zekktris` on Unraid),
- builds and starts the stack and waits for the API's health checks and HTTPS,
- on Linux, offers to run `./scripts/doctor.sh --fix`, which schedules the
  maintenance agent (the admin panel's backup/update buttons) and the voice
  guard (see "Voice self-healing" in §5).

Re-running it never replaces your secrets; `--reconfigure` changes how the
server is reached. (`./scripts/setup.sh` still works — it runs the installer.)

---

## 3. Make yourself the admin

(`./install.sh` does this for you — it asks for the admin email and password.)

Create the admin account from the server itself:

```bash
docker compose exec api zekktris create-admin --email you@example.com
```

It asks for the password twice (hidden; nothing lands in your shell history)
and creates the account already verified and admin. To pipe the password in
instead, add `-T` and send it on stdin. If an account with that email already
exists — say you registered in the app first — it's made admin and its
password is left alone (press Enter at the prompt). Registration may already
be open, though, so an existing account is only promoted if its address is
verified (`--promote-unverified` overrides that, if you're sure it's yours),
and `--create-only` refuses an existing account outright — the installer uses
that on a fresh install, so someone who registers your address first stops
the install instead of becoming admin. `--check` just reports whether the
server has an admin. Re-running `./install.sh` on a server with no admin asks
for one again.

The older alternative is `BOOTSTRAP_ADMIN_EMAIL=you@example.com` in `.env`:
while no admin exists, an account with that address is promoted once the
address is **verified** (at boot, at signup, or when the emailed link is
clicked). Without SMTP every signup counts as verified, so on a server with
open registration whoever registers that address first becomes admin — use
the command above there.

---

## 4. Put it on your domain with HTTPS

`./install.sh --domain chat.example.com` does all of this. By hand, edit `.env`
and set these (Caddy will fetch a Let's Encrypt cert automatically):

```
PUBLIC_URL=https://chat.example.com
SITE_ADDRESS=https://chat.example.com
HTTP_PORT=80
HTTPS_PORT=443
COOKIE_SECURE=true
```

(Let's Encrypt registration is anonymous; `ACME_EMAIL` isn't used for
certificates — see the global block at the top of `ops/Caddyfile`.)

Then make sure your DNS A record points at the server and ports 80 + 443 are
open, and apply:

```bash
docker compose up -d proxy
```

Visit `https://chat.example.com`. The cert is issued on first request (give it
a few seconds).

> **The one gotcha:** `COOKIE_SECURE` must match your scheme. `https://` →
> `true`; `http://` → `false`. A mismatch makes login *silently* fail (the
> browser drops the auth cookie). If you can register but never stay logged in,
> this is why.
>
> Behind an edge proxy that already does TLS (Cloudflare Tunnel, nginx, …)?
> Leave `SITE_ADDRESS=:5550` and point the edge proxy at `SERVER-IP:5550`; still
> set `PUBLIC_URL=https://…` and `COOKIE_SECURE=true`.
>
> **Behind Cloudflare** (orange-cloud DNS or a Cloudflare Tunnel) also set
> `EDGE_PROXY=cloudflare` and run `docker compose up -d proxy`, or every visitor
> appears to come from Cloudflare/the tunnel, so per-IP rate limits and bans
> hit everyone at once. Leave it at the default `none` everywhere else: it is
> what stops visitors choosing their own address with a forged header. See
> `ops/caddy-modes/README`.

---

## 5. Optional features

Each is independent — skip any you don't want. After editing `.env`, apply with
`docker compose up -d api` (or `proxy` for the cert/port changes above).

### Voice & video

Voice/video is **bundled and self-hosted by default** — the `livekit` service
in `docker-compose.yml` comes up with the rest of the stack, so a standalone
instance hosts its own SFU with no external account.

- `install.sh` generates a `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` for you (and
  leaves `LIVEKIT_WS_URL` empty). If you fill `.env` by hand, set any key plus a
  32+ char secret — the api and the `livekit` container must share the same pair.
- **Signaling** rides your own origin: the api hands clients a same-origin
  `wss://<your host>/livekit` URL that Caddy reverse-proxies to the SFU, so it
  uses your existing host + TLS cert. No extra port to expose for signaling —
  the SFU's port 7880 listens only on 127.0.0.1 and the Docker bridge address
  Caddy and the api reach it through (`LIVEKIT_BIND_ADDRESSES` overrides it;
  see `ops/livekit-entrypoint.sh`).
- **Host networking is required.** The SFU runs with `network_mode: host` so it
  can advertise the host's real LAN IP as an ICE candidate. On the default
  Docker bridge it would only see its bridge IP (e.g. `192.168.144.2`) and
  advertise that — an address no browser can reach, so every candidate pair
  fails and voice loops on "negotiation timed out". This is LiveKit's
  documented Docker setup.
- **Media** is WebRTC over **UDP 7882** (primary) + **TCP 7881** (fallback);
  with host networking the SFU binds these directly on the host. Same-LAN
  clients connect automatically via the host LAN IP. For clients off the LAN,
  open/forward UDP 7882 + TCP 7881 in the firewall/router.
- **Advertised IP**: host networking gives the LAN-IP candidate for free.
  `LIVEKIT_USE_EXTERNAL_IP=true` (default) also STUN-discovers the public IP
  for remote clients. Pin a single address only if STUN misbehaves: set
  `LIVEKIT_HOST` to a reachable IP **and** `LIVEKIT_USE_EXTERNAL_IP=false`.
- Because the SFU is on host networking it isn't reachable as `livekit` from
  the bridge; the api and Caddy reach it via `host.docker.internal` (declared
  under `extra_hosts`). This needs Docker 20.10+ (unraid has it). To confirm
  what the SFU advertised, check `docker logs zekktris-livekit` at startup.
- The bundled server image is pinned to an exact `v1.9.x` patch so it speaks
  the client's signaling protocol; change it deliberately with
  `LIVEKIT_IMAGE_TAG`.

Prefer a managed SFU? Set `LIVEKIT_WS_URL=wss://<project>.livekit.cloud` and
`LIVEKIT_HTTP_URL=https://<project>.livekit.cloud` (the api's room-admin calls,
such as kicks and moves, go there; it defaults to the bundled SFU) plus its
`LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`; the bundled container then goes
unused (you can stop it).

If both LiveKit keys are blank, the app still runs, but voice has no audio:
the web and desktop apps say "Voice isn't set up on this server yet", the
iPhone app "presence only — voice isn't configured on the server", and
Android "Voice not available". Setting only one of the two (or a published
pair) makes the api refuse to start at its startup checks.

### Voice self-healing

The bundled LiveKit runs for weeks at a time, and a few things break voice
without any error: a WAN address change (LiveKit discovers its public address
once, at start, and keeps offering the old one, so every off-LAN call fails),
a hung SFU (still running, no longer answering), or whatever builds up in a
long-running process. `ops/livekit-guard.sh` looks after it. Every 5 minutes
it asks LiveKit itself (`:7880/`, three tries), checks that Caddy and the api
can reach it the way calls do, compares the address LiveKit advertises with
your WAN address (two lookup services must agree), and notes who is in a
call. It restarts LiveKit (`docker restart -t 5 zekktris-livekit`: calls drop
for a few seconds and the apps reconnect by themselves) when:

| What | When |
| --- | --- |
| No answer on port 7880 | 2 checks in a row, whether or not anyone is in a call |
| 406 "Not Ready" (hung, or starved of CPU) | 3 checks in a row with nobody in a call, or 6 regardless |
| Caddy or the api can't reach it, though the host can | 2 checks in a row, once. If that restart doesn't fix it, it's configuration: the guard stops and says so |
| The advertised address is no longer the WAN address | at once. If the fresh start finds the same address again (multi-WAN, CGNAT), that pair is remembered and never restarted for again |
| Weekly | after `LIVEKIT_RESTART_EVERY_DAYS` of uptime, inside `LIVEKIT_RESTART_WINDOW`, only with nobody in a call, nobody joining in the last 10 minutes and 15 quiet minutes, and only if `ops/livekit.yaml` and `ops/livekit-entrypoint.sh` haven't changed since LiveKit started. Never forced: a busy night just waits |

Restarts are at least 30 minutes apart and at most 4 a day; past that the
guard gives up (and says so) until a day has passed or you run
`sudo ops/livekit-guard.sh --reset`. It never acts on a container Docker is
restarting (a crash loop), one that was stopped on purpose, or one that
started less than 3 minutes ago, and it checks nothing while the host agent
runs a job, while an update or restore runs, or while
`$APPDATA_PATH/control/paused` exists (`touch` it to pause the agent and the
guard during maintenance; `rm` it afterwards). A restart you ask for —
`sudo ops/livekit-guard.sh --restart-now`, which is also what the admin
panel's restart button runs — happens at once whatever the budget, only never
within 2 minutes of the previous one.

Settings (`.env`, all optional; read at every check, no restart needed):

| Setting | Default | |
| --- | --- | --- |
| `LIVEKIT_GUARD` | `on` | `report` checks and reports but never restarts; `off` stops checking |
| `LIVEKIT_RESTART_EVERY_DAYS` | `7` | the weekly restart; `0` turns it off |
| `LIVEKIT_RESTART_WINDOW` | `05:00-06:00` | **host-local time** (`doctor.sh` prints the zone); may cross midnight, e.g. `23:30-01:00` |
| `LIVEKIT_RESTART_RSS_MB` | `1024` | also restart (in the window, while idle) once LiveKit holds more memory than this with nobody in a call; `0` turns it off |

Where to look:

- `sudo ops/livekit-guard.sh --status`: the last check, in words.
  `--dry-run` runs a check and says what it would do, without doing it.
- `$APPDATA_PATH/control/status/livekit.json`: the same, for the admin panel
  and `doctor.sh` (codes, counts and times; never keys or addresses).
- `$APPDATA_PATH/control/status/livekit-events.log`: restarts, give-ups, WAN
  mismatches, and the first held weekly restart each night. It survives
  reboots, which `/var/log` on Unraid does not.
- `/var/log/zk-livekit.log`: one line when something changes, plus one
  heartbeat a day.

**What a restart can't fix**, so the guard doesn't try (`doctor.sh` and the
log say what's wrong): UDP 7882 / TCP 7881 not forwarded or blocked by a
firewall; carrier-grade or double NAT; a `LIVEKIT_HOST` pinned to a LAN
address that has since changed; LiveKit keys edited in `.env` but not applied
(`docker compose up -d livekit api` — `docker restart` keeps the old
environment); a broken `ops/livekit.yaml` (an `interfaces` filter naming an
interface that doesn't exist kills voice entirely); a host out of memory or
disk; networks that block both UDP and TCP 7881 (those need TURN, which isn't
set up).

**Scheduling it.** `sudo ./scripts/doctor.sh --fix` installs it next to the
maintenance agent (`./install.sh` offers to run that at the end):

```
*/5 * * * * [ -f <repo>/ops/livekit-guard.sh ] && bash <repo>/ops/livekit-guard.sh >> /var/log/zk-livekit.log 2>&1 # zekktris-livekit
```

Every line runs its script through `bash`, so a checkout that lost the exec
bit (a push over SMB can do that) still runs it; `doctor.sh --fix` puts the
bit back too. Servers set up before the guard existed call
`ops/livekit-wan-watchdog.sh`, which now forwards to it; `doctor.sh --fix`
rewrites the line, and older lines of its own. On **Unraid**,
root's crontab lives in RAM and is emptied at every reboot, which is how the
old WAN watchdog quietly disappeared. There `doctor.sh --fix` writes the lines
to `/boot/config/plugins/dynamix/zekktris.cron` on the flash drive instead
(only when they change) and runs `update_cron`, which Unraid also runs at
every boot to load them into `/etc/cron.d/root`. Check with
`grep zekktris /etc/cron.d/root`. On an Unraid without
`/usr/local/sbin/update_cron`, save the table once
(`crontab -l > /boot/config/zekktris.crontab`) and add
`crontab /boot/config/zekktris.crontab` to `/boot/config/go`, which Unraid
runs at boot.

### Email (password resets & verification)

Point at any SMTP relay (Resend, Brevo, SendGrid, etc.):

```
SMTP_HOST=smtp.resend.com
SMTP_USER=resend
SMTP_PASS=your-api-key
SMTP_FROM=noreply@example.com
```

`SMTP_FROM` must be a bare address: a display name such as
`Zekktris <noreply@example.com>` fails validation and the api won't start.

The mail server has to offer encryption, with a valid certificate: STARTTLS on
port 587, or TLS from the start on port 465 with `SMTP_SECURE=true`. Without
encryption, mail goes only to a server on this machine or in your own network.
To any other, sending fails and the api's log shows the code `ETLS`.

Without SMTP, password reset says "Password reset is not available — this
server has no email configured" — everything else works.

### Push notifications

The installer already generated `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` for
you, so browser (web) push works out of the box — over HTTPS, which means the
IP and domain options. (Don't regenerate them once people have subscribed — it
invalidates their subscriptions.) The official iOS and Android apps get no
push from a self-hosted server: APNs and FCM need the app owner's keys, so on
phones notifications only arrive while the app is open.

---

## 6. Updating

```bash
./scripts/update.sh --check   # what an update would bring (new migrations called out)
./scripts/update.sh           # back up, pull, rebuild, health-gate, roll back on failure
./scripts/update.sh --to 3d47c852   # that version instead of the latest: the way back
```

Once, at the end of the first update that knows how, the server switches to Rust as
far as that is ready. It says so, takes a few minutes longer, and goes back by itself
if something doesn't come up: [`RUST.md`](RUST.md).

Migrations run automatically on API boot and are **not** undone by a rollback —
the pre-update backup is there in case the previous version can't run on them.
Local edits to tracked files (an
`ops/livekit.yaml` interface filter, a compose tweak) are kept across the update
and a rollback; if the update itself changes one of those files, the script
stops before touching anything and tells you which.

If the new images fail to build (a network failure, a full disk, or a setting
a new `docker-compose.yml` requires that `.env` lacks), nothing is restarted
and the code goes back to where it was, so running the update again (or
pressing **Update** in the admin UI again) retries it. An update that stopped
after the code moved — the rest of the stack did not start, or the run was
killed — is picked up again by the next run rather than reported as already up
to date; if the new code had already passed its health check, that run only
starts the rest of the stack. **Restart** in the admin UI finishes it too.
Finish an interrupted update one of those two ways rather than with a manual
`docker compose up -d --build`: the scripts can't see a manual rebuild, so the
next update would still treat the commit the interrupted one started from as
the version to roll back to. If you did rebuild by hand, delete
`.git/zekktris-update-unfinished`.

### Going back to the previous version

Go back **without** restoring the database: the previous version is meant to
run on the newer schema, and everything written since the update stays. Restore
the pre-update backup only if it doesn't work, and know that:

- The restore script of the previous version may be the one on disk again. The
  one before December 2026 left accounts untouched when restoring over a newer
  database, and said it had restored them. Update first, then restore.
- The December 2026 update moves older attachments under random keys in the
  background (`docker compose logs api | grep "cdn re-key"`). A database from
  before it doesn't know where they went, so they show as missing until you
  update again, which finds them.
- It also fits older profile pictures, server pictures and banners to their
  spots. The files from before stay for 30 days, so a database from before the
  update shows them until then; after that only a full backup has them.
- People who confirmed their email address while the previous version was
  running count as unconfirmed for guardian requests and for "Forgot password"
  afterwards. Once you have updated again, this makes up for it:

  ```bash
  sed -n '/^UPDATE /,/^--> /p' packages/db/migrations/0142_email_proven_at.sql | docker compose exec -T db psql -U commune -d commune
  ```

### Once, after the December 2026 update, behind Cloudflare

Older attachments had guessable addresses that Cloudflare may still be serving
from its cache. When the log says `cdn re-key finished`, use **Caching →
Configuration → Purge Everything** once. (Not earlier, or the old addresses can
be cached again.)

---

## 7. Backups

```bash
./scripts/backup.sh               # full bundle: database, uploads, .env, secrets/
./scripts/backup.sh --no-uploads  # database + config only (seconds)
./scripts/restore.sh --check      # prove the newest bundle would restore
```

Bundles are written to `$APPDATA_PATH/backups/` — the folder **Admin → Backup &
Maintenance**, the admin's verify/restore buttons and `./scripts/doctor.sh` all
read. (Before this was unified, `backup.sh` wrote to `<repo>/backups/`; move any
bundles left there.) The admin page can also schedule a nightly database-only
and a weekly full backup once the host agent is installed
(`sudo ./scripts/doctor.sh --fix` — the agent runs from root's crontab, on
Unraid from a `.cron` file on the flash drive so it survives reboots, and logs
to `/var/log`). **Copy bundles off the machine** — a backup on the
disk that died is not a backup.

A bundle holds the whole database, `.env` (with the field-encryption keys) and
the APNs key: treat a copy of it as a copy of the server. Bundles are `0600`,
and `backups/`, `control/` and the `.env.*` copies are git- and docker-ignored.

To move to a new machine, set it up with `./install.sh`, copy the bundle over,
and run `./scripts/restore.sh --force <bundle>`. The restore applies the
bundle's `.env` (keeping this machine's `APPDATA_PATH`) **before** it starts the
database, sets the database password to the bundle's, and stops with an error
rather than reporting success on a half-restored instance. That `.env` carries
the old machine's address settings too, so if the new machine is reached
differently, run `./install.sh --reconfigure` afterwards.

---

## 8. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Can register but never stay logged in | `COOKIE_SECURE` doesn't match `PUBLIC_URL` scheme. https→true, http→false. |
| HTTPS cert never issues | DNS A record not pointing here, or ports 80/443 closed. `docker compose logs proxy`. |
| API won't start | Check `docker compose logs api` — usually a bad `.env` value (e.g. equal JWT secrets, or a missing required var). |
| An update rolls back every time, and the api's log looks healthy | That log is the previous version's. The new one's last lines are in the update's own output, just before "rolling the code back". Usually a value in `.env` it no longer accepts: compare `JWT_SECRET`, `JWT_REFRESH_SECRET` and `DB_PASSWORD` with `.env.example`, whose examples it refuses to start on. |
| Joining voice says "Voice isn't set up on this server yet" (iPhone: "presence only", Android: "Voice not available") | LiveKit keys not set — see §5. |
| Password reset says no email is configured | SMTP not configured — see §5. |
| No admin account | `docker compose exec api zekktris create-admin --email you@example.com` (see §3). |
| Everyone shares one IP in the sessions list / rate limits hit everyone | Behind Cloudflare without `EDGE_PROXY=cloudflare` — see §4. |
| `docker compose up -d` says `container zekktris-api is unhealthy` after an update or restore | The api's one-time handover of `uploads/` is still running (§9). Wait for `api-entrypoint: handed …` in `docker compose logs api` and for the api to show `healthy` in `docker compose ps`, then run `docker compose up -d` again. |
| Calls worked from outside, then stopped (the home network still works) | Usually the WAN address changed. The voice guard restarts LiveKit within 5 minutes if it is scheduled: `sudo ops/livekit-guard.sh --status`. Says "not running"? `sudo ./scripts/doctor.sh --fix` (§5, "Voice self-healing"). Otherwise check that UDP 7882 / TCP 7881 are still forwarded. |
| `doctor.sh` or the admin panel says the LiveKit guard (or the agent) isn't running, after a reboot | Its cron line is gone (on Unraid, root's crontab is emptied at every reboot): `sudo ./scripts/doctor.sh --fix`, which on Unraid also makes it survive reboots. |
| `doctor.sh` says the LiveKit guard gave up | 4 automatic restarts in a day didn't fix it, so something a restart can't fix is wrong (§5). Read `$APPDATA_PATH/control/status/livekit-events.log` and `docker logs --tail 50 zekktris-livekit`, fix the cause, then `sudo ops/livekit-guard.sh --reset`. |
| LiveKit restarts by itself early one morning a week | The weekly restart (§5, "Voice self-healing"): only while nobody is in a call. Move it with `LIVEKIT_RESTART_WINDOW`, turn it off with `LIVEKIT_RESTART_EVERY_DAYS=0`. |

Useful commands:

```bash
./scripts/doctor.sh               # health check; --fix repairs what it safely can
sudo ops/livekit-guard.sh --status    # the voice guard's last check (§5)
docker compose ps                 # what's running
docker compose logs -f api        # follow the server log
docker compose restart api        # restart just the API
docker compose down               # stop everything (data persists)
```

---

## 9. Security notes for operators

- **The api runs as an unprivileged user** (`node`, uid 1000). On the first
  boot after updating, its entrypoint hands `uploads/` and `control/requests/`
  (written by root until then) to that user before the api starts — on a large
  uploads folder that pass takes a while, and restoring a bundle taken before
  this change brings it back once. `update.sh`, `restore.sh` and `install.sh`
  start the api on its own first, wait for the pass (up to an hour), and only
  then start the proxy and the rest. But the update that first brings this in
  still runs the previous `update.sh`, and a plain `docker compose up -d` does
  not wait: once the pass outlasts the api's health check (about two minutes)
  it stops with `dependency failed to start: container zekktris-api is
  unhealthy`, leaving the site down. The pass carries on regardless; wait for
  `api-entrypoint: handed /data/uploads to 'node'` in `docker compose logs api`
  and for `docker compose ps` to show the api `healthy` (up to half a minute
  later), then run `docker compose up -d` again. With many gigabytes of
  uploads, run `sudo chown -R 1000:1000 <APPDATA_PATH>/uploads` on the host
  before that update instead. If the entrypoint cannot hand them over (an NFS
  export with root_squash, say) the api keeps running as root and says so in
  `docker compose logs api`.
  `control/` itself and `control/status/` stay root's, because the root-run
  `scripts/agent.sh` writes there; the agent refuses to run if they are not. A
  host account that also has uid 1000 can write to `uploads/` and
  `control/requests/`. Caddy keeps running as root (it owns the certificate
  store from earlier installs); Postgres and Redis drop privileges inside
  their official images.
- **Client IPs** are only taken from a proxy when you say one is in front
  (`EDGE_PROXY`, §4).
- **Webhook tokens** are masked in Caddy's logs (`/api/webhooks/<id>/REDACTED`).
- **LiveKit Cloud credential in the git history.** Early versions of the setup
  script committed a LiveKit Cloud API key/secret pair (key id
  `APIAMD7Sj5psuK4`). This repository and its history are public, so that
  pair must be treated as known to everyone. Zekktris refuses to start with
  it and `install.sh` replaces it, but **that does not revoke it**: whoever
  owns that LiveKit Cloud project must delete that key on the project's
  API-keys page in the LiveKit Cloud dashboard. Until then anyone can mint
  tokens for that project's rooms. Self-hosters who never used LiveKit Cloud have nothing to do.

That's it — a single host, one command to start, and one bundle to back up.
