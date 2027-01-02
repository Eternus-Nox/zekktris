//! Chromium, by way of CEF (Chromium Embedded Framework). The app brings it along, because Linux has no web view that
//! knows calls. What Chromium asks and reports about a page comes to a `Watch` (view.rs): for the website to `Guard`, for
//! the small windows of the app's own to `Own`.
//!
//! Everything here happens on the main thread, in the middle of something Chromium is doing. So nothing here may wait: a
//! question is a window that answers later.

mod inside;
mod spelling;
mod start;
#[cfg(feature = "stand-in")]
mod stand_in;
mod view;

use super::Page;
use crate::frame::event_loop::{self, later};
use crate::frame::window::{Handle, Window};
use crate::system;
use cef::*;
pub use start::{begin, hear_the_word, other_processes, version};
use std::cell::{Cell, RefCell};
use std::os::raw::c_int;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::mpsc::{self, RecvTimeoutError, Sender as Send};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use std::{fs, mem, slice};
pub use view::NoChromium;
use view::{Coming, Going, View, Watch, Wish};
use zekktris_desktop::app::{FromPage, Key, Step};
use zekktris_desktop::bridge::{self, Ask, Engine, Moved, Sender, ServerAsk, TitleBar, Word};
use zekktris_desktop::config::Theme;
use zekktris_desktop::downloads::{self, File};
use zekktris_desktop::notice::Why;
use zekktris_desktop::server::NoReply;
use zekktris_desktop::trust::{self, Place, Right, Way};

const ENGINE: Engine = Engine {
    // What the function in `before` gets.
    send: "send",
    // Chromium would take words from the server while the app is closed, but nobody passes them on.
    missing: &["PushManager"],
    plain_http_for_text_only: false,
    // It shares what the whole computer plays, and that is no matter of what somebody chooses (share.js).
    shares_sound: false,
    grips: false,
};

/// How high the bar is that each page draws for itself (bar.js).
pub const OWN_BAR: f64 = 32.0;

/// One function out of everything that runs before a page's own scripts (inside.rs).
fn before(scripts: &[String]) -> String {
    format!("((send) => {{\n{}\n}})", scripts.join("\n"))
}

// ── The website ──

pub struct Website {
    view: View,
    guard: Rc<Guard>,
}

impl Website {
    /// Opens nothing yet.
    pub fn new(
        window: &Window,
        server: &str,
        theme: &Theme,
        devtools: bool,
        tell: impl Fn(FromPage) + 'static,
    ) -> Result<Website, NoChromium> {
        let guard = Rc::new(Guard {
            window: system::handle(window),
            server: server.to_owned(),
            theme: Cell::new(*theme),
            devtools,
            tell: Box::new(tell),
            browser: RefCell::default(),
            at_home: Cell::new(false),
            address: RefCell::default(),
            notice: RefCell::default(),
            zoom: Cell::new(1.0),
            hangs: RefCell::default(),
            question: Cell::new(0),
            chosen_at: Cell::new(None),
            files: RefCell::default(),
            asks_where: Cell::new(false),
        });
        let before = before(&[bridge::start_script(server, &ENGINE), bridge::bar_script(bridge::ALL, theme, &ENGINE)]);
        let view = View::new(window, bridge::OWN_PAGE, &before, Rc::new(guard.clone()))?;
        Ok(Website { view, guard })
    }
}

impl Page for Website {
    fn open(&self, address: &str) {
        self.guard.address.replace(address.to_owned());
        if self.guard.notice.borrow().is_some() {
            return self.guard.asks_first();
        }
        self.guard.browser(|browser| view::open(browser, address));
    }

    fn notice(&self, html: &str) {
        self.guard.notice.replace(Some(html.to_owned()));
        self.guard.browser(|browser| view::open(browser, &view::own_page(html)));
    }

    fn tell(&self, word: &Word) {
        self.guard.browser(|browser| view::run(browser, &word.script()));
    }

    fn zoom(&self, factor: f64) {
        self.guard.zoom.set(factor);
        self.guard.zooms();
    }

    fn reload(&self) {
        self.guard.browser(ImplBrowser::reload);
    }

    /// Asked for only when the page hangs.
    fn end(&self) {
        if let Some(hangs) = self.guard.hangs.take() {
            hangs.terminate();
        }
    }

    /// Chromium tells how far each of them is by itself, several times a second.
    fn look_at_downloads(&self) {
        for file in self.guard.files.borrow().iter().filter(|file| file.begins.is_none()) {
            self.guard.tell(FromPage::Download { id: file.id.into(), step: Step::Grew { received: file.received, total: file.total } });
        }
    }

    fn focus(&self) {
        if system::is_free(&self.guard.window) {
            self.view.focus();
        }
    }

    /// The page has them already, and every later one hears them when it has drawn its bar (`hears`).
    fn theme(&self, theme: &Theme) {
        self.guard.theme.set(*theme);
    }

    /// What is left comes with the end of the view: the page says goodbye.
    fn leave(&self) {
        for mut file in self.guard.files.take() {
            if let Some(in_chromium) = &file.in_chromium {
                in_chromium.cancel();
            }
            file.leaves_nothing();
        }
        system::end_question(&self.guard.window);
    }
}

/// Decides for Chromium where the website may go and what it gets, asks what it wants to ask, and reports what happens.
struct Guard {
    window: Handle,
    server: String,
    theme: Cell<Theme>,
    devtools: bool,
    tell: Box<dyn Fn(FromPage)>,
    browser: RefCell<Option<Browser>>,
    /// The window shows a page of the server.
    at_home: Cell<bool>,
    /// Where it is, or wants to go.
    address: RefCell<String>,
    /// The app's own page, until the website is there.
    notice: RefCell<Option<String>>,
    zoom: Cell<f64>,
    /// The page doesn't answer. This ends it.
    hangs: RefCell<Option<UnresponsiveProcessCallback>>,
    /// The number of the page's newest question. Nobody waits for the answer to an older one.
    question: Cell<u64>,
    /// When the person has chosen what to share, if Chromium hasn't asked for it since.
    chosen_at: Cell<Option<Instant>>,
    files: RefCell<Vec<Saving>>,
    /// Somebody is being asked where one of them goes.
    asks_where: Cell<bool>,
}

/// A file on its way.
struct Saving {
    id: u32,
    /// Until somebody has said where to.
    begins: Option<File>,
    /// Chromium waits here for the place.
    place: Option<BeforeDownloadCallback>,
    /// Where it grows, and where it goes when it is whole.
    way: Option<(PathBuf, PathBuf)>,
    received: u64,
    total: u64,
    in_chromium: Option<DownloadItemCallback>,
}

impl Saving {
    /// Half a file is no use to anybody.
    fn leaves_nothing(&mut self) {
        if let Some((grows, _)) = self.way.take() {
            // Most of the time Chromium has done it already.
            let _ = fs::remove_file(grows);
        }
    }
}

/// Where a file for this place grows: beside it, under a name that nobody has yet. Nothing is put there: Chromium would take
/// that for somebody else's, and choose another name. `is_taken`: by another one on its way.
fn beside(place: &Path, is_taken: impl Fn(&Path) -> bool) -> PathBuf {
    // A name has room for 255 bytes, and a letter needs up to four.
    let name: String = place.file_name().unwrap_or_default().to_string_lossy().chars().take(60).collect();
    let mut names = (1..100).map(|n| place.with_file_name(format!("{name}.{n}.part")));
    names.find(|path| path.symlink_metadata().is_err() && !is_taken(path)).unwrap_or_else(|| place.to_owned())
}

/// From the choice to Chromium's question for it only two messages go through the computer.
const A_MOMENT: Duration = Duration::from_secs(5);

impl Guard {
    fn tell(&self, what: FromPage) {
        (self.tell)(what);
    }

    fn browser(&self, what: impl FnOnce(&Browser)) {
        let browser = self.browser.borrow().clone();
        if let Some(browser) = browser {
            what(&browser);
        }
    }

    /// Chromium counts in steps, and each is a fifth larger than the one before. It keeps them by server, so a new page may
    /// have another one.
    fn zooms(&self) {
        self.browser(|browser| {
            if let Some(host) = browser.host() {
                host.set_zoom_level(self.zoom.get().ln() / 1.2_f64.ln());
            }
        });
    }

    fn is_server(&self, address: &str) -> bool {
        trust::same_origin(address, &self.server)
    }

    /// Goes where it wants to go as soon as somebody answers there. Until then the app's own page stays, which says what is
    /// wrong: whenever nobody is there, Chromium shows a page of its own for a moment.
    fn asks_first(self: &Rc<Self>) {
        const PATIENCE: Duration = Duration::from_secs(30);
        let (guard, address) = (self.clone(), self.address.borrow().clone());
        let (to, end) = (address.clone(), Instant::now() + PATIENCE);
        let ask = move || asked(&to, PATIENCE, |_| Instant::now() < end);
        event_loop::aside(ask, move |answer| {
            // In the meantime it may have come, or somebody has asked for something else.
            if guard.notice.borrow().is_none() || *guard.address.borrow() != address {
                return;
            }
            let why = match answer {
                Ok((_, status)) => (status >= 500).then_some(Why::Busy(status)),
                Err(error) => why(error),
            };
            match why {
                Some(why) => guard.tell(FromPage::Failed { why, address }),
                None => guard.browser(|browser| view::open(browser, &address)),
            }
        });
    }

    fn has_not_come(&self, why: Why) {
        self.at_home.set(false);
        // An empty page has taken the place of the app's own one, which still says what is wrong.
        if let Some(notice) = self.notice.borrow().clone() {
            self.browser(|browser| view::open(browser, &view::own_page(&notice)));
        }
        self.tell(FromPage::Failed { why, address: self.address.borrow().clone() });
    }

    /// The person has chosen, or changed their mind. Chromium asks for it in a moment, and only that one time the answer
    /// is yes.
    fn shares(&self, source: Option<String>) {
        self.chosen_at.set(source.is_some().then(Instant::now));
        self.browser(|browser| view::share(browser, source.as_deref().unwrap_or_default()));
    }

    /// Asks where the next file goes. Chromium has one dialog at a time, and would take a second one for a no.
    fn ask_where(self: &Rc<Self>) {
        let next = self.files.borrow().iter().find(|file| file.place.is_some()).and_then(|file| Some((file.id, file.begins.as_ref()?.name.clone())));
        let Some((id, name)) = next.filter(|_| !self.asks_where.get()) else { return };
        let guard = self.clone();
        if !system::is_free(&self.window) {
            return later(Duration::from_millis(200), move || guard.ask_where());
        }
        self.asks_where.set(true);
        self.browser(|browser| {
            view::ask_for_a_place(browser, &name, move |to| {
                guard.asks_where.set(false);
                guard.has_a_place(id, to);
                guard.ask_where();
            });
        });
    }

    /// `None`: nobody wants it any more.
    fn has_a_place(&self, id: u32, to: Option<PathBuf>) {
        let mut files = self.files.borrow_mut();
        let is_taken = |path: &Path| files.iter().any(|file| file.way.as_ref().is_some_and(|(grows, _)| grows == path));
        let way = to.map(|to| (beside(&to, is_taken), to));
        let Some(file) = files.iter_mut().find(|file| file.id == id) else { return };
        match (way, file.place.take(), &file.in_chromium) {
            (Some(way), Some(place), _) => {
                view::goes_to(&place, &way.0);
                file.way = Some(way);
            }
            (None, _, Some(in_chromium)) => in_chromium.cancel(),
            _ => {}
        }
    }

    fn file_goes_on(self: &Rc<Self>, coming: Coming, in_chromium: DownloadItemCallback) {
        let id = coming.id;
        let mut files = self.files.borrow_mut();
        let Some(file) = files.iter_mut().find(|file| file.id == id) else { return };
        file.in_chromium = Some(in_chromium);
        let ends = match coming.how {
            // Somebody is asked in the meantime.
            Going::Nowhere => return,
            Going::On => None,
            // Only now it takes the place of another one.
            Going::Complete if !file.way.take().is_some_and(|(grows, to)| fs::rename(grows, to).is_ok()) => Some(downloads::State::Interrupted),
            Going::Complete => Some(downloads::State::Completed),
            Going::Cancelled => Some(downloads::State::Cancelled),
            Going::Interrupted => Some(downloads::State::Interrupted),
        };
        let tell = |step| self.tell(FromPage::Download { id: id.into(), step });
        if let Some(begins) = file.begins.take() {
            self.tell(FromPage::Waits(false));
            tell(Step::Begins(begins));
        }
        (file.received, file.total) = (coming.received, coming.total);
        if let Some(how) = ends {
            file.leaves_nothing();
            tell(Step::Grew { received: file.received, total: file.total });
            tell(Step::Ends(how));
            files.retain(|file| file.id != id);
        }
    }
}

impl Watch for Rc<Guard> {
    fn begins(&self, browser: &Browser) {
        self.browser.replace(Some(browser.clone()));
    }

    fn is_gone(&self) {
        self.browser.take();
    }

    fn may_go(&self, wish: Wish) -> bool {
        let Wish { address, place, clicked, again } = wish;
        if view::is_own(&address) && self.notice.borrow().is_some() {
            // No page can open such an address in the window by itself.
            return true;
        }
        let is_frame = place == Place::Frame;
        let way = trust::way(&address, place, false, &self.server, is_frame || (self.at_home.get() && !again));
        match way {
            Way::Open if is_frame => return true,
            Way::Open => {
                self.address.replace(address);
                // "Try now" on the app's own page.
                let tries = clicked && self.notice.borrow().is_some();
                if tries {
                    self.asks_first();
                }
                return !tries;
            }
            // Without a click a page could open one address after another.
            Way::Leave if clicked => self.tell(FromPage::Leaves(address)),
            Way::Moved => self.tell(FromPage::Moved(address)),
            Way::Servers => self.tell(FromPage::Asks(Ask::Servers)),
            Way::Leave | Way::Save | Way::Nowhere => {}
        }
        false
    }

    /// A new window is never ours, and only a click opens the browser.
    fn wants_a_window(&self, wish: Wish) {
        let way = trust::way(&wish.address, Place::NewWindow, false, &self.server, self.at_home.get());
        if wish.clicked && way == Way::Leave {
            self.tell(FromPage::Leaves(wish.address));
        }
    }

    fn is_there(&self, address: &str, status: u16) {
        // A page may empty the window, and Chromium asks nobody before. Then the website comes back.
        if address == bridge::OWN_PAGE && self.at_home.get() {
            let back = self.address.borrow().clone();
            return self.browser(|browser| view::open(browser, &back));
        }
        self.at_home.set(self.is_server(address));
        self.zooms();
        if !self.at_home.get() {
            return;
        }
        // A server that is just starting answers 502 or 503, and the app has a better page for it.
        if status >= 500 {
            return self.has_not_come(Why::Busy(status));
        }
        self.notice.take();
        self.tell(FromPage::Opened);
    }

    fn has_failed(&self, error: Errorcode, status: u16) {
        // The server has answered with a number and not one word.
        let is_busy = error == Errorcode::HTTP_RESPONSE_CODE_FAILURE;
        if let Some(why) = if is_busy { Some(Why::Busy(status)) } else { why(error) } {
            self.has_not_come(why);
        }
    }

    fn is_elsewhere(&self, address: &str) {
        if self.is_server(address) {
            self.address.replace(address.to_owned());
        }
    }

    fn has_ended(&self) {
        self.at_home.set(false);
        self.hangs.take();
        self.asks_no_more();
        self.tell(FromPage::Ended);
    }

    /// Chromium says more than once that a page hangs, each time with a new way to end it.
    fn is_silent(&self, hangs: Option<UnresponsiveProcessCallback>) {
        let is = hangs.is_some();
        if self.hangs.replace(hangs).is_some() != is {
            self.tell(FromPage::Silent(is));
        }
    }

    fn title(&self, title: String) {
        self.tell(FromPage::Title(title));
    }

    fn fills_the_screen(&self, fills: bool) {
        self.tell(FromPage::FullScreen(fills));
    }

    fn hears(&self, said: &str, from: &str) {
        let origin = if view::is_own(from) { bridge::OWN_PAGE } else { from };
        let Some(ask) = bridge::asked(said, &Sender { origin, main_frame: true }, &self.server) else { return };
        if ask == Ask::TitleBar(TitleBar::IsThere) {
            // A bar is drawn in the colours from the start of the program. They may have changed.
            self.browser(|browser| view::run(browser, &bridge::theme_script(&self.theme.get())));
        }
        self.tell(FromPage::Asks(ask));
    }

    fn wants_to_share(&self, from: &str) {
        if !self.is_server(from) {
            return self.shares(None);
        }
        let (guard, window) = (self.clone(), self.window.clone());
        later(Duration::ZERO, move || system::choose_what_to_share(&window, move |source| guard.shares(source)));
    }

    fn may_have(&self, rights: &[Right], from: &str) -> bool {
        rights.iter().all(|right| trust::allowed(*right, from, &self.server))
    }

    /// Chromium doesn't say which screen or window this is about. But it was named by nobody else than the person
    /// (share.js).
    fn may_see_the_screen(&self, from: &str, main: bool) -> bool {
        main && self.is_server(from) && self.chosen_at.take().is_some_and(|at| at.elapsed() < A_MOMENT)
    }

    fn asks(&self, what: JsdialogType, words: &str, from: &str, answer: JsdialogCallback) -> bool {
        // The website never asks for a text, so Zekktris has no window for that.
        if !self.is_server(from) || what == JsdialogType::PROMPT {
            return false;
        }
        let number = self.question.get() + 1;
        self.question.set(number);
        self.tell(FromPage::Waits(true));
        let (guard, window, words) = (self.clone(), self.window.clone(), words.to_owned());
        let answered = move |yes: bool| {
            if guard.question.get() == number {
                answer.cont(yes.into(), None);
            }
            guard.tell(FromPage::Waits(false));
        };
        later(Duration::ZERO, move || {
            if what == JsdialogType::CONFIRM {
                system::page_asks(window, &words, answered);
            } else {
                system::page_says(window, &words, move || answered(true));
            }
        });
        true
    }

    fn asks_no_more(&self) {
        self.question.set(self.question.get() + 1);
        let window = self.window.clone();
        later(Duration::ZERO, move || system::end_question(&window));
    }

    fn is_at_home(&self) -> bool {
        self.at_home.get()
    }

    fn pressed(&self, key: Key) -> bool {
        self.tell(FromPage::Pressed(key));
        true
    }

    fn may_save(&self, address: &str) -> bool {
        trust::way(address, Place::Frame, true, &self.server, true) == Way::Save
    }

    fn saves(&self, id: u32, name: &str, total: u64, place: BeforeDownloadCallback) -> bool {
        // When the line breaks Chromium may have to begin from the start, and asks as if it were a new one.
        if let Some(file) = self.files.borrow_mut().iter_mut().find(|file| file.id == id) {
            match &file.way {
                Some((grows, _)) => view::goes_to(&place, grows),
                None => file.place = Some(place),
            }
            return true;
        }
        self.tell(FromPage::Waits(true));
        let begins = Some(File { name: name.to_owned(), received: 0, total });
        self.files.borrow_mut().push(Saving { id, begins, place: Some(place), way: None, received: 0, total, in_chromium: None });
        #[cfg(feature = "stand-in")]
        if let Some(chosen) = crate::stand_in::next_place() {
            let is_wanted = chosen.is_some();
            self.has_a_place(id, chosen);
            return is_wanted;
        }
        self.ask_where();
        true
    }

    fn comes(&self, coming: Coming, in_chromium: DownloadItemCallback) {
        self.file_goes_on(coming, in_chromium);
    }

    fn has_tools(&self) -> bool {
        self.devtools
    }
}

/// Why a page didn't come. `None`: nothing is wrong, something else was opened instead, or the guard said no.
fn why(error: Errorcode) -> Option<Why> {
    Some(match error {
        Errorcode::ABORTED => return None,
        Errorcode::INTERNET_DISCONNECTED => Why::Offline,
        Errorcode::SSL_PROTOCOL_ERROR => Why::NotHttps,
        Errorcode::UNSAFE_PORT => Why::Refused,
        Errorcode::NAME_NOT_RESOLVED
        | Errorcode::CONNECTION_REFUSED
        | Errorcode::CONNECTION_CLOSED
        | Errorcode::CONNECTION_RESET
        | Errorcode::CONNECTION_ABORTED
        | Errorcode::CONNECTION_FAILED
        | Errorcode::CONNECTION_TIMED_OUT
        | Errorcode::TIMED_OUT
        | Errorcode::ADDRESS_UNREACHABLE
        | Errorcode::NETWORK_CHANGED
        | Errorcode::EMPTY_RESPONSE => Why::Unreachable,
        it if is_certificate(it) => Why::Certificate,
        other => Why::Other(other.get_raw().into()),
    })
}

/// All numbers of this hundred are about a certificate (`net/base/net_error_list.h` in Chromium).
fn is_certificate(error: Errorcode) -> bool {
    (-299..=-200).contains(&error.get_raw())
}

// ── The app's own small windows ──

/// A page of the app's own in a window of its own. It never goes anywhere, and nobody else speaks here.
pub struct OwnPage {
    view: View,
    browser: There,
}

type There = Rc<RefCell<Option<Browser>>>;

struct Own {
    browser: There,
    hears: Box<dyn Fn(&str)>,
}

impl OwnPage {
    /// `script` runs before those of the page.
    pub fn new(window: &Window, html: &str, script: String, theme: &Theme, hears: impl Fn(&str) + 'static) -> Result<OwnPage, NoChromium> {
        let before = before(&[script, bridge::bar_script(bridge::ONLY_CLOSE, theme, &ENGINE)]);
        let browser = There::default();
        let own = Own { browser: browser.clone(), hears: Box::new(hears) };
        let view = View::new(window, &view::own_page(html), &before, Rc::new(own))?;
        Ok(OwnPage { view, browser })
    }

    pub fn run(&self, script: &str) {
        if let Some(browser) = self.browser.borrow().as_ref() {
            view::run(browser, script);
        }
    }

    pub fn focus(&self) {
        self.view.focus();
    }
}

impl Watch for Own {
    fn begins(&self, browser: &Browser) {
        self.browser.replace(Some(browser.clone()));
    }

    fn is_gone(&self) {
        self.browser.take();
    }

    fn may_go(&self, wish: Wish) -> bool {
        view::is_own(&wish.address)
    }

    fn hears(&self, said: &str, from: &str) {
        if view::is_own(from) {
            (self.hears)(said);
        }
    }
}

/// The one in which somebody chooses a server.
pub struct ServerPage(OwnPage);

impl ServerPage {
    pub fn new(
        window: &Window,
        server: &str,
        moved: Option<&Moved>,
        theme: &Theme,
        tell: impl Fn(ServerAsk) + 'static,
    ) -> Result<ServerPage, NoChromium> {
        let script = bridge::server_script(server, moved, &ENGINE);
        let hears = move |said: &str| {
            if let Some(ask) = bridge::server_asked(said) {
                tell(ask);
            }
        };
        OwnPage::new(window, bridge::SERVER_PAGE, script, theme, hears).map(ServerPage)
    }

    pub fn failed(&self, why: &str) {
        self.0.run(&bridge::failed_to_connect(why));
    }

    pub fn focus(&self) {
        self.0.focus();
    }
}

// ── An address without a page ──

enum Arrives {
    Part(Vec<u8>),
    /// Where it came from in the end, and the server's answer.
    All(Result<(String, u16), Errorcode>),
}

/// Asks an address, without what the website has stored. Not for the main thread. `part` gets what comes, and may say that
/// it is enough. Nothing at all for this long is an answer, too: nobody is there.
pub fn ask_for(address: &str, patience: Duration, part: impl FnMut(&[u8]) -> bool) -> Result<(String, u16), NoReply> {
    asked(address, patience, part).map_err(|error| match why(error) {
        Some(Why::NotHttps) => NoReply::NotHttps,
        Some(Why::Certificate) => NoReply::Certificate,
        _ => NoReply::Unreachable,
    })
}

fn asked(address: &str, patience: Duration, mut part: impl FnMut(&[u8]) -> bool) -> Result<(String, u16), Errorcode> {
    let (send, arrives) = mpsc::channel();
    let (address, running) = (address.to_owned(), Running::default());
    let keeps = running.clone();
    event_loop::on_main(move || begin_to_ask(&address, send, keeps));
    let stop = |why| {
        event_loop::on_main(move || {
            if let Some(request) = take(&running) {
                request.cancel();
            }
        });
        Err(why)
    };
    loop {
        match arrives.recv_timeout(patience) {
            Ok(Arrives::Part(bytes)) if part(&bytes) => {}
            Ok(Arrives::Part(_)) => return stop(Errorcode::ABORTED),
            Ok(Arrives::All(answer)) => return answer,
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => return stop(Errorcode::TIMED_OUT),
        }
    }
}

/// Only the main thread looks into it.
type Running = Arc<Mutex<Option<Urlrequest>>>;

fn take(running: &Running) -> Option<Urlrequest> {
    running.lock().unwrap_or_else(PoisonError::into_inner).take()
}

fn begin_to_ask(address: &str, send: Send<Arrives>, running: Running) {
    let Some(mut request) = request_create() else { return };
    request.set_url(Some(&address.into()));
    use cef::sys::cef_urlrequest_flags_t as Flag;
    request.set_flags(Flag::UR_FLAG_DISABLE_CACHE.0 as c_int | Flag::UR_FLAG_NO_RETRY_ON_5XX.0 as c_int);
    let asks = urlrequest_create(Some(&mut request), Some(&mut Asks::new(send, running.clone())), None);
    *running.lock().unwrap_or_else(PoisonError::into_inner) = asks;
}

wrap_urlrequest_client! {
    struct Asks {
        send: Send<Arrives>,
        running: Running,
    }

    impl UrlrequestClient {
        fn on_download_data(&self, _request: Option<&mut Urlrequest>, data: *const u8, data_length: usize) {
            if data.is_null() {
                return;
            }
            // SAFETY: Chromium gives as many bytes as it says, for as long as this call lasts. They are copied in it.
            let part = unsafe { slice::from_raw_parts(data, data_length) }.to_vec();
            let _ = self.send.send(Arrives::Part(part));
        }

        fn on_request_complete(&self, request: Option<&mut Urlrequest>) {
            let Some(request) = request else { return };
            let answer = request.response().filter(|_| request.request_error() == Errorcode::NONE);
            let answer = answer.map(|it| (CefString::from(&it.url()).to_string(), it.status().try_into().unwrap_or(0)));
            let _ = self.send.send(Arrives::All(answer.ok_or_else(|| request.request_error())));
            mem::drop(take(&self.running));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_says_why_and_a_change_of_mind_is_none() {
        assert_eq!(why(Errorcode::ABORTED), None);
        for (error, says) in [
            (Errorcode::INTERNET_DISCONNECTED, Why::Offline),
            (Errorcode::NAME_NOT_RESOLVED, Why::Unreachable),
            (Errorcode::CONNECTION_REFUSED, Why::Unreachable),
            (Errorcode::SSL_PROTOCOL_ERROR, Why::NotHttps),
            (Errorcode::CERT_COMMON_NAME_INVALID, Why::Certificate),
            (Errorcode::CERT_DATE_INVALID, Why::Certificate),
            (Errorcode::CERT_AUTHORITY_INVALID, Why::Certificate),
            (Errorcode::UNSAFE_PORT, Why::Refused),
            (Errorcode::TOO_MANY_REDIRECTS, Why::Other(-310)),
        ] {
            assert_eq!(why(error), Some(says), "{error:?}");
        }
    }

    #[test]
    fn a_file_grows_beside_its_place_and_takes_nobody_elses_name() {
        let folder = std::env::temp_dir().join(format!("zk-beside-{}", std::process::id()));
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("report.bin.1.part"), "somebody's own").unwrap();
        let (place, second) = (folder.join("report.bin"), folder.join("report.bin.2.part"));
        assert_eq!(beside(&place, |_| false), second);
        assert_eq!(beside(&place, |path| path == second), folder.join("report.bin.3.part"));
        // A disk has room for it, however long the name is.
        fs::write(beside(&folder.join("ü".repeat(127)), |_| false), "").unwrap();
        fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn the_scripts_before_a_page_are_one_function() {
        let all = before(&["first(send);".into(), "second(send);".into()]);
        assert!(all.starts_with("((send) => {\n") && all.ends_with("\n})"));
        assert!(all.find("first(").unwrap() < all.find("second(").unwrap());
    }
}
