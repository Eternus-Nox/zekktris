# Run your own Zekktris server

Zekktris is free software. You can run it on a machine of your own, for your family, your club or your company. Accounts, messages and files then lie with you, and the normal apps connect to it.

## The short way

You need a Linux machine that stays on: a small rented server (VPS) with 2 GB of memory, a spare PC, a Raspberry Pi 4 or 5 with a 64-bit system, or a NAS. For an address that stays the same, also a domain.

**1. Point your domain at the machine.** Where you bought the domain, add an "A" record, for example `chat.example.com`, with the public IP address of the machine. At home that is the address of your router on the internet: open [ifconfig.me](https://ifconfig.me) there to see it. (No domain? Leave this out.)

**2. Open a terminal on the machine.** For a rented server, type `ssh root@` and its address in the terminal of your own computer. Then run this:

```bash
# Debian, Ubuntu, Raspberry Pi. Are you root? Then leave out both "sudo".
sudo apt update && sudo apt install git curl openssl cron

git clone https://github.com/Eternus-Nox/zekktris.git
cd zekktris
./install.sh
```

**3. Answer its questions.** In short: how people reach the server (choose 2 and type your domain, or 1 if you have none), your email address, a password, and where the data goes. If Docker is missing, it offers to install it: type `y`. At home, it asks your router to let people in, or says what to set there. Then it builds everything. That takes several minutes, and much longer on a small machine: leave the window open.

**4. Open the address that it prints**, and sign in with that email address and password. You are the admin.

**5. In the phone and desktop apps**, press **Server · Change** on the sign-in screen and type your address.

That's all. Three things are worth doing on the same day:

- [Decide who can sign up](#who-can-sign-up). At first everybody can who finds the address.
- Turn on a backup for every night, in **Admin → Backup & Maintenance**.
- [Copy a backup to another machine](#copy-them-to-another-machine).

**Something went wrong?** Look under [If something doesn't work](#8-if-something-doesnt-work). You can run `./install.sh` again at any time: it keeps your data and your secrets.

## All of it

1. [What you need](#1-what-you-need)
2. [Installing](#2-installing): what it asks, all options, without questions, Unraid
3. [The first day](#3-the-first-day): admin, who can sign up, the apps
4. [Address and HTTPS](#4-address-and-https): ports, Cloudflare, another proxy
5. [Optional features](#5-optional-features): calls, email, notifications, what is deleted by itself
6. [Updating](#6-updating)
7. [Backups](#7-backups)
8. [If something doesn't work](#8-if-something-doesnt-work)
9. [Security notes](#9-security-notes)
10. [Removing it](#10-removing-it)

Every command here is run in the `zekktris` folder. Are you root, as on many rented servers and on Unraid? Then leave out `sudo`. If Docker itself wants `sudo` on your machine, put it in front of `docker compose` as well.

---

## 1. What you need

- **Linux**, any kind. macOS and Windows (WSL) are fine for trying it out, but there calls may only work on that machine.
- **2 GB of memory.** The installer warns you if there is less.
- **6 GB of free disk** for building, and room for what people upload.
- **Docker** with the Compose plugin. Check with `docker --version && docker compose version`. If it is missing, install it from your distribution or [docs.docker.com](https://docs.docker.com/engine/install/), or let the installer do it.
- `git`, `curl`, `openssl`, `awk`, and `cron` for the scheduled jobs. On Debian and Ubuntu: `sudo apt install git curl openssl cron`.
- **At home:** a fixed address for the machine in your home network. Most routers call that "reserved" or "static" and have it in their DHCP settings.
- **For people outside your home:** a public IPv4 address. A rented server has one. At home, your router has to forward some [ports](#ports).

What will run, all in Docker:

| Container | What it is |
|---|---|
| `zekktris-proxy` | Caddy: the website, and HTTPS certificates by itself |
| `zekktris-api` | the server |
| `zekktris-gateway` | the live connections of the apps |
| `zekktris-db` | the database, PostgreSQL 16 |
| `zekktris-cache` | Redis 7, for short-lived things |
| `zekktris-livekit` | calls: voice, video and screen sharing |

They start again by themselves after a restart of the machine.

## 2. Installing

```bash
./install.sh
```

Or say at once how people reach it:

| | Address | HTTPS | Good for |
|---|---|---|---|
| `./install.sh --domain chat.example.com` | `https://chat.example.com` | yes | nearly everybody |
| `./install.sh --ip` | `https://203.0.113.5` | yes | a fixed public IP and no domain. No passkeys |
| `./install.sh --lan` | `http://192.168.1.20:5550` | no | at home only. In a browser, calls and notifications don't work without HTTPS; in the apps, calls do |

Is your home address one that changes? Then `--ip` is a nuisance: everybody has to type the new one. A free name from a dynamic DNS service (such as duckdns.org) with `--domain` avoids that.

**What it asks.** You only see what applies to you:

1. Docker is missing: may it run Docker's own install script as root? (No, unless you say yes.)
2. How should people reach your server? The domain, if you chose that.
3. A port is taken by another program: go on anyway? Better stop that program first.
4. The admin's email address and password (at least 8 characters, twice; you don't see it while typing).
5. Where should the database and the files live? Normally in `data` inside the `zekktris` folder.
6. May it open the ports in the firewall (ufw, firewalld), and ask the router to forward them (UPnP)? If the router can't do that, it lists the ports for you.
7. At the end: may it set up the scheduled jobs? **Say yes.** They make the backup and update buttons in the admin pages work, and look after the calls.

**What it changes** on your machine: the file `.env` with your settings and fresh secrets, the data folder, a `secrets` folder, the containers and their images, and what you said yes to.

**All options**

| | |
|---|---|
| `--domain NAME`, `--ip [IP]`, `--lan` | how people reach it |
| `--admin-email MAIL` | the admin account |
| `--admin-password-file FILE` | its password, in the first line. Or set `ZEKKTRIS_ADMIN_PASSWORD` |
| `--data-dir FOLDER` | where the database and the files live |
| `--no-upnp` | leave the router alone |
| `--yes` | take the recommended answer everywhere |
| `--reconfigure` | change how an existing server is reached |
| `--no-start` | only write the settings |

Without any questions, for a script:

```bash
./install.sh --yes --domain chat.example.com \
  --admin-email you@example.com --admin-password-file ~/zekktris-password
```

It never installs Docker that way. Delete the password file afterwards.

**Unraid:** turn Docker on in Settings, and install the plugin "Docker Compose Manager" from Community Applications. Then open a terminal:

```bash
mkdir -p /mnt/user/appdata/zekktris && cd /mnt/user/appdata/zekktris
git clone https://github.com/Eternus-Nox/zekktris.git .
./install.sh
```

## 3. The first day

### The admin

The installer creates your account. The admin pages are at `/admin` on your address, or behind the shield on the left of the website. There you also make other people administrators or moderators.

No admin, or you want to make one by hand:

```bash
docker compose exec api zekktris create-admin --email you@example.com
```

It asks for a password twice. If there is an account with that address already, it becomes an admin and keeps its password; just press Enter. Its address must be confirmed (`--promote-unverified` skips that, if you are sure that it is yours). With `--check` the command only says whether there is an admin.

### Who can sign up

The line `ALLOW_REGISTRATION=` in the file `.env` decides:

| | |
|---|---|
| `open` | everybody who can reach the server. That is how it starts |
| `closed` | nobody |
| `invite-only` | whoever has a code |

**The simple way to a private server:** leave it `open` until your people are in. Then close it:

```bash
sed -i 's/^ALLOW_REGISTRATION=.*/ALLOW_REGISTRATION=closed/' .env
docker compose up -d
```

To change a setting by hand, open the file with `nano .env`. Save with Ctrl+O and Enter, leave with Ctrl+X, then run `docker compose up -d`.

For `invite-only` there is no button yet that makes codes. This makes one that works five times:

```bash
docker compose exec db psql -U commune -d commune -c "INSERT INTO signup_codes (code, max_uses) VALUES ('a-long-random-word', 5);"
```

Then give people the link `https://chat.example.com/register?code=a-long-random-word`.

### The apps

- **iPhone, iPad, Android:** on the sign-in screen, tap **Server · Change**, type the address and tap **Connect**. Sign out first if you are signed in somewhere. At home without HTTPS, allow the iPhone app to find devices in the local network when it asks.
- **Desktop:** the same on the sign-in page, or **Change server…** in the menu of the tray icon.
- **Web:** open the address in a browser.

What to type: `chat.example.com`, `203.0.113.5` or `192.168.1.20:5550`.

An account belongs to one server. An account at zekktris.com doesn't work on yours, and people on two servers can't write to each other. Passkeys work in the browser if your server has a domain; the phone apps offer them for zekktris.com only.

### Who gets better quality

Everything is free. Scout, Guardian and Legend are levels that you give away in **Admin → Users → (a person) → Perk tier**. They allow sharper streams and, if you like, larger uploads. What each allows is in **Admin → Perks**.

## 4. Address and HTTPS

`./install.sh --reconfigure` changes the address later. Data and secrets stay; people type the new address into their apps.

### Ports

Forward these on your router to the machine. A rented server often has a firewall on the provider's web page: open them there as well, the installer can't see it.

| Port | For | Domain or IP | At home only |
|---|---|---|---|
| TCP 80 | getting the HTTPS certificate | yes | |
| TCP 443 | the website and the apps | yes | |
| UDP 443 | the same, faster | optional | |
| TCP 5550 | the website and the apps, without HTTPS | | yes, no forwarding |
| UDP 7882 | sound and picture of calls | **yes** | yes, no forwarding |
| TCP 7881 | the same, where UDP is blocked | **yes** | yes, no forwarding |

Never forward 7880. That one is internal.

**Does your provider share one address between many customers** (carrier-grade NAT; the installer tells you)? Then nobody can reach your machine from outside. Ask the provider for a public IPv4 address, or rent a small server.

### By hand

What `--domain` writes into `.env`:

```
PUBLIC_URL=https://chat.example.com
SITE_ADDRESS=https://chat.example.com
HTTP_PORT=80
HTTPS_PORT=443
COOKIE_SECURE=true
```

Apply it with `docker compose up -d`. `COOKIE_SECURE` must fit the address: `true` with https, `false` with http. Otherwise people are signed out again at once.

### Behind Cloudflare

**Orange cloud in front of a domain:** set the record to "DNS only" for the installation. Afterwards turn the cloud on, choose the SSL mode "Full (strict)", add `EDGE_PROXY=cloudflare` to `.env` and run `docker compose up -d proxy`. Turn off what puts scripts into pages (Rocket Loader, Zaraz), or the page can stay blank.

**Cloudflare Tunnel:** install with `./install.sh --lan`, then set this in `.env` and run `docker compose up -d`:

```
PUBLIC_URL=https://chat.example.com
COOKIE_SECURE=true
EDGE_PROXY=cloudflare
LIVEKIT_USE_EXTERNAL_IP=true
LIVEKIT_HOST=
```

Run the connector on the same machine and point it at `http://localhost:5550`. Don't use `--reconfigure` or `--domain` afterwards; they would write other settings.

**Calls never go through Cloudflare.** UDP 7882 and TCP 7881 have to be reachable at your own public address, and people in a call can see that address.

Set `EDGE_PROXY=cloudflare` **only** if everything comes through Cloudflare. Without it behind Cloudflare, all visitors seem to have one address, and limits and bans hit everybody. With it elsewhere, visitors could pretend to have any address.

### Behind nginx, Traefik or another proxy

As with the tunnel, but leave `EDGE_PROXY` at `none`. Point the proxy at `http://localhost:5550` and let WebSocket connections through (`/gateway` and `/livekit`). On a rented server, close TCP 5550 in the provider's firewall: Docker opens it past ufw.

More about these settings: [`ops/caddy-modes/README`](../ops/caddy-modes/README).

## 5. Optional features

After a change in `.env`, run `docker compose up -d`. (`docker compose restart` doesn't read the file again.)

### Calls

They work out of the box, on your own machine and without an account anywhere. They need two [ports](#ports): UDP 7882 and TCP 7881.

- Somebody in a network that blocks both can't take part. There is no relay (TURN).
- The call server (LiveKit) uses the machine's network directly, not Docker's. That is on purpose: otherwise it would offer an address that no browser can reach.
- It asks for its public address once, when it starts. To pin one yourself, set `LIVEKIT_HOST` to it **and** `LIVEKIT_USE_EXTERNAL_IP=false`.
- To use LiveKit Cloud in its place, set these. Yours then stands idle:

  ```
  LIVEKIT_WS_URL=wss://PROJECT.livekit.cloud
  LIVEKIT_HTTP_URL=https://PROJECT.livekit.cloud
  LIVEKIT_API_KEY=…
  LIVEKIT_API_SECRET=…
  ```

### Voice self-healing

A small guard looks after the call server every five minutes. It starts it again if it no longer answers, if your public address has changed, and once a week early in the morning when nobody is in a call. Calls that are going on drop for a few seconds then, and the apps connect again by themselves.

The installer sets it up if you say yes to the scheduled jobs. Later: `sudo ./scripts/doctor.sh --fix`. On Unraid that also makes it survive a restart.

```bash
sudo ops/livekit-guard.sh --status        # what it found last
sudo ops/livekit-guard.sh --restart-now   # start the call server again
sudo ops/livekit-guard.sh --reset         # go on, after it gave up
```

| In `.env` | Normally | |
|---|---|---|
| `LIVEKIT_GUARD` | `on` | `report` only says what is wrong, `off` turns it off |
| `LIVEKIT_RESTART_EVERY_DAYS` | `7` | `0`: no weekly restart |
| `LIVEKIT_RESTART_WINDOW` | `05:00-06:00` | in the machine's own time |
| `LIVEKIT_RESTART_RSS_MB` | `1024` | also in that hour, if it uses more memory than this. `0` turns it off |

After four restarts in a day it gives up and says so, because then something else is wrong: a port that isn't forwarded, changed keys that weren't applied (`docker compose up -d livekit api`), a full disk. What happened is in `control/status/livekit-events.log` in the data folder. To stop the guard during your own work on the machine, create the file `control/paused` there, and delete it afterwards.

### Email

Without it everything works, except: nobody can reset a forgotten password, addresses aren't confirmed, and a guardian can't be invited by email. Any provider that sends mail works:

```
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=…
SMTP_PASS=…
SMTP_FROM=noreply@example.com
```

`SMTP_FROM` is only the address. With a name in front the server doesn't start. For port 465 also set `SMTP_SECURE=true`. The mail server has to offer encryption with a valid certificate, unless it stands in your own network.

### Notifications

- **In a browser** they work, over HTTPS. The installer made the keys (`VAPID_…`). Never change them later, or everybody has to turn notifications on again.
- **In the desktop app** they work while it runs.
- **On phones** they only come while the app is open. Apple and Google let only the maker of an app send notifications to it, and that is zekktris.com. Everything else in the phone apps works.

### What is deleted by itself

Two clean-up jobs are on from the start, and they really delete:

| In `.env` | Normally | |
|---|---|---|
| `ATTACHMENT_RETENTION_DAYS` | `90` | The full-size copy of older pictures. A small one stays, and so do pinned messages and files that have no small one. `0` keeps everything |
| `INACTIVITY_TTL_DAYS` | `365` | Accounts that nobody has opened for a year. Admins and owners of servers are left out, and the messages stay. `0` turns it off |

Other limits, such as `MAX_UPLOAD_SIZE_MB=100`, are explained in `.env` itself.

## 6. Updating

```bash
sudo ./scripts/update.sh --check   # what would change. Touches nothing
sudo ./scripts/update.sh
```

It makes a backup of the database, gets the new version, builds it, starts it and waits until it is healthy. If it isn't, it goes back to the old one by itself. You can also press the button in **Admin → Backup & Maintenance**.

- **It stopped halfway?** Run it again. Don't build by hand in between (`docker compose up -d --build`).
- **You changed a file of Zekktris yourself?** It stays. If the update changes the same file, the script stops first and says which.
- **The build failed?** Nothing was restarted. Usually the network, a full disk, or less than 1.5 GB of free memory.

The server is written in [Rust](RUST.md). An older version still runs behind it and steps in if something goes wrong. A server from before December 2026 switches over at the end of its first update that knows how.

### Going back to the previous version

```bash
git log --oneline -20                    # the versions, newest first
sudo ./scripts/update.sh --to 3d47c852   # the one you want
```

At the end it says how to get to the version you came from again.

Go back **without** restoring the database: what was written since then stays. Restore the backup only if that doesn't work, and mind this:

- Changes to the database aren't undone by going back. That is normal; the version before is meant to work with them.
- The restore script of a version from before December 2026 left accounts untouched when it restored over a newer database, and said that it had restored them. Update first, then restore.
- The December 2026 update gives older files new addresses in the background (`docker compose logs api | grep -E "cdn re-key|old files have a key"`). A database from before doesn't know them, so those files are missing until you update again. Older profile pictures are also fitted to their place; the files from before stay for 30 days.
- Who confirmed their email address while the old version ran counts as unconfirmed for guardians and for "Forgot password" afterwards. After updating again, this makes up for it:

  ```bash
  sed -n '/^UPDATE /,/^--> /p' packages/db/migrations/0142_email_proven_at.sql | docker compose exec -T db psql -U commune -d commune
  ```

### Once, after the December 2026 update, behind Cloudflare

Cloudflare may still keep files under their old addresses, which could be guessed. When the log says `cdn re-key finished` or `old files have a key in their address now`, choose **Caching → Configuration → Purge Everything** there, once. Not earlier.

## 7. Backups

```bash
sudo ./scripts/backup.sh               # everything
sudo ./scripts/backup.sh --no-uploads  # without files, takes seconds
sudo ./scripts/restore.sh --check      # could the newest one be restored?
```

They go into `backups` in the data folder, and the newest 7 stay (`--keep 14` for more). Updates make one without files each time, and that counts too. In **Admin → Backup & Maintenance** you can have one made every night, and a full one every week.

### Copy them to another machine

A backup on the disk that broke is none. This makes one that you may copy:

```bash
sudo ./scripts/backup.sh ~/to-copy
sudo chown -R "$(whoami)" ~/to-copy
```

Then, in a terminal on your own computer, with your name on the server and its address:

```bash
scp -r NAME@chat.example.com:to-copy .
```

Delete the folder on the server afterwards (`rm -r ~/to-copy`). And keep the copy safe: it holds every message, every account and all secrets.

### Restoring

```bash
sudo ./scripts/restore.sh --force /path/to/zekktris-20270101-033000.tar.gz
```

`--force` replaces everything that is there. Without it, the script refuses if the server has accounts already. A backup without files belongs only on a server that still has its files.

**Moving to another machine:** install Zekktris there, copy the backup over and restore it with `--force`. The old settings come with it. If the new machine has another address, run `./install.sh --reconfigure` afterwards.

Files that were uploaded after the backup stay for a month after restoring, in case you go back to a newer one.

## 8. If something doesn't work

Begin here. It looks at everything, and with `--fix` it repairs what is safe to repair:

```bash
sudo ./scripts/doctor.sh
sudo ./scripts/doctor.sh --fix
```

**Installing**

| | |
|---|---|
| "Docker is installed but not usable by …" | `sudo usermod -aG docker $(whoami)`, then sign out of the machine and in again |
| "could not read root's crontab" | `cron` is missing: `sudo apt install cron`, then `sudo ./scripts/doctor.sh --fix` |
| "Already in use by another program" | Another web server has the ports. Stop it, or put Zekktris [behind it](#behind-nginx-traefik-or-another-proxy) |
| "No certificate yet" | TCP 80 and 443 don't arrive, or the domain doesn't point here. Mend that and wait a few minutes; it tries again by itself. `docker compose logs proxy` says more |

**Signing in**

| | |
|---|---|
| You sign in and are out again at once | `COOKIE_SECURE` doesn't fit `PUBLIC_URL`, see [By hand](#by-hand) |
| An app says that there is no Zekktris server at the address | Open the address with `/api/v1/instance/info` behind it. You should see `"software":"zekktris"`. Otherwise something else answers: the router, another web server, the wrong port |
| An app refuses `http://` | On the internet it has to be https. Without it, only addresses in your home network work |
| "Password reset is not available" | [Email](#email) isn't set up |
| Everybody has the same address in the list of sessions | `EDGE_PROXY` is missing, see [Behind Cloudflare](#behind-cloudflare) |

**Calls**

| | |
|---|---|
| People join, but hear and see nothing | UDP 7882 and TCP 7881 don't arrive. Forward them, and open them at the provider |
| It worked from outside, and then it stopped | Your public address changed, see [Voice self-healing](#voice-self-healing) |
| "Voice isn't set up on this server yet", "presence only" or "Voice not available" | The LiveKit keys are missing. Run `./install.sh` again |
| No calls in the browser at home | Browsers want HTTPS for that. Use the apps |

**Running it**

| | |
|---|---|
| The server doesn't start | `docker compose logs api` says which setting is wrong |
| An update goes back every time | The reason is in the update's own output, just before "rolling the code back" |
| `container zekktris-api is unhealthy` after an update or a restore | It is still taking over its files, once. Wait until `docker compose ps` shows it as healthy, then `docker compose up -d` |
| "dubious ownership" | `sudo git config --system --add safe.directory "$(pwd)"` |
| The admin pages say that the agent or the guard isn't running | `sudo ./scripts/doctor.sh --fix` |
| The router forgot its ports after a restart | Run the installer again with your way, such as `./install.sh --domain chat.example.com` |

Useful:

```bash
docker compose ps            # what runs, and is it healthy?
docker compose logs -f api   # the server's log (Ctrl+C ends it)
docker compose down          # stop everything. The data stays
docker compose up -d         # start it again
```

Still stuck? [Open an issue](https://github.com/Eternus-Nox/zekktris/issues) with what you did and what it said. **Never post `.env`, passwords or whole logs.**

## 9. Security notes

- **`.env` holds all secrets**, and so do its copies (`.env.bak.…`). Only you can read them. Keep `FIELD_ENCRYPTION_KEY`: without it, people have to set up two-factor again, and makers of bots their events.
- **The server runs as an ordinary user** (uid 1000), not as root. On the first start after an old version it takes over the `uploads` folder; with many files that takes a while, and the scripts wait for it. If it can't (some network drives), it goes on as root and says so in the log. With very many files, run `sudo chown -R 1000:1000 DATA_FOLDER/uploads` before that update.
- **The admin buttons can't do everything.** The server only leaves a note with one of a few fixed tasks. The agent on the machine, which runs as root, carries it out.
- **Addresses of webhooks** are masked in the logs.
- **You changed the code** and others use your server? Then the licence (AGPL-3.0) says that they may have your version. Put its address into `SOURCE_CODE_URL`.
- **A LiveKit Cloud key in the history.** An early version of the setup script held the key `APIAMD7Sj5psuK4`. Everybody can know it. Zekktris refuses to start with it. Whoever owns that LiveKit Cloud project has to delete the key there. If you never used LiveKit Cloud, there is nothing to do.

## 10. Removing it

Stop it and keep the data:

```bash
docker compose down
```

Delete everything, for good:

```bash
docker compose down --rmi all
cd ..
sudo rm -rf zekktris
```

If your data folder is somewhere else, delete that too. Then remove the lines that end in `# zekktris-…` from `sudo crontab -e` (on Unraid: delete `/boot/config/plugins/dynamix/zekktris.cron` and run `update_cron`), and take the ports out of the router and the firewall.

---

**Next:** [make a bot](BOTS.md) · [post into a channel with a webhook](WEBHOOKS.md) · [the project](../README.md)
