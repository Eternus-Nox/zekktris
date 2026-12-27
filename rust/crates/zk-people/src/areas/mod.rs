//! What is answered here, by area.

pub mod family;
pub mod people;

use crate::routes::Route;

pub const ALL: &[(&str, &[Route])] = &[
    ("family", family::ROUTES),
    ("people", people::ROUTES),
];
