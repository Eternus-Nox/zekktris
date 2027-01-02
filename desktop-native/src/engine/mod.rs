//! The engine that shows the website, behind one small interface. Nothing outside this folder knows which one it is.
//! What a page does comes back as `FromPage`.

/// The main window's page.
pub trait Page {
    /// Opens an address of the server.
    fn open(&self, address: &str);
    /// Shows a page of the app's own, which can ask for nothing.
    fn notice(&self, html: &str);
    fn run(&self, script: &str);
    fn zoom(&self, factor: f64);
    fn reload(&self);
    /// Ends the page's process. `FromPage::Ended` follows.
    fn end(&self);
    /// `FromPage::Download` follows for every file that is being saved.
    fn look_at_downloads(&self);
    /// What somebody types goes into the page.
    fn focus(&self);
}

#[cfg(target_os = "macos")]
mod webkit;
#[cfg(target_os = "macos")]
pub use webkit::{ServerPage, Website};
#[cfg(windows)]
mod webview2;
#[cfg(windows)]
pub use webview2::{ServerPage, Website};
