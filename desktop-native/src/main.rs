//! Zekktris for the desktop: a window around the website of one server. This file starts the program and passes on what
//! happens. What to do then stands in `app.rs`, and `program.rs` carries it out.

// Otherwise Windows opens a black window for what is printed.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod engine;
mod frame;
mod program;
#[cfg(feature = "stand-in")]
mod stand_in;
mod system;

use frame::event::{Event as Happened, StartCause, WindowEvent};
use frame::event_loop::EventLoopBuilder;
use program::{Program, Told};
use std::env;
use std::process::ExitCode;
use zekktris_desktop::app::{Event, Start, State};
use zekktris_desktop::config::Settings;
use zekktris_desktop::update::{Version, kept::Kept};
use zekktris_desktop::{arrive, log, once};

const NAME: &str = "Zekktris";
/// Given to a program that takes the place of another one: it waits until that one has ended.
const AGAIN: &str = "--again";
/// The same, when it is a newer version. Windows' installer gives this one alone.
const UPDATED: &str = "--updated";
/// Without showing the window, as at login.
const HIDDEN: &str = "--hidden";
/// The version before this one asks so whether it can run on this computer, before it makes room for it.
const WORKS: &str = "--works";

fn main() -> ExitCode {
    // Chromium starts this program once more for each of its processes. Those end here.
    #[cfg(target_os = "linux")]
    engine::other_processes();
    let given: Vec<String> = env::args().skip(1).collect();
    let is_given = |what: &str| given.iter().any(|a| a == what);
    if is_given(WORKS) {
        return ExitCode::SUCCESS;
    }
    #[cfg(target_os = "linux")]
    {
        // So the app of Electron starts what it has put in its own place, and waits until that ends.
        if env::var_os("APPIMAGE_EXIT_AFTER_INSTALL").is_some() {
            return ExitCode::SUCCESS;
        }
        if is_given(system::SET_UP) {
            return system::set_up_the_sandbox();
        }
        if is_given(system::CHOOSE) {
            return system::show_the_dialog();
        }
    }
    #[cfg(feature = "stand-in")]
    stand_in::only_in_tests();
    let link = given.iter().find(|a| a.starts_with("zekktris:")).cloned();

    let folder = system::data_folder();
    let Some(mut place) = once::first::<system::Door>(&folder, is_given(AGAIN) || is_given(UPDATED)) else {
        // If the other one is just ending, nobody hears this any more.
        let _ = once::hand_over::<system::Door>(&folder, link.as_deref());
        return ExitCode::SUCCESS;
    };
    log::begin(&folder);
    log::add(&format!("Zekktris {} starts: {}, {}", env!("CARGO_PKG_VERSION"), system::about(), env::consts::ARCH));
    system::tidy();
    if let Some(said) = system::before_this_one().and_then(|other| arrive::arrive(&other, &folder)) {
        log::add(&said);
    }
    let settings = Settings::load(&folder);
    #[cfg(target_os = "linux")]
    {
        system::ensure_the_sandbox(&settings.theme);
        engine::begin(&folder, settings.server());
    }
    let start = if is_given(UPDATED) { settings.after_update.clone() } else { Start { hidden: is_given(HIDDEN), link } };
    let mut events = EventLoopBuilder::<Told>::with_user_event().build();
    system::prepare(&mut events, &start);
    let tell = events.create_proxy();
    let called = tell.clone();
    place.listen(move |link| drop(called.send_event(Told::App(Event::Called(link)))));
    #[cfg(feature = "stand-in")]
    stand_in::open_door(tell.clone());

    let mut state = State::new(settings, start);
    #[cfg(not(feature = "stand-in"))]
    let source = zekktris_desktop::update::Source::ours();
    #[cfg(feature = "stand-in")]
    let source = stand_in::source();
    if !source.place.is_empty() {
        let own = Version::own();
        state = state.with_updates(own, Kept::new(&folder).offer(&source, own));
    }
    let mut program = Program::new(state, folder, tell, source, is_given("--devtools"));
    events.run(move |event, target, flow| {
        // Nobody else may start for as long as this runs.
        let _ = &place;
        match event {
            Happened::NewEvents(StartCause::Init) => program.begin(target),
            // Elsewhere a second program comes with the link, and hands it over (once.rs).
            #[cfg(target_os = "macos")]
            Happened::Opened { urls } => {
                for url in urls {
                    program.step(Event::Called(Some(url.into())), target);
                }
            }
            #[cfg(target_os = "macos")]
            Happened::Reopen { .. } => program.step(Event::Called(None), target),
            Happened::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                program.close_asked(window_id, target);
            }
            Happened::UserEvent(Told::App(event)) => program.step(event, target),
            #[cfg(feature = "stand-in")]
            Happened::UserEvent(Told::Door(line)) => stand_in::heard(&line, &mut program, target),
            Happened::MainEventsCleared => program.look(target),
            Happened::LoopDestroyed => program.step(Event::Quit, target),
            _ => {}
        }
        *flow = program.flow();
    });
}
