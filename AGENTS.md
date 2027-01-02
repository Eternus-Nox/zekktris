# Working on Zekktris: a guide for AI assistants

Read this before you change anything. The commands in sections 3 and 4 were tried in a fresh copy on
27 December 2026, except those for Rust and the phone apps: they are the ones in daily use. If this
file and the code disagree, the code is right: say so.

Zekktris is a chat app for communities: servers with channels, direct chats, voice and video,
family accounts, bots. There is a website, an iPhone and watch app, an Android app and a desktop
app. People use it every day at zekktris.com, and anybody can run their own.

## 1. Rules that come first

1. **Work in your own copy.** Look first where you are:

   ```bash
   git remote -v
   ls -d .env db uploads backups control caddy-data 2>/dev/null
   ```

   If a remote is a folder (a path, not an https or ssh address), you are in the owner's own folder,
   and a push from it changes the live server. If the second command prints anything, this may be the
   folder of a running server. In both cases change nothing there: edit no file, switch no branch,
   install nothing. Copy the folder **you are in** (never the remote) and cut the copy loose:

   ```bash
   git clone --no-local --single-branch . ../zekktris-copy
   cd ../zekktris-copy && git remote remove origin
   ```
2. **Never push, merge, release or deploy.** Commit on a branch of your own (`fix/short-name` or
   `feat/short-name`) and tell the owner its name. The owner decides.
3. **Never touch a running server**, its database or its files (`data/ db/ uploads/ backups/
   control/ caddy-data/ desktop-updates/`), and never run `scripts/*.sh`, `install.sh` or
   `docker compose` against one.
4. **Secrets:** don't open, print or commit `.env`, `secrets/`, keys or tokens. You don't need them.
   Tests and a local start work with made-up values.
5. **This repository is public.** No real names, mail addresses, IP addresses or private paths in
   code, tests, comments or commit messages.
6. **You found a security hole?** Tell the owner directly. Don't describe it in a commit, a comment
   or an issue.
7. **Add no packages.** There are few on purpose (the API has six). Write a small module instead, or
   ask. The one exception works the other way round: never write your own cryptography.
8. **Delete nothing you didn't make**, also outside this folder: Docker volumes, Xcode's DerivedData
   and the Swift package cache belong to the owner's other work.
9. **Say plainly what you tested and what you didn't.** "Not tried on a real phone" is a good
   sentence. A guess that sounds like a fact is not.

## 2. What is where

| Folder | What it is |
|---|---|
| `apps/api` | The server in Node: Hono, Drizzle, Postgres. Routes in `src/routes`, the work in `src/services` |
| `rust` | The server in Rust. It answers every request in production, see section 5 |
| `apps/web` | The website: React, Vite, Tailwind. Screens in `src/app`, logic without a screen in `src/lib`, the state in `src/state/AppState.tsx` |
| `packages/client` | What the website uses to talk to the server: `rest.ts`, `gateway.ts`, `types.ts` |
| `packages/shared` | Rights, events, limits, ids. For the server and the website |
| `packages/db` | Tables (`src/schema`) and migrations (`migrations`) |
| `ios-native` | iPhone, iPad and watch: SwiftUI. **The model for how things look**; the website follows it |
| `android-native` | Android: Kotlin and Compose |
| `desktop` | Electron, a window around the website |
| `docs/SELF-HOSTING.md`, `BOTS.md`, `WEBHOOKS.md` | The guides for people who run a server or write programs; the website links to them (`GUIDES` in `apps/web/src/lib/sourceCode.ts`). Their examples are in `docs/examples`: tests run them and compare them with the guides |
| `ops`, `scripts`, `docker-compose.yml` | Images and the operator's commands. Leave them alone unless the task is about them |

`ARCHITECTURE.md`, `docs/FINDINGS.md` and `AUDIT_NOTES.md` are partly older than the code. Right and
useful: `docs/RUST.md`, `docs/GATEWAY.md`, `rust/docs/server.md`, `apps/api/twin/README.md`.

## 3. Set up and start

You need Node 26, Docker, and Rust (stable, 1.88 or newer) if you touch `rust/`.

```bash
npm install -g pnpm@12.30.1        # or put "npx --yes pnpm@12.30.1" where this guide says "pnpm"
pnpm install --frozen-lockfile
docker ps -a --filter name=zekktris-test-db
```

**Is there a container with that name already?** Then somebody else uses it. Leave its databases alone
and make your own in it:

```bash
docker exec zekktris-test-db createdb -U test my_test
export DATABASE_URL=postgres://test:test@127.0.0.1:5432/my_test
pnpm db:migrate                    # a new database is empty until you do this
```

**If not**, start one:

```bash
docker run -d --name zekktris-test-db -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=zekktris_test postgres:16-alpine
export DATABASE_URL=postgres://test:test@127.0.0.1:5432/zekktris_test
pnpm db:migrate
```

**To see it running**, in two terminals:

```bash
docker exec zekktris-test-db createdb -U test my_dev
cd apps/api
mkdir -p .dev/uploads .dev/backups .dev/control
cat > .dev/env.sh <<END
export NODE_ENV=development HOST=127.0.0.1
export DATABASE_URL=postgres://test:test@127.0.0.1:5432/my_dev
export JWT_SECRET=$(openssl rand -hex 32) JWT_REFRESH_SECRET=$(openssl rand -hex 32)
export UPLOAD_DIR="$PWD/.dev/uploads" BACKUP_DIR="$PWD/.dev/backups" CONTROL_DIR="$PWD/.dev/control"
END
. .dev/env.sh && pnpm dev          # http://localhost:3000, creates the tables by itself
```

```bash
pnpm --filter @zekktris/web dev    # http://localhost:5173
```

It is empty at first. In a third terminal:

```bash
cd apps/api
node scripts/local-data.mjs        # two people, a server, messages, files; says how to sign in
. .dev/env.sh && pnpm create-admin --email sam@example.com      # Sam sees the admin pages, at /admin
```

When you are done, stop both servers and drop your own databases
(`docker exec zekktris-test-db dropdb -U test my_dev`). Never remove the container if it isn't yours.

## 4. Tests

| What | Command |
|---|---|
| Types, everything | `pnpm typecheck` |
| One API test | `cd apps/api && pnpm exec vitest run test/<file>` |
| All API tests (about 2,400, some minutes) | `cd apps/api && pnpm test` |
| One website test | `cd apps/web && pnpm exec vitest run test/<file>` |
| All website tests (about 900) | `cd apps/web && pnpm test` |
| The website builds | `cd apps/web && pnpm build` |
| Rust | `cd rust && ZK_TEST_DATABASE_URL=$DATABASE_URL cargo test --workspace` |
| Android compiles | `cd android-native && ./gradlew :app:compileDebugKotlin` (needs the Android SDK, `ANDROID_HOME` and a JDK of version 17 or newer in `JAVA_HOME`) |
| iPhone compiles | `cd ios-native && xcodebuild -project Zekktris.xcodeproj -scheme Zekktris -destination 'platform=iOS Simulator,name=iPhone 17 Pro' -derivedDataPath ./.dd CODE_SIGNING_ALLOWED=NO build` (needs Xcode and several GB; don't commit `.dd`) |

- **Without a database the API tests are skipped, not failed.** "0 failed" says nothing then. Look at
  how many were skipped: about 50 of 2,400 is right, many hundreds means `DATABASE_URL` is wrong. An
  empty database makes them fail: `pnpm db:migrate`.
- Those 50 need the program that makes pictures smaller. They run once you have built it:
  `cd rust && cargo build --release -p zk-media`.
- `pnpm lint` does nothing. **Never run `pnpm format`**: it would rewrite hundreds of files you didn't
  touch.
- Website tests run without a browser. So put logic into `apps/web/src/lib` as plain functions and test
  those; then look at the screen yourself, also at 375 pixels width.
- A test is only worth something if it fails without your change. Take the change out once and look.

## 5. The biggest trap: two servers

In production the Rust server stands in front. It answers every kind of request (328 routes), also what
bots ask, and does what the server does by itself, like sending what was written for later. Node stands
behind it for safety, or isn't even started (`docs/RUST.md`). So **a change in `apps/api` alone has no
effect for real people**, although all Node tests pass and it works in the local start from section 3,
which runs Node only.

Before you change what a request does, find it in Rust:

```bash
grep -rnE '(GET|POST|PATCH|PUT|DELETE) "/' rust/crates/*/src/areas | grep '/roles'
```

Search with a short piece of the address and without parameters, because their names may differ.

- **Change both**, the route in `apps/api/src/routes` and the one in `rust/crates`, so that both give
  exactly the same answer, events and rows. The comparison in `apps/api/twin` plays the same story to
  both and shows every difference; its README says how. Add your case to a story.
- **A new route goes into both**, too. Where Node isn't started, one that only Node knows doesn't exist.
- **What the server does by itself** stands in `apps/api/src/jobs.ts` and, under the same names, in
  `rust/crates/*/src/jobs.rs`. The same goes for it.

**The live connections are Rust as well:** `rust/crates/zk-gateway`, not `apps/api/src/gateway`. If you
change what READY contains, who gets an event, who is online or a limit on connections, change both
(`docs/GATEWAY.md`, `rust/docs/gateway.md`). The search above doesn't show this.

If only one side was changed, nobody warns you. A request that changes something is answered by Rust
alone, so a change in Node does nothing. For a request that only reads, Node is asked as well now and
then; if the two differ, people get Node's answer that time and Rust's the next.

## 6. How things are done here

- **Ids** are 64-bit numbers. In JSON they are strings, in the server's code `bigint`. Never
  `Number(id)`: it loses digits. `apps/api/src/snowflake.ts` makes them, and an id also tells the time.
- **Input** is checked with `validate('param' | 'query' | 'json', schema)` from
  `apps/api/src/lib/validate.ts`, the ids in the address too.
- **Refusals** are `throw errors.notFound(…)` and the like from `apps/api/src/errors.ts`. People get
  `{ "error": { "code", "message", "details" } }`. The message is shown to people: plain words.
- **Rights** are bits (`packages/shared/src/permissions.ts`). **The server decides, always.** Hiding a
  button is a courtesy, never the protection. The phone apps don't know every right a person has: they
  must not hide something because of their own guess.
- **Events** to the apps go through `apps/api/src/gateway/dispatch.ts`, after the database has
  finished, and only to people who may see the thing.
- **Something new for the website:** the route, then types and a method in `packages/client/src`, then
  the screen.
- **A migration** is written by hand and has three parts: `packages/db/migrations/NNNN_name.sql`, an
  entry at the end of `migrations/meta/_journal.json`, and the table in `packages/db/src/schema`. Never
  change an old one. The entry's `when` is the one before it plus 86400000, **never the current time**:
  a migration whose `when` isn't higher than the last one that ran is left out without a word. **Ask
  before you add one**, because another one waits in work that isn't released yet.
- **Stored files:** whatever writes or deletes one calls `storedFileChanged` in
  `services/storageWeights.ts`, or Admin > Storage shows wrong numbers.
- **React:** no hook after an early return. That has crashed the website before.
- **iPhone:** a new Swift file needs `xcodegen generate` in `ios-native` (`project.yml` is the source,
  the Xcode project is made from it).
- **Logs** never hold names, addresses or what somebody wrote.

## 7. Decisions that stay

You need this list when you change what people see or may do. Some of it looks like a mistake. It is
what the owner wants: don't "fix" it, ask.

- The website looks and behaves like the iPhone app, not the other way round.
- Nicknames exist in direct chats only. There are none in servers.
- The chat never moves by itself while somebody reads older messages. One's own message always goes to
  the end. The down arrow stays at its place, and it isn't shown at the end of the chat.
- Options to edit a channel: only for people who have the right, on a computer when the mouse is over
  it, on a touch screen by holding. Dragging stays dragging.
- A pet has the colours of whoever looks at it.
- Somebody is online only while an app of theirs is open in front of them, or they are in a call. App
  closed or in the background, phone locked: offline, ten seconds later. Open but untouched for some
  minutes: idle. To be connected alone counts for nothing.
- Nothing is sold. `subscriptions.ts` and `monetization.ts` have old names: they hold the perk tiers
  Scout, Guardian and Legend, which an admin gives away and which allow larger uploads and better
  streaming. Those limits stay.
- End-to-end encryption is for chats between two people, never for an account with a guardian. In an
  encrypted chat the server refuses readable text.
- On the watch, `ZekktrisWatchIntents` and its vocabulary stay. Siri needs them.
- Back and close arrows look the same everywhere.

## 8. Style

- Write like the code around it. Small functions, few layers, no clever tricks. A comment says **why**,
  in plain English.
- What people read is short and simple. Somebody whose pronouns you don't know is "they".
- One commit for one thing: `fix(web): the list keeps its order when somebody joins`. Kinds: `feat`,
  `fix`, `test`, `docs`, `perf`. Say what changes for people, not which lines. A line that says which AI
  helped may stand at the end.
- Change what the task needs and nothing else. If you see something else that is wrong, write it down
  for the owner.

## 9. Before you say "done"

- [ ] A change in the server is in both, Node and Rust (section 5).
- [ ] There is a test, and it fails without my change.
- [ ] Types are clean, and all tests of the parts I touched pass. I looked at the number of skipped ones.
- [ ] A changed screen: I looked at it on a computer and at phone width.
- [ ] `git diff --stat` shows only files that belong to the task.
- [ ] No secrets, no private data, no new package.
- [ ] My report says what changed, how I tested it, what I did not test, and the branch's name.

## 10. Good first tasks

Don't start on these, somebody is at it already: taking Node out of the server, the desktop app in Rust,
encryption for every chat between two people, Siri on the watch.

| Size | Task | Done when |
|---|---|---|
| Small | **A bot in Python.** `docs/examples/bot.mjs` is one in Node. Python is what many beginners know: the same bot in `docs/examples/bot.py`, without packages, and shown in `docs/BOTS.md` behind the one in Node | The guide shows the file word for word, and a test starts it and talks to it, as `apps/web/test/botGuide.test.ts` does with the other one |
| Medium | **Android: the webhooks of a channel.** The website and the iPhone have a screen for them: list, make, copy the address, delete (`listChannelWebhooks` and the lines after it in `ios-native/Zekktris/APIClient.swift`, the screen in `MainView.swift`). Android has none. It belongs into the menu of a channel, `ChannelMenuSheet` in `ui/screens/GuildSheets.kt`, for whoever has the right "Manage Webhooks" | It does what the iPhone's does and looks like it. The address is a secret and stands in no log. It compiles, and you tried it in the emulator |
| Large | **Codes for signing up.** With `ALLOW_REGISTRATION=invite-only` somebody needs a code, and the only way to make one is a line of SQL (`docs/SELF-HOSTING.md`, table `signup_codes`). Admin > Users gets them: a list, a new one (how often it counts, until when), copy its link, take it back. New routes in both servers (section 5), only for admins, each with a line in the log of what the staff did | It works on the website with both servers, the stories of the comparison have it, and the guide names the button instead of the SQL |
