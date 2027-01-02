//! The program's button in the desktop's dock or bar. Nobody asks for its number: a program tells it to everybody, and the
//! desktops that have a place for it show it, as Ubuntu and KDE do.

use super::x11::X11;
use super::{bus, id, is_wayland, notes, pictures};
use crate::frame::window::Window;
use cef::ImplWindow;
use std::cell::RefCell;
use std::collections::HashMap;
use zbus::zvariant::Value;
use zekktris_desktop::bridge::Icons;

#[derive(Clone, Copy, Default, PartialEq)]
struct Shows {
    unread: u32,
    /// How much of everything that is being saved has come, from 0 to 1.
    part: Option<f64>,
    asks: bool,
}

fn change(how: impl FnOnce(&mut Shows)) {
    thread_local!(static SHOWS: RefCell<Shows> = const { RefCell::new(Shows { unread: 0, part: None, asks: false }) });
    let (before, now) = SHOWS.with_borrow_mut(|shows| {
        let before = *shows;
        how(shows);
        (before, *shows)
    });
    if before != now {
        tell(now);
    }
}

fn tell(shows: Shows) {
    let Some(line) = bus::desktop() else { return };
    let about: HashMap<&str, Value> = HashMap::from([
        ("count", Value::from(i64::from(shows.unread))),
        ("count-visible", Value::from(shows.unread > 0)),
        ("progress", Value::from(shows.part.unwrap_or(0.0))),
        ("progress-visible", Value::from(shows.part.is_some())),
        ("urgent", Value::from(shows.asks)),
    ]);
    let given = (format!("application://{}.desktop", id()), about);
    let _ = line.emit_signal(None::<&str>, "/com/zekktris/desktop", "com.canonical.Unity.LauncherEntry", "Update", &given);
}

pub fn show_unread(_: &Window, count: u32) {
    change(|shows| shows.unread = count);
}

pub fn show_progress(part: Option<f64>) {
    change(|shows| shows.part = part);
}

/// Until somebody comes.
pub fn ask_for_a_look(window: &Window, asks: bool) {
    change(|shows| shows.asks = asks);
    if !is_wayland()
        && let Some(number) = window.handle().on(ImplWindow::window_handle)
    {
        let _ = ask_by_x11(number as u32, asks);
    }
}

/// Besides, every window of X11 has a list of hints, and this is one of them.
fn ask_by_x11(window: u32, asks: bool) -> std::io::Result<()> {
    const URGENT: u32 = 1 << 8;
    let mut line = X11::open()?;
    let name = line.atom("WM_HINTS")?;
    let mut hints: Vec<u32> = line.property(window, name, name).chunks_exact(4).map(|it| super::x11::u32_at(it, 0)).collect();
    hints.resize(9, 0);
    hints[0] = if asks { hints[0] | URGENT } else { hints[0] & !URGENT };
    line.set_property(window, name, name, &hints)?;
    // Only an answer shows that the word before it has arrived.
    line.area(window).map(drop)
}

/// The website's icon, for the window and for the notifications.
pub fn show_icons(window: &Window, icons: &Icons) {
    if let Some(icon) = &icons.window {
        notes::wear(&icon.0);
        wear(window, &icon.0);
    }
}

pub fn wear(window: &Window, icon: &[u8]) {
    window.handle().on(|view| {
        // The large one is for the desktop, the small one for what Chromium draws itself.
        view.set_window_app_icon(pictures::for_a_window(icon).as_mut());
        view.set_window_icon(pictures::for_a_window(icon).as_mut());
    });
}
