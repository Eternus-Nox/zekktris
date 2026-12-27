//! Mails that this server sends: about passwords, addresses and guardians. They
//! go through the mail server that whoever runs it has set up. Without one
//! there are none, and whatever needs them says so.

mod letter;
mod smtp;
mod texts;

use crate::outside::Outside;
pub use letter::Mail;
use letter::Letter;
pub use smtp::NotSent;
use smtp::{Client, Server, no};
use std::sync::Arc;
pub use texts::*;

pub struct Settings {
    server: Server,
    from: String,
}

impl Settings {
    /// `None` where no mail server is set up.
    pub fn read(s: &mut zk_core::settings::Settings<impl Fn(&str) -> Option<String>>) -> Option<Settings> {
        let port = s.number("SMTP_PORT", 587, 1, 65_535) as u16;
        let secure = s.text("SMTP_SECURE").is_some_and(|v| v == "true" || v == "1");
        let login = s.text("SMTP_USER").map(|user| (user, s.text("SMTP_PASS").unwrap_or_default()));
        Some(Settings { server: Server { host: s.text("SMTP_HOST")?, port, secure, login }, from: s.text("SMTP_FROM")? })
    }
}

pub struct Mails {
    client: Client,
    from: String,
}

impl Mails {
    pub fn new(settings: Settings, outside: Arc<Outside>) -> Mails {
        Mails { client: Client::new(settings.server, outside), from: settings.from }
    }

    /// For tests: there is no such mail server, so nothing is ever sent.
    #[cfg(any(test, feature = "for-tests"))]
    pub fn nowhere(outside: Arc<Outside>) -> Mails {
        let server = Server { host: "127.0.0.1".into(), port: 1, secure: false, login: None };
        Mails::new(Settings { server, from: "zekktris@example.test".into() }, outside)
    }

    /// Once this is there, the mail server has taken it.
    pub async fn send(&self, to: &str, mail: &Mail) -> Result<(), NotSent> {
        let letter = Letter::new(&self.from, to, mail).ok_or(no("EENVELOPE"))?;
        self.client.send(&letter).await?;
        // To whom stays out of the log.
        log!(Info, "email sent", subject = mail.subject);
        Ok(())
    }
}
