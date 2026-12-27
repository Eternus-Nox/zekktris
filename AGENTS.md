# Working on Zekktris: a guide for AI assistants

Read this before you change anything. The commands in sections 3 and 4 were tried in a fresh copy on
27 December 2026, except those for Rust and the phone apps: they are the ones in daily use. If this
file and the code disagree, the code is right: say so.

Zekktris is a chat app for communities: servers with channels, direct chats, voice and video,
family accounts, bots. There is a website, an iPhone and watch app, an Android app and a desktop
app. People use it every day at zekktris.com, and anybody can run their own.

## 1. Rules that come first

1. **Work in your own copy, on your own branch.** Run `git remote -v`. If a remote is a folder on a
   network drive, you are in the owner's own folder, and pushing there changes the live server. Stop
   and make a copy: `git clone <that folder> <another folder>`.
2. **Never push, merge, release or deploy.** Commit on your branch and tell the owner its name. The
   owner decides.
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
| `rust` | The server in Rust. It answers most requests in production, see section 5 |
| `apps/web` | The website: React, Vite, Tailwind. Screens in `src/app`, logic without a screen in `src/lib`, the state in `src/state/AppState.tsx` |
| `packages/client` | What the website uses to talk to the server: `rest.ts`, `gateway.ts`, `types.ts` |
| `packages/shared` | Rights, events, limits, ids. For the server and the website |
| `packages/db` | Tables (`src/schema`) and migrations (`migrations`) |
| `ios-native` | iPhone, iPad and watch: SwiftUI. **The model for how things look**; the website follows it |
| `android-native` | Android: Kotlin and Compose |
| `desktop` | Electron, a window around the website |
| `ops`, `scripts`, `docker-compose.yml` | Images and the operator's commands. Leave them alone unless the task is about them |

`ARCHITECTURE.md`, `docs/FINDINGS.md` and `AUDIT_NOTES.md` are partly older than the code. Right and
useful: `docs/RUST.md`, `docs/GATEWAY.md`, `rust/docs/server.md`, `apps/api/twin/README.md`.

## 3. Set up and start

You need Node 26, Docker, and Rust (stable, 1.88 or newer) if you touch `rust/`.

```bash
npm install -g pnpm@12.30.1        # or put "npx --yes pnpm@12.30.1" where this guide says "pnpm"
pnpm install --frozen-lockfile

docker run -d --name zekktris-test-db -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=zekktris_test postgres:16-alpine
export DATABASE_URL=postgres://test:test@127.0.0.1:5432/zekktris_test
pnpm db:migrate
```

Is there a container `zekktris-test-db` already? Then somebody else uses it. Leave its databases
alone and make your own: `docker exec zekktris-test-db createdb -U test my_test`, and use that name
in `DATABASE_URL`.

**To see it running**, in two terminals:

```bash
cd apps/api
docker exec zekktris-test-db createdb -U test my_dev
export NODE_ENV=development DATABASE_URL=postgres://test:test@127.0.0.1:5432/my_dev
export JWT_SECRET=$(openssl rand -hex 32) JWT_REFRESH_SECRET=$(openssl rand -hex 32)
export UPLOAD_DIR=$PWD/.dev/uploads BACKUP_DIR=$PWD/.dev/backups CONTROL_DIR=$PWD/.dev/control
mkdir -p "$UPLOAD_DIR" "$BACKUP_DIR" "$CONTROL_DIR"
pnpm dev                           # http://localhost:3000, creates the tables by itself
```

```bash
pnpm --filter @zekktris/web dev    # http://localhost:5173
```

Make an account on the page. For an admin, with the same variables set, in `apps/api`:
`printf '%s\n' 'a-long-made-up-password' | pnpm create-admin --email admin@example.com`.
Don't commit `apps/api/.dev`.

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
  how many were skipped: more than a handful means `DATABASE_URL` is wrong.
- A few picture tests are skipped until you have run `cd rust && cargo build --release -p zk-media`.
- `pnpm lint` does nothing. **Never run `pnpm format`**: it would rewrite hundreds of files you didn't
  touch.
- Website tests run without a browser. So put logic into `apps/web/src/lib` as plain functions and test
  those; then look at the screen yourself, also at 375 pixels width.
- A test is only worth something if it fails without your change. Take the change out once and look.

## 5. The biggest trap: two servers

In production the Rust server stands in front and answers about four fifths of all kinds of requests
(265 routes). Node only gets the rest. So **a change in `apps/api` alone often has no effect for real people**, although all
Node tests pass and it works in the local start from section 3, which runs Node only.

Before you change what a request does, look whether Rust answers it:

```bash
grep -rnE '(GET|POST|PATCH|PUT|DELETE) "/api/v1' rust/crates/*/src/areas | grep 'guilds/:guildId/roles'
```

- **Found:** change both, the route in `apps/api/src/routes` and the one in `rust/crates`, so that
  both give exactly the same answer, events and rows. The comparison in `apps/api/twin` plays the
  same story to both and shows every difference; its README says how. Add your case to a story.
- **Not found:** Node alone is enough (admin pages, passkeys, health).
- A new route goes into Node first.

While people use it, Rust's answers are compared with Node's as well. If only one side was changed,
people get Node's answer sometimes and Rust's at other times.

## 6. How things are done here

- **Ids** are 64-bit numbers. In JSON they are strings, in the server's code `bigint`. Never
  `Number(id)`: it loses digits. `apps/api/src/snowflake.ts` makes them, and an id also tells the time.
- **Input** is checked with `validate('json' | 'query', schema)` from `src/lib/validate.ts`.
- **Refusals** are `throw errors.notFound(…)` and the like from `src/errors.ts`. People get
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
  change an old one. **Ask before you add one:** another one waits in work that isn't released yet, and
  one that comes in the wrong order is left out without a word.
- **Stored files:** whatever writes or deletes one calls `storedFileChanged` in
  `services/storageWeights.ts`, or Admin > Storage shows wrong numbers.
- **React:** no hook after an early return. That has crashed the website before.
- **iPhone:** a new Swift file needs `xcodegen generate` in `ios-native` (`project.yml` is the source,
  the Xcode project is made from it).
- **Logs** never hold names, addresses or what somebody wrote.

## 7. Decisions that stay

These look like mistakes to some. They are the owner's wishes. Don't "fix" them; ask.

- The website looks and behaves like the iPhone app, not the other way round.
- Nicknames exist in direct chats only. There are none in servers.
- The chat never moves by itself while somebody reads older messages. One's own message always goes to
  the end. The down arrow stays at its place, and it isn't shown at the end of the chat.
- Options to edit a channel: only for people who have the right, on a computer when the mouse is over
  it, on a touch screen by holding. Dragging stays dragging.
- A pet has the colours of whoever looks at it.
- Everything is free. The payment code that is left only ends old subscriptions.
- End-to-end encryption is for chats between two people, never for an account with a guardian. In an
  encrypted chat the server refuses readable text.
- On the watch, `ZekktrisWatchIntents` and its vocabulary stay. Siri needs them.
- Back and close arrows look the same everywhere.

## 8. Style

- Write like the code around it. Small functions, few layers, no clever tricks. A comment says **why**,
  in plain English.
- What people read is short and simple. Somebody whose pronouns you don't know is "they".
- One commit for one thing: `fix(web): the list keeps its order when somebody joins`. Kinds: `feat`,
  `fix`, `test`, `docs`, `perf`. Say what changes for people, not which lines.
- Change what the task needs and nothing else. If you see something else that is wrong, write it down
  for the owner.

## 9. Before you say "done"

- [ ] I looked whether Rust answers this request too (section 5).
- [ ] There is a test, and it fails without my change.
- [ ] Types are clean, and all tests of the parts I touched pass. I looked at the number of skipped ones.
- [ ] A changed screen: I looked at it on a computer and at phone width.
- [ ] `git diff --stat` shows only files that belong to the task.
- [ ] No secrets, no private data, no new package.
- [ ] My report says what changed, how I tested it, what I did not test, and the branch's name.

## 10. Good first tasks

| Size | Task | Done when |
|---|---|---|
| Tiny | **iPhone: the form for a new bot suggests a name the server refuses.** `ios-native/Zekktris/BotViews.swift` shows `my-cool-bot`; hyphens aren't allowed (`USERNAME_REGEX` in `packages/shared/src/constants.ts`). The website was corrected already | It suggests an allowed name, the same as the website |
| Small | **Admin > Storage: the numbers on the buttons All, Attachments, Avatars … ignore the filter.** With one server or person chosen they still count every file. `listStorageItems` in `apps/api/src/services/storageWeights.ts`, `apps/web/src/app/AdminStorageTab.tsx` | With `guildId` or `userId`, `categoryCounts` counts only those files, and "All" fits to it. `totalCount`, `totalBytes`, `unusedCount` and `unusedBytes` stay those of the whole instance, because the phone apps show them. Without a filter nothing changes. A test proves it |
| Medium | **Android: "Copy Channel ID" and "Copy Server ID"**, as on the website: for the server's owner, its administrators and admins of the instance (`mayCopyIds` in `apps/web/src/lib/channelRights.ts`). The channel's menu is in `ui/screens/GuildSheets.kt` | Those people have both entries, others don't, the right number is copied, and it compiles |
| Large | **Android or iPhone: typing "/" shows the commands of a server's bots**, as on the website (`apps/web/src/lib/botCommands.ts` and `useBotCommands.tsx`) | A command goes to the bot and not into the channel; a text that is no command is sent as before |

## 11. Being worked on already

Don't start on these; you would do the work twice: the rest of the server in Rust (admin pages,
passkeys, background jobs), rules for guardians in family accounts, encryption for every chat between
two people, Siri on the watch.
