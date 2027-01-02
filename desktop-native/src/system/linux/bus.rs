//! D-Bus, over which the programs of a desktop talk to each other: one line for this person's desktop, one for the whole
//! computer. Either may be missing, and then what goes over it doesn't happen.

use std::sync::OnceLock;
use std::{thread, time::Duration};
use zbus::Message;
use zbus::blocking::connection::Builder;
use zbus::blocking::{Connection, MessageIterator};

/// Whoever is asked is on this same computer. Some of these questions come from the main thread.
const PATIENCE: Duration = Duration::from_secs(2);

pub fn desktop() -> Option<&'static Connection> {
    static LINE: OnceLock<Option<Connection>> = OnceLock::new();
    LINE.get_or_init(|| Builder::session().and_then(|line| line.method_timeout(PATIENCE).build()).ok()).as_ref()
}

pub fn computer() -> Option<&'static Connection> {
    static LINE: OnceLock<Option<Connection>> = OnceLock::new();
    LINE.get_or_init(|| Builder::system().and_then(|line| line.method_timeout(PATIENCE).build()).ok()).as_ref()
}

/// Hears everything that `rule` is about, for as long as the program runs.
pub fn listen(line: &'static Connection, rule: &'static str, heard: impl Fn(&Message) + Send + 'static) {
    thread::spawn(move || {
        let Ok(all) = MessageIterator::for_match_rule(rule, line, None) else { return };
        for message in all.flatten() {
            heard(&message);
        }
    });
}

/// What a signal is called.
pub fn name_of(message: &Message) -> String {
    message.header().member().map(ToString::to_string).unwrap_or_default()
}
