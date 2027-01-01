//! What is answered here, by area.

pub mod bots;
pub mod files;
pub mod instance;
pub mod invites;
pub mod moderation;
pub mod servers;
pub mod webhooks;

use crate::routes::Route;

pub static ALL: &[(&str, &[Route])] = &[
    ("bots", bots::ROUTES),
    ("files", files::ROUTES),
    ("instance", instance::ROUTES),
    ("invites", invites::ROUTES),
    ("moderation", moderation::ROUTES),
    ("servers", servers::ROUTES),
    ("webhooks", webhooks::ROUTES),
];
