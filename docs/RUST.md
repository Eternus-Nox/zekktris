# The server in Rust

The server began as one program in Node. It is moving to Rust piece by piece: that
takes less memory, answers faster, and an update cuts nobody off. Most of it has
moved. The apps notice nothing: same addresses, same answers.

| Program | What it does |
|---|---|
| `zk-gateway` | Holds the apps' live connections. More about it: [`GATEWAY.md`](GATEWAY.md) |
| `zk-server` | Stands in front of the api. It answers 265 of the 323 kinds of requests, among them all lists that the apps load, sending messages, calls, signing up and in, and one's own profile, and passes the rest on: passkeys, the admin pages |
| `zk-media` | Makes pictures smaller. It has been there since December 2026 and isn't part of the switch below |

## What it saves

The same requests, before and after, on a small machine with two processors (December 2026):

| | Processor time in Node | in Rust |
|---|---|---|
| a page of messages | 2.8 ms | 0.33 ms |
| the channels of a server | 0.85 ms | 0.12 ms |
| the list of direct messages | 1.0 ms | 0.15 ms |
| the list of servers | 0.48 ms | 0.08 ms |

Memory stays about the same for now on a small server (the api takes 90 MB, the
gateway 2 MB), because Node is still there for the rest. With many people online it
is less: [`GATEWAY.md`](GATEWAY.md) has the numbers.

## Do I have to do anything?

No. A new server has it from the start. A server from before gets it with an update:
`scripts/update.sh` updates as always, and once everything is healthy it switches to
Rust and says so. The first time takes a few minutes longer. If something doesn't
come up, it puts everything back by itself; the update stays.

(If you update from GitHub, it is the update after the one that brought
`scripts/rust.sh`: until then the old update script is still running.)

## Switching

```bash
./scripts/rust.sh status    # what runs in Rust now, and how it goes
./scripts/rust.sh off       # back to Node for everything
./scripts/rust.sh on
```

Each takes some seconds, in which the apps reconnect by themselves. Nothing that is
stored is touched, and calls go on. What you decide stays, over updates too. It is
two lines in `.env`, `RUST_AREAS` and `COMPOSE_PROFILES`; let the script write them.

## How it looks after itself

- **It is compared with Node while people use it.** For everything that only reads,
  Node is asked as well until 100 answers in a row were the same, and after that for
  every fiftieth. If the two differ, people get Node's answer. After three such cases
  Node has that kind of request to itself for an hour.
- **Whatever goes wrong is said**, by `scripts/rust.sh status` and
  `scripts/doctor.sh`: which kind of request and which place in the answer, never
  what anybody wrote. These lines are for whoever works on Zekktris; you needn't do
  anything.
- **If it ends or hangs**, Node starts it again. After five times in ten minutes Node
  goes on without it, until the api is restarted.

## Going back to an older version

`scripts/update.sh --to <version>` does it as always. If that version is from before
`scripts/rust.sh`, Node answers everything again, because nothing compared the two
then. The next update switches back to Rust, unless you had switched it off.

## For whoever wants to know more

| Setting | |
|---|---|
| `RUST_AREAS` | `all`; `off`; `none`: in front, but it only passes on; or names with commas between them, one for each file in an `areas` folder under [`rust/crates`](../rust/crates) (`messages,people,servers`). Empty: not decided yet, the next update does. It needs the gateway |
| `COMPOSE_PROFILES` | `gateway` starts the gateway |

- `docker compose logs api | grep zk-server` shows what it says. It runs in the api's
  container, beside Node.
- It has up to 16 connections to Postgres of its own, the gateway 10, Node 12. The
  database takes 100.
- How it works inside, and what is left to do: [`rust/docs/server.md`](../rust/docs/server.md).
