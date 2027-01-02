//! With Wayland no program brings its own window to the front. It needs the desktop's word for that, a text which the desktop
//! gives to whatever somebody has used last: the icon beside the clock, a notification, or Zekktris started once more. With
//! X11 a window simply comes.

use std::env;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// From the click to the window it takes no second. After that, somebody is doing something else.
const COUNTS: Duration = Duration::from_secs(5);

fn word() -> MutexGuard<'static, Option<(String, Instant)>> {
    static WORD: Mutex<Option<(String, Instant)>> = Mutex::new(None);
    WORD.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Any program may say what it likes here, and it goes on to Chromium as a part of a message (engine/cef/start.rs).
fn is_fine(word: &str) -> bool {
    !word.is_empty() && word.len() < 500 && !word.contains(char::is_control)
}

/// It is for the next window that comes to the front.
pub fn given(said: &str) {
    *word() = is_fine(said).then(|| (said.to_owned(), Instant::now()));
}

/// It counts once.
pub fn take() -> Option<String> {
    word().take().filter(|(_, at)| at.elapsed() < COUNTS).map(|(word, _)| word)
}

/// The one with which the desktop has started this program. Some desktops know only the second name.
pub fn of_this_start() -> String {
    let said = ["XDG_ACTIVATION_TOKEN", "DESKTOP_STARTUP_ID"].into_iter().filter_map(|name| env::var(name).ok());
    said.into_iter().find(|word| is_fine(word)).unwrap_or_default()
}
