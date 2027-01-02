//! What the program already asks for and Windows doesn't have yet. Each of these does nothing so far.

use std::path::Path;
use tao::window::{UserAttentionType, Window};
use zekktris_desktop::app::Computer;
use zekktris_desktop::bridge::{Icons, Note};
use zekktris_desktop::config::Colour;
use zekktris_desktop::idle::Sample;
use zekktris_desktop::menu::{Choice, Entry};

/// Windows has no menu bar. The keys come from the browser.
pub fn menu_bar(_: impl Fn(Choice) + 'static) {}

/// The icon beside the clock.
pub struct Tray;

impl Tray {
    pub fn new(_: impl Fn(Choice) + 'static) -> Tray {
        Tray
    }

    pub fn fill(&self, _: &[Entry]) {}

    pub fn show_icons(&self, _: &Icons) {}

    pub fn show_unread(&self, _: u32) {}
}

pub struct Notes;

impl Notes {
    pub fn new(_: impl Fn(String) + Send + Sync + 'static) -> Notes {
        Notes
    }

    pub fn show(&self, _: &Note) {}

    pub fn take_back(&self, _: &str) {}
}

/// Which system and which engine this is, for the log.
pub fn about() -> String {
    "Windows".to_owned()
}

/// Shows the log in the program somebody reads such files with.
pub fn open_file(_: &Path) {}

/// Tells of the lock screen and of sleep.
pub fn watch_computer(_: impl Fn(Computer) + 'static) {}

pub fn read_computer() -> Option<Sample> {
    None
}

pub fn stay_awake(_: bool) {}

pub fn colour_the_bar(_: &Window, _: Colour) {}

pub fn show_icons(_: &Window, _: &Icons) {}

/// The button in the taskbar blinks.
pub fn ask_for_a_look(window: &Window, asks: bool) {
    window.request_user_attention(asks.then_some(UserAttentionType::Informational));
}

pub fn starts_at_login() -> Option<bool> {
    None
}

pub fn start_at_login(_: bool) -> bool {
    false
}

/// Here the program is told with `--hidden`.
pub fn started_at_login() -> bool {
    false
}
