//! What the program does, without a window. The window, the page and the system say what happened, as an `Event`.
//! `State::step` says what to do, as a list of `Do`, and they carry it out. Nobody else decides, so every rule can be
//! tested here.
//!
//! There are no timers to stop again: `wake_at` says when `Event::Time` is due, by what the state is at that moment.

use crate::bridge::{Ask, Icons, Moved, Note, ServerAsk, Word};
use crate::config::{self, Bounds, Colour, Screen, Settings, ZOOM};
use crate::downloads::{self, Bar, File, TELL_EVERY};
use crate::idle::{Idle, Sample};
use crate::menu::{self, Choice, Entry};
use crate::notice::{self, Why};
use crate::{Ms, server, title, trust};
use std::{collections::BTreeMap, mem};

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The program runs, with these screens: time for the window.
    Ready(Vec<Screen>),
    /// Somebody opened Zekktris again, or a `zekktris://` link.
    Called(Option<String>),
    Window(Window),
    Page(FromPage),
    /// From the small window in which somebody chooses a server.
    ServerWindow(ServerAsk),
    /// In the tray's menu, or in the menu bar.
    Chosen(Choice),
    /// The notification with this key.
    Clicked(String),
    /// Whether Zekktris starts with the computer, by the system's own word. It can be switched off there too.
    StartsAtLogin(bool),
    /// It did, just now. Only where the system doesn't say so with `Start::hidden`.
    StartedAtLogin,
    /// The answer to `Do::Find`: a server's origin, or what to tell the person.
    Found(Result<String, String>),
    /// The answer to `Do::Check`.
    Checked(bool),
    Computer(Computer),
    /// The moment `wake_at` named has come.
    Time,
    Quit,
}

/// What the main window says.
#[derive(Debug, Clone, PartialEq)]
pub enum Window {
    /// It was moved or has another size. Not while it is minimized or fills the screen.
    Placed { bounds: Bounds, maximized: bool },
    CloseAsked,
    /// Shown and not minimized. Other windows may lie over it.
    Shown(bool),
    /// Whether somebody uses it right now, and no other program.
    InFront(bool),
}

/// What happens to the computer. `None`: it couldn't be read.
#[derive(Debug, Clone, PartialEq)]
pub enum Computer {
    /// The answer to `Do::ReadComputer`.
    Is(Option<Sample>),
    Locked,
    Unlocked(Option<Sample>),
    /// Or only its screens are dark.
    Asleep,
    Awake(Option<Sample>),
}

/// What the engine says about the main window's page.
#[derive(Debug, Clone, PartialEq)]
pub enum FromPage {
    /// Checked by `bridge::asked`.
    Asks(Ask),
    Title(String),
    /// A page of the server is there.
    Opened,
    /// There is no page. `address` is the one that failed.
    Failed { why: Why, address: String },
    /// An address that belongs in the browser.
    Leaves(String),
    /// The server itself sends the app to this address.
    Moved(String),
    Download { id: u64, step: Step },
    /// Somebody has to answer a question or choose a file before it goes on. One `false` for every `true`.
    Waits(bool),
    /// It doesn't answer any more, or does again.
    Silent(bool),
    /// Its process is gone.
    Ended,
    Pressed(Key),
    /// Something in the page, like a video, wants the whole screen, or no more.
    FullScreen(bool),
}

/// What somebody does with a key, whichever page is there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    Reload,
    /// The window fills the screen, or no more.
    FullScreen,
    Close,
    Minimize,
    Larger,
    Smaller,
    /// The normal size again.
    Normal,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Begins(File),
    Grew { received: u64, total: u64 },
    Ends(downloads::State),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Do {
    /// Makes the main window, hidden, with the engine in it.
    MakeWindow { bounds: Bounds, maximized: bool, zoom: f64 },
    /// Opens an address of the server in it.
    Open(String),
    /// Shows a page of the app's own in it: this HTML.
    Notice(String),
    Tell(Word),
    Reload,
    /// Ends the page's process, which hangs. `FromPage::Ended` follows.
    EndPage,
    Show,
    Hide,
    Minimize,
    /// The window fills the screen, without a frame, or is as before.
    FullScreen(bool),
    /// How much larger than normal the page is.
    Zoom(f64),
    /// Hands an address to the browser or the mail program.
    Outside(String),
    /// Opens the window in which somebody chooses a server, or brings it to the front.
    ServerWindow(Option<Moved>),
    CloseServerWindow,
    /// Tells that window why it can't connect.
    ServerFailed(String),
    OpenLog,
    /// Looks for the server somebody means by this. `Event::Found` follows.
    Find(String),
    /// Asks whether exactly this origin is a Zekktris server. `Event::Checked` follows.
    Check(String),
    /// `Step::Grew` follows for every download.
    LookAtDownloads,
    /// Tells the engine that what the website stored is still needed.
    StillUsed,
    Bar(Bar),
    /// What the tray's menu holds from now on.
    Tray(Vec<Entry>),
    /// Has the system start Zekktris at login, or no more. `Event::StartsAtLogin` follows.
    StartAtLogin(bool),
    /// The window's title.
    Title(String),
    Unread(u32),
    /// The icon asks for somebody, or no more.
    AskForALook(bool),
    Notify(Note),
    TakeBack(String),
    /// The app's icon, in the colours of the theme.
    Icons(Icons),
    /// The bar at the top of the window has this one.
    Colour(Colour),
    /// `Computer::Is` follows.
    ReadComputer,
    /// The computer doesn't fall asleep by itself: somebody is in a call.
    StayAwake(bool),
    /// Writes `State::settings` down.
    Save,
    StartAgain,
    Quit,
}

/// How long the program waits before it tries again by itself: the first time, the second time and so on.
const AGAIN: [Ms; 5] = [5_000, 10_000, 20_000, 40_000, 60_000];
/// A page whose process ends twice within this time isn't simply loaded once more.
const TWICE: Ms = 30_000;
/// A page that doesn't answer for this long is loaded again. Sharing a large screen can stop it for some seconds.
const HANGS: Ms = 45_000;
/// The window's place is written down once it has stood still for this long.
const SETTLED: Ms = 1_000;
/// Seconds without a touch until the computer counts as left alone.
const LEFT_ALONE: u64 = 600;
/// How often the program looks at the computer.
const READ_EVERY: Ms = 30_000;
const DAY: Ms = 24 * 60 * 60 * 1_000;
/// What one press of a key adds to `Settings::zoom`.
const LARGER: f64 = 0.5;

#[derive(Debug, PartialEq)]
enum Shows {
    Nothing,
    Website,
    /// The app's own page. `again_at` is empty while it tries.
    Notice { why: Why, tries: usize, again_at: Option<Ms> },
}

/// The window in which somebody chooses a server.
#[derive(Debug, PartialEq)]
enum ServerWindow {
    Closed,
    /// `finding`: it waits for the answer to what somebody typed.
    Open { moved: Option<Moved>, finding: bool },
    /// The server sends the app here. Before anybody is asked, the program looks whether it is the same server.
    Checking(String),
}

#[derive(Debug)]
struct Download {
    file: File,
    told_at: Option<Ms>,
}

/// How the program was started.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Start {
    /// Without showing the window, as at login.
    pub hidden: bool,
    pub link: Option<String>,
}

#[derive(Debug)]
pub struct State {
    pub settings: Settings,
    hidden: bool,
    begun: bool,
    /// What the window opens next: the website's first page, or where a link leads.
    address: String,
    shows: Shows,
    in_call: bool,
    /// How many questions are open. A second one waits behind the first.
    waits: u32,
    silent_since: Option<Ms>,
    ended_at: Option<Ms>,
    unread: u32,
    /// The window is shown,
    shown: bool,
    /// and somebody can see it: that also depends on the computer.
    on_screen: bool,
    in_front: bool,
    full_screen: FullScreen,
    idle: Idle,
    left_alone: bool,
    read_at: Ms,
    /// When the engine hears again that the website is still used.
    used_at: Ms,
    downloads: BTreeMap<u64, Download>,
    look_at: Option<Ms>,
    server_window: ServerWindow,
    save_at: Option<Ms>,
}

/// Who wants the window to fill the screen. When a video ends, a window that filled it before still does.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct FullScreen {
    person: bool,
    page: bool,
}

impl State {
    pub fn new(settings: Settings, start: Start) -> State {
        let mut state = State {
            address: format!("{}/", settings.server()),
            settings,
            hidden: start.hidden,
            begun: false,
            shows: Shows::Nothing,
            in_call: false,
            waits: 0,
            silent_since: None,
            ended_at: None,
            unread: 0,
            shown: false,
            on_screen: false,
            in_front: false,
            full_screen: FullScreen::default(),
            idle: Idle::new(LEFT_ALONE),
            left_alone: false,
            read_at: 0,
            used_at: 0,
            downloads: BTreeMap::new(),
            look_at: None,
            server_window: ServerWindow::Closed,
            save_at: None,
        };
        if start.link.is_some() {
            state.called(start.link.as_deref());
        }
        state
    }

    pub fn step(&mut self, event: Event, now: Ms) -> Vec<Do> {
        let was_in_call = self.in_call;
        let mut todo = self.hear(event, now);
        // A call ends in many ways, also with the page it was in.
        if self.in_call != was_in_call {
            todo.push(Do::StayAwake(self.in_call));
        }
        todo
    }

    fn hear(&mut self, event: Event, now: Ms) -> Vec<Do> {
        match event {
            Event::Ready(screens) => self.begin(&screens),
            Event::Called(link) => self.called(link.as_deref()),
            Event::Window(window) => self.window(window, now),
            Event::Page(page) => self.page(page, now),
            Event::ServerWindow(ask) => self.server_asked(ask),
            Event::Chosen(choice) => self.chosen(choice, now),
            Event::Clicked(key) => self.clicked(key),
            Event::StartsAtLogin(is) => self.starts_at_login(is),
            Event::StartedAtLogin => {
                self.hidden = true;
                vec![]
            }
            Event::Found(found) => self.found(found),
            Event::Checked(good) => self.checked(good),
            Event::Computer(computer) => self.computer(computer, now),
            Event::Time => self.time(now),
            Event::Quit => self.quit(),
        }
    }

    /// When `Event::Time` is due.
    pub fn wake_at(&self) -> Ms {
        self.due().map_or(self.read_at, |at| at.min(self.read_at))
    }

    /// The first of what waits for its time, apart from the look at the computer.
    fn due(&self) -> Option<Ms> {
        let again_at = match &self.shows {
            Shows::Notice { again_at, .. } => *again_at,
            _ => None,
        };
        [self.save_at, again_at, self.look_at, self.silent_since.map(|since| since + HANGS)].into_iter().flatten().min()
    }

    fn begin(&mut self, screens: &[Screen]) -> Vec<Do> {
        self.begun = true;
        let Settings { bounds, maximized, .. } = self.settings;
        let bounds = config::place(bounds, screens);
        let mut todo = vec![Do::MakeWindow { bounds, maximized, zoom: self.settings.zoom_factor() }, self.open()];
        if !self.hidden {
            todo.push(Do::Show);
        }
        todo.push(self.tray());
        todo
    }

    fn open(&mut self) -> Do {
        if let Shows::Notice { again_at, .. } = &mut self.shows {
            *again_at = None;
        }
        Do::Open(self.address.clone())
    }

    fn lead_to(&mut self, route: &str) {
        self.address = format!("{}{route}", self.settings.server());
    }

    fn called(&mut self, link: Option<&str>) -> Vec<Do> {
        let route = link.and_then(server::route);
        if !self.begun {
            // What started the app belongs to the first address.
            self.hidden = false;
            if let Some(route) = route {
                self.lead_to(&route);
            }
            return vec![];
        }
        if let ServerWindow::Open { moved: Some(moved), .. } = &self.server_window {
            return vec![Do::ServerWindow(Some(moved.clone()))];
        }
        let mut todo = vec![Do::Show];
        match (route, &self.shows) {
            // The website goes there by itself. Loading it anew would end a call.
            (Some(route), Shows::Website) => todo.push(Do::Tell(Word::Go(route))),
            (None, Shows::Website | Shows::Nothing) => {}
            (route, _) => {
                if let Some(route) = route {
                    self.lead_to(&route);
                }
                todo.push(self.open());
            }
        }
        todo
    }

    fn window(&mut self, window: Window, now: Ms) -> Vec<Do> {
        match window {
            Window::Placed { bounds, maximized } => {
                // Maximized, the window's bounds are the screen's. The old ones are for when it isn't any more.
                let bounds = if maximized { self.settings.bounds } else { bounds };
                if (bounds, maximized) != (self.settings.bounds, self.settings.maximized) {
                    self.settings.bounds = bounds;
                    self.settings.maximized = maximized;
                    self.save_at = Some(now + SETTLED);
                }
                vec![]
            }
            Window::CloseAsked if self.settings.close_to_tray => vec![Do::Hide],
            Window::CloseAsked => self.quit(),
            Window::Shown(is) => {
                self.shown = is;
                self.look()
            }
            Window::InFront(is) => {
                self.in_front = is;
                vec![]
            }
        }
    }

    // ── The menus ──

    fn chosen(&mut self, choice: Choice, now: Ms) -> Vec<Do> {
        match choice {
            Choice::Open => self.called(None),
            Choice::Servers => self.choose_server(),
            Choice::StartAtLogin => vec![Do::StartAtLogin(!self.settings.open_at_login)],
            Choice::CloseToTray => {
                self.settings.close_to_tray = !self.settings.close_to_tray;
                vec![Do::Save, self.tray()]
            }
            Choice::Quit => self.quit(),
            Choice::Key(key) => self.pressed(key, now),
        }
    }

    /// The website leads to what it is about, and for that somebody has to see the window.
    fn clicked(&mut self, key: String) -> Vec<Do> {
        let mut todo = self.called(None);
        if self.begun {
            todo.append(&mut self.tell(Word::Clicked(key)));
        }
        todo
    }

    fn starts_at_login(&mut self, is: bool) -> Vec<Do> {
        let before = mem::replace(&mut self.settings.open_at_login, is);
        let mut todo = if is == before { vec![] } else { vec![Do::Save] };
        // Also when it is as before: somebody has just clicked, and the system may have said no.
        if self.begun {
            todo.push(self.tray());
        }
        todo
    }

    fn tray(&self) -> Do {
        Do::Tray(menu::tray(&self.settings))
    }

    fn computer(&mut self, computer: Computer, now: Ms) -> Vec<Do> {
        let idle = match computer {
            Computer::Is(sample) => self.idle.read(sample, now),
            Computer::Locked => Some(self.idle.lock(now)),
            Computer::Unlocked(sample) => Some(self.idle.unlock(sample, now)),
            Computer::Asleep => Some(self.idle.sleep(now)),
            Computer::Awake(sample) => Some(self.idle.wake(sample, now)),
        };
        let mut todo = self.look();
        if let Some(is) = idle.filter(|is| *is != self.left_alone) {
            self.left_alone = is;
            todo.append(&mut self.tell(Word::Idle { is, now: false }));
        }
        todo
    }

    /// Whether somebody can see the window. By this the website counts a person as online.
    fn look(&mut self) -> Vec<Do> {
        let is = self.shown && !self.idle.screen_off();
        if mem::replace(&mut self.on_screen, is) == is { vec![] } else { self.tell(Word::OnScreen { is, now: false }) }
    }

    /// Only the website listens. It asks for what it missed.
    fn tell(&self, word: Word) -> Vec<Do> {
        if self.shows == Shows::Website { vec![Do::Tell(word)] } else { vec![] }
    }

    fn page(&mut self, page: FromPage, now: Ms) -> Vec<Do> {
        match page {
            FromPage::Asks(ask) => self.asked(ask, now),
            FromPage::Title(title) => self.titled(title),
            FromPage::Opened => self.opened(),
            FromPage::Failed { why, address } => self.failed(why, &address, now),
            FromPage::Leaves(address) => trust::outside(&address).map(Do::Outside).into_iter().collect(),
            FromPage::Moved(address) => self.moved(&address),
            FromPage::Download { id, step } => self.download(id, step, now),
            FromPage::Waits(waits) => {
                self.waits = if waits { self.waits + 1 } else { self.waits.saturating_sub(1) };
                // Nobody can answer what nobody sees.
                if waits && !self.shown { vec![Do::Show] } else { vec![] }
            }
            FromPage::Silent(silent) => {
                self.silent_since = silent.then(|| self.silent_since.unwrap_or(now));
                vec![]
            }
            FromPage::Ended => self.ended(now),
            FromPage::Pressed(key) => self.pressed(key, now),
            FromPage::FullScreen(page) => self.fill_the_screen(FullScreen { page, ..self.full_screen }),
        }
    }

    fn pressed(&mut self, key: Key, now: Ms) -> Vec<Do> {
        match key {
            Key::Reload if self.shows == Shows::Website => vec![Do::Reload],
            Key::Reload => vec![self.open()],
            // What the page fills the screen with has a way back of its own: Esc.
            Key::FullScreen if self.full_screen.page => vec![],
            Key::FullScreen => self.fill_the_screen(FullScreen { person: !self.full_screen.person, page: false }),
            Key::Close => self.window(Window::CloseAsked, now),
            Key::Minimize => vec![Do::Minimize],
            Key::Larger => self.zoom(self.settings.zoom + LARGER, now),
            Key::Smaller => self.zoom(self.settings.zoom - LARGER, now),
            Key::Normal => self.zoom(0.0, now),
        }
    }

    fn zoom(&mut self, zoom: f64, now: Ms) -> Vec<Do> {
        self.settings.zoom = zoom.clamp(*ZOOM.start(), *ZOOM.end());
        self.save_at = Some(now + SETTLED);
        vec![Do::Zoom(self.settings.zoom_factor())]
    }

    fn fill_the_screen(&mut self, wanted: FullScreen) -> Vec<Do> {
        let fills = |it: FullScreen| it.person || it.page;
        let before = mem::replace(&mut self.full_screen, wanted);
        if fills(before) == fills(wanted) { vec![] } else { vec![Do::FullScreen(fills(wanted))] }
    }

    fn asked(&mut self, ask: Ask, now: Ms) -> Vec<Do> {
        match ask {
            Ask::Look(look) => {
                let mut todo = vec![Do::Icons(look.icons)];
                if let Some(bar) = look.bar.filter(|bar| *bar != self.settings.bar) {
                    self.settings.bar = bar;
                    self.save_at = Some(now + SETTLED);
                    todo.push(Do::Colour(bar));
                }
                todo
            }
            Ask::Notify(note) => vec![Do::Notify(note)],
            Ask::TakeBack(key) => vec![Do::TakeBack(key)],
            Ask::Call(on) => {
                self.in_call = on;
                vec![]
            }
            Ask::Servers => self.choose_server(),
            Ask::OnScreen => self.tell(Word::OnScreen { is: self.on_screen, now: true }),
            Ask::Idle => self.tell(Word::Idle { is: self.left_alone, now: true }),
        }
    }

    fn titled(&mut self, title: String) -> Vec<Do> {
        let unread = title::unread(&title);
        let before = mem::replace(&mut self.unread, unread);
        let mut todo = if title.is_empty() { vec![] } else { vec![Do::Title(title)] };
        if unread != before {
            todo.push(Do::Unread(unread));
        }
        if unread > before && !self.in_front {
            todo.push(Do::AskForALook(true));
        } else if unread == 0 && before > 0 {
            // Somebody has read it all elsewhere.
            todo.push(Do::AskForALook(false));
        }
        todo
    }

    /// A new page knows nothing of what the one before it did.
    fn opened(&mut self) -> Vec<Do> {
        self.shows = Shows::Website;
        self.in_call = false;
        self.silent_since = None;
        self.lead_to("/");
        vec![]
    }

    fn failed(&mut self, why: Why, address: &str, now: Ms) -> Vec<Do> {
        let (tries, same) = match &self.shows {
            // Where an empty page came, the notice from before is gone.
            Shows::Notice { why: before, tries, .. } => (tries + 1, *before == why && why != Why::Refused),
            _ => (0, false),
        };
        let again_at = why.goes_away().then(|| now + AGAIN[tries.min(AGAIN.len() - 1)]);
        self.shows = Shows::Notice { why, tries, again_at };
        self.in_call = false;
        if trust::same_origin(address, self.settings.server()) {
            self.address = address.to_owned();
        }
        // The same news isn't shown twice: the page would flicker.
        if same { vec![] } else { vec![Do::Notice(notice::page(why, &self.address, self.settings.server()))] }
    }

    fn ended(&mut self, now: Ms) -> Vec<Do> {
        let twice = self.ended_at.replace(now).is_some_and(|before| now - before < TWICE);
        let before = mem::replace(&mut self.shows, Shows::Nothing);
        self.in_call = false;
        self.waits = 0;
        self.silent_since = None;
        let mut todo = self.fill_the_screen(FullScreen { page: false, ..self.full_screen });
        todo.extend(match before {
            _ if twice => self.failed(Why::Stopped, &self.address.clone(), now),
            // The engine still knows where it was.
            Shows::Website => vec![Do::Reload],
            _ => vec![self.open()],
        });
        todo
    }

    fn download(&mut self, id: u64, step: Step, now: Ms) -> Vec<Do> {
        let state = match step {
            Step::Begins(file) => {
                self.downloads.insert(id, Download { file, told_at: None });
                downloads::State::Progressing
            }
            Step::Grew { received, total } => {
                if let Some(download) = self.downloads.get_mut(&id) {
                    download.file.received = received;
                    download.file.total = total;
                }
                downloads::State::Progressing
            }
            Step::Ends(state) => state,
        };
        let Some(download) = self.downloads.get_mut(&id) else { return vec![] };
        let word = Word::Download { id, file: download.file.clone(), state };
        let worth_telling = downloads::worth_telling(download.told_at, now, state);
        if worth_telling {
            download.told_at = Some(now);
        }
        if state != downloads::State::Progressing {
            self.downloads.remove(&id);
        }
        self.look_at = (!self.downloads.is_empty()).then_some(now + TELL_EVERY);
        let mut todo = if worth_telling { self.tell(word) } else { vec![] };
        todo.push(Do::Bar(downloads::bar(self.downloads.values().map(|d| &d.file))));
        todo
    }

    fn time(&mut self, now: Ms) -> Vec<Do> {
        let mut todo = vec![];
        if now >= self.read_at {
            self.read_at = now + READ_EVERY;
            todo.push(Do::ReadComputer);
            if now >= self.used_at {
                self.used_at = now + DAY;
                todo.push(Do::StillUsed);
            }
        }
        if is_due(&mut self.save_at, now) {
            todo.push(Do::Save);
        }
        if is_due(&mut self.look_at, now) {
            todo.push(Do::LookAtDownloads);
        }
        if let Shows::Notice { again_at, .. } = &mut self.shows
            && is_due(again_at, now)
        {
            todo.push(self.open());
        }
        if self.silent_since.is_some_and(|since| now >= since + HANGS) {
            self.silent_since = None;
            // A page that hangs is bad, but a call that ends is worse: for everybody in it. And a question stops the
            // page for as long as nobody answers.
            if !self.in_call && self.waits == 0 {
                todo.push(Do::EndPage);
            }
        }
        todo
    }

    fn choose_server(&mut self) -> Vec<Do> {
        if !matches!(self.server_window, ServerWindow::Open { .. }) {
            self.server_window = ServerWindow::Open { moved: None, finding: false };
        }
        let ServerWindow::Open { moved, .. } = &self.server_window else { return vec![] };
        vec![Do::ServerWindow(moved.clone())]
    }

    /// The window only ever shows the chosen server, so without it there is nothing to show. The same server at a new
    /// address is followed. Anything else is for the person to decide.
    fn moved(&mut self, address: &str) -> Vec<Do> {
        if self.server_window != ServerWindow::Closed {
            return vec![];
        }
        match server::origin(address).ok() {
            Some(to) if server::is_move(self.settings.server(), &to) => {
                self.server_window = ServerWindow::Checking(to.clone());
                vec![Do::Check(to)]
            }
            to => self.ask_where_to(to),
        }
    }

    fn checked(&mut self, good: bool) -> Vec<Do> {
        let ServerWindow::Checking(to) = &self.server_window else { return vec![] };
        let to = to.clone();
        if good { self.switch_to(&to) } else { self.ask_where_to(Some(to)) }
    }

    fn ask_where_to(&mut self, to: Option<String>) -> Vec<Do> {
        let moved = Some(Moved { from: self.settings.server().to_owned(), to });
        self.server_window = ServerWindow::Open { moved: moved.clone(), finding: false };
        vec![Do::Hide, Do::ServerWindow(moved)]
    }

    fn server_asked(&mut self, ask: ServerAsk) -> Vec<Do> {
        let ServerWindow::Open { moved, finding } = &mut self.server_window else { return vec![] };
        match ask {
            ServerAsk::Connect(_) if *finding => vec![],
            ServerAsk::Connect(typed) => {
                *finding = true;
                vec![Do::Find(typed)]
            }
            ServerAsk::Reset => self.switch_to(server::DEFAULT),
            ServerAsk::Log => vec![Do::OpenLog],
            ServerAsk::Close => {
                let alone = moved.is_some();
                self.server_window = ServerWindow::Closed;
                match self.shows {
                    // The server moved, and there is nothing behind this window.
                    _ if alone => self.quit(),
                    // While it was open, nobody was asked about a server that moved.
                    Shows::Nothing => vec![Do::CloseServerWindow, self.open()],
                    _ => vec![Do::CloseServerWindow],
                }
            }
        }
    }

    fn found(&mut self, found: Result<String, String>) -> Vec<Do> {
        // Whoever closed the window in the meantime doesn't want it any more.
        let ServerWindow::Open { finding: finding @ true, .. } = &mut self.server_window else { return vec![] };
        *finding = false;
        match found {
            Ok(origin) => self.switch_to(&origin),
            Err(why) => vec![Do::ServerFailed(why)],
        }
    }

    /// The program starts again for another server: its window, its engine and the page's script belong to one.
    fn switch_to(&mut self, origin: &str) -> Vec<Do> {
        self.settings.choose_server(origin);
        vec![Do::Save, Do::StartAgain]
    }

    fn quit(&mut self) -> Vec<Do> {
        vec![Do::Save, Do::Quit]
    }
}

fn is_due(at: &mut Option<Ms>, now: Ms) -> bool {
    at.take_if(|at| now >= *at).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{Look, Png};
    use crate::config::{Point, Size};

    const SERVER: &str = "https://chat.example.com";
    const SCREEN: Screen = Screen { at: Point { x: 0.0, y: 0.0 }, size: Size { width: 1440.0, height: 900.0 }, scale: 1.0 };

    fn settings() -> Settings {
        let mut settings = Settings::default();
        settings.choose_server(SERVER);
        settings
    }

    fn link(link: &str) -> Event {
        Event::Called(Some(link.into()))
    }
    fn says(page: FromPage) -> Event {
        Event::Page(page)
    }
    fn fails(why: Why) -> Event {
        says(FromPage::Failed { why, address: format!("{SERVER}/") })
    }
    fn open(route: &str) -> Do {
        Do::Open(format!("{SERVER}{route}"))
    }

    /// An app whose window shows the website.
    fn running() -> State {
        let mut app = begun();
        app.step(Event::Window(Window::Shown(true)), 0);
        app.step(says(FromPage::Opened), 0);
        app
    }

    /// The window is there, but no page yet.
    fn begun() -> State {
        let mut app = State::new(settings(), Start::default());
        app.step(Event::Ready(vec![SCREEN]), 0);
        // Most of these aren't about the look at the computer.
        app.read_at = Ms::MAX;
        app
    }

    // ── The start ──

    #[test]
    fn it_begins_with_the_window_then_the_address_and_then_shows_itself() {
        let mut app = State::new(settings(), Start::default());
        let todo = app.step(Event::Ready(vec![SCREEN]), 0);
        assert!(matches!(todo[0], Do::MakeWindow { maximized: false, zoom: 1.0, .. }));
        assert_eq!(todo[1..3], [open("/"), Do::Show]);
        assert_eq!(app.due(), None);
    }

    #[test]
    fn at_login_the_window_stays_hidden() {
        let given = State::new(settings(), Start { hidden: true, link: None });
        let mut told = State::new(settings(), Start::default());
        assert_eq!(told.step(Event::StartedAtLogin, 0), []);
        for mut app in [given, told] {
            assert!(!app.step(Event::Ready(vec![SCREEN]), 0).contains(&Do::Show));
            // Until somebody opens the app.
            assert_eq!(app.step(Event::Called(None), 0), [Do::Show]);
        }
    }

    #[test]
    fn a_link_that_starts_the_app_is_part_of_the_first_address() {
        // By the command line, or, on a Mac, by word of the system before the program is ready.
        let by_hand = State::new(settings(), Start { hidden: true, link: Some("zekktris://invite/aB3".into()) });
        let mut by_word = State::new(settings(), Start { hidden: true, link: None });
        assert_eq!(by_word.step(link("zekktris://invite/aB3"), 0), []);
        for mut app in [by_hand, by_word] {
            assert_eq!(app.step(Event::Ready(vec![SCREEN]), 0)[1..3], [open("/invite/aB3"), Do::Show]);
        }
    }

    #[test]
    fn a_strange_link_opens_the_app_and_nothing_else() {
        let mut app = State::new(settings(), Start { hidden: false, link: Some("https://evil.test/".into()) });
        assert_eq!(app.step(Event::Ready(vec![SCREEN]), 0)[1], open("/"));
        app.step(says(FromPage::Opened), 0);
        for strange in ["https://evil.test/x", "zekktris:///evil.test", "file:///etc/passwd"] {
            assert_eq!(app.step(link(strange), 0), [Do::Show], "{strange}");
        }
    }

    // ── Links and the second start ──

    #[test]
    fn a_link_doesnt_load_the_page_anew() {
        let mut app = running();
        app.step(says(FromPage::Asks(Ask::Call(true))), 0);
        assert_eq!(app.step(link("zekktris://channel/123"), 0), [Do::Show, Do::Tell(Word::Go("/channel/123".into()))]);
    }

    #[test]
    fn a_link_while_there_is_no_page_is_opened_as_soon_as_possible() {
        let mut app = begun();
        assert_eq!(app.step(link("zekktris://channel/1"), 0), [Do::Show, open("/channel/1")]);
        app.step(fails(Why::Offline), 0);
        assert_eq!(app.step(link("zekktris://channel/2"), 0), [Do::Show, open("/channel/2")]);
    }

    #[test]
    fn opening_the_app_again_shows_the_window() {
        assert_eq!(running().step(Event::Called(None), 0), [Do::Show]);
        // And without a page it tries right away.
        let mut app = running();
        app.step(says(FromPage::Ended), 0);
        app.step(fails(Why::Offline), 0);
        assert_eq!(app.step(Event::Called(None), 0), [Do::Show, open("/")]);
    }

    // ── The window ──

    #[test]
    fn closing_hides_or_quits() {
        let mut app = running();
        assert_eq!(app.step(Event::Window(Window::CloseAsked), 0), [Do::Hide]);
        app.settings.close_to_tray = false;
        assert_eq!(app.step(Event::Window(Window::CloseAsked), 0), [Do::Save, Do::Quit]);
    }

    #[test]
    fn the_windows_place_is_written_once_it_stands_still() {
        let mut app = running();
        let at = |x| Bounds { at: Some(Point { x, y: 30.0 }), size: Size { width: 900.0, height: 700.0 } };
        for (now, x) in [(0, 10.0), (500, 20.0), (900, 30.0)] {
            assert_eq!(app.step(Event::Window(Window::Placed { bounds: at(x), maximized: false }), now), []);
        }
        assert_eq!(app.due(), Some(1_900));
        assert_eq!(app.step(Event::Time, 1_800), []);
        assert_eq!(app.step(Event::Time, 1_900), [Do::Save]);
        assert_eq!(app.settings.bounds, at(30.0));
        assert_eq!(app.due(), None);
        // The same place again is no news.
        app.step(Event::Window(Window::Placed { bounds: at(30.0), maximized: false }), 2_000);
        assert_eq!(app.due(), None);
    }

    #[test]
    fn maximized_keeps_the_place_from_before() {
        let mut app = running();
        let before = app.settings.bounds;
        let full = Bounds { at: Some(Point { x: 0.0, y: 0.0 }), size: SCREEN.size };
        app.step(Event::Window(Window::Placed { bounds: full, maximized: true }), 0);
        assert!(app.settings.maximized);
        assert_eq!(app.settings.bounds, before);
    }

    #[test]
    fn the_website_is_told_whether_somebody_can_see_it() {
        let mut app = running();
        let hidden = |now| vec![Do::Tell(Word::OnScreen { is: false, now })];
        assert_eq!(app.step(Event::Window(Window::Shown(true)), 0), []);
        assert_eq!(app.step(Event::Window(Window::Shown(false)), 0), hidden(false));
        assert_eq!(app.step(says(FromPage::Asks(Ask::OnScreen)), 0), hidden(true));
    }

    fn is(untouched: u64, locked: bool) -> Event {
        Event::Computer(Computer::Is(Some(Sample { untouched, locked })))
    }

    #[test]
    fn nobody_sees_a_window_on_a_locked_screen() {
        let mut app = running();
        let told = |on_screen, idle| {
            vec![Do::Tell(Word::OnScreen { is: on_screen, now: false }), Do::Tell(Word::Idle { is: idle, now: false })]
        };
        assert_eq!(app.step(Event::Computer(Computer::Locked), 0), told(false, true));
        // The page asks again when it was loaded anew.
        assert_eq!(app.step(says(FromPage::Asks(Ask::Idle)), 0), [Do::Tell(Word::Idle { is: true, now: true })]);
        assert_eq!(app.step(Event::Window(Window::Shown(true)), 1_000), []);
        assert_eq!(app.step(Event::Computer(Computer::Unlocked(None)), 2_000), told(true, false));
        assert_eq!(app.step(Event::Computer(Computer::Asleep), 3_000), told(false, true));
        assert_eq!(app.step(Event::Computer(Computer::Awake(None)), 4_000), told(true, false));
        // Locked before the app started, or without a word of it.
        assert_eq!(app.step(is(3, true), 5_000), told(false, true));
        assert_eq!(app.step(is(3, false), 6_000), told(true, false));
    }

    #[test]
    fn a_computer_nobody_touches_is_left_alone_but_its_screen_can_be_seen() {
        let mut app = running();
        assert_eq!(app.step(is(599, false), 0), []);
        assert_eq!(app.step(is(600, false), 0), [Do::Tell(Word::Idle { is: true, now: false })]);
        assert_eq!(app.step(is(630, false), 0), []);
        assert_eq!(app.step(Event::Computer(Computer::Is(None)), 0), []);
        assert_eq!(app.step(is(2, false), 0), [Do::Tell(Word::Idle { is: false, now: false })]);
    }

    #[test]
    fn the_computer_is_looked_at_from_the_start_and_then_again_and_again() {
        let mut app = State::new(settings(), Start::default());
        app.step(Event::Ready(vec![SCREEN]), 0);
        assert_eq!(app.wake_at(), 0);
        assert_eq!(app.step(Event::Time, 5), [Do::ReadComputer, Do::StillUsed]);
        assert_eq!(app.wake_at(), 30_005);
        assert_eq!(app.step(Event::Time, 30_005), [Do::ReadComputer]);
        // What is due earlier isn't late because of it.
        app.step(Event::Window(Window::Placed { bounds: app.settings.bounds, maximized: true }), 31_000);
        assert_eq!(app.wake_at(), 32_000);
    }

    #[test]
    fn once_a_day_the_engine_hears_that_the_website_is_still_used() {
        let mut app = State::new(settings(), Start::default());
        let times = (0..3 * DAY).step_by(READ_EVERY as usize);
        let said: Vec<_> = times.filter(|now| app.step(Event::Time, *now).contains(&Do::StillUsed)).collect();
        assert_eq!(said, [0, DAY, 2 * DAY]);
    }

    #[test]
    fn in_a_call_the_computer_stays_awake() {
        let mut app = running();
        let call = |on| says(FromPage::Asks(Ask::Call(on)));
        assert_eq!(app.step(call(true), 0), [Do::StayAwake(true)]);
        assert_eq!(app.step(call(true), 0), []);
        assert_eq!(app.step(call(false), 0), [Do::StayAwake(false)]);
        // Also when the page is gone that would have said it.
        for ends in [FromPage::Ended, FromPage::Opened] {
            app.step(call(true), 0);
            assert!(app.step(says(ends), 0).contains(&Do::StayAwake(false)));
        }
    }

    #[test]
    fn the_app_takes_the_themes_colours_and_remembers_the_bars() {
        let mut app = running();
        let black = Colour(0, 0, 0);
        let icons = Icons { window: Some(Png(vec![1])), tray: None };
        let look = |bar| says(FromPage::Asks(Ask::Look(Look { icons: icons.clone(), bar })));
        let icons = || Do::Icons(icons.clone());
        assert_eq!(app.step(look(Some(black)), 0), [icons(), Do::Colour(black)]);
        assert_eq!((app.settings.bar, app.due()), (black, Some(1_000)));
        app.step(Event::Time, 1_000);
        assert_eq!(app.step(look(Some(black)), 2_000), [icons()]);
        assert_eq!(app.step(look(None), 2_000), [icons()]);
        assert_eq!((app.settings.bar, app.due()), (black, None));
    }

    #[test]
    fn the_keys_for_the_window_do_what_the_mouse_does() {
        let mut app = running();
        let press = |app: &mut State, key| app.step(says(FromPage::Pressed(key)), 0);
        assert_eq!(press(&mut app, Key::Close), [Do::Hide]);
        assert_eq!(press(&mut app, Key::Minimize), [Do::Minimize]);
        assert_eq!(press(&mut app, Key::Reload), [Do::Reload]);
        // Without a page there is nothing to load again.
        app.step(fails(Why::Offline), 0);
        assert_eq!(press(&mut app, Key::Reload), [open("/")]);
    }

    #[test]
    fn the_zoom_keys_go_in_half_steps_to_an_end_and_are_remembered() {
        let mut app = running();
        let mut press = |key| {
            let todo = app.step(says(FromPage::Pressed(key)), 0);
            assert_eq!(todo, [Do::Zoom(app.settings.zoom_factor())]);
            assert_eq!(app.due(), Some(1_000));
            app.settings.zoom
        };
        assert_eq!([press(Key::Larger), press(Key::Larger), press(Key::Smaller), press(Key::Normal)], [0.5, 1.0, 0.5, 0.0]);
        assert_eq!((0..20).map(|_| press(Key::Larger)).last(), Some(5.0));
        assert_eq!((0..20).map(|_| press(Key::Smaller)).last(), Some(-3.0));
    }

    #[test]
    fn a_video_gives_the_screen_back_as_it_was() {
        let mut app = running();
        let video = |app: &mut State, fills| app.step(says(FromPage::FullScreen(fills)), 0);
        let press = |app: &mut State| app.step(says(FromPage::Pressed(Key::FullScreen)), 0);
        assert_eq!(video(&mut app, true), [Do::FullScreen(true)]);
        // Only the page knows how to end it.
        assert_eq!(press(&mut app), []);
        assert_eq!(video(&mut app, false), [Do::FullScreen(false)]);
        assert_eq!(press(&mut app), [Do::FullScreen(true)]);
        assert_eq!(video(&mut app, true), []);
        assert_eq!(video(&mut app, false), []);
        assert_eq!(press(&mut app), [Do::FullScreen(false)]);
        // A page that dies gives it back as well.
        video(&mut app, true);
        assert_eq!(app.step(says(FromPage::Ended), 0), [Do::FullScreen(false), Do::Reload]);
    }

    #[test]
    fn nothing_is_told_to_a_page_that_isnt_the_website() {
        let mut app = begun();
        assert_eq!(app.step(Event::Window(Window::Shown(true)), 0), []);
        app.step(fails(Why::Offline), 0);
        assert_eq!(app.step(Event::Window(Window::Shown(false)), 0), []);
        assert_eq!(app.step(Event::Computer(Computer::Locked), 0), []);
    }

    // ── The page ──

    #[test]
    fn only_web_and_mail_links_leave() {
        let mut app = running();
        let leaves = |app: &mut State, address: &str| app.step(says(FromPage::Leaves(address.into())), 0);
        assert_eq!(leaves(&mut app, "https://example.org/a"), [Do::Outside("https://example.org/a".into())]);
        assert_eq!(leaves(&mut app, "file:///etc/passwd"), []);
    }

    #[test]
    fn the_title_and_the_number_in_it_are_passed_on() {
        let mut app = running();
        app.step(Event::Window(Window::InFront(true)), 0);
        let titled = |app: &mut State, title: &str| app.step(says(FromPage::Title(title.into())), 0);
        let shown = |title: &str| Do::Title(title.into());
        assert_eq!(titled(&mut app, "(2) Zekktris"), [shown("(2) Zekktris"), Do::Unread(2)]);
        assert_eq!(titled(&mut app, "(2) #general"), [shown("(2) #general")]);
        // A page that is just loading has none.
        assert_eq!(titled(&mut app, ""), [Do::Unread(0), Do::AskForALook(false)]);
    }

    #[test]
    fn the_icon_asks_for_a_look_when_more_comes_and_nobody_is_there() {
        let mut app = running();
        let mut asks = |title: &str, in_front| {
            app.step(Event::Window(Window::InFront(in_front)), 0);
            let todo = app.step(says(FromPage::Title(title.into())), 0);
            todo.into_iter().find_map(|it| if let Do::AskForALook(asks) = it { Some(asks) } else { None })
        };
        assert_eq!(asks("(1) Zekktris", true), None);
        assert_eq!(asks("(2) Zekktris", false), Some(true));
        // Less is no news, and nothing at all is the end of it.
        assert_eq!(asks("(1) Zekktris", false), None);
        assert_eq!(asks("Zekktris", false), Some(false));
        assert_eq!(asks("Zekktris", false), None);
    }

    // ── The menus ──

    fn ticked(todo: &[Do], which: Choice) -> Option<bool> {
        let Some(Do::Tray(entries)) = todo.last() else { return None };
        entries.iter().find_map(|entry| match entry {
            Entry::Item { choice, ticked, .. } if *choice == which => *ticked,
            _ => None,
        })
    }

    #[test]
    fn the_tray_does_what_it_says() {
        let mut app = running();
        let mut choose = |choice| app.step(Event::Chosen(choice), 0);
        assert_eq!(choose(Choice::Open), [Do::Show]);
        assert_eq!(choose(Choice::Key(Key::Reload)), [Do::Reload]);
        assert_eq!(choose(Choice::Servers), [Do::ServerWindow(None)]);
        assert_eq!(choose(Choice::Quit), [Do::Save, Do::Quit]);
    }

    #[test]
    fn a_click_on_a_notification_shows_the_window_and_then_tells_the_website() {
        let mut app = running();
        let click = || Event::Clicked("tag 7".into());
        assert_eq!(app.step(click(), 0), [Do::Show, Do::Tell(Word::Clicked("tag 7".into()))]);
        // It has started the app: a new page can't know it.
        let mut app = State::new(settings(), Start { hidden: true, link: None });
        assert_eq!(app.step(click(), 0), []);
        assert_eq!(app.step(Event::Ready(vec![SCREEN]), 0)[1..3], [open("/"), Do::Show]);
    }

    #[test]
    fn closing_to_the_tray_can_be_switched_off_and_is_remembered() {
        let mut app = State::new(settings(), Start::default());
        assert_eq!(ticked(&app.step(Event::Ready(vec![SCREEN]), 0), Choice::CloseToTray), Some(true));
        let todo = app.step(Event::Chosen(Choice::CloseToTray), 0);
        assert_eq!((&todo[0], ticked(&todo, Choice::CloseToTray)), (&Do::Save, Some(false)));
        assert_eq!(app.step(Event::Window(Window::CloseAsked), 0), [Do::Save, Do::Quit]);
    }

    #[test]
    fn whether_it_starts_at_login_is_for_the_system_to_say() {
        let mut app = State::new(settings(), Start::default());
        // Somebody has switched it off in the system's own settings.
        app.settings.open_at_login = true;
        assert_eq!(app.step(Event::StartsAtLogin(false), 0), [Do::Save]);
        assert_eq!(ticked(&app.step(Event::Ready(vec![SCREEN]), 0), Choice::StartAtLogin), Some(false));
        assert_eq!(app.step(Event::Chosen(Choice::StartAtLogin), 0), [Do::StartAtLogin(true)]);
        assert!(!app.settings.open_at_login, "not before the system has done it");
        assert_eq!(ticked(&app.step(Event::StartsAtLogin(true), 0), Choice::StartAtLogin), Some(true));
        assert_eq!(app.step(Event::Chosen(Choice::StartAtLogin), 0), [Do::StartAtLogin(false)]);
        // It said no: the tick stays.
        let todo = app.step(Event::StartsAtLogin(true), 0);
        assert_eq!((todo.len(), ticked(&todo, Choice::StartAtLogin)), (1, Some(true)));
    }

    #[test]
    fn without_a_page_it_says_why_and_tries_again_by_itself() {
        let mut app = State::new(settings(), Start { hidden: false, link: Some("zekktris://channel/1".into()) });
        app.step(Event::Ready(vec![SCREEN]), 0);
        app.read_at = Ms::MAX;
        let address = format!("{SERVER}/channel/1");
        let failed = || says(FromPage::Failed { why: Why::Offline, address: address.clone() });
        assert_eq!(app.step(failed(), 0), [Do::Notice(notice::page(Why::Offline, &address, SERVER))]);
        let mut now = 0;
        for pause in [5_000, 10_000, 20_000, 40_000, 60_000, 60_000] {
            assert_eq!(app.step(Event::Time, now + pause - 1), []);
            now += pause;
            assert_eq!(app.due(), Some(now));
            assert_eq!(app.step(Event::Time, now), [open("/channel/1")]);
            // It waits for that answer, however long it takes, and the same news isn't shown again.
            assert_eq!(app.due(), None);
            assert_eq!(app.step(failed(), now), []);
        }
        assert_eq!(app.step(fails(Why::Busy(502)), now).len(), 1);
        app.step(says(FromPage::Opened), now);
        assert_eq!(app.due(), None);
    }

    #[test]
    fn where_an_empty_page_comes_it_doesnt_try_again_but_says_so_each_time() {
        let mut app = begun();
        for _ in 0..2 {
            let todo = app.step(says(FromPage::Failed { why: Why::Refused, address: "about:blank".into() }), 0);
            assert_eq!(todo, [Do::Notice(notice::page(Why::Refused, &format!("{SERVER}/"), SERVER))]);
            assert_eq!(app.due(), None);
        }
    }

    #[test]
    fn a_failure_elsewhere_never_changes_where_it_tries_again() {
        let mut app = begun();
        app.step(says(FromPage::Failed { why: Why::Offline, address: "https://evil.test/".into() }), 0);
        assert_eq!(app.step(Event::Time, 5_000), [open("/")]);
    }

    #[test]
    fn a_page_that_ended_is_loaded_again_and_the_second_time_it_waits() {
        let mut app = running();
        assert_eq!(app.step(says(FromPage::Ended), 100_000), [Do::Reload]);
        app.step(says(FromPage::Opened), 100_500);
        let todo = app.step(says(FromPage::Ended), 110_000);
        assert_eq!(todo, [Do::Notice(notice::page(Why::Stopped, &format!("{SERVER}/"), SERVER))]);
        assert_eq!(app.due(), Some(115_000));
        // Much later it is a new matter.
        app.step(says(FromPage::Opened), 120_000);
        assert_eq!(app.step(says(FromPage::Ended), 200_000), [Do::Reload]);
    }

    #[test]
    fn a_page_that_ended_before_it_was_there_is_opened_anew() {
        let mut app = State::new(settings(), Start { hidden: false, link: Some("zekktris://channel/1".into()) });
        app.step(Event::Ready(vec![SCREEN]), 0);
        assert_eq!(app.step(says(FromPage::Ended), 0), [open("/channel/1")]);
    }

    #[test]
    fn a_page_that_hangs_is_ended_after_45_seconds() {
        let mut app = running();
        app.step(says(FromPage::Silent(true)), 1_000);
        app.step(says(FromPage::Silent(true)), 20_000);
        assert_eq!(app.due(), Some(46_000));
        assert_eq!(app.step(Event::Time, 45_999), []);
        assert_eq!(app.step(Event::Time, 46_000), [Do::EndPage]);
        assert_eq!(app.step(says(FromPage::Ended), 46_001), [Do::Reload]);
    }

    #[test]
    fn a_page_that_answers_again_goes_on() {
        let mut app = running();
        app.step(says(FromPage::Silent(true)), 0);
        app.step(says(FromPage::Silent(false)), 30_000);
        assert_eq!(app.due(), None);
    }

    #[test]
    fn a_call_or_an_open_question_is_never_ended() {
        for waits_for in [FromPage::Asks(Ask::Call(true)), FromPage::Waits(true)] {
            let mut app = running();
            app.step(says(waits_for), 0);
            app.step(says(FromPage::Silent(true)), 0);
            assert_eq!(app.step(Event::Time, 46_000), []);
        }
    }

    #[test]
    fn a_new_page_is_in_no_call() {
        let mut app = running();
        app.step(says(FromPage::Asks(Ask::Call(true))), 0);
        app.step(says(FromPage::Opened), 0);
        app.step(says(FromPage::Silent(true)), 0);
        assert_eq!(app.step(Event::Time, 46_000), [Do::EndPage]);
    }

    #[test]
    fn a_question_brings_a_hidden_window_back() {
        let mut app = running();
        assert_eq!(app.step(says(FromPage::Waits(true)), 0), []);
        app.step(says(FromPage::Waits(false)), 0);
        app.step(Event::Window(Window::Shown(false)), 0);
        assert_eq!(app.step(says(FromPage::Waits(true)), 0), [Do::Show]);
    }

    #[test]
    fn a_question_behind_another_one_counts_too() {
        let mut app = running();
        for waits in [true, true, false] {
            app.step(says(FromPage::Waits(waits)), 0);
        }
        app.step(says(FromPage::Silent(true)), 0);
        assert_eq!(app.step(Event::Time, 46_000), []);
        // The page dies, and only then its question is taken away.
        app.step(says(FromPage::Ended), 50_000);
        for waits in [false, true] {
            app.step(says(FromPage::Waits(waits)), 50_000);
        }
        app.step(says(FromPage::Silent(true)), 50_000);
        assert_eq!(app.step(Event::Time, 96_000), []);
    }

    // ── Downloads ──

    #[test]
    fn a_download_is_shown_from_its_beginning_to_its_end() {
        let mut app = running();
        let file = |received| File { name: "a.pdf".into(), received, total: 100 };
        let step = |step| says(FromPage::Download { id: 1, step });
        let told = |received, state| Do::Tell(Word::Download { id: 1, file: file(received), state });
        let progressing = downloads::State::Progressing;
        assert_eq!(app.step(step(Step::Begins(file(0))), 0), [told(0, progressing), Do::Bar(Bar::Part(0.0))]);
        assert_eq!(app.due(), Some(250));
        assert_eq!(app.step(Event::Time, 250), [Do::LookAtDownloads]);
        // Word that comes early moves the bar but not the page.
        assert_eq!(app.step(step(Step::Grew { received: 10, total: 100 }), 200), [Do::Bar(Bar::Part(0.1))]);
        let todo = app.step(step(Step::Grew { received: 50, total: 100 }), 250);
        assert_eq!(todo, [told(50, progressing), Do::Bar(Bar::Part(0.5))]);
        let completed = downloads::State::Completed;
        assert_eq!(app.step(step(Step::Ends(completed)), 251), [told(50, completed), Do::Bar(Bar::None)]);
        assert_eq!(app.due(), None);
        // Nothing comes after the end.
        assert_eq!(app.step(step(Step::Grew { received: 60, total: 100 }), 900), []);
    }

    // ── Another server ──

    fn connect(typed: &str) -> Event {
        Event::ServerWindow(ServerAsk::Connect(typed.into()))
    }
    const CLOSE: Event = Event::ServerWindow(ServerAsk::Close);

    #[test]
    fn the_website_can_open_the_server_window_and_only_that_window_changes_the_server() {
        let mut app = running();
        // Nobody opened it yet, so nothing it says counts.
        assert_eq!(app.step(connect("evil.test"), 0), []);
        assert_eq!(app.step(Event::Found(Ok("https://evil.test".into())), 0), []);
        assert_eq!(app.step(says(FromPage::Asks(Ask::Servers)), 0), [Do::ServerWindow(None)]);
        assert_eq!(app.step(Event::Found(Ok("https://evil.test".into())), 0), []);
        assert_eq!(app.step(connect("new.example.com"), 0), [Do::Find("new.example.com".into())]);
        assert_eq!(app.step(connect("other.example.com"), 0), []);
        assert_eq!(app.step(Event::Found(Ok("https://new.example.com".into())), 0), [Do::Save, Do::StartAgain]);
        assert_eq!(app.settings.server(), "https://new.example.com");
    }

    #[test]
    fn an_address_that_doesnt_work_can_be_corrected() {
        let mut app = running();
        app.step(says(FromPage::Asks(Ask::Servers)), 0);
        app.step(connect("x"), 0);
        assert_eq!(app.step(Event::Found(Err("No.".into())), 0), [Do::ServerFailed("No.".into())]);
        assert_eq!(app.step(connect("y"), 0), [Do::Find("y".into())]);
        assert_eq!(app.settings.server(), SERVER);
    }

    #[test]
    fn a_server_found_after_the_window_was_closed_is_forgotten() {
        let mut app = running();
        app.step(says(FromPage::Asks(Ask::Servers)), 0);
        app.step(connect("new.example.com"), 0);
        assert_eq!(app.step(CLOSE, 0), [Do::CloseServerWindow]);
        assert_eq!(app.step(Event::Found(Ok("https://new.example.com".into())), 0), []);
        assert_eq!(app.settings.server(), SERVER);
    }

    #[test]
    fn back_to_the_built_in_server() {
        let mut app = running();
        app.step(says(FromPage::Asks(Ask::Servers)), 0);
        assert_eq!(app.step(Event::ServerWindow(ServerAsk::Log), 0), [Do::OpenLog]);
        assert_eq!(app.step(Event::ServerWindow(ServerAsk::Reset), 0), [Do::Save, Do::StartAgain]);
        assert_eq!(app.settings.server(), server::DEFAULT);
    }

    fn sent_to(address: &str) -> (State, Vec<Do>) {
        let mut app = begun();
        let todo = app.step(says(FromPage::Moved(address.into())), 0);
        (app, todo)
    }

    #[test]
    fn the_same_server_at_a_new_address_is_followed_once_it_answers() {
        let to = "https://www.chat.example.com";
        let (mut app, todo) = sent_to("https://www.chat.example.com/login");
        assert_eq!(todo, [Do::Check(to.into())]);
        assert_eq!(app.step(Event::Checked(true), 0), [Do::Save, Do::StartAgain]);
        assert_eq!(app.settings.server(), to);
    }

    #[test]
    fn anything_else_is_for_the_person_to_decide() {
        let asked = |to: Option<&str>| {
            let moved = Moved { from: SERVER.into(), to: to.map(str::to_owned) };
            [Do::Hide, Do::ServerWindow(Some(moved))]
        };
        let (mut app, todo) = sent_to("https://elsewhere.test/login");
        assert_eq!(todo, asked(Some("https://elsewhere.test")));
        assert_eq!(app.settings.server(), SERVER);
        // Opening the app again leads to the same question, and closing it ends the app.
        assert_eq!(app.step(Event::Called(None), 0), asked(Some("https://elsewhere.test"))[1..]);
        assert_eq!(app.step(CLOSE, 0), [Do::Save, Do::Quit]);

        assert_eq!(sent_to("http://elsewhere.test/").1, asked(None));

        let (mut app, _) = sent_to("https://www.chat.example.com/");
        assert_eq!(app.step(Event::Checked(false), 0), asked(Some("https://www.chat.example.com")));
    }

    #[test]
    fn a_move_that_came_while_the_server_window_was_open_is_found_again() {
        let mut app = begun();
        app.choose_server();
        assert_eq!(app.step(says(FromPage::Moved("https://elsewhere.test/".into())), 0), []);
        assert_eq!(app.step(CLOSE, 0), [Do::CloseServerWindow, open("/")]);
        assert_eq!(app.step(says(FromPage::Moved("https://elsewhere.test/".into())), 0)[0], Do::Hide);
    }

    #[test]
    fn a_server_that_moved_can_be_told_by_hand() {
        let (mut app, _) = sent_to("https://elsewhere.test/login");
        app.step(connect("elsewhere.test"), 0);
        assert_eq!(app.step(Event::Found(Ok("https://elsewhere.test".into())), 0), [Do::Save, Do::StartAgain]);
    }
}
