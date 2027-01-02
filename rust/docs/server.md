# The whole server in Rust

How the API (`apps/api`, about 69,000 lines of TypeScript, 327 routes) moved to
Rust, one step at a time, while people used it. All of it is here now: pictures
(`crates/zk-media`), the live connections (`crates/zk-gateway`), every route, what
bots and Siri ask, what the server does by itself, its start, and the commands for
whoever runs it (`crates/zk-server`). The twin run finds no difference, whether Node
stands behind it, answers a part of it, or isn't there. How the owner of a server
switches between the two: [`docs/RUST.md`](../../docs/RUST.md). Left to do: once it
has run without Node for a while, Node goes out of the image.

Three documents belong to this plan. Whoever ports something reads the parts that
concern it first:

- `plan/order.md`: every route with its step, what it reaches and how large it is
- `plan/side-by-side.md`: what Node keeps in its own memory or does only once,
  and what has to be true before each step (table O is the checklist)
- `plan/traps.md`: where Rust comes out differently from JavaScript although
  everybody was careful, with the right answers

## What has to be true at every step

1. **The apps notice nothing.** iPhone, Android, web and desktop builds that are
   installed today keep working: same addresses, same JSON, same status codes,
   error codes and messages, same events, same limits.
2. **Node and Rust work side by side** on the same Postgres and Redis. Whatever
   one writes the other can read, down to hashes, sealed tokens, encrypted
   fields, Redis keys, the text of every lock and what goes over the bus.
3. **Every step can go back**, by a setting, until a day that is named for it.
   After that day Node's copy of the moved routes is deleted; until then every
   change to them is made twice.
4. **Nobody has to believe that it works.** A step goes live when the twin run
   finds no difference and an independent review finds nothing that counts.

What is better for it: memory, no garbage collection pauses, one file to run, few
dependencies. The gain comes in two moments: with the gateway, which holds what
costs most, and on the last day, when Node is switched off. In between three
programs run.

## Shape

```
             ┌─────────── the api container ────────────┐
apps ─► Caddy ─► zk-server :3000 ─► Node :3001          │
             │     (to compare, and if need be)         │
             └──────────────────────────────────────────┘
     └► zk-gateway (live connections)
```

`zk-server` gets every request. It answers what has moved and passes the rest, and
what it can't do, on to Node unchanged, bodies streamed in both directions, `X-Real-IP` and
`X-Request-Id` as they came. Both programs are in one image and one container:
the update script, the health check and the way back stay as they are.

- **Node starts zk-server** once its own start checks and the migrations are done
  (`apps/api/src/zkServer.ts`), starts it again when it ends or no longer answers,
  and stops it before it stops itself. If it isn't there, or ends five times
  within ten minutes, Node takes `PORT` and answers everything.
- **One setting**, `RUST_AREAS`, says what Rust answers: names of areas, `all`, or
  `none` for passing on alone. Empty or `off`: Node alone, on `PORT`, as before
  (empty also means that nobody has decided yet, and an update does). Otherwise
  Node listens on the next port, on 127.0.0.1 only, and gives `PORT` to zk-server.
  It needs the Rust gateway: a Node that holds the connections would miss the
  changes of rights that another program makes.
- **Without Node**: `alone` starts zk-server in Node's place (`ops/api-entrypoint.sh`),
  with `NODE_ADDRESS=none`. It then does what Node did before it started it: the
  start checks and the migrations (`zk-server/src/checks.rs`), the first admin. It
  answers `/health` and `/health/ready`, and every address that nobody knows with 404.
  A thread of its own ends it if it doesn't answer any more (`watch.rs`), and Docker
  starts it again. Nobody takes over if it keeps ending.
- **The end**: zk-server's standard input is a pipe from Node. When that closes,
  for whatever reason, zk-server stops. It gives what is under way 8 seconds, Node
  gives itself 10, Docker gives both 15.
- **Whose address it is**: zk-server works it out by Node's rules and always says
  so in `X-Real-IP`. Node believes that on the port only zk-server can reach.
- **Quiet connections**: Caddy ends one after 2 minutes, zk-server after 2.5, so
  that nobody sends on a line that is just being closed. To Node it uses one for
  1 second at most: Node ends them after 5, and sees what comes just then too
  late. And who takes nothing of an answer for five minutes is let go (`stuck.rs`).
- **An upload that Node refuses early** is read on for half a second or 64 MB, as
  Node does, or the phone would never hear why.
- **Caddy** knows one address, as before. A connection that is refused is tried
  again for two seconds (`lb_try_duration`): by then zk-server is back, or Node
  has the port. A write is never sent twice once a connection was made. A read
  that fails in Rust, or takes longer than five seconds, is asked again at Node
  and logged, and so is a write that failed before anything was changed
  (`counting_changes` in `zk-core/src/db.rs`).
- **Postgres**: 4 connections that all reading shares, 8 for one transaction each,
  2 for changes of one statement, 2 for searches (`app.rs`). Nothing that waits for
  a lock belongs on a shared one: everybody behind it would wait too.
- **Ids**: Node makes them with worker numbers 0 to 511, Rust with 512 to 1023. The
  number is leased in Redis. When that is away for longer than the lease, Node does
  what needs an id; without Node, Rust goes on with the number it had, or with any
  if Redis was never there.
- **Events**: one queue and one Redis connection for all of zk-server, own sender
  id, own counter, a tick every five seconds and a last word when it stops, as the
  gateway expects of a sender. An event is handed over right after the commit and
  before the answer is built.
- **Redis is a must** while two programs run. Neither starts without it then.
- **Jobs** (`zk-app/src/jobs.rs`): of several processes one does them, whoever holds a
  key in Redis. Rust's is another than Node's. `RUST_JOBS`, or else `RUST_AREAS=all`,
  says which of them are Rust's, and Node leaves those out, but only while some
  zk-server holds that key. Both write down in `zekktris:jobs` when each ran last.
- **By hand**: what whoever runs the server does with `zekktris <command>` is done by
  the same program (`zk-server/src/operator.rs`).
- **A cache between the programs** is not built. Rust reads settings afresh.

| Crate | What it is |
|---|---|
| `zk-core` | What the programs share: settings, log, time, ids, JSON, Postgres, Redis, tokens, limits, rights, the bus, the locks (`locks.rs`: every advisory lock with its exact text, and nowhere else) |
| `zk-gateway` | Live connections |
| `zk-server` | HTTP, the areas, the jobs, the start, and what is done by hand |
| `zk-media` | One process per picture. Stays a process of its own: a decoder that is attacked holds nothing, and its memory is given back |

### Dependencies

As few as possible, and none for what is a page of code. What stays somebody
else's, because getting it wrong is dangerous and others have been attacked for
years: `tokio`, `hyper` (HTTP/1.1; HTTP/2 only as a client, for Apple's push
service), `rustls` and `aws-lc-rs` (TLS, signatures, AES-GCM, hashes), `scrypt`,
`tokio-postgres`, `serde`/`serde_json`, `url` with `idna` (the check against
private addresses hangs on it). Unicode's tables, where the standard library has none, are made by Node. `flate2` unpacks the
pages that links lead to. No web framework, no ORM, no macros from others beyond serde's.
They get an image layer of their own, or every update would compile them
all again on the owner's machine.

## How the code looks

One folder per area in `src/areas/` of `zk-accounts`, `zk-admin`, `zk-chat`, `zk-guilds` and
`zk-people`. A route is a function; a list says
which address leads to it and who may ask:

```rust
pub static ROUTES: &[Route] = routes![
    PUT    "/api/v1/channels/:channelId/messages/:messageId/reactions/:emoji/@me" => anyone(add),
    DELETE "/api/v1/channels/:channelId/messages/:messageId/reactions/:emoji/@me" => anyone(remove_own),
];

async fn add(cx: &Cx, me: Caller) -> Answer {
    let path = cx.path();
    let (channel, message, emoji) = (path.id("channelId"), path.id("messageId"), path.text("emoji", 1..=64));
    path.done()?;                                    // one 400 that names all that is wrong
    refuse_the_muted(cx, me).await?;
    let place = channel_for(cx, channel, me).await?; // 404 for who may not see it
    place.needs(ADD_REACTIONS)?;
    let message = message_in(cx, channel, message).await?;
    if reactions::add(cx, message.id, me.id, &emoji).await? {
        cx.publish(Event::reaction_add(&place, &message, me, &emoji)); // what dispatch.ts sends
        cx.later(tell_the_author(...));
    }
    ok(&json!({ "ok": true }))
}
```

- **The order of the checks** is Node's, or somebody gets another refusal.
- **Who may ask** is part of the line (`signin.rs`): `anyone`; `person`, somebody
  signed in to an app, or `sign_in` where it matters on which device; `account`, a bot
  as well, or `caller` where it matters how we know them; `siri_too` and
  `siri_with_files` for the three things that Siri, the widgets and the share sheet
  do; `staff`. A new route says `person`, unless bots are to have it. Below `/users`,
  `/guilds`, `/channels` and `/admin` the sign-in comes before "no such address".
- **Under `/admin`** every route begins with `staff` (`staff.rs`), which reads the
  account anew each time. Admins may do everything, moderators what one list names.
  A route that isn't on it is for admins, and a test asks every one of them. What
  changes somebody's account begins with `me.begin(cx, who)`: it holds both accounts,
  asks once more whether I still may, and whoever signs in or comes into a call
  there waits, or is found. `me.note_in` writes the line for the others, with no
  address and no birthday in it: moderators read them.
- **A read that leaves a line behind** asks `cx.stays_ours()` right before it, or
  Node could leave another one after we took too long. And it stands in
  `NEVER_COMPARED` (`routes.rs`).
- **What takes rights over the machine** (a backup of it, a new version) is never done here.
  It is left in a file, and `scripts/agent.sh` has its own list of what it does
  (`upkeep.rs`).
- **What the stored files weigh** is measured behind the page (`storage.rs`): once there
  has been a measurement, nobody waits for the disk. There is one at a time, four
  threads read the folders, and the rows come in pages. Whoever stores or deletes a
  file says so (`cx.storage.changed`). Node keeps a measurement of its own, and what
  its jobs change is seen here with the next one.
- **All servers in one file** (`backups.rs`) are never all in memory: each is read once
  the one before it is on its way (`Reply::made`). If one can't be read the answer
  breaks off, for half a backup is none. And of a file that comes back one server at a
  time is taken apart, each in a transaction of its own.
- **A stored file goes only under its lock**, after one more look whether anything
  shows it (`storage/sweep.rs`). While a picture is made smaller nothing is locked: in
  the end it must still be the file that it was, or all begins anew.
- **What an admin sets for everybody** (`security.rs`, `perks.rs`) is kept for a while
  where each message needs it. Whoever changes it has our own copy forgotten
  (`cx.house_rules.forget()`). Node looks again after 15 seconds, or 30 for the perks.
  The pages themselves read the database, in both programs: a copy of a moment ago
  would be another answer. And a change is only made if whoever sent it is still an
  admin once all of it is there (`me.must_still_be_admin`).
- **How it goes** (`metrics` in `overview.rs`): the database counts, each gateway writes
  into Redis how many are connected to it, and how long the program runs and what its
  number is each program says of itself. The same as text, for a program like
  Prometheus, is at `/metrics` (`monitor.rs`), if there is a `METRICS_TOKEN`.
- **A route always runs to its end**, also when the phone that asked loses its
  network. Each runs as a task of its own that the connection only waits for.
- **Reading a request**: `cx.path()`, `cx.query()` and `cx.fields()` (the JSON
  body). Each getter names its rule and message, notes what is wrong and goes on;
  `done()`, one for each of the three, refuses with everything at once, in the
  form of zod 4's issues. The answer's `message` is that of the first one.
  `cx.form()` takes uploads and writes files to disk, after the rights were
  checked. Either can take minutes, so both ask once more whether the sign-in is
  still good. What a route has asked before them, it asks again if
  `cx.took_its_time()`.
- **What comes from outside is copied into one piece** (`all_of` in `upload.rs`),
  never kept as it came: each piece keeps the whole buffer that it was read into,
  and whoever sends one byte at a time would have 8 KB kept for each.
- **A server of ours that says nothing** is looked at by the staff: why it failed is a
  type (`livekit::Failed`, `outside::Why`), and the words for it are in
  `upkeep/diagnosis.rs`, never with a password that stood in an address.
- **Other people's servers** are asked with `outside.get` and nothing else
  (`outside/get.rs`): only what is in the internet, looked up anew at every step of
  a redirect, for so long and so many bytes, packed or not. Whoever wants the same
  at the same moment waits for the same answer (`shared.rs`), and there is a limit
  to how much is fetched at once.
- **Nobody waits for what one person asked for.** Of each person four changes and
  eight questions are worked on at a time, the others wait for their turn (`routes!`
  sees to it), and 20 uploads. Who isn't signed in has little to say, and that never
  waits; of bodies over 64 KB from all of them together there are 32 at a time, and 8
  from one address. An answer over 64 KB waits in memory until it was read, and counts
  as long (`here.rs`): one person, or one address, has 64 MB of them at a time, and
  128 MB of pictures from elsewhere. What reads or deletes a lot has a connection of
  its own, or a lane in which there is one at a time (`turns.rs`).
- **A limit counts a request once**, also when Node answers it in the end: what was
  counted here is taken back before Node is asked (`Counted` in `limits.rs`).
- **Whatever others get to read in a server goes through one gate** (`gates.rs`),
  the title of a thread as well as a message: rights, time-outs, slow mode, the
  words of the site, AutoMod. How fast somebody writes, and how long the checks of
  their texts took, each program knows only of itself. As long as both let people
  write, somebody can write twice as fast.
- **What is good once is used up once.** The database notices by itself that
  something was changed, and then Node isn't asked any more. A code that is taken out
  of Redis is nothing it can see: `changing()` goes before that.
- **A cookie** is put on the request (`cx.set_cookie`) and goes out with whatever
  the answer is, also with a refusal.
- **What somebody signs in with** is only changed after they have shown their
  password or a code once more (`step_up.rs`). All of these routes together have one
  limit, or each of them would be another ten guesses.
- **A server or an account goes in one place each** (`removing/server.rs`,
  `removing/account.rs`), whoever wants it gone: its owner, the staff, a job. Every
  column that names an account is either emptied there or on the list of those that
  stay; a test asks the database for new ones.
- **The status dot** is worked out by the same rules here and in the gateway
  (`status.rs` in zk-core). What somebody picks is settled one pick after the other
  (`presence.rs`), or others could hear of the one before last.
- **SQL is written out**, one `const` with a name per statement, close to where
  it is used. Where the fields that were sent decide what is changed, one small
  helper joins `column = $n` from names in the code. Nothing that comes from
  outside is ever part of a statement. Each connection prepares a statement once:
  for a short one that saves more than half of the time. That doesn't work through
  a pooler (pgBouncer). A connection notices one by itself when it is opened, and
  then sends every statement whole. A statement that counts days or hours says
  `AT TIME ZONE 'UTC'`: what a connection's own time zone is depends on the server.
  A test runs every one of them against the migrated database.
- **Rows**: a small struct per statement. Whole rows only from structs generated
  from the migrated database (`tables.rs`), and never a whole user: the row holds
  the password hash.
- **Answers**: `#[derive(Serialize)]` structs named like the DTO in
  `apps/api/src/lib/dto.ts`. `Id` is written as a string, `Millis` as an ISO time.
  `Millis` is also what goes into the database: nothing finer, or "is it still what
  I read" fails in Node. Left out is not the same as `null`; the DTO says which.
- **Passwords**: four at once, the rest waits. Each takes 16 MB for a moment.
- **Transactions**: `db.transaction(async |tx| ...)`. A `tx` can't publish. Locks
  are taken in the order Node takes them, or the two would lock each other out.
- **After the answer**: what Node does with `void somethingAsync()` goes to
  `cx.later(...)`: it runs, its failure is logged, the server waits for it before
  it stops, and there is a limit to how much may be waiting.
- **What follows from a change of rights** (who sees what now, who has to leave a
  call) is a module of its own, not part of `publish`.
- **Never in a log**: names, message text, tokens, addresses, what a database
  error quotes.
- Comments only where the code can't say why. Simple, short, plain English.

## The twin run

The judge of every step (`apps/api/twin`, with a README). The same story is played
to both servers, each with a database, a Redis and an outside world of its own, and
everything they did is compared:

- each answer: status, the headers that matter, JSON;
- each row that was written, changed or deleted (a trigger on every table keeps a
  log), also what happens after the answer;
- each event on the bus, with who it is for;
- what is in Redis afterwards;
- each request to the outside: push services, webhooks, mail, LiveKit, link
  previews (stand-ins on 127.0.0.1);
- errors in either log.

Ids, times and random tokens that a server makes up need not be equal, but of the
same kind, and where A's first one stands again, B's has to.

Every story has a town of its own, with one of everything in it (`world.ts`), and
is plain code that uses what it gets back:

```ts
const once: Story = {
  name: 'a reaction counts once',
  async tell({ put, get, town: { nick, nora, channels } }) {
    const list = `/channels/${channels.general}/messages`;
    const { messages } = (await get(nick, list)).json as { messages: [{ id: string }] };
    for (const who of [nick, nora, nora]) await put(who, `${list}/${messages[0].id}/reactions/👍/@me`);
    await get(nick, list);
  },
};
```

- **Node against Node** has to find nothing, or the harness itself is wrong.
- **Coverage**: while Node plays its part, V8 notes which lines and branches of
  the TypeScript ran. A step is ready to be judged when its stories reach every
  branch, or there is a note why one can't be reached.
- **Shaken**: the same requests with one thing wrong at a time, from a list of
  nasty values for each kind (`shake.ts`; traps, part 12), someone else's id,
  another person asking, a request sent twice, two at the same instant, a client
  that hangs up in the middle.
- **At the same moment**: what happens while somebody else is in the middle of
  something has tests against a database, next to the code (`scene.rs`).
- **Mixed**: one database, one Redis, both programs. Each request goes to one of
  them, chosen by the seed, two at the same instant to one each. The result has to
  equal Node alone. This is what finds two programs that each agree only with
  themselves: another lock, another seal, another key. What has to cross, each way,
  is in the traps, part 12.
- A difference is a fault of the Rust side, unless it is on the list of intended
  ones, with a reason. What turns out to be a fault of Node is fixed in Node too,
  as long as both run.

Rows that earlier versions left in a real database are in no story. So there is one
more gate on every live server (`proof.rs`): Node is asked as well for what only
reads, until 100 answers in a row were the same and then for every fiftieth. If the
two differ, the client gets Node's, and only the route and the place in the JSON are
logged. A route that goes wrong three times is left to Node for an hour. Not so with
pictures from elsewhere (`NEVER_COMPARED`): their server would be asked twice.
`/health/rust` says how it goes; scripts/doctor.sh and scripts/rust.sh read that.

## Order

First what is asked all the time, then what only reads, then small writes, then
what needs outside services. Sending comes when everything it sets off is there.
In this order nothing that Rust answers ever needs work that is still in Node, so
nothing is handed over. The numbers are in `plan/order.md`.

| Step | What | Routes |
|---|---|---|
| A | **The gateway goes live**, alone. Node's built-in one can't keep up with changes of rights that another program makes, and every later step would have to be judged with both | - |
| B | `zk-core`, the frame, the twin run. Then **passing on** goes live with no route moved | - |
| 1 | The message list of the open chat, two voice lists, the stage list: roughly eight of ten requests | 4 |
| 2 | All other lists the apps load | 53 |
| 3 | Small writes: read marks, typing, saved, pins, events, invites, reports | 46 |
| 4 | Direct messages, friends, pokes, pets, votes, badges, push | 30 |
| 5 | Rights and voice: servers, channels, roles, members, bans, reactions, calls, stages | 47 |
| 6 | Pictures and files | 17 |
| 7 | Sending: messages, edits, threads, webhooks, bot commands, link previews | 8 |
| 8 | Accounts and family: sessions, 2FA and passkeys, mail, family | 66 |
| 9 | Admin, then the jobs, the start checks, migrations and the operator's commands | 52 |
| 10 | Gateway and API in one program. Redis is only needed by who runs several servers. Node goes | - |
