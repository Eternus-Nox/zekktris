# The desktop app in Rust

A window around the website of one Zekktris server. The system's own web view shows it: WebKit on the Mac. It is going to
take the place of the Electron app in `desktop`. So far it runs on the Mac only, and nobody has it yet.

## How it works

Whatever happens is an `Event`: somebody closes the window, a link comes in, a page can't be reached, a minute is over.
`State::step` in `src/app.rs` answers each one with a list of orders (`Do`), and `src/program.rs` carries them out.
`app.rs` knows no window, no web page and no clock, so every rule has a quick test, and there is one place to look when
the app does something odd.

| Where | What it is |
|---|---|
| `src/app.rs` | What the app does, and when |
| `src/trust.rs` | Which address may be in the window, what goes to the browser, who may use the microphone |
| `src/bridge.rs`, `src/page.js` | `window.zekktris`: what the website can ask of the app, and what it is told |
| `src/server.rs`, `config.rs`, `downloads.rs`, `idle.rs`, `notice.rs`, `once.rs`, `title.rs` | The rules for one thing each |
| `pages` | The app's own two pages: choosing a server, and no connection |
| `src/engine` | The web view. Nobody outside this folder knows that it is WebKit |
| `src/system` | What is asked of the system: questions, files, the browser. One file for each system |
| `pack` | What a finished app is put together from |

`unsafe` stands in `src/engine/webkit.rs` and `src/system/mac.rs` only, each time with a sentence that says why it is right.

## Build and start it

You need a Mac and Rust 1.92 or newer.

```bash
cargo run
```

It shows zekktris.com. Another server is chosen on the page for signing in. Started like this the app is a bare program:
it keeps what it stores apart from an installed Zekktris, the website finds no microphone and no camera, and macOS doesn't
send it `zekktris://` links.

## Try it

```bash
cargo test                         # the rules
node --test tests/page.test.mjs    # the script in the page
bash tests/build.sh                # makes target/Test.app
node --test tests/window.mjs       # the real window, with a made-up server behind it
```

Nobody notices the test app. Its window is as small as a stamp and nearly invisible, it makes no sound, its microphone,
camera and screen are made up, and it can't reach the keychain. What it would open in the browser is only written down.
The tests drive it through a door (`src/stand_in.rs`) that is in no other build.

`tests/call.mjs` is an encrypted call between the app and Chrome. It needs a Zekktris server with calls and two people on
it. Its first lines say what it wants to know.

## Put it together

```bash
RUSTFLAGS="--remap-path-prefix=$HOME=home" cargo build --release
```

Without the first part the program would hold the name of your home folder. `pack/Info.plist` belongs to the real app.
There is no script yet that makes an app for people of the two; `tests/build.sh` shows the steps. Never change the id
`com.zekktris.desktop`: everybody's sign-in is stored under it.

## Good to know

- **Nothing may wait** in an event or in an answer to WebKit: the whole app would stand still. A question is a sheet that
  answers later.
- **The website must not store a `CryptoKey`** (IndexedDB can hold one). WebKit wraps it with a key that is new at every
  start, so nobody could open it again. Without a key of ours WebKit would use the keychain, and macOS may then ask for a
  password in the middle of a call (`wraps_keys_with` in `src/engine/webkit.rs`).
- **The user agent** must hold `zekktris-desktop`, so the server knows the app, and never `Electron/`: the website would
  take it for the other one.
