//! Channels are made, changed and deleted (createChannel, updateChannel and
//! deleteChannel in apps/api/src/services/channels.ts).

use super::order::{GONE_ELSEWHERE, hold_category, hold_layout, must_be_movable, tell};
use crate::audit::Deed;
use crate::calls::{end_all_in, has_left};
use crate::changes::Changes;
use crate::channels::channel;
use crate::names::{about, name};
use crate::refusal::{Refusal, bad_request, conflict, forbidden, not_found, too_often};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rights::{MANAGE_CHANNELS, Place, RIGHT_CHANGES, access, in_server, place, rank};
use crate::rules::{flag, id, link, one_of, or_null, whole};
use crate::servers::rights_changed;
use crate::speaking::go_by_rights;
use serde_json::{Value, json};
use std::ops::RangeInclusive;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const KINDS: &[&str] = &["guild_text", "guild_category", "guild_voice", "guild_stage", "guild_forum", "guild_link"];
const NAME: RangeInclusive<usize> = 1..=100;
const LONGEST_TOPIC: usize = 1024;
const LONGEST_LINK: usize = 2048;
/// In seconds, between two messages of one person.
const SLOW_MODE: RangeInclusive<i64> = 0..=21_600;

row! {
    struct Around { guild_id: Option<Id>, kind: String }
}

const AROUND: Query = Query { name: "category of a channel", sql: "SELECT guild_id, type::text AS kind FROM channels WHERE id = $1 AND deleted_at IS NULL" };

/// Whether a channel of this server can be put there. Not into a category that
/// was deleted: what was allowed in it would count again.
async fn must_be_a_category(db: &Connection, guild: Id, category: Id) -> Result<(), Refusal> {
    let around: Option<Around> = db.one(&AROUND, [(&category, Type::INT8)]).await?;
    let around = around.ok_or_else(|| not_found("Parent channel"))?;
    if around.guild_id != Some(guild) {
        return Err(bad_request("Parent channel does not belong to this guild"));
    }
    if around.kind != "guild_category" {
        return Err(bad_request("Parent must be a category"));
    }
    Ok(())
}

/// Behind the others that are in the same category. An imported server may have
/// one at the very end of the numbers.
const CREATE: Query = Query {
    name: "create a channel",
    sql: "
INSERT INTO channels (id, guild_id, type, name, topic, parent_id, nsfw, rate_limit_per_user, link_url, position)
SELECT $1, $2, $3::channel_type, $4, $5, $6, $7, $8, $9, (
  SELECT least(coalesce(max(position), -1), 2147483646) + 1 FROM channels WHERE guild_id = $2 AND parent_id IS NOT DISTINCT FROM $6
)",
};

pub async fn create(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let kind = body.must("type", one_of(KINDS));
    let name = body.must("name", name("Channel name", NAME));
    let topic = body.unless_null("topic", about(LONGEST_TOPIC));
    let parent = body.unless_null("parentId", id);
    let nsfw = body.maybe("nsfw", flag).unwrap_or(false);
    let slow_mode = body.maybe("rateLimitPerUser", whole(SLOW_MODE)).unwrap_or(0) as i32;
    let link = body.maybe("linkUrl", link(LONGEST_LINK));
    body.done()?;

    RIGHT_CHANGES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    in_server(&db, guild, me).await?.unwrap_or_default().must(MANAGE_CHANNELS)?;
    if let Some(category) = parent {
        // As for moving one there. Or it could end up where whoever makes it
        // can't even see it.
        let rank = rank(&db, guild, me).await?.unwrap_or_default();
        access(&db, guild, me, &rank).await?.must_manage(category)?;
    }
    if kind == "guild_category" && parent.is_some() {
        return Err(bad_request("Categories cannot have a parent"));
    }
    if kind == "guild_link" && link.is_none() {
        return Err(bad_request("Link channels require a URL"));
    }
    if kind != "guild_link" && link.is_some() {
        return Err(bad_request("linkUrl is only valid for link channels"));
    }
    let tx = cx.db.begin().await?;
    hold_layout(&tx, guild).await?;
    if let Some(category) = parent {
        must_be_a_category(&tx, guild, category).await?;
    }
    let id = cx.ids.next();
    let new = [
        (&id as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&kind as _, Type::TEXT),
        (&name as _, Type::TEXT),
        (&topic as _, Type::TEXT),
        (&parent as _, Type::INT8),
        (&nsfw as _, Type::BOOL),
        (&slow_mode as _, Type::INT4),
        (&link as _, Type::TEXT),
    ];
    tx.run(&CREATE, new).await?;
    let made = channel(&tx, id).await?;
    let changes = json!({ "name": name, "type": kind, "parentId": parent });
    Deed { guild, by: Some(me), what: "channel.create", to: ("channel", Some(id)), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    // The gateways tell those who can see it.
    rights_changed(&cx.app(), guild, None).await;
    created(&With("channel", &made))
}

/// The channel in the path, for someone who may do this in it.
async fn managed(db: &Connection, id: Id, me: Id) -> Result<(Place, Id), Refusal> {
    let place = place(db, id, me).await?.ok_or_else(|| not_found("Channel"))?;
    let guild = place.guild_id.ok_or_else(|| not_found("Channel"))?;
    // Who can't see a channel has no rights in it.
    place.rights.must(MANAGE_CHANNELS)?;
    Ok((place, guild))
}

/// `$3`: it is to be moved, away from where it was a moment ago.
const CHANGE: Query = Query {
    name: "change a channel",
    sql: "
UPDATE channels c SET (name, topic, position, parent_id, nsfw, rate_limit_per_user, voice_disabled, link_url, updated_at) = (
  SELECT name, topic, position, parent_id, nsfw, rate_limit_per_user, voice_disabled, link_url, updated_at FROM jsonb_populate_record(c, $2)
) WHERE id = $1 AND deleted_at IS NULL AND (NOT $3 OR parent_id IS NOT DISTINCT FROM $4) RETURNING 1",
};

pub async fn change(cx: &Cx, me: Id) -> Answer {
    let channel_id = cx.path_id("channelId")?;
    let mut body = cx.body().await?;
    let mut changes = Changes::default();
    changes.set("name", body.maybe("name", name("Channel name", NAME)));
    changes.set("topic", body.maybe("topic", or_null(about(LONGEST_TOPIC))));
    changes.set("position", body.maybe("position", whole(0..=10_000)));
    let parent = body.maybe("parentId", or_null(id));
    changes.set("nsfw", body.maybe("nsfw", flag));
    changes.set("rateLimitPerUser", body.maybe("rateLimitPerUser", whole(SLOW_MODE)));
    changes.set("voiceDisabled", body.maybe("voiceDisabled", flag));
    changes.set("linkUrl", body.maybe("linkUrl", link(LONGEST_LINK)));
    if body.nothing_given() {
        body.refuse("At least one field is required");
    }
    body.done()?;

    RIGHT_CHANGES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let (place, guild) = managed(&db, channel_id, me).await?;
    if changes.has("linkUrl") && place.kind != "guild_link" {
        return Err(bad_request("linkUrl is only valid for link channels"));
    }
    if changes.has("voiceDisabled") && place.kind != "guild_voice" {
        return Err(bad_request("voiceDisabled is only valid for voice channels"));
    }
    let before = channel(&db, channel_id).await?.ok_or_else(|| not_found("Channel"))?;
    // The phones send along where it is with every change, and somebody else
    // may have moved it since.
    let to = parent.filter(|to| *to != before.parent_id);
    if let Some(to) = to {
        let rank = rank(&db, guild, me).await?.unwrap_or_default();
        must_be_movable(&rank, &access(&db, guild, me, &rank).await?, &before, to)?;
        if place.kind == "guild_category" && to.is_some() {
            return Err(bad_request("Categories cannot have a parent"));
        }
        if let Some(category) = to {
            must_be_a_category(&db, guild, category).await?;
        }
        changes.set("parentId", Some(to));
    }
    changes.set("updatedAt", Some(Millis::now()));

    let tx = cx.db.begin().await?;
    if let Some(to) = to {
        hold_layout(&tx, guild).await?;
        if let Some(category) = to {
            hold_category(&tx, category).await?;
        }
    }
    let changed = [
        (&channel_id as _, Type::INT8),
        (&changes.columns() as _, Type::JSONB),
        (&to.is_some() as _, Type::BOOL),
        (&before.parent_id as _, Type::INT8),
    ];
    if !tx.any(&CHANGE, changed).await? {
        let moved = to.is_some() && self::place(&tx, channel_id, me).await?.is_some();
        return Err(if moved { conflict(GONE_ELSEWHERE) } else { not_found("Channel") });
    }
    let now = channel(&tx, channel_id).await?;
    let for_speaking = changes.has("voiceDisabled");
    Deed { guild, by: Some(me), what: "channel.update", to: ("channel", Some(channel_id)), changes: changes.noted() }.note(cx, &tx).await?;
    tx.commit().await?;
    // Before the rest is told: what it is called now and is about is only for
    // those who can still see it.
    if parent.is_some() {
        rights_changed(&cx.app(), guild, None).await;
    } else if for_speaking {
        go_by_rights(&cx.app(), guild);
    }
    if let Some(now) = &now {
        tell(cx, guild, now);
    }
    ok_with("channel", &now)
}

// ── Deleting ────────────────────────────────────────────────────────────────

row! {
    struct Gone { id: Id, kind: String }
}

/// With what is in it: the threads of a channel, the channels of a category and
/// their threads. An invitation to any of them would lead nowhere.
const REMOVE: Query = Query {
    name: "delete a channel",
    sql: "
WITH RECURSIVE gone AS (
  SELECT id, type, 0 AS level FROM channels WHERE id = $1 AND deleted_at IS NULL
  UNION ALL
  SELECT c.id, c.type, gone.level + 1 FROM gone JOIN channels c ON c.parent_id = gone.id AND c.deleted_at IS NULL WHERE gone.level < 2
), marked AS (UPDATE channels SET deleted_at = $2 WHERE id IN (SELECT id FROM gone)),
uninvited AS (DELETE FROM invites WHERE channel_id IN (SELECT id FROM gone))
SELECT id, type::text AS kind FROM gone ORDER BY level, id",
};

const INSIDE: Query = Query { name: "channels in a category", sql: "SELECT id, type::text AS kind FROM channels WHERE parent_id = $1 AND deleted_at IS NULL" };

/// Everything in a category goes with it, so they must be allowed to delete all
/// of that: there may be something private in it that they can't even see.
async fn must_manage_all_in(tx: &Connection, guild: Id, category: Id, me: Id) -> Result<(), Refusal> {
    let rank = rank(tx, guild, me).await?.unwrap_or_default();
    let access = access(tx, guild, me, &rank).await?;
    let inside: Vec<Gone> = tx.all(&INSIDE, [(&category, Type::INT8)]).await?;
    if inside.iter().all(|c| access.rights(c.id).may(MANAGE_CHANNELS)) {
        Ok(())
    } else {
        Err(forbidden("This category has channels in it that you cannot manage"))
    }
}

pub async fn remove(cx: &Cx, me: Id) -> Answer {
    let id = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let (place, guild) = managed(&db, id, me).await?;
    let before = channel(&db, id).await?;

    let tx = cx.db.begin().await?;
    hold_layout(&tx, guild).await?;
    if place.kind == "guild_category" {
        must_manage_all_in(&tx, guild, id, me).await?;
    }
    let mut gone: Vec<Gone> = tx.all(&REMOVE, [(&id, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    if gone.is_empty() {
        return Err(not_found("Channel"));
    }
    Deed { guild, by: Some(me), what: "channel.delete", to: ("channel", Some(id)), changes: Value::Null }.note(cx, &tx).await?;
    tx.commit().await?;

    let ids: Vec<Id> = gone.iter().map(|c| c.id).collect();
    let evicted = end_all_in(&cx.app(), &db, &ids).await;
    let viewers = |channel_id| Audience::Channel { channel_id, guild_id: Some(guild), but_not: None };
    cx.publish("CHANNEL_DELETE", &viewers(id), &before);
    for inside in gone.drain(1..) {
        cx.publish("CHANNEL_DELETE", &viewers(inside.id), &json!({ "id": inside.id, "guildId": guild, "type": inside.kind }));
    }
    for seat in evicted? {
        cx.publish("VOICE_STATE_UPDATE", &viewers(seat.channel_id), &has_left(seat));
    }
    just_ok()
}
