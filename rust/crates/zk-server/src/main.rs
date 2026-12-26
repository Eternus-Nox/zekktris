//! The HTTP server of Zekktris.
//!
//! It takes the place of the Node server (apps/api) one route after the other.
//! What it doesn't answer itself yet goes on to Node. rust/docs/server.md has
//! the plan.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

mod about;
mod app;
mod areas;
mod audit;
mod badges;
mod calls;
mod changes;
mod channels;
mod config;
mod dms;
mod download;
mod events;
mod family;
mod files;
mod form;
mod front;
mod here;
mod ids;
mod image;
mod keys;
mod lists;
mod livekit;
mod locks;
mod media;
mod messages;
mod mutes;
mod names;
mod outside;
mod pass_on;
mod people;
mod pets;
mod pictures;
mod pokes;
mod proof;
mod push;
mod receipts;
mod refusal;
mod request;
mod rights;
mod routes;
mod rules;
mod servers;
mod signin;
mod spots;
mod start;
mod store;
mod stuck;
mod turns;
mod upload;
mod watch_words;
mod words;

#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() {
    std::process::exit(start::run());
}
