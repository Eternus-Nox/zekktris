# The twin run

Two servers get the same requests, and everything that comes of them is compared: the answer with
its headers, the events for the apps, every changed row, what Redis holds, the files, the
notifications for phones and browsers, errors in the log. It is how a route that moves to Rust is
shown to do what it did in Node. With the same server on both sides it finds nothing; that is its own
test. Nothing leaves this computer: a stand-in takes what is meant for Apple, Google and the
browsers' makers.

```sh
cd apps/api            # needs a Postgres with an empty database of the current version (zk_tpl)
node --import @zekktris/tsconfig/run twin/run.ts                     # this server against itself
node --import @zekktris/tsconfig/run twin/run.ts --b ../../../old/apps/api      # against another version
node --import @zekktris/tsconfig/run twin/run.ts --b-env RUST_AREAS=none         # with Rust in front of B, built with:
#   cd rust && cargo build --profile server -p zk-server --features stand-in
  --only messages      # the stories with that in their name
  --cover routes/messages.ts   # then also: which lines of it no story has reached
  --first              # stop at the first difference
  --tally              # how often each kind of request got which answer, whose it was, and what else came of it
```

| File | |
|---|---|
| `stories/` | What is asked. A story has a town of its own, may put `more` into it, and asks as the people in it |
| `world.ts` | That town: one of everything. A case the code treats differently belongs in here |
| `shake.ts` | One request again and again, each time with one thing wrong. Costs nothing: `{ shaken: true }` |
| `side.ts` | One server with its database, its stand-in for Redis, its files. Triggers write down every change |
| `post-office.ts` | The stand-in for Apple, Google and the browsers' makers. A device's token or address says what it answers: `/404-after-500/…` |
| `lead-astray.ts` | Loaded into Node, so that what it sends to them ends up there as well. zk-server has a build of its own for that |
| `compare.ts` | What counts as the same. Ids, tokens and times that a server makes up need not be equal, but of the same kind, and one of A must always stand where B has its own |
| `coverage.ts` | Reads V8's record of what ran |

**To move a route:** write its story first and run it with `--cover` until only lines are left that
can't be reached. Then write it in Rust. Then put a few faults in on purpose and see that the run
notices.

**Look whose answer it was.** Rust leaves to Node what it doesn't take: a bot's request, an address
with odd characters in it, a body too large to keep. There Node is compared with itself, and the run
shows nothing. `--tally` says `(Rust)` where Rust has answered.

**With `--b-env RUST_PROOF=on`** Rust compares its answers with Node's while it runs, as it does for
real people (`zk-server/src/proof.rs`). Then every line in a log that says "not what node says" is
either a mistake in Rust or one in that comparison.

**What the two do by a clock of their own** must not meet in one story. A bot's requests go to Node on
both sides, and each looks over a person's badges once a minute at most: so what a bot does that may
earn someone a badge is a story of its own.

An answer that depends on chance or the moment goes into `RANDOM` or `RUNNING` in `compare.ts`, by
name and with its form, never by leaving it out.
