//! What everyone has to get past who says something in a server, in whatever
//! way (apps/api/src/services/messageGates.ts).

use crate::app::App;
use crate::audit::Deed;
use crate::automod::broken_by;
use crate::house_rules::{count, must_be_decent, take_back};
use crate::refusal::{Refusal, forbidden, stopped_by, too_often};
use crate::rights::{ATTACH_FILES, Place, SEND_MESSAGES, must_be_free_to_talk};
use crate::servers::{end_calls, member, time_out};
use hyper::StatusCode;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

/// Something that others get to read in a channel.
pub struct Said<'a> {
    pub guild: Id,
    pub channel: Id,
    pub by: Id,
    pub text: &'a str,
    /// Not a title or the like: those may say the same as before.
    pub is_a_message: bool,
    /// The token it is sent with. If it is there with that already, it isn't
    /// said for the second time.
    pub nonce: Option<&'a str>,
    pub through: Option<Webhook<'a>>,
}

/// It says something in the name of whoever made it.
pub struct Webhook<'a> {
    pub id: Id,
    /// The person behind that, if a bot made it.
    pub made_by: Id,
    /// Where its cards lead to.
    pub links: Vec<&'a str>,
}

/// Whether the rules of the site and of the server let it pass.
pub async fn must_be_allowed(app: &Arc<App>, db: &Connection, said: &Said<'_>) -> Result<(), Refusal> {
    let watched = must_be_decent(app, db, said).await?;
    let broken = broken_by(app, db, said).await?;
    // Not before: a text that there was no time to look at comes again.
    if let Some(watched) = watched {
        watched.tell(app, said);
    }
    let Some(rule) = broken else { return Ok(()) };
    let is_timed_out = match rule.timeout_seconds {
        Some(seconds @ 1..) if rule.action == "block_and_timeout" && said.through.is_none() => silence(app, db, said, seconds).await,
        _ => false,
    };
    let start = js::cut16(said.text, 80);
    let snippet = if start.len() < said.text.len() { format!("{start}…") } else { start.to_owned() };
    let mut changes = json!({
        "ruleName": rule.name,
        "ruleType": rule.kind,
        "snippet": snippet,
        "channelId": said.channel,
        "timeoutApplied": is_timed_out,
        "action": rule.action,
    });
    if let Some(webhook) = &said.through {
        changes["webhookId"] = json!(webhook.id);
    }
    let deed = Deed { guild: said.guild, by: Some(said.by), what: "automod.rule_triggered", to: ("automod_rule", Some(rule.id)), changes };
    if let Err(why) = deed.note(app, db).await {
        log!(Error, "a broken rule is not in the audit log", guildId = said.guild, err = why.to_string());
    }
    if rule.only_notes() { Ok(()) } else { Err(stopped_by(&rule.name, is_timed_out)) }
}

/// Whether they were timed out. The text is stopped, whatever becomes of this.
async fn silence(app: &Arc<App>, db: &Connection, Said { guild, by, .. }: &Said<'_>, seconds: i32) -> bool {
    let until = Millis(Millis::now().0 + i64::from(seconds) * 1000);
    let set = time_out(app, *by, *guild, *by, Some(until)).await;
    let is_set = set.is_ok();
    let told = async {
        set?;
        end_calls(app, db, *guild, *by).await?;
        if let Some(member) = member(db, *guild, *by).await? {
            app.publish("GUILD_MEMBER_UPDATE", &Audience::Guild { guild_id: *guild }, &member);
        }
        Ok::<_, Refusal>(())
    };
    if let Err(Refusal { fault: Some(fault), .. }) = told.await {
        log!(Error, "a time-out went wrong", guildId = guild, err = fault.why);
    }
    is_set
}

row! {
    struct Last { at: Millis }
}

/// Also a post they have deleted since. One that was taken back, because it
/// couldn't be sent in the end, was deleted when it was made.
pub const LAST_POST: Query = Query {
    name: "somebody's last post",
    sql: "
SELECT m.created_at AS at FROM messages m JOIN channels post ON post.id = m.channel_id
WHERE post.parent_id = $1 AND post.type = 'public_thread' AND post.deleted_at IS NULL
  AND m.author_id = $2 AND m.deleted_at IS DISTINCT FROM m.created_at ORDER BY m.id DESC LIMIT 1",
};

/// The same in a channel.
pub const LAST_MESSAGE: Query = Query {
    name: "somebody's last message",
    sql: "SELECT created_at AS at FROM messages WHERE channel_id = $1 AND author_id = $2 AND deleted_at IS DISTINCT FROM created_at ORDER BY id DESC LIMIT 1",
};

/// In a channel with slow mode each has to wait a while after their `last` one.
pub async fn must_have_waited(db: &Connection, place: &Place, last: &Query, me: Id) -> Result<(), Refusal> {
    if !place.is_slow() {
        return Ok(());
    }
    let last: Option<Last> = db.one(last, [(&place.id, Type::INT8), (&me, Type::INT8)]).await?;
    let left = last.map_or(0, |last| last.at.0 + i64::from(place.slow_mode) * 1000 - Millis::now().0);
    if left > 0 { Err(too_often(Duration::from_millis(left as u64))) } else { Ok(()) }
}

/// What somebody is about to send into a channel of a server.
#[derive(Default)]
pub struct Sending<'a> {
    pub text: &'a str,
    pub nonce: Option<&'a str>,
    pub has_files: bool,
    /// What comes with it that others read, too: a title.
    pub besides: Option<&'a str>,
    /// Which one they have to have waited after, if at all.
    pub after: Option<&'static Query>,
}

/// Before anything of it is there. In this order: it says what somebody hears
/// for whom several things are in the way.
pub async fn must_be_let_send(app: &Arc<App>, db: &Connection, place: &Place, me: Id, sending: &Sending<'_>) -> Result<(), Refusal> {
    let Some(guild) = place.guild_id else { return Ok(()) };
    if place.is_archived {
        return Err(forbidden("This thread is archived"));
    }
    place.rights.must(SEND_MESSAGES)?;
    if sending.has_files {
        place.rights.must(ATTACH_FILES)?;
    }
    must_be_free_to_talk(db, guild, me).await?;
    if let Some(last) = sending.after {
        must_have_waited(db, place, last, me).await?;
    }
    let said = |text, is_a_message| Said { guild, channel: place.id, by: me, text, is_a_message, nonce: sending.nonce, through: None };
    let counted = count(app, db, &said(sending.text, true)).await?;
    let allowed = async {
        for said in [said(sending.text, true), said(sending.besides.unwrap_or_default(), false)] {
            if !said.text.is_empty() {
                must_be_allowed(app, db, &said).await?;
            }
        }
        Ok(())
    };
    let allowed = allowed.await;
    // There was no time to look at it, and they are to send it again.
    if allowed.as_ref().is_err_and(|refusal: &Refusal| refusal.status == StatusCode::TOO_MANY_REQUESTS) {
        take_back(app, me, counted);
    }
    allowed
}
