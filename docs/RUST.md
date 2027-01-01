# The server in Rust

The server began as one program in Node. It has moved to Rust piece by piece: that
takes less memory, answers faster, and an update cuts nobody off. All of it is there
now. Node stands behind it for a while, for safety, and can be left out with one
command. The apps notice nothing: same addresses, same answers.

| Program | What it does |
|---|---|
| `zk-gateway` | Holds the apps' live connections. More about it: [`GATEWAY.md`](GATEWAY.md) |
| `zk-server` | Answers what the apps, the admin pages and bots ask, and does what the server does by itself, like sending what was written for later |
| `zk-media` | Makes pictures smaller. It has been there since December 2026 and isn't part of the switch below |

## What it saves

The same requests, before and after, on a small machine with two processors (December 2026):

| | Processor time in Node | in Rust |
|---|---|---|
| a page of messages | 2.8 ms | 0.33 ms |
| the channels of a server | 0.85 ms | 0.12 ms |
| the list of direct messages | 1.0 ms | 0.15 ms |
| the list of servers | 0.48 ms | 0.08 ms |

With 1,000 people who have the app open and do what people do, each server on its own
(January 2027, on a Mac; about 450 requests a second, in a community of 10,000 members):

| | Node | Rust |
|---|---|---|
| Processor | more than one, and it can use only one | a tenth of one |
| How long an answer takes | 15 seconds, it can't keep up | 5 ms |
| Memory | 390 MB | 40 MB |
| Work for Postgres | 2 ms for each request | 0.5 ms |

Memory is saved by leaving Node out (`alone`, below). A small server after the same use:
the api takes 73 MB with Node behind it and 24 MB without. What the live connections of
many people take is in [`GATEWAY.md`](GATEWAY.md).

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
./scripts/rust.sh on        # all of it, with Node behind it
./scripts/rust.sh alone     # all of it, and no Node
./scripts/rust.sh off       # back to Node for everything
```

Each takes some seconds. Between `on` and `alone` people notice nothing; with `off` the
apps reconnect by themselves. Nothing that is stored is touched, and calls go on. What
you decide stays, over updates too. It is two lines in `.env`, `RUST_AREAS` and
`COMPOSE_PROFILES`; let the script write them.

`alone` saves the most memory. Before it, let `on` run for some days: as long as Node
is there the two are compared, and people get Node's answer where they differ. Once
`status` has said for a while that nothing is wrong, Node isn't needed any more. The
way back is `on`, and takes as long.

## How it looks after itself

- **It is compared with Node while people use it**, as long as Node is there. For everything that only reads,
  Node is asked as well until 100 answers in a row were the same, and after that for
  every fiftieth. If the two differ, people get Node's answer. After three such cases
  Node has that kind of request to itself for an hour.
- **Whatever goes wrong is said**, by `scripts/rust.sh status` and
  `scripts/doctor.sh`: which kind of request and which place in the answer, never
  what anybody wrote. These lines are for whoever works on Zekktris; you needn't do
  anything.
- **If it ends or hangs**, Node starts it again. After five times in ten minutes Node
  goes on without it, until the api is restarted. Without Node it notices by itself that
  it hangs, and ends, and Docker starts it again.

## Going back to an older version

`scripts/update.sh --to <version>` does it as always. If that version is from before
`scripts/rust.sh`, Node answers everything again, because nothing compared the two
then. The next update switches back to Rust, unless you had switched it off.

If it is from before `alone` and you had that, it goes on with `on`: what that version
can do in Rust is done in Rust, and Node does the rest. After the next update, say
`./scripts/rust.sh alone` once more.

## For whoever wants to know more

| Setting | |
|---|---|
| `RUST_AREAS` | `all`; `alone`: all, and Node isn't started; `off`; `none`: in front, but it only passes on; or names with commas between them, one for each file in an `areas` folder under [`rust/crates`](../rust/crates) (`messages,people,servers`). Empty: not decided yet, the next update does. It needs the gateway: without it Node does everything |
| `RUST_JOBS` | What the server does by itself, like sending what was written for later. Empty: `zk-server` does all of it where `RUST_AREAS` is `all`. Otherwise `all`, `none`, or names from [`jobs.ts`](../apps/api/src/jobs.ts) with commas between them. While no `zk-server` runs, Node does it in any case |
| `COMPOSE_PROFILES` | `gateway` starts the gateway |

- `docker compose logs api | grep zk-server` shows what it says. It runs in the api's
  container, beside Node or in its place.
- It has up to 16 connections to Postgres of its own, the gateway 10, Node 12. The
  database takes 100.
- How it works inside, and what is left to do: [`rust/docs/server.md`](../rust/docs/server.md).
