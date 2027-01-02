//! Accounts: signing up and in, sessions, the second factor, passkeys, one's own account.
//!
//! What it stands on is in zk-app; where it is put in use, in zk-server.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

pub mod areas;
pub mod by_hand;
pub mod first_admin;
pub mod jobs;
mod sign_ins;
#[cfg(test)]
mod somebody;

use zk_app::{active, addresses, age, app, badges, cookies, device, for_staff, guardians, ids, locks, mail, myself, names, of_me, passwords, people, quick_login, refusal, removing, request, routes, rules, sealed, second_factor, sessions, signin, step_up, tokens, words};
#[cfg(test)]
use zk_app::upload;
