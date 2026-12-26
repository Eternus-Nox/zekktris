# The Rust gateway

Every open app keeps one connection to the server, the *gateway* connection. New
messages, typing, who is online and incoming calls arrive over it. A program of its
own holds these connections, written in Rust
([`rust/crates/zk-gateway`](../rust/crates/zk-gateway)), that does nothing else. The
api (Node) can still do it as well, beside everything else it does.

New servers have it from the start, and an update switches it on once, together with
the rest of the server that is ready in Rust: [`RUST.md`](RUST.md) says how that goes
and how to go back. The apps don't notice which of the two they talk to.

## What it is good for

| | api (Node) | Rust gateway |
|---|---|---|
| Memory for 1,000 people online | about 60 to 90 MB more in the api | 25 to 45 MB |
| Memory for 10,000 | not tried; the api would hold them on its one thread | 125 to 150 MB |
| An update of the server | every app is cut off and loads everything again | nobody is cut off. If the web app or the gateway changed too, the apps reconnect within a second or two |
| Processor | one core, shared with every request | as many threads as there are cores |
| Containers | – | one more |

## Switching only the gateway

`scripts/rust.sh on | off` switches it together with the rest. By itself:

```bash
./scripts/gateway.sh rust      # compiles it (a few minutes, once), starts it, moves everyone over
./scripts/gateway.sh status    # who holds the connections, and whether everything agrees
./scripts/gateway.sh node      # back to the api, which then answers all requests as well
```

The apps reconnect by themselves within a few seconds. Messages, read markers,
accounts and running calls aren't touched. If the gateway doesn't come up, the
script puts everything back as it was. `scripts/update.sh` updates it along with
the rest, and hands the connections to the api if a new version doesn't start.

The switch is one line in `.env`, `COMPOSE_PROFILES=gateway`. It starts the
container, tells Caddy where to send `/gateway`, and tells the api not to hold
connections: one setting, so that the three can't disagree.

### With a few people first

`COMPOSE_PROFILES=gateway-canary` and `GATEWAY_CANARY_IPS="203.0.113.5 2001:db8::7"`,
then `docker compose up -d --build`. The container runs, only those addresses use
it, everyone else stays with the api. Single addresses, with one space between
them, as they appear in Caddy's log.

## Settings

All optional, in `.env`:

| | |
|---|---|
| `GATEWAY_MAX_CONNECTIONS` | 0, the default: as many as the system allows |
| `GATEWAY_MEM_LIMIT` | for example `1g`; none by default |
| `GATEWAY_CONNECTS_PER_MINUTE_PER_IP`, `GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER` | the same limits as in the api, 120 and 60 |
| `GATEWAY_DB_POOL_MAX` | connections to Postgres, 10 |
| `GATEWAY_NOFILE` | open files, 262144; lower it if the container won't start because of it (rootless Docker) |
| `METRICS_TOKEN` | 16 characters or more: numbers for Prometheus at `/metrics`, inside the Docker network only |

## Good to know

- It needs the `cache` service (Redis): that is how it hears what happens in the
  api. If Redis or the api is gone for a moment it holds on to the connections
  and catches up from the database afterwards.
- It reads the database and writes only a person's status, when they were last
  seen, and when a message was delivered. Everything else is still
  done by the api, through a list in Redis: leaving a call after a lost
  connection, achievements.
- It holds `JWT_SECRET` and the database login, as the api does, and faces the
  internet. So its container can't write anything, has no privileges and no
  published port. Don't publish its ports: whoever reaches them directly can
  claim any address and get past the limit for each address.
- Caddy needs far more memory for a connection than the gateway: about 1.5 GB for
  10,000 people over https.
- While an update changes a table, Postgres may write "canceling statement due to
  lock timeout" into its log. That is the gateway stepping aside and trying again.
- `docker compose down` leaves its container behind when the profile is already
  gone from `.env`. `scripts/gateway.sh node` removes it.
- Going back to a version from before this option: everyone is with the api again
  by itself. What is left over goes with `docker rm -f zekktris-gateway`.

How it works inside, and what it was tested against:
[`rust/docs/gateway.md`](../rust/docs/gateway.md).
