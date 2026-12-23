# The twin run

Two servers get the same requests, and everything that comes of them is compared: the answer with
its headers, the events for the apps, every changed row, what Redis holds, the files, the
notifications for phones and browsers, errors in the log. Nothing leaves this computer: a stand-in
takes what is meant for Apple, Google and the browsers' makers. It is how a route that moves to Rust is shown to do what it did in Node. With the same server
on both sides it finds nothing; that is its own test.

```sh
cd apps/api            # needs a Postgres with an empty database of the current version (zk_tpl)
node --import @zekktris/tsconfig/run twin/run.ts                     # this server against itself
node --import @zekktris/tsconfig/run twin/run.ts --b ../../../old/apps/api      # against another version
node --import @zekktris/tsconfig/run twin/run.ts --b-env RUST_AREAS=none         # with Rust in front of B, built with:
#   cd rust && cargo build --profile server -p zk-server --features stand-in
  --only messages      # the stories with that in their name
  --cover routes/messages.ts   # then also: which lines of it no story has reached
  --first              # stop at the first difference
  --tally              # how often each kind of request got which answer, and what else came of it
```

| File | |
|---|---|
| `stories/` | What is asked. A story has a town of its own, may put `more` into it, and asks as the people in it |
| `world.ts` | That town: one of everything. A case the code treats differently belongs in here |
| `shake.ts` | One request again and again, each time with one thing wrong. Costs nothing: `{ shaken: true }` |
| `side.ts` | One server with its database, its stand-in for Redis, its files. Triggers write down every change |
| `compare.ts` | What counts as the same. Ids, tokens and times that a server makes up need not be equal, but of the same kind, and one of A must always stand where B has its own |
| `coverage.ts` | Reads V8's record of what ran |

**To move a route:** write its story first and run it with `--cover` until only lines are left that
can't be reached. Then write it in Rust. Then put a few faults in on purpose and see that the run
notices.

An answer that depends on chance or the moment goes into `RANDOM` or `RUNNING` in `compare.ts`, by
name and with its form, never by leaving it out.
