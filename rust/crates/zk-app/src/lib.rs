//! What all parts of the HTTP server share: a request from its arrival to its
//! answer, who may do what, what is told to whom, and what goes outside.
//!
//! The routes are in crates of their own (zk-accounts, zk-admin, zk-chat,
//! zk-guilds, zk-people). A change to one of them doesn't make the others compile
//! again, and the compiler needs less memory for each.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

pub mod about;
pub mod addresses;
pub mod age;
pub mod app;
pub mod audit;
pub mod automod;
pub mod backup;
pub mod badges;
pub mod bots;
pub mod calls;
pub mod changes;
pub mod channels;
pub mod config;
pub mod cookies;
pub mod declines;
pub mod device;
pub mod dms;
pub mod download;
pub mod events;
pub mod family;
pub mod files;
pub mod for_staff;
pub mod form;
pub mod front;
pub mod gates;
pub mod greeting;
pub mod guardians;
pub mod here;
pub mod hidden;
pub mod house_rules;
pub mod ids;
pub mod image;
pub mod jobs;
pub mod joining;
pub mod keys;
pub mod lease;
pub mod lists;
pub mod livekit;
pub mod locks;
pub mod mail;
pub mod media;
pub mod mentions;
pub mod messages;
pub mod mutes;
pub mod myself;
pub mod names;
pub mod old_passes;
pub mod outside;
pub mod pass_on;
pub mod passwords;
pub mod people;
pub mod pets;
pub mod pictures;
pub mod pokes;
pub mod presence;
pub mod previews;
pub mod proof;
pub mod push;
pub mod quick_login;
pub mod receipts;
pub mod refusal;
pub mod removing;
pub mod request;
pub mod rights;
pub mod roles;
pub mod routes;
pub mod rules;
#[cfg(any(test, feature = "for-tests"))]
pub mod scene;
pub mod sealed;
pub mod second_factor;
pub mod secrets;
pub mod servers;
pub mod sessions;
pub mod shared;
pub mod signin;
pub mod speaking;
pub mod spots;
pub mod staff;
pub mod step_up;
pub mod storage;
pub mod store;
pub mod streaks;
pub mod stuck;
pub mod tiers;
pub mod tokens;
pub mod turns;
pub mod upload;
pub mod watch_words;
pub mod words;
