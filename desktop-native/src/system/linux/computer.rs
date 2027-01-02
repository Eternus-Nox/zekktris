//! What the whole computer does: whether somebody uses it, and whether its screen can be seen.

use super::x11::X11;
use super::{bus, is_wayland};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use zbus::blocking::Connection;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};
use zekktris_desktop::app::Computer;
use zekktris_desktop::idle::Sample;

const SESSIONS: &str = "org.freedesktop.login1";
const SESSIONS_AT: &str = "/org/freedesktop/login1";

/// The computer says that this person's session is locked.
static LOCKED: AtomicBool = AtomicBool::new(false);
/// The desktop shows its locked screen, or a screen saver.
static COVERED: AtomicBool = AtomicBool::new(false);

/// A look at the computer.
pub fn read_computer() -> Option<Sample> {
    // Where nobody knows how long it is, the website still notices whether somebody does anything in the window.
    let untouched = if is_wayland() { untouched_on_wayland() } else { untouched_on_x11() }.unwrap_or(0);
    Some(Sample { untouched, locked: is_hidden() })
}

fn is_hidden() -> bool {
    LOCKED.load(Ordering::SeqCst) || COVERED.load(Ordering::SeqCst)
}

fn untouched_on_x11() -> Option<u64> {
    thread_local!(static LINE: RefCell<Option<X11>> = const { RefCell::new(None) });
    LINE.with_borrow_mut(|line| {
        if line.is_none() {
            *line = X11::open().ok();
        }
        let untouched = line.as_mut()?.untouched();
        if untouched.is_none() {
            *line = None;
        }
        untouched.map(|it| it.as_secs())
    })
}

/// Wayland has no word for it that every desktop knows. This one is GNOME's.
fn untouched_on_wayland() -> Option<u64> {
    const NAME: &str = "org.gnome.Mutter.IdleMonitor";
    let answer = bus::desktop()?.call_method(Some(NAME), "/org/gnome/Mutter/IdleMonitor/Core", Some(NAME), "GetIdletime", &()).ok()?;
    answer.body().deserialize::<u64>().ok().map(|ms| ms / 1_000)
}

/// Hears of it at once. A look from time to time would find most of it, only later.
pub fn watch_computer(tell: impl Fn(Computer) + Send + Sync + 'static) {
    static TELL: Mutex<Option<Box<dyn Fn(Computer) + Send + Sync>>> = Mutex::new(None);
    /// Both threads come here. Only the first of two words for the same thing counts.
    fn says(which: &AtomicBool, is: bool) {
        let Ok(tell) = TELL.lock() else { return };
        let before = is_hidden();
        which.store(is, Ordering::SeqCst);
        if let Some(tell) = tell.as_ref().filter(|_| before != is_hidden()) {
            tell(if is { Computer::Locked } else { Computer::Unlocked(Some(just_now())) });
        }
    }
    fn sleeps(is: bool) {
        if let Ok(Some(tell)) = TELL.lock().as_deref() {
            tell(if is { Computer::Asleep } else { Computer::Awake(Some(just_now())) });
        }
    }
    if let Ok(mut place) = TELL.lock() {
        *place = Some(Box::new(tell));
    }
    if let Some(line) = bus::computer() {
        bus::listen(line, "type='signal',interface='org.freedesktop.login1.Manager',member='PrepareForSleep'", |message| {
            if let Ok(is) = message.body().deserialize::<bool>() {
                sleeps(is);
            }
        });
        if let Some(session) = session(line) {
            LOCKED.store(locked(line, &session).unwrap_or(false), Ordering::SeqCst);
            let rule = "type='signal',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',\
                        path_namespace='/org/freedesktop/login1/session'";
            bus::listen(line, rule, move |message| {
                let of = message.header().path().is_some_and(|path| path.as_str() == session.as_str());
                if of && let Some(is) = lock_in(message).or_else(|| locked(line, &session)) {
                    says(&LOCKED, is);
                }
            });
        }
    }
    if let Some(line) = bus::desktop() {
        // Each desktop has its own name before this, and they all mean the same.
        bus::listen(line, "type='signal',member='ActiveChanged'", |message| {
            let of = message.header().interface().is_some_and(|name| name.ends_with(".ScreenSaver"));
            if of && let Ok(is) = message.body().deserialize::<bool>() {
                says(&COVERED, is);
            }
        });
    }
}

/// Whoever unlocks the screen or wakes the computer has just touched it.
fn just_now() -> Sample {
    Sample { untouched: 0, locked: is_hidden() }
}

/// This person's session on the screen. A program that the desktop has started doesn't belong to one by itself.
fn session(line: &Connection) -> Option<OwnedObjectPath> {
    let of_me = format!("{SESSIONS_AT}/user/self");
    let answer = property(line, &of_me, "org.freedesktop.login1.User", "Display")?;
    let (_, path): (String, OwnedObjectPath) = answer.try_into().ok()?;
    Some(path)
}

fn locked(line: &Connection, session: &OwnedObjectPath) -> Option<bool> {
    property(line, session.as_str(), "org.freedesktop.login1.Session", "LockedHint")?.try_into().ok()
}

fn property(line: &Connection, of: &str, interface: &str, name: &str) -> Option<OwnedValue> {
    let answer = line.call_method(Some(SESSIONS), of, Some("org.freedesktop.DBus.Properties"), "Get", &(interface, name));
    answer.ok()?.body().deserialize().ok()
}

/// What the message itself says about it. It may say no more than that something has changed.
fn lock_in(message: &zbus::Message) -> Option<bool> {
    let body = message.body();
    let (_, changed, _): (String, HashMap<String, OwnedValue>, Vec<String>) = body.deserialize().ok()?;
    changed.get("LockedHint")?.try_into().ok()
}

/// Chromium keeps the computer awake by itself for as long as a page is in a call.
pub fn stay_awake(_: bool) {}
