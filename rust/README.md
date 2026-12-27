# Zekktris in Rust

Programs of our own where Node, or somebody else's library, was not the best
tool. One Cargo workspace:

| | |
|---|---|
| `crates/zk-media` | Makes the pictures people upload smaller, and cuts profile pictures, server pictures and banners to their spot, GIFs included. The API runs it once for each picture (`apps/api/src/lib/media.ts`). Part of the api image |
| `crates/zk-gateway` | Holds the apps' live connections instead of the API: [docs/GATEWAY.md](../docs/GATEWAY.md) |
| `crates/zk-server` | Takes over from the API, one area after the other: it answers what has moved and passes the rest on. Part of the api image: [docs/RUST.md](../docs/RUST.md), and [the plan](docs/server.md) |
| `crates/zk-app` | What the routes of `zk-server` stand on: a request from its arrival to its answer, rights, what is told to whom, what goes outside |
| `crates/zk-accounts`, `zk-admin`, `zk-chat`, `zk-guilds`, `zk-people` | The routes themselves, by area. Crates of their own, so that a change to one doesn't compile the others again |
| `crates/zk-core` | What the programs share: database, Redis, tokens, the log |
| `crates/zk-load` | Opens thousands of connections to a gateway and measures it |

```bash
cargo test                              # some need a database: ZK_TEST_DATABASE_URL
cargo build --release -p zk-media       # what a server run from source looks for
cargo build --profile server -p zk-server   # the same, if RUST_AREAS is set
```

What strangers send is read by Rust code only. The one exception to "no C" is
Google's WebP encoder, which gets pixels, never a file.
