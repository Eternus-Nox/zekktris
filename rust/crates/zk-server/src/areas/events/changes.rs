//! Planning events.

use super::{in_path, seen, seen_by_member};
use crate::audit::Deed;
use crate::changes::Changes;
use crate::events::{StoredEvent, events};
use crate::files;
use crate::names::long_text;
use crate::refusal::{Refusal, bad_request, not_found};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rights::{MANAGE_EVENTS, VIEW_CHANNEL, any_place, in_server, must};
use crate::rules::{Fields, date, id, one_of, or_null, picture, text};
use crate::store::{MB, Sent};
use crate::stored_events;
use serde::Serialize;
use serde_json::{Value, json};
use zk_core::bus::Audience;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::js;

const KINDS: &[&str] = &["voice_channel", "external"];
/// Whoever says "now" says it a moment before we hear it.
const A_MOMENT_MS: i64 = 60_000;

// ── What was sent ───────────────────────────────────────────────────────────

/// Outer `None`: it wasn't sent. Inner: it is to be empty.
type Maybe<T> = Option<Option<T>>;

fn description(body: &mut Fields) -> Maybe<String> {
    body.maybe("description", or_null(long_text(2000)))
}

/// Where it takes place. There is no channel 0.
struct Location {
    channel: Maybe<Id>,
    text: Maybe<String>,
}

fn location(body: &mut Fields) -> Location {
    Location {
        channel: body.maybe("locationChannelId", or_null(id)).map(|id| id.filter(|id| id.0 != 0)),
        text: body.maybe("locationText", or_null(text(0..=500))),
    }
}

fn image(body: &mut Fields) -> Maybe<String> {
    body.maybe("imageUrl", or_null(picture(2048)))
}

// ── What has to be true of every event ──────────────────────────────────────

fn must_end_after_start(start: Millis, end: Option<Millis>) -> Result<(), Refusal> {
    if end.is_some_and(|end| end.0 <= start.0) { Err(bad_request("Event end time must be after start time")) } else { Ok(()) }
}

/// Either a channel or some words, as its kind says.
fn must_be_somewhere(kind: &str, channel: Option<Id>, text: Option<&str>) -> Result<(), Refusal> {
    let wrong = match (kind, channel) {
        ("voice_channel", None) => "voice_channel events require a locationChannelId",
        ("voice_channel", Some(_)) if text.is_some_and(|t| !t.is_empty()) => "voice_channel events cannot have locationText",
        ("voice_channel", Some(_)) => return Ok(()),
        (_, Some(_)) => "external events cannot have a locationChannelId",
        (_, None) if text.is_none_or(|t| js::trim(t).is_empty()) => "external events require a locationText",
        (_, None) => return Ok(()),
    };
    Err(bad_request(wrong))
}

/// A channel in which one can meet. Whoever puts an event there has to see it,
/// for so will the others who do; one that is there already may stay.
async fn must_fit(db: &Connection, guild: Id, channel: Id, me: Id, is_there: bool) -> Result<(), Refusal> {
    let place = any_place(db, channel, me).await?.filter(|p| p.guild_id == Some(guild));
    match place.filter(|p| is_there || p.live && p.rights.may(VIEW_CHANNEL)) {
        None => Err(bad_request("locationChannelId must be a channel in this guild")),
        Some(place) if !["guild_voice", "guild_stage"].contains(&place.kind.as_str()) => {
            Err(bad_request("locationChannelId must reference a voice or stage channel"))
        }
        Some(_) => Ok(()),
    }
}

/// Whoever sees the channel, or all of the server.
fn audience(guild: Id, channel: Option<Id>) -> Audience {
    channel.map_or(Audience::Guild { guild_id: guild }, |channel| Audience::Channel { channel_id: channel, guild_id: Some(guild), but_not: None })
}

fn tell_gone(cx: &Cx, guild: Id, event: Id, channel: Option<Id>) {
    #[derive(Serialize)]
    struct Gone {
        event_id: Id,
        guild_id: Id,
    }
    cx.publish("SCHEDULED_EVENT_DELETE", &audience(guild, channel), &Gone { event_id: event, guild_id: guild });
}

// ── A new one ───────────────────────────────────────────────────────────────

const PLAN: Query = Query {
    name: "plan an event",
    sql: stored_events!(
        "INSERT INTO scheduled_events
    (id, guild_id, creator_id, name, description, start_at, end_at, location_kind, location_channel_id, location_text, image_url)
  VALUES ($2, $3, $1, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *"
    ),
};

pub async fn plan(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let name = body.text("name", 1..=100);
    let description = description(&mut body).flatten();
    let start = body.must("startAt", date);
    let end = body.maybe("endAt", or_null(date)).flatten();
    let kind = body.must("locationKind", one_of(KINDS));
    let Location { channel, text } = location(&mut body);
    let (channel, text) = (channel.flatten(), text.flatten());
    let image = image(&mut body).flatten();
    body.done()?;

    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_EVENTS)?;
    if start.0 < Millis::now().0 - A_MOMENT_MS {
        return Err(bad_request("Event start time cannot be in the past"));
    }
    must_end_after_start(start, end)?;
    must_be_somewhere(kind, channel, text.as_deref())?;
    if let Some(channel) = channel {
        must_fit(&db, guild, channel, me, false).await?;
    }

    let id = cx.ids.next();
    let tx = cx.db.begin().await?;
    let planned = [
        (&me as _, Type::INT8),
        (&id as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&name as _, Type::TEXT),
        (&description as _, Type::TEXT),
        (&start as _, Type::TIMESTAMPTZ),
        (&end as _, Type::TIMESTAMPTZ),
        (&kind as _, Type::TEXT),
        (&channel as _, Type::INT8),
        (&text as _, Type::TEXT),
        (&image as _, Type::TEXT),
    ];
    let planned: Vec<StoredEvent> = tx.all(&PLAN, planned).await?;
    let changes = json!({ "name": name, "startAt": start, "locationKind": kind });
    Deed { guild, by: Some(me), what: "event.create", to: ("scheduled_event", Some(id)), changes }.note(cx, &tx).await?;
    tx.commit().await?;

    let events = events(cx, &db, planned).await?;
    let event = events.first().ok_or_else(|| not_found("Event"))?;
    cx.publish("SCHEDULED_EVENT_CREATE", &audience(guild, channel), event);
    created(&With("event", event))
}

// ── Another time or place, or another state ─────────────────────────────────

/// So that nobody else changes it before we do.
const HOLD: Query = Query { name: "hold an event", sql: "SELECT 1 FROM scheduled_events WHERE id = $1 FOR UPDATE" };
const CHANGE: Query = Query {
    name: "change an event",
    sql: stored_events!(
        "UPDATE scheduled_events was
  SET (name, description, start_at, end_at, location_kind, location_channel_id, location_text, status, image_url, updated_at) = (
    SELECT name, description, start_at, end_at, location_kind, location_channel_id, location_text, status, image_url, updated_at
    FROM jsonb_populate_record(was, $3)
  ) WHERE id = $2 RETURNING *"
    ),
};

pub async fn change(cx: &Cx, me: Id) -> Answer {
    let (guild, id) = in_path(cx)?;
    let mut body = cx.body().await?;
    let mut changes = Changes::default();
    changes.set("name", body.maybe_text("name", 1..=100));
    changes.set("description", description(&mut body));
    let start = body.maybe("startAt", date);
    let end = body.maybe("endAt", or_null(date));
    let kind = body.maybe("locationKind", one_of(KINDS));
    let Location { channel, text } = location(&mut body);
    let status = body.maybe("status", one_of(&["scheduled", "active", "completed", "canceled"]));
    let image = image(&mut body);
    if body.nothing_given() {
        body.refuse("At least one field is required");
    }
    body.done()?;

    let tx = cx.db.begin().await?;
    let rights = in_server(&tx, guild, me).await?.unwrap_or_default();
    rights.must(MANAGE_EVENTS)?;
    tx.run(&HOLD, [(&id, Type::INT8)]).await?;
    let before = seen(&tx, (guild, id), me, rights).await?;

    match (before.status.as_str(), status) {
        (before, Some(now)) if before == now => {}
        ("canceled", Some(_)) => return Err(bad_request("Cannot change status of a canceled event")),
        ("completed", Some(now)) if now != "canceled" => return Err(bad_request("Cannot reactivate a completed event")),
        _ => {}
    }
    must_end_after_start(start.unwrap_or(before.start_at), end.unwrap_or(before.end_at))?;
    let moves = kind.is_some() || channel.is_some() || text.is_some();
    if moves {
        let channel = channel.unwrap_or(before.location_channel_id);
        must_be_somewhere(kind.unwrap_or(&before.location_kind), channel, text.as_ref().unwrap_or(&before.location_text).as_deref())?;
        if let Some(channel) = channel {
            must_fit(&tx, guild, channel, me, before.location_channel_id == Some(channel)).await?;
        }
    }

    // The log has words for one thing at a time: the one that matters most.
    let what = match (status, &image) {
        (Some("canceled"), _) => "event.cancel",
        (Some(_), _) => "event.status_changed",
        (None, Some(Some(_))) => "event.image_set",
        (None, Some(None)) => "event.image_cleared",
        (None, None) if start.is_some() || end.is_some() => "event.time_changed",
        (None, None) if moves => "event.location_changed",
        (None, None) => "event.update",
    };
    changes.set("startAt", start);
    changes.set("endAt", end);
    changes.set("locationKind", kind);
    changes.set("locationChannelId", channel);
    changes.set("locationText", text);
    changes.set("status", status);
    changes.set("imageUrl", image);
    changes.set("updatedAt", Some(Millis::now()));
    let changed: Vec<StoredEvent> = tx.all(&CHANGE, [(&me, Type::INT8), (&id, Type::INT8), (&changes.columns(), Type::JSONB)]).await?;
    Deed { guild, by: Some(me), what, to: ("scheduled_event", Some(id)), changes: changes.noted() }.note(cx, &tx).await?;
    tx.commit().await?;

    let db = cx.db.connection().await?;
    let now = changed.first().and_then(|e| e.location_channel_id);
    let events = events(cx, &db, changed).await?;
    let event = events.first().ok_or_else(|| not_found("Event"))?;
    // For whoever saw it where it was. Those who still do get it back with the
    // next.
    if now != before.location_channel_id {
        tell_gone(cx, guild, id, before.location_channel_id);
    }
    cx.publish("SCHEDULED_EVENT_UPDATE", &audience(guild, now), &event.for_all());
    ok_with("event", event)
}

// ── Its picture ─────────────────────────────────────────────────────────────

async fn sent(cx: &Cx) -> Result<Sent, Refusal> {
    let file = cx.form(cx.uploads.most * MB).await?.file()?;
    if ["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"].contains(&file.kind.as_str()) {
        return Ok(file);
    }
    Err(bad_request("Image must be a PNG, JPEG, GIF, or WebP"))
}

/// For an event that is still to be planned. If it never is, the sweep takes
/// the picture.
pub async fn upload(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    must(cx, guild, me, MANAGE_EVENTS).await?;
    let picture = cx.store(sent(cx).await?, me).await?;
    let answer = ok_with("url", &picture.address);
    picture.stays();
    answer
}

pub async fn show(cx: &Cx, me: Id) -> Answer {
    let (guild, id) = in_path(cx)?;
    must(cx, guild, me, MANAGE_EVENTS).await?;
    let picture = sent(cx).await?;
    seen_by_member(&cx.db.connection().await?, (guild, id), me).await?;
    let picture = cx.store(picture, me).await?;

    let tx = cx.db.begin().await?;
    let rights = in_server(&tx, guild, me).await?.unwrap_or_default();
    rights.must(MANAGE_EVENTS)?;
    tx.run(&HOLD, [(&id, Type::INT8)]).await?;
    let before = seen(&tx, (guild, id), me, rights).await?;
    let mut changes = Changes::default();
    changes.set("imageUrl", Some(&picture.address));
    let noted = changes.clone().noted();
    changes.set("updatedAt", Some(Millis::now()));
    let changed: Vec<StoredEvent> = tx.all(&CHANGE, [(&me, Type::INT8), (&id, Type::INT8), (&changes.columns(), Type::JSONB)]).await?;
    Deed { guild, by: Some(me), what: "event.image_set", to: ("scheduled_event", Some(id)), changes: noted }.note(cx, &tx).await?;
    picture.stays();
    tx.commit().await?;

    files::replaced(&cx.app(), &changes, [("imageUrl", before.image_url)]);
    let events = events(cx, &cx.db.connection().await?, changed).await?;
    let event = events.first().ok_or_else(|| not_found("Event"))?;
    cx.publish("SCHEDULED_EVENT_UPDATE", &audience(guild, before.location_channel_id), &event.for_all());
    ok_with("event", event)
}

// ── No longer ───────────────────────────────────────────────────────────────

const REMOVE: Query = Query { name: "remove an event", sql: "DELETE FROM scheduled_events WHERE id = $1" };

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let (guild, id) = in_path(cx)?;
    let tx = cx.db.begin().await?;
    let rights = in_server(&tx, guild, me).await?.unwrap_or_default();
    rights.must(MANAGE_EVENTS)?;
    tx.run(&HOLD, [(&id, Type::INT8)]).await?;
    let event = seen(&tx, (guild, id), me, rights).await?;
    tx.run(&REMOVE, [(&id, Type::INT8)]).await?;
    Deed { guild, by: Some(me), what: "event.delete", to: ("scheduled_event", Some(id)), changes: Value::Null }.note(cx, &tx).await?;
    tx.commit().await?;
    tell_gone(cx, guild, id, event.location_channel_id);
    just_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::App;
    use crate::upload::Upload;
    use std::time::Duration;
    use tokio::time::sleep;
    use zk_core::db::{Db, for_tests};

    const GONE: [&str; 3] = ["DELETE FROM guilds WHERE id = 7100", "DELETE FROM channels WHERE id = 7112", "DELETE FROM users WHERE id IN (7101, 7102)"];
    /// 7102 may change the events of the server, but sees nothing of 7112.
    const THERE: [&str; 6] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM unnest('{7101,7102}'::int8[]) n",
        "INSERT INTO guilds (id, name, owner_id) VALUES (7100, 'g', 7101)",
        "INSERT INTO guild_members (guild_id, user_id) VALUES (7100, 7101), (7100, 7102)",
        "INSERT INTO roles (id, guild_id, name, permissions) VALUES (7100, 7100, 'everyone', (1::int8 << 32) + 2)",
        "INSERT INTO channels (id, guild_id, type) VALUES (7111, 7100, 'guild_voice'), (7112, NULL, 'dm')",
        "INSERT INTO scheduled_events (id, guild_id, name, start_at, location_kind, location_channel_id) VALUES (7120, 7100, 'e', now(), 'voice_channel', 7111)",
    ];

    #[tokio::test]
    async fn is_removed_from_where_it_is_and_not_from_where_it_was() {
        let Some(app) = App::for_tests() else { return };
        let other = Db::start(&for_tests().unwrap(), 1).connection().await.unwrap();
        let run = async |sql| other.rows(&Query { name: "test", sql }, &[]).await.unwrap();
        for sql in GONE.into_iter().chain(THERE) {
            run(sql).await;
        }
        // Somebody is about to move it to where 7102 can't see it.
        run("BEGIN").await;
        run("UPDATE scheduled_events SET location_channel_id = 7112 WHERE id = 7120").await;
        let head = hyper::Request::delete("/").body(()).unwrap().into_parts().0;
        let names = vec![("guildId", "7100".into()), ("eventId", "7120".into())];
        let cx = Cx::new(app, head, names, Upload::none());
        let removed = tokio::spawn(async move { remove(&cx, Id(7102)).await.map(drop) });
        sleep(Duration::from_millis(200)).await;
        run("COMMIT").await;
        assert_eq!(removed.await.unwrap(), Err(not_found("Event")));
        for sql in GONE {
            run(sql).await;
        }
    }
}
