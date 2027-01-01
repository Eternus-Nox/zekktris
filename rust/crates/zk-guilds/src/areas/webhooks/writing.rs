//! What a webhook writes (the second half of apps/api/src/routes/webhooks.ts).
//! Whoever has its address may do that: nobody signs in.

use super::cards::{Card, card, that_fit};
use super::{fitting_avatar, must_fit};
use crate::active;
use crate::family::{Limits, limits};
use crate::gates::{self, Said, must_be_allowed};
use crate::guarded;
use crate::mentions::Mentions;
use crate::messages::create::{New, create};
use crate::messages::message;
use crate::mutes::must_not_be_muted;
use crate::names::name;
use crate::refusal::{bad_request, too_often, unauthenticated};
use crate::request::{Answer, Cx, nothing};
use crate::rights::Rights;
use crate::rules::{any_number, list, object, or_null, text};
use serde_json::json;
use std::collections::BTreeSet;
use std::iter::once;
use std::sync::Mutex;
use std::time::Duration;
use zk_core::bus::Audience;
use zk_core::db::{Json, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::{js, row};

/// Counted also for those who only guess at the address.
const AT_ONCE: Limit = Limit { name: "webhook-burst", most: 10, within: Duration::from_secs(5) };
const LATELY: Limit = Limit { name: "webhook-sustained", most: 60, within: Duration::from_secs(60) };

row! {
    struct Webhook {
        channel_id: Id,
        guild_id: Id,
        name: String,
        avatar_url: Option<String>,
        created_by: Option<Id>,
        /// The person behind that, if a bot made it.
        made_by: Option<Id>,
        is_trusted: bool,
    }
}

/// It writes in the name of whoever made it. So it stops with them, and with the
/// person behind a bot, also where a guardian has taken them out.
const WEBHOOK: Query = Query {
    name: "webhook that writes",
    sql: concat!(
        "
SELECT w.channel_id, w.guild_id, w.name, w.avatar_url, w.created_by, coalesce(maker.bot_owner_id, maker.id) AS made_by,
  coalesce(",
        active!("maker"),
        " AND (NOT maker.is_bot OR NOT owner.is_bot AND ",
        active!("owner"),
        "), false) AND NOT EXISTS (SELECT 1 FROM bans WHERE guild_id = w.guild_id AND user_id IN (maker.id, maker.bot_owner_id)) AND NOT EXISTS (
    SELECT 1 FROM child_blocked_guilds b JOIN parent_child_links l ON l.child_id = b.child_id JOIN users child ON child.id = b.child_id
    WHERE b.guild_id = w.guild_id AND b.child_id = coalesce(maker.bot_owner_id, maker.id) AND ",
        guarded!("l", "child"),
        "
      AND NOT EXISTS (SELECT 1 FROM guild_members WHERE guild_id = b.guild_id AND user_id = b.child_id)
  ) AS is_trusted
FROM webhooks w JOIN channels c ON c.id = w.channel_id AND c.deleted_at IS NULL
LEFT JOIN users maker ON maker.id = w.created_by LEFT JOIN users owner ON owner.id = maker.bot_owner_id
WHERE w.id = $1 AND w.token = $2"
    ),
};

pub async fn write(cx: &Cx, (): ()) -> Answer {
    let mut path = cx.path();
    let (id, token) = (path.id("webhookId"), path.text("token", 8..=64));
    path.done()?;
    let mut body = cx.body().await?;
    let content = body.unless_null("content", text(1..=2000));
    let name = body.unless_null("username", name("Username", 1..=80));
    let [avatar, or_else] = ["avatar_url", "avatarUrl"].map(|avatar| body.maybe(avatar, or_null(text(0..=1024))));
    let cards = that_fit(body.unless_null("embeds", list(10, card)).unwrap_or_default());
    let other = Other {
        msg: body.unless_null("msg", text(0..=4000)),
        text: body.unless_null("text", text(0..=4000)),
        title: body.unless_null("title", text(0..=300)),
        monitor: body.unless_null("monitor", object(|monitor| monitor.unless_null("name", text(0..=usize::MAX)))),
        heartbeat: body.unless_null("heartbeat", object(|beat| (beat.unless_null("status", any_number), beat.unless_null("msg", text(0..=usize::MAX))))),
    };
    body.done()?;
    for limit in [AT_ONCE, LATELY] {
        limit.count(&cx.redis, &id.to_string()).await.map_err(too_often)?;
    }
    let content = content.as_deref().map(js::trim).unwrap_or_default().to_owned();
    let content = if content.is_empty() && cards.is_empty() {
        other.says().ok_or_else(|| bad_request("Webhook payload must include `content`, `embeds`, `msg`, or `text`"))?
    } else {
        content
    };

    // Not whether it is the address that is wrong or whoever made it.
    let refused = || unauthenticated("Invalid webhook id or token");
    let db = cx.db.connection().await?;
    let webhook: Webhook = db.one(&WEBHOOK, [(&id, Type::INT8), (&token, Type::TEXT)]).await?.ok_or_else(refused)?;
    let name = match name {
        Some(name) => must_fit(&db, &name).await.map(|()| name)?,
        None => webhook.name,
    };
    let avatar = match avatar.or(or_else) {
        Some(avatar) => avatar.as_deref().map(|url| fitting_avatar(cx, url)).transpose()?.flatten(),
        None => webhook.avatar_url,
    };
    let (guild, channel) = (webhook.guild_id, webhook.channel_id);
    let (by, made_by) = webhook.created_by.zip(webhook.made_by).ok_or_else(|| bad_request("Webhook owner has been removed; recreate this webhook"))?;
    if !webhook.is_trusted {
        return Err(refused());
    }
    must_not_be_muted(&db, by).await.inspect_err(|why| {
        if why.status.as_u16() == 403 && is_news(id) {
            log!(Warn, "a webhook is refused, for whoever made it is muted", webhookId = id, guildId = guild, userId = by);
        }
    })?;
    limits(&db, &[by]).await?.get(&by).map_or(Ok(()), Limits::must_let_write)?;

    let read: Vec<&str> = once(content.as_str()).filter(|text| !text.is_empty()).chain(cards.iter().flat_map(Card::texts)).collect();
    let through = gates::Webhook { id, made_by, links: cards.iter().flat_map(Card::links).collect() };
    let said = Said { guild, channel, by, text: &read.join("\n"), is_a_message: false, nonce: None, through: Some(through) };
    must_be_allowed(&cx.app(), &db, &said).await?;
    let mentions = Mentions::of(&db, &content, channel, Some(guild), Rights::default()).await?;

    let cards = Some(&cards).filter(|cards| !cards.is_empty());
    let more = Json::of(&json!({ "webhook_id": id, "author_override_name": name, "author_override_avatar": avatar, "embeds": cards }));
    let tx = cx.db.begin().await?;
    let written = create(&tx, New { id: cx.ids.next(), channel, by, text: &content, mentions, more, is_a_read: true }).await?;
    tx.commit().await?;
    let written = message(cx, &db, written, Id(0)).await?;
    cx.publish("MESSAGE_CREATE", &Audience::Channel { channel_id: channel, guild_id: Some(guild), but_not: None }, &written);
    nothing()
}

/// What those say who don't know our words: Slack's, and Uptime Kuma's.
struct Other {
    msg: Option<String>,
    text: Option<String>,
    title: Option<String>,
    monitor: Option<Option<String>>,
    heartbeat: Option<(Option<f64>, Option<String>)>,
}

impl Other {
    fn says(self) -> Option<String> {
        let trimmed = |text: Option<String>| text.map(|text| js::trim(&text).to_owned()).filter(|text| !text.is_empty());
        let says = match trimmed(self.msg).or_else(|| trimmed(self.text)) {
            Some(text) => trimmed(self.title).map_or_else(|| text.clone(), |title| format!("**{title}**\n{text}")),
            None if self.monitor.is_none() && self.heartbeat.is_none() => return None,
            None => {
                let name = self.monitor.flatten();
                let (status, why) = self.heartbeat.unwrap_or_default();
                let status = match status {
                    Some(1.0) => "✅ Up",
                    Some(0.0) => "❌ Down",
                    _ => "status update",
                };
                let why = why.filter(|why| !why.is_empty()).map_or_else(String::new, |why| format!(" — {why}"));
                format!("**{}** {status}{why}", name.as_deref().unwrap_or("Monitor"))
            }
        };
        Some(js::cut16(&says, 2000).to_owned())
    }
}

/// Said once: a whole server may rely on it, whose people can't see why it has
/// gone quiet.
fn is_news(webhook: Id) -> bool {
    static SAID: Mutex<BTreeSet<Id>> = Mutex::new(BTreeSet::new());
    let mut said = SAID.lock().expect("never poisoned");
    if said.len() >= 1000 {
        said.clear();
    }
    said.insert(webhook)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_of_each_only_once_that_it_is_refused() {
        assert_eq!([1, 1, 2, 1].map(|webhook| is_news(Id(webhook))), [true, false, true, false]);
        // It doesn't remember more than so many.
        let news = (0..5000).filter(|webhook| is_news(Id(1000 + webhook % 2500))).count();
        assert_eq!(news, 5000);
    }
}
