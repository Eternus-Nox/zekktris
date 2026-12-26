//! What is answered here, by area. RUST_AREAS says which of them are in use.

mod bots;
mod channels;
mod dms;
mod events;
mod family;
pub mod files;
mod inbox;
mod instance;
mod invites;
mod messages;
mod moderation;
mod people;
mod search;
mod servers;
mod stage;
mod voice;
mod webhooks;

use crate::routes::Route;

pub const ALL: &[(&str, &[Route])] = &[
    ("bots", bots::ROUTES),
    ("channels", channels::ROUTES),
    ("dms", dms::ROUTES),
    ("events", events::ROUTES),
    ("family", family::ROUTES),
    ("files", files::ROUTES),
    ("inbox", inbox::ROUTES),
    ("instance", instance::ROUTES),
    ("invites", invites::ROUTES),
    ("messages", messages::ROUTES),
    ("moderation", moderation::ROUTES),
    ("people", people::ROUTES),
    ("search", search::ROUTES),
    ("servers", servers::ROUTES),
    ("stage", stage::ROUTES),
    ("voice", voice::ROUTES),
    ("webhooks", webhooks::ROUTES),
];

/// The routes of the areas with these names. One that isn't known stays with
/// Node: a setting may be older or newer than this program.
pub fn named(names: &[String]) -> Vec<&'static Route> {
    for name in names {
        if name != "all" && !ALL.iter().any(|(area, _)| area == name) {
            log!(Warn, "RUST_AREAS names an area that isn't there", area = name);
        }
    }
    let wanted = |area: &str| names.iter().any(|name| name == "all" || name == area);
    ALL.iter().filter(|(area, _)| wanted(area)).flat_map(|(_, routes)| *routes).collect()
}
