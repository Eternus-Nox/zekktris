# The desktop app in Rust

A window around the website of one Zekktris server. The system's own web view shows it: WebKit on the Mac, WebView2 on
Windows. It is going to take the place of the Electron app in `desktop`, and on Windows it is meant to be a replica of it:
whoever changes over should notice nothing but the speed. So far nobody has it.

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
| `src/bar.js` | On Windows: the bar at the top of the window, which the page draws for itself |
| `src/right_click.js` | On the Mac: the menu of the right mouse button is for text only |
| `src/server.rs`, `config.rs`, `downloads.rs`, `idle.rs`, `log.rs`, `menu.rs`, `notice.rs`, `once.rs`, `title.rs` | The rules for one thing each |
| `pages` | The app's own two pages: choosing a server, and no connection |
| `src/engine` | The web view, one file for each. Nobody outside this folder knows which one it is |
| `src/system` | What is asked of the system: questions, files, menus, the tray, notifications, whether somebody is there. One file for each system, and a folder beside it for its larger parts |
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

`cargo run -- --devtools` brings the developer tools of the web view: on the Mac a right click on a word offers them.

## Try it

```bash
cargo test                         # the rules
node --test tests/page.test.mjs    # the script in the page
bash tests/build.sh                # makes target/Test.app. On Windows: cargo build --features stand-in
node --test tests/window.mjs       # the real window, with a made-up server behind it
node --test tests/around.mjs       # menus, tray, icons, notifications, copying, the log
node --test tests/update.mjs       # Mac only: a whole update. One version fetches the next, and that one runs
```

The last three use the same app, so one after the other.

The tests drive the app through a door (`src/stand_in.rs`) that is in no other build. Microphone, camera and screen are
made up, and what it would open in the browser is only written down. On the Mac nobody notices it: its window is as small
as a stamp and nearly invisible, it makes no sound, it has a clipboard of its own, and it can't reach the keychain. On
Windows the window is real, and the tests move the mouse and press keys. They are meant for a computer that does nothing
else. `ZK_SEEN=/path/of/a/folder` in front keeps pictures of what was seen: look at them when you change how something looks.

`tests/windows.mjs` is for what only Windows has, `tests/bar.mjs` for the bar at the top of the window there.
`tests/built.mjs` tries the app as people get it. `tests/hand.ps1` finds things on the screen by their names and clicks on
them: the icon beside the clock, a real notification, the browser's list of what can be shared. It changes settings of
Windows and locks the computer in the end, so it is for GitHub's computers only.

`tests/call.mjs` is an encrypted call between the app and Chrome. It needs a Zekktris server with calls and two people on
it. Its first lines say what it wants to know. `tests/whole.mjs` sets up such a server for as long as the test runs.

`tests/installer.mjs` puts the app where people have the Electron app today, with a click on every button, and takes it off
again. `tests/update-windows.mjs` lets each of them bring its next version by itself: from the Electron app to this one, and
from this one to the next, also when something is wrong or comes in between. Both need the real installers, and a computer
that nobody uses afterwards.

On GitHub all of this runs on Windows after each push to `desktop-in-rust` (`.github/workflows/desktop-windows.yml`), the
installer after one to `desktop-in-rust-installer` (`desktop-windows-installer.yml`), and the updates after one to
`desktop-in-rust-updates` (`desktop-windows-updates.yml`). Pictures of the screen are kept with the run.

## Put it together

On the Mac:

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
bash pack/mac/pack.sh
```

This makes `target/mac/Zekktris-<version>.dmg` for people and a zip for updates, one app for both kinds of Mac. It is
for a try on the same Mac only: for anybody else it has to be signed with a "Developer ID" certificate and seen by
Apple. The script does both when it is told the names; its first lines say how. Never change the id
`com.zekktris.desktop` in `pack/mac/Info.plist`: everybody's sign-in is stored under it.

On Windows `cargo build --release` makes one exe that runs as it is: `build.rs` puts the icon, the name and the version into
it. Don't set `RUSTFLAGS` there. It would take the place of `.cargo/config.toml`, and then the exe asks for a part of Visual
Studio that many computers don't have. `pack/windows/pack.sh` makes the installer out of it, with the packer of the Electron
app, so that the one takes the other's place. Never change the id and the `guid` in `pack/windows/installer.yml`: a computer
would have two apps called Zekktris then. Nothing is signed, and Windows says so when somebody opens the installer.

## A newer version

The app finds newer versions of itself beside its download (`src/update`). It looks a few seconds after its start and then
every six hours, fetches what is new, and waits for a good moment: somebody agrees, the app has been out of use for an
hour, or it starts anew. How somebody hears of it is another thing on each system (`Manner` in `src/update/when.rs`): on the
Mac the menu says so, and elsewhere a question comes up, with the words of the Electron app that people had before. Where
the app is there for everybody on a Windows computer, an administrator has to allow it. Then it only happens after a yes.

It counts because it comes from the address in `Source::ours`, over https, as in the Electron app. The file that says so has
to lie there itself: when the server leads to another address, it doesn't count. **Whoever may write there can give everybody
another app**, so look after that folder. On the Mac a signed app also takes only one of the same maker, and starts it once
with `--works`, to see that it can run there, before it lets it take its place. On Windows the installer does the rest,
without a window.

Windows brings a newer web view by itself, but a program that runs keeps the one it has. So the app starts again for that
as well, after the same hour, and stays hidden.

`examples/feed.rs` writes the file that says so, `desktop.json`, and for Windows also `latest.yml`, by which the Electron app
learns of it. Both say for how many of a hundred computers a version is, so that a fault meets a few people first, and `0`
stops it for everybody. Put the programs up first, and these files last.

## Good to know

- **Nothing may wait** in an event or in an answer to the web view: the whole app would stand still. A question is a sheet
  or a dialog that answers later.
- **Hidden is not asleep.** A browser slows down a page that nobody sees, and then messages come late and calls break off.
  What keeps it going stands in `go_on_while_hidden` (`src/engine/webkit.rs`). Each line of it is needed, but without some
  of them it takes a minute until anything goes wrong.
- **A loudspeaker that is open keeps a Mac awake.** In WebKit an `AudioContext` holds it open for as long as it runs, also
  when nothing is to be heard. So the website lets its own one rest after every sound (`restLater` in
  `apps/web/src/lib/sounds.ts`). Whoever adds another one closes it, or does the same.
- **WebKit forgets what a website has stored** when nobody clicked in it on thirty days of use. Who only reads would be
  signed out. So the app says every hour that the website is in use (`still_used`).
- **Notifications and starting at login** on the Mac need the packed app, and macOS talks to the person about both. So no
  test goes that far: try them by hand when you change `src/system/mac/notes.rs` or `start_at_login` in
  `src/system/mac.rs`.
- **The bar on Windows is the one of the Electron app**, dot for dot (`desktop/src/preload.ts`), with the same class
  `zk-frame`, by which the website makes room for it. It is part of every page, also of the app's own ones. Windows still
  moves the window, lets it snap to the edges of the screen and opens its menu: the bar says `app-region: drag`. Only the
  upper edge lies under the page, so there the page asks the program to change the size. While a page hangs, its three
  buttons don't answer. The window can still be moved and closed with Alt+F4 then.
- **A file on Windows can stand still for ever.** When the lines of two files break at once, WebView2 sometimes forgets to
  say that one of them goes on. So a file that hasn't grown for a minute counts as broken off (`Patience` in
  `src/downloads.rs`).
- **While somebody chooses what to share on Windows**, our window has no title. WebView2 takes a picture of every window in
  its list again and again, and ours is only painted when WebView2 helps: both could wait for each other for ever. Windows
  without a title aren't in that list.
- **The log** (`log.txt` beside the settings, opened from the window for the server) says what the app did, and never an
  address, a name or a text. `src/log.rs` decides what stands in it.
- **The Mac's icons** are made from the website's with `bash pack/mac/icons.sh`, and the finished files are kept in git.
- **Both pages need the same switches on Windows** (`environment` in `src/engine/webview2.rs`). They share one browser, and
  a second one with others doesn't start.
- **The website must not store a `CryptoKey`** (IndexedDB can hold one). On the Mac WebKit wraps it with a key that is new at every
  start, so nobody could open it again. Without a key of ours WebKit would use the keychain, and macOS may then ask for a
  password in the middle of a call (`wraps_keys_with` in `src/engine/webkit.rs`).
- **The user agent** must hold `zekktris-desktop`, so the server knows the app, and never `Electron/`: the website would
  take it for the other one.
