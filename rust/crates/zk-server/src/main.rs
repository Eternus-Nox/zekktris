//! The HTTP server of Zekktris.
//!
//! It takes the place of the Node server (apps/api) one route after the other.
//! What it doesn't answer itself yet goes on to Node. rust/docs/server.md has
//! the plan.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

mod areas;
mod checks;
mod jobs;
mod operator;
mod start;
mod watch;

#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() {
    std::process::exit(start::run(std::env::args().skip(1).collect()));
}
