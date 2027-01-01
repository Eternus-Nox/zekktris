//! What bots are told, each at the address that its owner gave
//! (apps/api/src/services/bots.ts).

use crate::app::App;
use crate::rights::who_sees;
use bytes::Bytes;
use hmac::{Hmac, KeyInit as _, Mac as _};
use hyper::header::{ACCEPT, CONTENT_TYPE, HeaderName, USER_AGENT};
use serde::Serialize;
use sha2::Sha256;
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinSet;
use url::Url;
use zk_core::db::{Failed, Query, Type};
use zk_core::hex;
use zk_core::id::Id;
use zk_core::row;

/// For all of it. Nobody tries again.
const PATIENCE: Duration = Duration::from_secs(4);

/// The address of a bot, and the secret it shares with us.
pub struct Door {
    pub address: String,
    pub secret: String,
}

impl Door {
    /// `kind`: what `event` is. A bot knows by the signature that it is from us.
    /// Whether it took it is not our business.
    pub async fn tell(&self, app: &App, kind: &str, event: String) {
        let Ok(address) = Url::parse(&self.address) else { return };
        let mut signature = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).expect("a key of any length");
        signature.update(event.as_bytes());
        let headers = [
            (ACCEPT, "*/*"),
            (CONTENT_TYPE, "application/json"),
            (USER_AGENT, "Zekktris-BotEvents/1.0"),
            (HeaderName::from_static("x-zekktris-event"), kind),
            (HeaderName::from_static("x-zekktris-signature"), &hex::of(&signature.finalize().into_bytes())),
        ];
        app.outside.post(&address, &headers, Bytes::from(event), PATIENCE).await.ok();
    }
}

row! {
    struct Listener { id: Id, address: String, secret: String }
}

/// Whether `bot` works: only as long as its `owner` is a person, and neither of
/// them is banned or gone (apps/api/src/services/botOwner.ts).
#[macro_export]
macro_rules! works {
    () => {
        concat!("bot.is_bot AND NOT owner.is_bot AND ", $crate::active!("bot"), " AND ", $crate::active!("owner"))
    };
}

const LISTENERS: Query = Query {
    name: "bots that listen",
    sql: concat!(
        "
SELECT bot.id, bot.bot_event_url AS address, bot.bot_event_secret AS secret
FROM guild_members member JOIN users bot ON bot.id = member.user_id JOIN users owner ON owner.id = bot.bot_owner_id
WHERE member.guild_id = $1 AND NOT EXISTS (SELECT 1 FROM users author WHERE author.id = $2 AND author.is_bot)
  AND bot.bot_event_url IS NOT NULL AND bot.bot_event_secret IS NOT NULL AND ",
        works!()
    ),
};

/// Tells the bots of a server of a message in a channel that they see. Not of
/// one by a bot: two that answer each other would never stop.
pub async fn hear(app: Arc<App>, guild: Id, channel: Id, author: Id, message: &impl Serialize) -> Result<(), Failed> {
    let db = app.db.connection().await?;
    let bots: Vec<Listener> = db.all(&LISTENERS, [(&guild, Type::INT8), (&author, Type::INT8)]).await?;
    let sees = who_sees(&db, channel, &bots.iter().map(|bot| bot.id).collect::<Vec<_>>()).await?;
    drop(db);
    if sees.is_empty() {
        return Ok(());
    }
    #[derive(Serialize)]
    struct Event<'a, T> {
        r#type: &'static str,
        message: &'a T,
    }
    let kind = "message.create";
    let event = serde_json::to_string(&Event { r#type: kind, message }).map_err(|_| Failed { query: "an event for bots", code: "cannot be written".into() })?;
    let mut under_way = JoinSet::new();
    for Listener { address, secret, .. } in bots.into_iter().filter(|bot| sees.contains(&bot.id)) {
        let Some(secret) = app.sealed.open(&secret) else { continue };
        let (app, event) = (app.clone(), event.clone());
        under_way.spawn(async move { Door { address, secret }.tell(&app, kind, event).await });
    }
    under_way.join_all().await;
    Ok(())
}
