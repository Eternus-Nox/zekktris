# The twin run

Two servers get the same requests, and everything that comes of them is compared: the answer with
its headers, the events for the apps, every changed row, what Redis holds, the files, the
notifications for phones and browsers, the mails, errors in the log. And no line of a log may say
what somebody has written, what people are called or what lets them in (`unsaid.ts`). It is how a route that moves to Rust is shown to do what it did in Node. With
the same server on both sides it finds nothing; that is its own test. Nothing leaves this computer:
a stand-in takes what is meant for Apple, Google, the browsers' makers, LiveKit, the mail server and
the sites that links lead to.

```sh
cd apps/api            # needs a Postgres with an empty database of the current version (zk_tpl)
node --import @zekktris/tsconfig/run twin/run.ts                     # this server against itself
node --import @zekktris/tsconfig/run twin/run.ts --b ../../../old/apps/api      # against another version
node --import @zekktris/tsconfig/run twin/run.ts --b-env RUST_AREAS=none         # with Rust in front of B, built with:
#   cd rust && cargo build --profile server -p zk-server --features stand-in
# (and, for all of them:  cargo build --release -p zk-media)
  --only messages      # the stories with that in their name
  --cover routes/messages.ts   # then also: which lines of it no story has reached
  --first              # stop at the first difference
  --tally              # how often each kind of request got which answer, whose it was, and what else came of it
  --mixed 1            # on side B every other request, by chance, goes to the Node behind Rust. Another number, others
  --as-bots            # everybody in the town is a bot: the same stories, as far as bots get in them
```

| File | |
|---|---|
| `stories/` | What is asked. A story has a town of its own, may put `more` into it, and asks as the people in it |
| `world.ts` | That town: one of everything. A case the code treats differently belongs in here |
| `shake.ts` | One request again and again, each time with one thing wrong. Costs nothing: `{ shaken: true }` |
| `side.ts` | One server with its database, its stand-in for Redis, its files. Triggers write down every change |
| `post-office.ts` | The stand-in for whoever the servers talk to outside. A device's token or address says what it answers, `/404-after-500/…`, and so does an address for mail: `550.sam@…` |
| `lead-astray.ts` | Loaded into Node, so that what it sends to them ends up there as well. zk-server has a build of its own for that |
| `compare.ts` | What counts as the same. Ids, tokens and times that a server makes up need not be equal, but of the same kind, and one of A must always stand where B has its own |
| `coverage.ts` | Reads V8's record of what ran |
| `browser.ts` | A device that somebody is signed in to, with its cookie; passwords, codes and secrets the way they are kept |

What a story can do besides asking: `atOnce` (the same request several times at one instant; with
`redisIsSlow` they are all at the same point then), `change` (SQL on both sides, as if time had gone
by), `again` and `forget` (a limit, or anything else that Redis keeps, is over), `inRedis` (somebody
else puts something there, like the gateway), `redisRefuses` and `databaseRefuses` (something goes
wrong, at once or only when it is to be saved), `meanwhile` (somebody else is faster), `forB` and
`bodyForB` (for what a person works out from a secret that is another one on the other side, like the
code of the day). What B said to the same stands in the answer's `other`: so each can be given a file
that the other has made. `inPieces` is for an answer that B sends before it knows how long it gets.

**To move a route:** write its story first and run it with `--cover` until only lines are left that
can't be reached. Then write it in Rust. Then put a few faults in on purpose and see that the run
notices.

**Who may use a route** the lists in Rust say (`zk-app/src/signin.rs`), and the story "who is let in"
reads them: it asks each one as a bot and with what Siri shows, so a new route is in it by itself.

**Look whose answer it was.** Rust leaves to Node what it doesn't take: an address with odd
characters in it, a body too large to keep. There Node is compared with itself, and the run
shows nothing. `--tally` says `(Rust)` where Rust has answered.

**With `--b-env RUST_PROOF=on`** Rust compares its answers with Node's while it runs, as it does for
real people (`zk-app/src/proof.rs`). Then every line in a log that says "not what node says" is
either a mistake in Rust or one in that comparison.

**Mixed** is how it is for real people: some requests are answered by Rust, some by Node, on the same
database and the same Redis. Two that agree with themselves can still not understand each other: a
token one of them has sealed, a lock with another name, something Node keeps in memory and Rust has
changed. So a step is run mixed as well, with a few numbers.

**With `--alone`** B is a `zk-server` with no Node behind it: what Rust can't do yet is a 404 then. So is
at once what is no address, like a word where a number belongs. Node looks into some of these before it
refuses them, which doesn't count as a difference.

**Without Node on either side**, `--a ../../../old/apps/api --a-env NODE_ADDRESS=none --alone` holds this
version against an older one, both in Rust: what differs is what has changed. So the stories go on being
of use when there is no Node any more.

**Mails** are only sent in a story with `settings: { SMTP_FROM: … }`: that there is mail changes other
answers too. The servers start anew for a story with other settings than the one before. `mailed`
gives the secret from the link in the last mail to an address.

**Links**: `page('https://site.93-184-216-34.test/a', { headers, body })` puts something there. The
address is in the name, so that a story can also lead to one that nobody may ask:
`10-0-0-1.test`. For a name with both, a server has to pass over the wrong one.

**Calls**: `rang` gives what the last ring brought along to decline it with, and `world.declines` makes
one that is too late, or about something else. The first call of somebody earns a badge, and so does
an hour in calls: people in such a story have been in one before (`haveCalled`), and not for long.
LiveKit that says `nothing` is asked again for minutes, and until then it is never quiet: one person,
in a story of its own. `livekitAnswers('ListRooms', { body })` has it say something else, and `{livekit}`
in a setting is its address.

**What the server does by itself** it does in a story only when it is told to: `job('polls')`, by the
names in `src/jobs.ts`. What is due the story puts into the past, with `change` or from the start. One
that fails on either side is a difference, unless the story says so: `job('polls', { fails: true })`. With
`--b-env RUST_JOBS=all` a new `zk-server` does it each time, and remembers nothing from the time before.
`inRedis('HSET', …)` leaves something there, as the gateway does, and both have to give the same answer.
Several people at once are heard of in no certain order: one after the other, then.

**What whoever runs the server has it do by hand** (`scripts/`, `zekktris …` in its container):
`command(['create-admin', '--email', …], { input, settings })` runs Node's script and `zk-server` with
the same words, and compares the lines, how it ends and what has changed. With `inOwnWords` each says
it in its own way, and only how it ends counts.

**The machine** the server runs on: `hostHas('control/status/last.json', text, { ago: 60_000 })` puts a
file where `scripts/agent.sh` and the others leave theirs. What a server asks of the machine in a file
counts as a letter to `the host`.

**Files**: `world.stored('<id>/a.png', bytes, ago)` lies in the folder for uploads when the story begins,
and nothing else does; `stores` puts one there in the middle of it, and `whileLocked` keeps one there,
or keeps it from being read. What a server has measured it remembers, so a story about that has a
setting of its own, and with it servers that know nothing yet.

**In between**: `holds('LOCK TABLE …')` takes something away that a server wants, until the function that
comes back is called, and `waits` comes back when both wait for it. So a story can change something
at one exact point in the middle of a request, or look while work goes on behind the answers.

**What the two do by a clock of their own** must not meet in one story. Mixed, each looks over a person's
badges once a minute at most: so what may earn someone a badge is a story of its own. And where each remembers something for itself, as a
picture it has fetched, the story says why it can't be told mixed: `alone`. Node also remembers for 15
seconds which accounts have a guardian, from one story to the next: one about the words a guardian
looks out for needs `settings` of its own, for a new start.

An answer that depends on chance or the moment goes into `RANDOM` or `RUNNING` in `compare.ts`, by
name and with its form, never by leaving it out.
