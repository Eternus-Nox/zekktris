//! What those who run the instance see and do, and what else is told about the server itself.
//!
//! What it stands on is in zk-app; where it is put in use, in zk-server.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

pub mod areas;
mod disk;
pub mod jobs;
#[cfg(test)]
mod somebody;
pub mod voice_health;

use zk_app::{addresses, age, backup, calls, download, files, guardians, ids, locks, mail, minor, names, people, refusal, removing, request, routes, rules, sessions, staff, storage};
use zk_core::js;
