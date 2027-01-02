//! Zekktris for the desktop: a window around the website of one server. This file starts the program and passes on what
//! happens. What to do then stands in `app.rs`, and `program.rs` carries it out.

// Otherwise Windows opens a black window for what is printed.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod engine;
mod program;
#[cfg(feature = "stand-in")]
mod stand_in;
mod system;

use program::{Program, Told};
use std::env;
use tao::event::{Event as FromTao, StartCause, WindowEvent};
use tao::event_loop::EventLoopBuilder;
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

fn main() {
    #[cfg(feature = "stand-in")]
    stand_in::only_in_tests();
    let given: Vec<String> = env::args().skip(1).collect();
    let is_given = |what: &str| given.iter().any(|a| a == what);
    if is_given(WORKS) {
        return;
    }
    let link = given.iter().find(|a| a.starts_with("zekktris:")).cloned();

    let folder = system::data_folder();
    let Some(mut place) = once::first::<system::Door>(&folder, is_given(AGAIN) || is_given(UPDATED)) else {
        // If the other one is just ending, nobody hears this any more.
        let _ = once::hand_over::<system::Door>(&folder, link.as_deref());
        return;
    };
    log::begin(&folder);
    log::add(&format!("Zekktris {} starts: {}, {}", env!("CARGO_PKG_VERSION"), system::about(), env::consts::ARCH));
    system::tidy();
    if let Some(said) = system::before_this_one().and_then(|other| arrive::arrive(&other, &folder)) {
        log::add(&said);
    }
    let mut settings = Settings::load(&folder);
    let start = if is_given(UPDATED) { settings.after_update.clone() } else { Start { hidden: is_given(HIDDEN), link } };
    #[cfg(not(feature = "stand-in"))]
    let source = zekktris_desktop::update::Source::ours();
    #[cfg(feature = "stand-in")]
    let source = stand_in::source();
    let own = Version::own();
    let kept = Kept::new(&folder).offer(&source, own);
    let begun = kept.as_ref().is_some_and(|newer| settings.update.failures(newer.version) > 0);
    if begun && system::is_being_replaced() {
        log::add("opened in the middle of an update: the newer version leads on");
        settings.after_update = start;
        let _ = settings.save(&folder);
        return;
    }
    let mut events = EventLoopBuilder::<Told>::with_user_event().build();
    system::prepare(&mut events, &start);
    let tell = events.create_proxy();
    let called = tell.clone();
    place.listen(move |link| drop(called.send_event(Told::App(Event::Called(link)))));
    #[cfg(feature = "stand-in")]
    stand_in::open_door(tell.clone());

    let mut state = State::new(settings, start);
    if !source.place.is_empty() {
        state = state.with_updates(own, kept, system::is_guarded());
    }
    let mut program = Program::new(state, folder, tell, source, is_given("--devtools"));
    events.run(move |event, target, flow| {
        // Nobody else may start for as long as this runs.
        let _ = &place;
        match event {
            FromTao::NewEvents(StartCause::Init) => program.begin(target),
            FromTao::Opened { urls } => {
                for url in urls {
                    program.step(Event::Called(Some(url.into())), target);
                }
            }
            FromTao::Reopen { .. } => program.step(Event::Called(None), target),
            FromTao::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                program.close_asked(window_id, target);
            }
            FromTao::UserEvent(Told::App(event)) => program.step(event, target),
            #[cfg(feature = "stand-in")]
            FromTao::UserEvent(Told::Door(line)) => stand_in::heard(&line, &mut program, target),
            FromTao::MainEventsCleared => program.look(target),
            FromTao::LoopDestroyed => program.step(Event::Quit, target),
            _ => {}
        }
        *flow = program.flow();
    });
}
