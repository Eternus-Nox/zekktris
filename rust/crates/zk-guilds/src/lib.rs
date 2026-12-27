//! Servers and what belongs to them: members, roles, invites, moderation, webhooks, bots, files.
//!
//! What it stands on is in zk-app; where it is put in use, in zk-server.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

pub mod areas;

use zk_app::{active, app, audit, bots, changes, download, family, files, for_staff, gates, joining, lists, locks, mentions, messages, mutes, names, people, refusal, removing, request, rights, roles, routes, rules, servers, signin, spots, store, words};
