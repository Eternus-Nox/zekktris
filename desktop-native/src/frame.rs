//! The windows, and the loop that waits for what happens. On the Mac and on Windows tao has both. On Linux Chromium draws
//! its windows itself and runs the loop. So there the same names stand once more, as many as the program uses, and the
//! rest of it doesn't know the difference.

#[cfg(not(target_os = "linux"))]
pub use tao::{dpi, event, event_loop, window};

#[cfg(target_os = "linux")]
mod chromium;
#[cfg(target_os = "linux")]
pub use chromium::{dpi, event, event_loop, window};
