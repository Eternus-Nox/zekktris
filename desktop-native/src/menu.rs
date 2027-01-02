//! What stands in the tray's menu. The system draws it, and `app.rs` does what somebody chooses.

use crate::app::Key;
use crate::config::Settings;
use crate::server;

/// What somebody chooses in a menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    /// The main window.
    Open,
    /// Whatever there is to do about a newer version.
    Update,
    /// The window in which somebody chooses a server.
    Servers,
    /// Whether Zekktris starts with the computer.
    StartAtLogin,
    /// Whether closing the window only hides it.
    CloseToTray,
    Quit,
    /// What a key does as well.
    Key(Key),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Entry {
    /// Between two groups.
    Line,
    /// `ticked`: `None` where there is nothing to switch on and off.
    Item { label: String, choice: Choice, ticked: Option<bool> },
}

/// `update`: what there is to say about a newer version, if this app looks for one.
pub fn tray(settings: &Settings, update: Option<String>) -> Vec<Entry> {
    let item = |label: &str, choice| Entry::Item { label: label.to_owned(), choice, ticked: None };
    let switch = |label: &str, on, choice| Entry::Item { label: label.to_owned(), choice, ticked: Some(on) };
    let mut entries = vec![item("Open Zekktris", Choice::Open), item("Reload", Choice::Key(Key::Reload))];
    entries.extend(update.map(|update| item(&update, Choice::Update)));
    entries.extend([
        item(&format!("Change server… ({})", server::host(settings.server())), Choice::Servers),
        Entry::Line,
        switch("Start on login", settings.open_at_login, Choice::StartAtLogin),
        switch("Close to tray", settings.close_to_tray, Choice::CloseToTray),
        Entry::Line,
        item("Quit", Choice::Quit),
    ]);
    entries
}

/// What is said of the tray's picture when the mouse is over it.
pub fn tip(unread: u32) -> String {
    if unread == 0 { "Zekktris".to_owned() } else { format!("Zekktris — {unread} unread") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tray_names_the_server_and_shows_what_is_switched_on() {
        let mut settings = Settings::default();
        settings.choose_server("http://192.168.1.20:5550");
        settings.close_to_tray = false;
        settings.open_at_login = true;
        let lines: Vec<_> = tray(&settings, Some("Check for updates…".into()))
            .into_iter()
            .map(|entry| match entry {
                Entry::Line => "-".to_owned(),
                Entry::Item { label, ticked, .. } => match ticked {
                    Some(on) => format!("{label}: {on}"),
                    None => label,
                },
            })
            .collect();
        assert_eq!(lines, [
            "Open Zekktris",
            "Reload",
            "Check for updates…",
            "Change server… (192.168.1.20:5550)",
            "-",
            "Start on login: true",
            "Close to tray: false",
            "-",
            "Quit",
        ]);
    }

    #[test]
    fn the_tip_counts() {
        assert_eq!([tip(0), tip(3)], ["Zekktris", "Zekktris — 3 unread"]);
    }
}
