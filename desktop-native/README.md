# The desktop app in Rust

A window around the website of one Zekktris server. The system's own web view shows it: WebKit on the Mac, WebView2 on
Windows. It is going to take the place of the Electron app in `desktop`. So far nobody has it, and Windows still lacks what
stands in `src/system/windows/later.rs`.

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
| `src/engine` | The web view, one file for each. Nobody outside this folder knows which one it is |
| `src/system` | What is asked of the system: questions, files, the browser. One file for each system |
| `pack` | What a finished app is put together from |

`unsafe` stands in `src/engine` and `src/system` only, each time with a sentence that says why it is right.

## Build and start it

You need Rust 1.92 or newer, and a Mac or Windows 10 or newer. Windows also needs the C++ tools of Visual Studio.

```bash
cargo run
```

It shows zekktris.com. Another server is chosen on the page for signing in. Started like this it keeps what it stores apart
from an installed Zekktris, and no `zekktris://` link leads to it. On the Mac it is a bare program, so the website finds no
microphone and no camera.

## Try it

```bash
cargo test                         # the rules
node --test tests/page.test.mjs    # the script in the page
bash tests/build.sh                # makes target/Test.app. On Windows: cargo build --features stand-in
node --test tests/window.mjs       # the real window, with a made-up server behind it
```

The tests drive the app through a door (`src/stand_in.rs`) that is in no other build. Microphone, camera and screen are
made up, and what it would open in the browser is only written down. On the Mac nobody notices it: its window is as small
as a stamp and nearly invisible, it makes no sound, and it can't reach the keychain. On Windows the window is real, and the
tests move the mouse and press keys. They are meant for a computer that does nothing else.

`tests/windows.mjs` is for what only Windows has, and `tests/built.mjs` tries the app there as people get it.

`tests/call.mjs` is an encrypted call between the app and Chrome. It needs a Zekktris server with calls and two people on
it. Its first lines say what it wants to know. `tests/whole.mjs` sets up such a server for as long as the test runs.

On GitHub all of this runs on Windows after each push to `desktop-in-rust` (`.github/workflows/desktop-windows.yml`).
Pictures of the screen are kept with the run.

## Put it together

On the Mac:

```bash
RUSTFLAGS="--remap-path-prefix=$HOME=home" cargo build --release
```

Without the first part the program would hold the name of your home folder. `pack/mac/Info.plist` belongs to the real app.
There is no script yet that makes an app for people of the two; `tests/build.sh` shows the steps. Never change the id
`com.zekktris.desktop`: everybody's sign-in is stored under it.

On Windows `cargo build --release` is enough: `build.rs` puts the icon, the name and the version into the exe. Don't set
`RUSTFLAGS` there. It would take the place of `.cargo/config.toml`, and then the exe asks for a part of Visual Studio that
many computers don't have.

## Good to know

- **Nothing may wait** in an event or in an answer to the web view: the whole app would stand still. A question is a sheet
  or a dialog that answers later.
- **Both pages need the same switches on Windows** (`environment` in `src/engine/webview2.rs`). They share one browser, and
  a second one with others doesn't start.
- **The website must not store a `CryptoKey`** (IndexedDB can hold one). On the Mac WebKit wraps it with a key that is new at every
  start, so nobody could open it again. Without a key of ours WebKit would use the keychain, and macOS may then ask for a
  password in the middle of a call (`wraps_keys_with` in `src/engine/webkit.rs`).
- **The user agent** must hold `zekktris-desktop`, so the server knows the app, and never `Electron/`: the website would
  take it for the other one.
