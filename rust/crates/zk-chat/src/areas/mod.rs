//! What is answered here, by area.

pub mod channels;
pub mod dms;
pub mod events;
pub mod inbox;
pub mod links;
pub mod messages;
pub mod search;
pub mod stage;
pub mod voice;

use crate::routes::Route;

pub static ALL: &[(&str, &[Route])] = &[
    ("channels", channels::ROUTES),
    ("dms", dms::ROUTES),
    ("events", events::ROUTES),
    ("inbox", inbox::ROUTES),
    ("links", links::ROUTES),
    ("messages", messages::ROUTES),
    ("search", search::ROUTES),
    ("stage", stage::ROUTES),
    ("voice", voice::ROUTES),
];
