//! The real-time gateway of Zekktris: every connected app has a WebSocket
//! here, and gets the events of its servers and direct messages over it.
//!
//! The API publishes events on Redis, this service hands them to whoever may
//! see them. It reads the same database and speaks the same protocol as the
//! gateway inside the API, which it can replace and be replaced by at any
//! time. rust/docs has the details.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

mod account;
mod bus;
mod common;
mod config;
mod conn;
mod feed;
mod frame;
mod guilds;
mod health;
mod http;
mod hub;
mod leavers;
mod limits;
mod outbox;
mod person;
mod presence;
mod receipts;
mod refresh;
mod replay;
mod request;
mod shard;
mod signin;
mod start;
mod status;
mod views;
mod ws;

#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() {
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        std::process::exit(i32::from(!start::healthcheck()));
    }
    std::process::exit(start::run());
}
