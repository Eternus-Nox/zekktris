//! The rules of the desktop app, without a window: nothing here knows which system or which engine it runs on. The
//! program itself is `main.rs`, the engines are in `engine/`, the systems in `system/`.

/// Milliseconds since the program began. Only differences count.
pub type Ms = u64;

pub mod app;
pub mod arrive;
pub mod bridge;
pub mod config;
pub mod downloads;
pub mod idle;
pub mod log;
pub mod menu;
pub mod notice;
pub mod once;
pub mod server;
pub mod title;
pub mod trust;
pub mod update;
