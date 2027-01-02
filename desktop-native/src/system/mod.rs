//! What the program asks of the system. Each system has a file with the same functions.

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
pub use mac::*;

#[cfg(not(target_os = "macos"))]
compile_error!("the program doesn't know this system yet: src/system/ has no file for it");
