//! Linux. Everything here belongs to the main thread, except `get`, `fetch` and `Door`. What fills a file of its own lies in
//! the folder with the same name.
//!
//! There are two ways to the screen, the old X11 and Wayland. With Wayland a program doesn't know where its windows are,
//! can't put them anywhere, and sees nothing of the others. What it can't do there, no program can.

mod bus;
mod computer;
mod desktop;
mod files;
mod gtk;
mod launcher;
mod notes;
mod pictures;
mod question;
mod sandbox;
mod sources;
mod tray;
mod update;
mod word;
mod x11;

use crate::engine;
use crate::frame::event_loop::EventLoop;
use crate::frame::window::{Handle, MonitorHandle, Window, WindowBuilder};
use cef::{ImplDisplay, ImplView, ImplWindow};
use std::cell::Cell;
use std::ffi::c_int;
use std::fmt::Display;
use std::io::{self, Read};
use std::os::fd::IntoRawFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};
use std::{env, fs, mem, ptr, thread};
use zekktris_desktop::app::Start;
use zekktris_desktop::bridge::Edge;
use zekktris_desktop::config::{Point, Screen, Size, Theme};
use zekktris_desktop::menu::Choice;
use zekktris_desktop::once::{self, Socket};
use zekktris_desktop::server::{LONGEST_REPLY, NoReply, Reply};

pub use computer::{read_computer, stay_awake, watch_computer};
pub use desktop::{start_at_login, started_at_login, starts_at_login};
pub use files::{CHOOSE, Kind as FileKind, Wish as FileWish, choose_files, desktop_has_a_dialog, show_the_dialog};
pub use launcher::{ask_for_a_look, show_icons, show_progress, show_unread};
pub use notes::Notes;
pub use question::{ask, choose_what_to_share, closes_its_question, end_question, page_asks, page_says, say};
pub use sandbox::{SET_UP, ensure as ensure_the_sandbox, set_up as set_up_the_sandbox};
pub use tray::Tray;
pub use update::{fetch, take, tidy};

/// The id this desktop knows the program by. Everything that is stored lies under it. Only a finished build has the real
/// one: nobody's real settings are touched by accident.
pub fn id() -> String {
    let for_tests = cfg!(any(feature = "stand-in", debug_assertions));
    if for_tests { "test.zekktris.desktop" } else { "com.zekktris.desktop" }.to_owned()
}

/// Where the program keeps its own files, and Chromium what the website stores.
pub fn data_folder() -> PathBuf {
    let folder = desktop::folder("XDG_DATA_HOME", ".local/share").join(id());
    // Where this isn't allowed the program forgets its settings, but it runs.
    let _ = fs::create_dir_all(&folder);
    folder
}

/// The folder of the app that people had before this one. Tests have nothing to do with it.
pub fn before_this_one() -> Option<PathBuf> {
    let folder = (id() == "com.zekktris.desktop").then(|| desktop::folder("XDG_CONFIG_HOME", ".config").join("zekktris-desktop"))?;
    // As an update it starts this one first, and only then puts away what the website has stored, and ends.
    let end = Instant::now() + Duration::from_secs(20);
    while still_runs(&folder) && Instant::now() < end {
        thread::sleep(Duration::from_millis(100));
    }
    Some(folder)
}

/// Its browser notes here which process has the folder: "<name of the computer>-<number>".
fn still_runs(folder: &Path) -> bool {
    let note = fs::read_link(folder.join("SingletonLock")).unwrap_or_default();
    let number = note.to_string_lossy().rsplit('-').next().and_then(|number| number.parse::<u32>().ok());
    // After a crash the note stays, and somebody else may have got the number. The system cuts names after 15 letters.
    let name = number.map(|number| fs::read_to_string(format!("/proc/{number}/comm")).unwrap_or_default());
    name.is_some_and(|name| name.trim_end() == "zekktris-deskto")
}

/// Wayland, if this desktop has it. Chromium is told the same (engine/cef/start.rs).
pub fn is_wayland() -> bool {
    static IS: LazyLock<bool> = LazyLock::new(|| {
        let named = env::var_os("WAYLAND_DISPLAY").filter(|name| !name.is_empty());
        let door = named.map(|name| PathBuf::from(env::var_os("XDG_RUNTIME_DIR").unwrap_or_default()).join(name));
        door.is_some_and(|door| door.exists())
    });
    *IS
}

/// The file that somebody starts: all of the program is packed into one. A program that only was built here is its own.
fn program() -> PathBuf {
    let packed = env::var_os("APPIMAGE").map(PathBuf::from).filter(|file| file.is_file());
    packed.or_else(|| env::current_exe().ok()).unwrap_or_default()
}

/// The system and the engine, for the log.
pub fn about() -> String {
    let release = fs::read_to_string("/etc/os-release").unwrap_or_default();
    let name = release.lines().find_map(|line| line.strip_prefix("PRETTY_NAME=")).unwrap_or("Linux").trim_matches('"').to_owned();
    let desktop = env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
    let screen = if is_wayland() { "Wayland" } else { "X11" };
    format!("{name}, {desktop} with {screen}, Chromium {}", engine::version())
}

/// The door of once.rs. A visitor says the desktop's word first (word.rs), and then the link.
pub struct Door(Socket);

impl once::Door for Door {
    fn open(folder: &Path) -> io::Result<Door> {
        Socket::open(folder).map(Door)
    }

    fn hear(&self) -> io::Result<Option<String>> {
        let said = self.0.hear()?.unwrap_or_default();
        let (word, link) = said.split_once('\n').unwrap_or_default();
        word::given(word);
        Ok((!link.is_empty()).then(|| link.to_owned()))
    }

    fn say(folder: &Path, link: &str) -> io::Result<()> {
        Socket::say(folder, &format!("{}\n{link}", word::of_this_start()))
    }
}

/// Starts the program once more. The new one waits until this one is gone (`once.rs`).
pub fn start_again(given: &[&str]) -> io::Result<()> {
    if cfg!(feature = "stand-in") { Ok(()) } else { start(&program(), given) }
}

fn start(program: &Path, given: &[&str]) -> io::Result<()> {
    Command::new(program).args(given).stdin(Stdio::null()).spawn().map(drop)
}

/// Without one there is no way to show anything in the window either.
pub fn no_web_view<T>(error: impl Display) -> T {
    struct Nothing;
    impl gtk::Asks for Nothing {
        fn pressed(&mut self) -> gtk::Says {
            unreachable!("there is no such button")
        }
        fn look(&mut self) -> Option<gtk::Says> {
            None
        }
    }
    let text = format!("The part of it that shows web pages doesn't run on this computer. {error}");
    eprintln!("Zekktris can't start. {text}");
    let says = gtk::Says { heading: "Zekktris can't start".into(), text, line: None, button: None };
    gtk::show(&colours(), &says, Box::new(Nothing));
    process::exit(1);
}

/// Hands an address to the browser or the mail program. `trust::outside` has looked at it.
pub fn open_outside(address: &str) {
    open(address);
}

/// In the program for files of this kind.
pub fn open_file(file: &Path) {
    open(&file.to_string_lossy());
}

fn open(what: &str) {
    if cfg!(feature = "stand-in") {
        return;
    }
    let mut open = Command::new("xdg-open");
    open.arg(what).stdin(Stdio::null());
    // It ends when the other program has heard of it, and somebody has to take note of that.
    thread::spawn(move || open.status());
}

/// Where this person keeps what they have loaded, as the desktop says.
pub fn folder_for_files() -> PathBuf {
    let home = env::home_dir().unwrap_or_default();
    let said = fs::read_to_string(desktop::folder("XDG_CONFIG_HOME", ".config").join("user-dirs.dirs")).unwrap_or_default();
    let named = said.lines().find_map(|line| line.strip_prefix("XDG_DOWNLOAD_DIR=\"")?.strip_suffix('"').map(str::to_owned));
    let named = named.map(|name| name.strip_prefix("$HOME/").map_or(PathBuf::from(&name), |rest| home.join(rest)));
    [named, Some(home.join("Downloads"))].into_iter().flatten().find(|folder| folder.is_dir()).unwrap_or(home)
}

// ── The window ──

/// Before the event loop runs.
pub fn prepare<T>(_: &mut EventLoop<T>, _: &Start) {
    files::look_for_the_dialog();
    desktop::introduce();
}

pub fn handle(window: &Window) -> Handle {
    window.handle()
}

/// The desktop has no menu bar for all programs. But when somebody signs out or shuts the computer down, the system asks
/// every program to end, and that is the same as if they had chosen "Quit".
pub fn menu_bar(tell: impl Fn(Choice) + Send + 'static) {
    let Ok((mut heard, says)) = UnixStream::pair() else { return };
    ENDS.store(says.into_raw_fd(), Ordering::SeqCst);
    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        // SAFETY: `ends` does nothing but what is allowed in the middle of anything else. The value is filled in whole, and
        // who runs without a terminal on purpose goes on without it.
        unsafe {
            let mut before: libc::sigaction = mem::zeroed();
            libc::sigaction(signal, ptr::null(), &mut before);
            if before.sa_sigaction != libc::SIG_IGN {
                let mut now: libc::sigaction = mem::zeroed();
                now.sa_sigaction = ends as *const () as usize;
                now.sa_flags = libc::SA_RESTART;
                libc::sigaction(signal, &now, ptr::null_mut());
            }
        }
    }
    thread::spawn(move || {
        while heard.read_exact(&mut [0]).is_ok() {
            tell(Choice::Quit);
        }
    });
}

/// Where `ends` says so.
static ENDS: AtomicI32 = AtomicI32::new(-1);

extern "C" fn ends(_: c_int) {
    // SAFETY: writes one byte into a line that stays open as long as the program.
    unsafe { libc::write(ENDS.load(Ordering::SeqCst), [0_u8].as_ptr().cast(), 1) };
}

/// All windows here come without a frame of the desktop's (frame/chromium.rs): the page draws the bar (bar.js).
pub fn framed(window: WindowBuilder) -> WindowBuilder {
    window
}

/// A part of the big window, in front of everything else in it.
pub fn dialog_of(big: Option<&Window>, dialog: WindowBuilder) -> WindowBuilder {
    match big {
        Some(big) => dialog.with_owner(&big.handle()),
        None => dialog,
    }
}

/// The big window takes neither clicks nor keys as long as a small one lies in it. Nobody has to tell it.
pub fn waits(_: &Window, _: bool) {}

/// Whether the keyboard may go to the page of this window. Otherwise it belongs to the small one that lies in it.
pub fn is_free(window: &Handle) -> bool {
    !window.is_covered()
}

thread_local! {
    /// The questions have them as well.
    static THEME: Cell<Theme> = const { Cell::new(Theme::BUILT_IN) };
}

pub fn colours() -> Theme {
    THEME.get()
}

/// The icon, for as long as the website hasn't brought its own, and the colours.
pub fn dress(window: &Window, theme: &Theme) {
    launcher::wear(window, pictures::BUILT_IN);
    colour(window, theme);
}

/// The bar is the page's. Here they are only kept for the questions.
pub fn colour(_: &Window, theme: &Theme) {
    THEME.set(*theme);
}

/// Chromium takes a window by all its edges itself.
pub fn pull(_: &Window, _: Edge) {}

pub fn show_title(window: &Window, title: &str) {
    window.set_title(title);
}

/// The list of what can be shared is our own here, and its pictures are made before it is shown.
pub fn leave_out(_: &Window, _: bool) {}

/// Brings a window that is shown to the front, and with it whatever lies in it.
pub fn come_forward(window: &Window) {
    let window = window.handle().outer();
    let word = word::take().filter(|_| is_wayland());
    let is_away = is_wayland() && window.on(ImplWindow::is_minimized).is_some_and(|is| is != 0);
    if is_away && word.is_none() {
        // Without the desktop's word it stays away. But a window that is opened anew is seen.
        window.on(ImplWindow::hide);
        window.on(ImplWindow::show);
    }
    let comes = move || {
        window.on(|view| {
            view.bring_to_top();
            view.activate();
        });
        // If it was in front already, Chromium has taken the keyboard away from a small one in it.
        window.give_the_keyboard();
    };
    match word {
        Some(word) => engine::hear_the_word(&word, comes),
        None => comes(),
    }
}

/// A hidden window may go on filling the screen: nothing of it stays behind.
pub fn leaves_the_full_screen_first(_: &Window) -> bool {
    false
}

/// Chromium counts places and sizes in the same units, whatever the scale of a screen is.
pub fn screen(of: MonitorHandle) -> Screen {
    let room = of.work_area();
    Screen {
        at: Point { x: room.x.into(), y: room.y.into() },
        size: Size { width: room.width.into(), height: room.height.into() },
        scale: 1.0,
    }
}

/// With Wayland nobody tells a program where its window is.
pub fn place_of(window: &Window) -> Option<Point> {
    let at = window.handle().on(ImplView::bounds_in_screen).filter(|_| !is_wayland())?;
    Some(Point { x: at.x.into(), y: at.y.into() })
}

pub fn put_at(window: &Window, at: Point) {
    window.handle().on(|view| view.set_position(Some(&cef::Point { x: at.x as i32, y: at.y as i32 })));
}

/// Where a window goes that has no place of its own. A small one lies in the middle of the big one by itself, and with
/// Wayland the desktop finds a place for every window.
pub fn put_in_the_middle(window: &Window, big: Option<&Window>) {
    let screen = window.handle().on(ImplWindow::display).flatten().filter(|_| big.is_none());
    if let Some(Screen { at, size: room, .. }) = screen.map(self::screen) {
        let size = inner_size(window);
        put_at(window, Point { x: at.x + (room.width - size.width) / 2.0, y: at.y + (room.height - size.height) / 2.0 });
    }
}

/// The size of what is inside. There is nothing around it.
pub fn inner_size(window: &Window) -> Size {
    let size = window.handle().on(ImplView::size).unwrap_or_default();
    Size { width: size.width.into(), height: size.height.into() }
}

// ── Web requests ──

/// Asks an address once and waits for the answer, for ten seconds at most. Not on the main thread.
pub fn get(address: &str) -> Result<Reply, NoReply> {
    const PATIENCE: Duration = Duration::from_secs(10);
    let (mut body, end) = (vec![], Instant::now() + PATIENCE);
    let (address, status) = engine::ask_for(address, PATIENCE, |part| {
        body.extend(part);
        body.len() <= LONGEST_REPLY && Instant::now() < end
    })?;
    Ok(Reply { address, status, body: String::from_utf8_lossy(&body).into_owned() })
}

// ── For tests only ──

/// Somebody at this computer. Tests on Linux run on one that nobody uses. What comes from here goes into the page as
/// Chromium takes it from the desktop; that real hands do the same, other tests try (tests/hands.mjs).
#[cfg(feature = "stand-in")]
pub mod stand_in {
    pub use super::question::stand_in::{press, question};
    use super::*;

    pub fn believe_in_front(_: &Window) {}

    pub fn say_in_front(window: &Window) {
        let window_of_the_desktop = window.handle().outer();
        if window.is_visible() && !window_of_the_desktop.is_focused() && is_free(&window_of_the_desktop) {
            come_forward(window);
        }
    }

    /// A link, the way the desktop hands it over: it starts the program with it.
    pub fn link(link: &str) {
        let program = env::current_exe().expect("this program has a file");
        let silent = || Stdio::null();
        Command::new(program).arg(link).stdin(silent()).stdout(silent()).stderr(silent()).spawn().expect("a second start");
    }

    /// A script moves the computer's own mouse and presses its own keys (tests/hands.mjs).
    pub fn click(_: &Window, _: f64, _: f64, _: bool) {}
    pub fn key(_: &Window, _: &str) {}

    /// No question here has a field to write into.
    pub fn write(_: &Window, _: &str) -> bool {
        false
    }

    /// Where the small window lies in this one, and how large it is.
    pub fn small(window: &Window) -> Option<[i32; 4]> {
        window.handle().place_of_the_front().map(|at| [at.x, at.y, at.width, at.height])
    }

    /// Takes back the question that is open.
    pub fn cancel_panel(window: &Window) -> bool {
        let is_open = question::is_open(&window.handle());
        end_question(&window.handle());
        is_open
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use once::Door as _;

    #[test]
    fn a_visitor_says_the_desktops_word_and_then_the_link() {
        // Short, because the path of a socket has a limit.
        let folder = PathBuf::from(format!("/tmp/zk-{}-word", process::id()));
        fs::create_dir_all(&folder).unwrap();
        let door = Door::open(&folder).unwrap();
        let hears = |said: &str| {
            Socket::say(&folder, said).unwrap();
            (door.hear().unwrap(), word::take())
        };
        let (link, word) = ("zekktris://channel/1".to_owned(), "gnome-shell/Zekktris/2345-1-computer_TIME67".to_owned());
        assert_eq!(hears(&format!("{word}\n{link}")), (Some(link.clone()), Some(word.clone())));
        assert_eq!(hears(&format!("\n{link}")), (Some(link), None));
        assert_eq!(hears(&format!("{word}\n")), (None, Some(word)));
        // It counts once.
        assert_eq!(word::take(), None);
        // Nothing in it may look like more than one word to whoever gets it next.
        for strange in ["a\0--b", "a\tb", &"a".repeat(500)] {
            assert_eq!(hears(&format!("{strange}\n")), (None, None), "{strange:?}");
        }
        Door::say(&folder, "zekktris://channel/2").unwrap();
        assert_eq!(door.hear().unwrap().as_deref(), Some("zekktris://channel/2"));
        fs::remove_dir_all(&folder).unwrap();
    }
}
