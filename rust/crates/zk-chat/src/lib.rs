//! Channels and what is said in them: messages, direct messages, events, what somebody has missed.
//!
//! What it stands on is in zk-app; where it is put in use, in zk-server.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

pub mod areas;
pub mod jobs;

use zk_app::{active, app, attachments, audit, badges, bots, calls, changes, channels, declines, device, dms, events, family, files, form, gates, lists, livekit, locks, mentions, messages, mutes, names, old_passes, open_to, people, perks, pets, pictures, pokes, presence, previews, push, receipts, refusal, request, rights, roles, routes, rules, servers, signin, speaking, store, stored_events, stored_messages, streaks, there, watch_words};
#[cfg(test)]
use zk_app::upload;
