//! What is answered here, by area.

pub mod family;
pub mod people;

use crate::routes::Route;

pub static ALL: &[(&str, &[Route])] = &[
    ("family", family::ROUTES),
    ("people", people::ROUTES),
];
