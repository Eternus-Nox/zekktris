//! Carries out what `app.rs` decides: the windows, the pages in them, and the questions to the web.

use crate::engine::{OWN_BAR, Page, ServerPage, Website};
use crate::frame::dpi::LogicalSize;
use crate::frame::event_loop::{ControlFlow, EventLoopProxy, EventLoopWindowTarget};
use crate::frame::window::{Fullscreen, ProgressBarState, ProgressState, RGBA, Window, WindowBuilder, WindowId};
use crate::system::{self, Notes, Tray};
use crate::NAME;
use std::{path::PathBuf, sync::Arc, thread, time::Duration, time::Instant};
use zekktris_desktop::app::{Computer, Do, Event, State, Window as Seen};
use zekktris_desktop::bridge::{Moved, ServerAsk};
use zekktris_desktop::config::{self, Bounds, SMALLEST, Settings};
use zekktris_desktop::downloads::Bar;
use zekktris_desktop::update::{Source, Version, kept::Kept, when};
use zekktris_desktop::{Ms, log, server};

/// What a window shows before its page does: the website's own background.
const BACKGROUND: RGBA = (0x0e, 0x14, 0x22, 0xff);

/// What reaches the event loop from the engine and from other threads.
pub enum Told {
    App(Event),
    /// A line from the script that drives a test.
    #[cfg(feature = "stand-in")]
    Door(String),
}

type Target = EventLoopWindowTarget<Told>;

pub struct Program {
    state: State,
    folder: PathBuf,
    tell: EventLoopProxy<Told>,
    source: Arc<Source>,
    devtools: bool,
    began: Instant,
    tray: Option<Tray>,
    notes: Option<Notes>,
    main: Option<Main>,
    servers: Option<Servers>,
    /// The window leaves the full screen first.
    hides: bool,
    ends: bool,
}

/// In both, the page goes before its window.
pub struct Main {
    pub page: Website,
    pub window: Window,
}

pub struct Servers {
    pub page: ServerPage,
    pub window: Window,
}

impl Program {
    pub fn new(state: State, folder: PathBuf, tell: EventLoopProxy<Told>, source: Source, devtools: bool) -> Program {
        let (source, began) = (Arc::new(source), Instant::now());
        let (tray, notes, main, servers) = (None, None, None, None);
        Program { state, folder, tell, source, devtools, began, tray, notes, main, servers, hides: false, ends: false }
    }

    fn now(&self) -> Ms {
        self.began.elapsed().as_millis() as Ms
    }

    pub fn begin(&mut self, target: &Target) {
        let tell = self.tell.clone();
        let chosen = move |choice| drop(tell.send_event(Told::App(Event::Chosen(choice))));
        system::menu_bar(chosen.clone());
        self.tray = Some(Tray::new(chosen));
        let tell = self.tell.clone();
        self.notes = Some(Notes::new(move |key| drop(tell.send_event(Told::App(Event::Clicked(key))))));
        let tell = self.tell.clone();
        system::watch_computer(move |what| drop(tell.send_event(Told::App(Event::Computer(what)))));
        if let Some(is) = system::starts_at_login() {
            self.step(Event::StartsAtLogin(is), target);
        }
        if system::started_at_login() {
            self.step(Event::StartedAtLogin, target);
        }
        self.step(Event::Ready(target.available_monitors().map(system::screen).collect()), target);
    }

    pub fn step(&mut self, event: Event, target: &Target) {
        // The loop says "quit" when it is over, because the system can end it too. If it was us, everything is done.
        if self.ends {
            return;
        }
        if let Some(words) = log::event(&event) {
            log::add(&words);
        }
        for order in self.state.step(event, self.now()) {
            if let Some(words) = log::order(&order) {
                log::add(words);
            }
            #[cfg(feature = "stand-in")]
            crate::stand_in::saw(&order);
            self.carry_out(order, target);
        }
    }

    pub fn close_asked(&mut self, which: WindowId, target: &Target) {
        if self.servers.as_ref().is_some_and(|it| it.window.id() == which) {
            self.step(Event::ServerWindow(ServerAsk::Close), target);
        } else {
            self.step(Event::Window(Seen::CloseAsked), target);
        }
    }

    /// After everything that happened: has anything changed, is anything due? There may be no window yet.
    pub fn look(&mut self, target: &Target) {
        self.look_at_the_window(target);
        if self.state.wake_at() <= self.now() {
            self.step(Event::Time, target);
        }
    }

    /// Where is it, and can it be seen? `app.rs` leaves out what hasn't changed, so nobody has to know which events of
    /// which system tell of it.
    fn look_at_the_window(&mut self, target: &Target) {
        let Some(Main { window, .. }) = &self.main else { return };
        let fills_the_screen = window.fullscreen().is_some();
        if self.hides && !fills_the_screen {
            self.hides = false;
            window.set_visible(false);
        }
        let shown = window.is_visible() && !window.is_minimized();
        let closed = !window.is_visible() && !window.is_minimized();
        let in_front = window.is_focused();
        let placed = Seen::Placed { bounds: bounds(window), maximized: window.is_maximized() };
        self.step(Event::Window(Seen::Shown(shown)), target);
        self.step(Event::Window(Seen::Closed(closed)), target);
        self.step(Event::Window(Seen::InFront(in_front)), target);
        if shown && !fills_the_screen {
            self.step(Event::Window(placed), target);
        }
    }

    pub fn flow(&self) -> ControlFlow {
        if self.ends { ControlFlow::Exit } else { ControlFlow::WaitUntil(self.began + Duration::from_millis(self.state.wake_at())) }
    }

    fn carry_out(&mut self, order: Do, target: &Target) {
        match order {
            Do::MakeWindow { bounds, maximized, zoom } => self.main = Some(self.make(bounds, maximized, zoom, target)),
            #[cfg(feature = "stand-in")]
            Do::Open(address) if !crate::stand_in::is_here(&address) => {}
            Do::Open(address) => self.page(|page| page.open(&address)),
            Do::Notice(html) => self.page(|page| page.notice(&html)),
            Do::Tell(word) => self.page(|page| page.tell(&word)),
            Do::Reload => self.page(Page::reload),
            Do::EndPage => self.page(Page::end),
            Do::LookAtDownloads => self.page(Page::look_at_downloads),
            Do::StillUsed => self.page(Page::still_used),
            Do::Show => self.show(),
            Do::Hide => self.hide(),
            Do::Minimize => self.window(|window| window.set_minimized(true)),
            Do::Maximize(is) => self.window(|window| window.set_maximized(is)),
            Do::Pull(edge) => self.window(|window| system::pull(window, edge)),
            Do::FullScreen(fills) => self.window(|window| window.set_fullscreen(fills.then_some(Fullscreen::Borderless(None)))),
            Do::Zoom(factor) => self.page(|page| page.zoom(factor)),
            Do::Outside(address) => system::open_outside(&address),
            Do::ServerWindow(moved) => self.show_servers(moved.as_ref(), target),
            Do::CloseServerWindow => {
                // First, or Windows would give the keyboard to another program.
                self.window(|window| system::waits(window, false));
                self.servers = None;
            }
            Do::ServerFailed(why) => {
                if let Some(servers) = &self.servers {
                    servers.page.failed(&why);
                }
            }
            Do::OpenLog => system::open_file(&log::file(&self.folder)),
            Do::Find(typed) => self.meanwhile(move || Event::Found(server::find(&typed, &system::get))),
            Do::Check(origin) => self.meanwhile(move || {
                Event::Checked(server::ask(&origin, &system::get).is_ok_and(|answered| answered == origin))
            }),
            Do::Bar(bar) => self.show_bar(bar),
            Do::Tray(entries) => self.tray(|tray| tray.fill(&entries)),
            Do::StartAtLogin(on) => self.step(Event::StartsAtLogin(system::start_at_login(on)), target),
            Do::Title(title) => self.window(|window| system::show_title(window, &title)),
            Do::Unread(count) => {
                self.window(|window| system::show_unread(window, count));
                self.tray(|tray| tray.show_unread(count));
            }
            Do::AskForALook(asks) => self.window(|window| system::ask_for_a_look(window, asks)),
            Do::Notify(note) => self.notes(|notes| notes.show(&note)),
            Do::TakeBack(key) => self.notes(|notes| notes.take_back(&key)),
            Do::Icons(icons) => {
                self.window(|window| system::show_icons(window, &icons));
                self.tray(|tray| tray.show_icons(&icons));
            }
            Do::Theme(theme) => {
                self.window(|window| system::colour(window, &theme));
                self.page(|page| page.theme(&theme));
            }
            Do::LookForUpdate => {
                let source = self.source.clone();
                self.meanwhile(move || Event::Update(when::Event::Found(source.look(&system::get, Version::own()))));
            }
            Do::Fetch(offer) => {
                let kept = Kept::new(&self.folder);
                self.meanwhile(move || {
                    let fetched = kept.fetch(&offer, system::fetch);
                    Event::Update(when::Event::Fetched(fetched.inspect_err(|why| log::add(&format!("it didn't come: {why}"))).is_ok()))
                });
            }
            Do::Take(offer) => {
                let kept = Kept::new(&self.folder);
                self.meanwhile(move || match kept.program(&offer).and_then(|program| system::take(&program, offer.version)) {
                    Ok(()) => Event::Quit,
                    Err(why) => {
                        log::add(&format!("it couldn't take over: {why}"));
                        kept.clear();
                        Event::Update(when::Event::Failed)
                    }
                });
            }
            Do::AskToUpdate(text) => self.window(|window| {
                let tell = self.tell.clone();
                system::ask(system::handle(window), &text, move |yes| {
                    if yes {
                        let _ = tell.send_event(Told::App(Event::Update(when::Event::Agreed)));
                    }
                });
            }),
            Do::Say(text) => self.window(|window| system::say(system::handle(window), &text, || {})),
            Do::ReadComputer => self.step(Event::Computer(Computer::Is(system::read_computer())), target),
            Do::StayAwake(stays) => system::stay_awake(stays),
            Do::LeaveOut(is) => self.window(|window| system::leave_out(window, is)),
            Do::Save => {
                if let Err(error) = self.state.settings.save(&self.folder) {
                    log::add(&format!("the settings couldn't be written: {error}"));
                }
            }
            Do::StartAgain { hidden } => {
                let given: &[&str] = if hidden { &[crate::AGAIN, crate::HIDDEN] } else { &[crate::AGAIN] };
                if let Err(error) = system::start_again(given) {
                    log::add(&format!("it couldn't start again: {error}"));
                }
                self.end();
            }
            Do::Quit => self.end(),
        }
    }

    /// Everything that has to happen before the end happens here: if it was the system that ended the program, nothing
    /// of it runs afterwards.
    fn end(&mut self) {
        self.page(Page::leave);
        // tao drops nothing either, and Windows would leave the icon beside the clock.
        self.tray = None;
        self.ends = true;
    }

    fn page(&self, f: impl FnOnce(&Website)) {
        if let Some(main) = &self.main {
            f(&main.page);
        }
    }

    fn window(&self, f: impl FnOnce(&Window)) {
        if let Some(main) = &self.main {
            f(&main.window);
        }
    }

    fn tray(&self, f: impl FnOnce(&Tray)) {
        if let Some(tray) = &self.tray {
            f(tray);
        }
    }

    fn notes(&self, f: impl FnOnce(&Notes)) {
        if let Some(notes) = &self.notes {
            f(notes);
        }
    }

    fn make(&self, bounds: Bounds, maximized: bool, zoom: f64, target: &Target) -> Main {
        let size = bounds.size;
        let Settings { theme, .. } = &self.state.settings;
        let builder = system::framed(WindowBuilder::new())
            .with_title(NAME)
            .with_inner_size(LogicalSize::new(size.width, size.height))
            // On a very small screen even the smallest size gives way.
            .with_min_inner_size(LogicalSize::new(size.width.min(SMALLEST.width), size.height.min(SMALLEST.height)))
            .with_maximized(maximized)
            .with_background_color(BACKGROUND)
            .with_visible(false)
            .with_focused(false);
        let window = builder.build(target).expect("the system makes a window");
        system::dress(&window, theme);
        // Only now: the builder would take it for the place of what is inside, and the window would climb a little with
        // every start.
        put(&window, bounds);
        // Windows forgets it when the window gets a place.
        if cfg!(windows) && maximized {
            window.set_maximized(true);
        }
        #[cfg(feature = "stand-in")]
        crate::stand_in::unseen(&window);
        let tell = self.tell.clone();
        let tell = move |what| drop(tell.send_event(Told::App(Event::Page(what))));
        let server = self.state.settings.server();
        let page = Website::new(&window, server, theme, self.devtools, tell).unwrap_or_else(system::no_web_view);
        page.zoom(zoom);
        Main { page, window }
    }

    fn show(&mut self) {
        self.hides = false;
        let Some(Main { page, window }) = &self.main else { return };
        // A screen may have gone while nobody saw the window.
        let is = bounds(window);
        let place = config::place(is, &window.available_monitors().map(system::screen).collect::<Vec<_>>());
        if place != is && !window.is_visible() {
            put(window, place);
        }
        window.set_visible(true);
        window.set_minimized(false);
        system::come_forward(window);
        page.focus();
    }

    fn hide(&mut self) {
        let Some(Main { window, .. }) = &self.main else { return };
        self.hides = system::leaves_the_full_screen_first(window);
        if !self.hides {
            window.set_visible(false);
        }
    }

    fn show_servers(&mut self, moved: Option<&Moved>, target: &Target) {
        // It belongs to the big window. But if the server has moved, there is nothing to see in that one.
        let big = self.main.as_ref().map(|main| &main.window).filter(|_| moved.is_none());
        if self.servers.is_none() {
            let Settings { theme, .. } = &self.state.settings;
            let window = system::dialog_of(big, system::framed(WindowBuilder::new()))
                .with_title("Server")
                .with_inner_size(LogicalSize::new(460.0, 440.0 + OWN_BAR))
                .with_resizable(false)
                .with_minimizable(false)
                .with_maximizable(false)
                .with_background_color(BACKGROUND)
                .with_visible(false)
                .with_focused(false)
                .build(target)
                .expect("the system makes a window");
            system::dress(&window, theme);
            system::put_in_the_middle(&window, big);
            #[cfg(feature = "stand-in")]
            crate::stand_in::unseen(&window);
            let tell = self.tell.clone();
            let tell = move |ask| drop(tell.send_event(Told::App(Event::ServerWindow(ask))));
            let server = self.state.settings.server();
            let page = ServerPage::new(&window, server, moved, theme, tell).unwrap_or_else(system::no_web_view);
            self.servers = Some(Servers { page, window });
        }
        if let Some(Servers { page, window }) = &self.servers {
            window.set_visible(true);
            system::come_forward(window);
            page.focus();
            if let Some(big) = big {
                system::waits(big, true);
            }
        }
    }

    fn show_bar(&self, bar: Bar) {
        let Some(Main { window, .. }) = &self.main else { return };
        let (state, progress) = match bar {
            Bar::None => (ProgressState::None, None),
            Bar::Unknown => (ProgressState::Indeterminate, Some(100)),
            Bar::Part(part) => (ProgressState::Normal, Some((part * 100.0) as u64)),
        };
        window.set_progress_bar(ProgressBarState { state: Some(state), progress, desktop_filename: None });
    }

    /// For what takes a while. The window goes on, and hears of the end.
    fn meanwhile(&self, work: impl FnOnce() -> Event + Send + 'static) {
        let tell = self.tell.clone();
        thread::spawn(move || drop(tell.send_event(Told::App(work()))));
    }

    /// What a test looks at and drives.
    #[cfg(feature = "stand-in")]
    pub fn parts(&self) -> (Option<&Main>, Option<&Servers>) {
        (self.main.as_ref(), self.servers.as_ref())
    }

    #[cfg(feature = "stand-in")]
    pub fn the_tray(&self) -> Option<&Tray> {
        self.tray.as_ref()
    }
}

fn put(window: &Window, Bounds { at, size }: Bounds) {
    window.set_inner_size(LogicalSize::new(size.width, size.height));
    match at {
        Some(at) => system::put_at(window, at),
        None => system::put_in_the_middle(window, None),
    }
}

fn bounds(window: &Window) -> Bounds {
    Bounds { at: system::place_of(window), size: system::inner_size(window) }
}
