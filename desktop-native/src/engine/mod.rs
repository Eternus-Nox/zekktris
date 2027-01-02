//! The engine that shows the website, behind one small interface. Nothing outside this folder knows which one it is.
//! What a page does comes back as `FromPage`.

use zekktris_desktop::bridge::Word;
use zekktris_desktop::config::Theme;

/// The main window's page.
pub trait Page {
    /// Opens an address of the server.
    fn open(&self, address: &str);
    /// Shows a page of the app's own, which can ask for nothing.
    fn notice(&self, html: &str);
    /// `page.js` hears it. It is no click of the person: that may open the browser.
    fn tell(&self, word: &Word);
    fn zoom(&self, factor: f64);
    fn reload(&self);
    /// Ends the page's process. `FromPage::Ended` follows.
    fn end(&self);
    /// `FromPage::Download` follows for every file that is being saved.
    fn look_at_downloads(&self);
    /// What somebody types goes into the page.
    fn focus(&self);
    /// The website has other colours. An engine that draws the bar gives them to the pages that come from now on.
    fn theme(&self, _: &Theme) {}
    /// What the server's website stored here is still needed, the sign-in with it. Said every hour.
    fn still_used(&self) {}
    /// The program ends, and nothing comes after this.
    fn leave(&self) {}
}

#[cfg(target_os = "macos")]
mod webkit;
#[cfg(target_os = "macos")]
pub use webkit::{OWN_BAR, ServerPage, Website};
#[cfg(target_os = "linux")]
mod cef;
#[cfg(target_os = "linux")]
pub use self::cef::{OWN_BAR, OwnPage, ServerPage, Website, ask_for, begin, hear_the_word, other_processes, version};
#[cfg(windows)]
mod webview2;
#[cfg(windows)]
pub use webview2::{OWN_BAR, ServerPage, Website};
