//! People: who they are, their friends, devices and families.
//!
//! What it stands on is in zk-app; where it is put in use, in zk-server.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

pub mod areas;
pub mod jobs;

use zk_app::{addresses, app, badges, changes, family, files, guardians, locks, mail, myself, names, of_me, of_perks, open_to, people, perks, pokes, presence, push, refusal, request, rights, routes, rules, signin, spots, words};
