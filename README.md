# Zekktris

Zekktris is a chat app for communities and families: servers with channels, direct chats, voice and video calls, in the browser, on iPhone, Android and the desktop. It is free and open source, its server is written in Rust, and you can use it at [zekktris.com](https://zekktris.com) or run your own.

| | |
|---|---|
| **[Run your own server](docs/SELF-HOSTING.md)** | One command on a Linux machine. The guide begins at zero |
| **[Make a bot](docs/BOTS.md)** | It reads, answers and has commands. With an example that runs |
| **[Use webhooks](docs/WEBHOOKS.md)** | Post into a channel from a script, a website or GitHub. One address, one request |
| **[Work on the code](#work-on-the-code)** | What is where, how to start it, how to test it |

## What it can do

- **Write:** channels, threads, forums, polls, stickers, reactions, scheduled messages, search.
- **Talk:** voice and video calls, stages, screen sharing.
- **Stay private:** one-to-one chats and calls can be end-to-end encrypted.
- **Keep order:** roles, rights for each channel, AutoMod, reports, an audit log.
- **Look after a family:** guardians decide with whom and where a child can talk.
- **Build on it:** bots with commands, webhooks.

Nothing is sold. Scout, Guardian and Legend are levels that whoever runs a server gives away, for sharper streams and larger uploads.

## Run your own server

```bash
git clone https://github.com/Eternus-Nox/zekktris.git
cd zekktris
./install.sh
```

It needs a Linux machine with Docker and 2 GB of memory, asks a few questions, and gets HTTPS by itself: with a domain or with only your public IP address. It also works just for your home. **[The whole guide](docs/SELF-HOSTING.md)** has updates, backups, Cloudflare, Unraid and what to do if something doesn't work.

The phone and desktop apps connect to it: **Server · Change** on the sign-in screen.

## Work on the code

| Folder | What it is |
|---|---|
| [`rust`](rust) | The server, in Rust: `zk-server` (requests and background work), `zk-gateway` (live connections), `zk-media` (pictures). [How it fits together](docs/RUST.md) |
| [`apps/api`](apps/api) | The same server in Node, from before. It stands behind the one in Rust for a while and steps in if something goes wrong |
| [`apps/web`](apps/web) | The website: React, Vite, Tailwind |
| [`packages`](packages) | Shared by the website and the Node server: the client, rights and limits, the database's tables and migrations |
| [`ios-native`](ios-native) | iPhone, iPad and Apple Watch: SwiftUI |
| [`android-native`](android-native) | Android: Kotlin, Compose |
| [`desktop`](desktop) | Windows, macOS and Linux: Electron, a window around the website |
| [`scripts`](scripts), [`ops`](ops) | Installing, updating, backups, Docker images |

Underneath: PostgreSQL 16, Redis 7, [LiveKit](https://livekit.io) for calls, Caddy in front.

**To start it on your computer** you need Node 26, pnpm 12 and Docker. [AGENTS.md](AGENTS.md) has every command, tried one by one: set up, start with example data, test. It is written for AI assistants, and is the best guide for people too. Above all, read its section "The biggest trap: two servers" before you change what a request does.

More to read:

- [docs/GATEWAY.md](docs/GATEWAY.md): the live connection, its messages and how it picks up after a break
- [rust/docs/server.md](rust/docs/server.md): the server in Rust
- [ARCHITECTURE.md](ARCHITECTURE.md): the older design. Partly behind the code; if they disagree, the code is right
- [docs/SHARDING.md](docs/SHARDING.md): several servers side by side. One is what is tried and supported

**Found a mistake, or want to help?** [Open an issue](https://github.com/Eternus-Nox/zekktris/issues). For a security hole, don't describe it there: only write that you found one.

## License

[GNU Affero General Public License, version 3](LICENSE). You may run, change and share Zekktris. If other people use your changed version over a network, offer them its source: put its address into `SOURCE_CODE_URL` in `.env`.

Copyright © 2026 Eternus Nox.
