//! Small windows that want to know something: a question of the program or of the page, and what somebody wants to share.
//! The desktop has windows for questions, but not in the colours of the theme. One is shown at a time, and the others wait.

use super::{colours, is_wayland, sources, waits_for};
use crate::engine::{OWN_BAR, OwnPage};
use crate::frame::dpi::LogicalSize;
use crate::frame::event_loop::{aside, later};
use crate::frame::window::{Handle, Window, WindowBuilder};
use crate::system;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::time::Duration;
use zekktris_desktop::config::Theme;

const QUESTION: &str = include_str!("../../../pages/question.html");
const SHARE: &str = include_str!("../../../pages/share.html");
/// What the page of a question answers.
const YES: &str = "yes";

struct Question {
    /// The window it belongs to.
    of: Handle,
    title: &'static str,
    page: &'static str,
    wide: f64,
    /// What the page shows: its `window.zekktrisAsks`.
    about: Value,
    /// Gets the answer. `None`: whoever was asked has closed the window.
    done: Box<dyn FnOnce(Option<String>)>,
}

/// The page goes before its window.
struct Shown {
    page: OwnPage,
    window: Window,
    asked: Question,
}

thread_local! {
    static WAITING: RefCell<VecDeque<Question>> = const { RefCell::new(VecDeque::new()) };
    static SHOWN: RefCell<Option<Shown>> = const { RefCell::new(None) };
}

// ── What is asked ──

/// What the app itself has to say.
pub fn say(window: Handle, text: &str, done: impl FnOnce() + 'static) {
    question(window, system::split(text), &["OK"], |_| done());
}

pub fn ask(window: Handle, text: &str, done: impl FnOnce(bool) + 'static) {
    question(window, system::split(text), &["Cancel", "OK"], done);
}

/// `alert()` of the page. As in the Electron app, its words have no heading.
pub fn page_says(window: Handle, text: &str, done: impl FnOnce() + 'static) {
    question(window, ("", text), &["OK"], |_| done());
}

/// `confirm()` of the page.
pub fn page_asks(window: Handle, text: &str, done: impl FnOnce(bool) + 'static) {
    question(window, ("", text), &["Cancel", "OK"], done);
}

fn question(of: Handle, (heading, text): (&str, &str), buttons: &[&str], done: impl FnOnce(bool) + 'static) {
    // The window grows with its text, and a page can write without end.
    let text: String = text.chars().take(2_000).collect();
    let about = json!({ "heading": heading, "text": text, "buttons": buttons });
    let done = Box::new(|answer: Option<String>| done(answer.is_some_and(|answer| answer == YES)));
    put(Question { of, title: crate::NAME, page: QUESTION, wide: 420.0, about, done });
}

/// Lets somebody choose a screen or a window. Gives the name by which Chromium knows it.
pub fn choose_what_to_share(of: &Handle, done: impl FnOnce(Option<String>) + 'static) {
    let of = of.clone();
    aside(if is_wayland() { sources::kinds } else { sources::all }, move |sources| {
        put(Question { of, title: "Choose what to share", page: SHARE, wide: 600.0, about: json!(sources), done: Box::new(done) });
    });
}

// ── How it is shown ──

fn put(question: Question) {
    WAITING.with_borrow_mut(|all| all.push_back(question));
    show_next();
}

fn show_next() {
    if SHOWN.with_borrow(Option::is_some) {
        return;
    }
    let Some(asked) = WAITING.with_borrow_mut(VecDeque::pop_front) else { return };
    let theme: Theme = colours();
    let window = WindowBuilder::new()
        .with_owner(&asked.of)
        .with_title(asked.title)
        .with_inner_size(LogicalSize::new(asked.wide, 180.0 + OWN_BAR))
        .with_background_color((0x0a, 0x0f, 0x1c, 0xff))
        .with_resizable(false)
        .with_minimizable(false)
        .with_maximizable(false)
        .make();
    system::dress(&window, &theme);
    let script = format!("window.zekktrisAsks = {{ about: {}, send }};", asked.about);
    match OwnPage::new(&window, asked.page, script, &theme, heard) {
        Ok(page) => {
            waits_for(&asked.of, true);
            SHOWN.set(Some(Shown { page, window, asked }));
        }
        // Chromium makes no page any more: the program is about to end.
        Err(_) => (asked.done)(None),
    }
}

/// What the page says comes in the middle of a call from Chromium, and in there no window may go.
fn heard(said: &str) {
    let Ok(said) = serde_json::from_str::<Value>(said) else { return };
    match said["ask"].as_str() {
        Some("ready") => {
            let high = said["high"].as_f64().unwrap_or(0.0);
            later(Duration::ZERO, move || appear(high));
        }
        Some("answer") => {
            let answer = said["answer"].as_str().map(str::to_owned);
            later(Duration::ZERO, move || finish(answer));
        }
        Some("close") => later(Duration::ZERO, || finish(None)),
        _ => {}
    }
}

/// Only now: the page knows how much room its text takes.
fn appear(high: f64) {
    SHOWN.with_borrow(|shown| {
        let Some(Shown { page, window, asked }) = shown else { return };
        window.set_inner_size(LogicalSize::new(asked.wide, high));
        super::put_before(window, &asked.of);
        window.set_visible(true);
        system::come_forward(window);
        page.focus();
    });
}

fn finish(answer: Option<String>) {
    let Some(Shown { page, window, asked }) = SHOWN.take() else { return };
    // First, or the desktop would give the keyboard to another program.
    waits_for(&asked.of, false);
    drop(page);
    drop(window);
    (asked.done)(answer);
    show_next();
}

/// Takes away the question that hangs on this window, and those that wait for it. The answer is "no".
pub fn end_question(window: &Handle) {
    let of_it = |question: &Question| question.of == *window;
    let waiting = WAITING.with_borrow_mut(|all| {
        let (gone, left) = all.drain(..).partition::<VecDeque<Question>, _>(of_it);
        *all = left;
        gone
    });
    if SHOWN.with_borrow(|shown| shown.as_ref().is_some_and(|shown| of_it(&shown.asked))) {
        finish(None);
    }
    for question in waiting {
        (question.done)(None);
    }
}

/// The window of the question that hangs on this one.
pub fn on(window: &Handle) -> Option<Handle> {
    SHOWN.with_borrow(|shown| shown.as_ref().filter(|shown| shown.asked.of == *window).map(|shown| shown.window.handle()))
}

#[cfg(feature = "stand-in")]
pub mod stand_in {
    use super::*;

    /// What the question on the window says, and its buttons. Once somebody can see it.
    pub fn question(window: &Window) -> Option<(Vec<String>, Vec<String>)> {
        SHOWN.with_borrow(|shown| {
            let Shown { window, asked, .. } = shown.as_ref().filter(|shown| shown.asked.of == window.handle())?;
            let texts = |of: &[&Value]| of.iter().filter_map(|it| it.as_str()).filter(|it| !it.is_empty()).map(str::to_owned).collect();
            let buttons: Vec<&Value> = asked.about["buttons"].as_array()?.iter().collect();
            window.is_visible().then(|| (texts(&[&asked.about["heading"], &asked.about["text"]]), texts(&buttons)))
        })
    }

    pub fn press(window: &Window, title: &str) -> bool {
        let is_there = question(window).is_some_and(|(_, buttons)| buttons.iter().any(|it| it == title));
        if is_there {
            let script = format!("[...document.querySelectorAll('button')].find((it) => it.textContent === {}).click()", json!(title));
            SHOWN.with_borrow(|shown| shown.as_ref().map(|shown| shown.page.run(&script)));
        }
        is_there
    }
}
