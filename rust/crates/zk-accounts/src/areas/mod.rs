//! What is answered here, by area.

mod another_device;
mod by_mail;
mod own_account;
mod passkeys;
mod signing_in;
mod signing_up;

use crate::routes::Route;

pub static ALL: &[(&str, &[Route])] = &[
    ("signing-up", signing_up::ROUTES),
    ("signing-in", signing_in::ROUTES),
    ("another-device", another_device::ROUTES),
    ("by-mail", by_mail::ROUTES),
    ("own-account", own_account::ROUTES),
    ("passkeys", passkeys::ROUTES),
];
