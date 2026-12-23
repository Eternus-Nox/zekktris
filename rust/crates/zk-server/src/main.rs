//! The HTTP server of Zekktris.
//!
//! It takes the place of the Node server (apps/api) one route after the other.
//! What it doesn't answer itself yet goes on to Node. rust/docs/server.md has
//! the plan.

#![forbid(unsafe_code)]

#[macro_use(log)]
extern crate zk_core;

mod config;
mod front;
mod pass_on;
mod start;

#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() {
    std::process::exit(start::run());
}
