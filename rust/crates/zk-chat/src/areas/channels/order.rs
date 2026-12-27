//! The order of channels, and who may move one from one category to another:
//! that changes who sees it (apps/api/src/routes/channels.ts, assertCanReparent
//! and authorizeReorder; reorderChannels in services/channels.ts).

use crate::audit::Deed;
use crate::channels;
use crate::channels::Channel;
use crate::locks::lock;
use crate::refusal::{Refusal, bad_request, conflict, forbidden, missing_permission, not_found, too_often};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{Access, MANAGE_CHANNELS, MANAGE_ROLES, RIGHT_CHANGES, Rank, VIEW_CHANNEL, access, rank};
use crate::rules::{id, object, or_null, some, whole};
use crate::servers::rights_changed;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// What whoever moves a channel is told that somebody else has just moved.
pub const GONE_ELSEWHERE: &str = "This channel was just moved. Check where it is and try again.";

/// Only one at a time changes what is where in a server. They touch the same
/// channels in different orders and would wait for each other forever.
pub async fn hold_layout(tx: &Connection, guild: Id) -> Result<(), Failed> {
    lock(tx, "channel-layout", guild).await
}

const HOLD: Query = Query { name: "hold a category", sql: "SELECT 1 FROM channels WHERE id = $1 AND deleted_at IS NULL FOR SHARE" };

/// Nobody deletes it while something is on its way in.
pub async fn hold_category(tx: &Connection, category: Id) -> Result<(), Refusal> {
    if tx.any(&HOLD, [(&category, Type::INT8)]).await? { Ok(()) } else { Err(not_found("Parent channel")) }
}

/// To those who can see it.
pub fn tell(cx: &Cx, guild: Id, channel: &Channel) {
    cx.publish("CHANNEL_UPDATE", &Audience::Channel { channel_id: channel.id, guild_id: Some(guild), but_not: None }, channel);
}

/// Before a channel goes from one category to another. What is set on a
/// category counts for all that is in it. So they must manage both, and if
/// anything is set on either, be allowed to change that for the channel itself
/// and for everyone. And nothing comes within their own reach by it.
pub fn must_be_movable(rank: &Rank, access: &Access, channel: &Channel, to: Option<Id>) -> Result<(), Refusal> {
    // It has the rights of the channel it is in. Anywhere else it would have
    // none, not even what is denied there.
    if channel.kind == "public_thread" {
        return Err(bad_request("A thread stays in its channel"));
    }
    let from = channel.parent_id;
    for side in [from, to].into_iter().flatten() {
        // Deleted while the channel was on its way in: it may be taken out.
        if Some(side) == from && !access.is_live(side) {
            continue;
        }
        access.must_manage(side)?;
    }
    if ![from, to].into_iter().flatten().any(|side| access.has_exceptions(side)) {
        return Ok(());
    }
    if !access.rights(channel.id).may(MANAGE_ROLES) || !rank.manages_everyone() {
        return Err(missing_permission(&["MANAGE_ROLES"]));
    }
    if access.would_gain(channel.id, from, to) {
        return Err(forbidden("Moving this channel there would give you permissions in it that you do not have"));
    }
    Ok(())
}

const NAMED: Query = Query { name: "channels to move", sql: channels!("false", "WHERE c.id = ANY($1) AND c.deleted_at IS NULL") };

row! {
    struct Around { guild_id: Option<Id>, kind: String }
}

const AROUND: Query =
    Query { name: "categories to move to", sql: "SELECT guild_id, type::text AS kind FROM channels WHERE id = ANY($1) AND deleted_at IS NULL ORDER BY id" };

/// What one entry of the new order asks for.
struct Move<'a> {
    channel: &'a Channel,
    place: i32,
    to: Option<Id>,
}

impl Move<'_> {
    fn goes_elsewhere(&self) -> bool {
        self.to != self.channel.parent_id
    }

    fn changes(&self) -> bool {
        self.goes_elsewhere() || self.place != self.channel.position
    }
}

/// `$4`: which of them go elsewhere, and only from where they were a moment
/// ago (`$5`).
const MOVE: Query = Query {
    name: "move channels",
    sql: "
UPDATE channels c SET position = new.place, updated_at = $7,
  parent_id = CASE WHEN new.goes AND c.parent_id IS NOT DISTINCT FROM new.from_id THEN new.to_id ELSE c.parent_id END
FROM unnest($1::bigint[], $2::int[], $3::bool[], $4::bigint[], $5::bigint[]) new (id, place, goes, from_id, to_id)
WHERE c.id = new.id AND c.guild_id = $6 AND c.deleted_at IS NULL",
};

const MOVED: Query = Query { name: "moved channels", sql: channels!("false", "WHERE c.id = ANY($1) AND c.deleted_at IS NULL ORDER BY c.position, c.id") };

pub async fn reorder(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let entry = object(|entry| (entry.must("id", id), entry.must("position", whole(0..=10_000)) as i32, entry.maybe("parentId", or_null(id))));
    let entries = body.must("channels", some(1..=500, entry));
    body.done()?;

    RIGHT_CHANGES.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;
    let db = cx.db.connection().await?;
    let mine = rank(&db, guild, me).await?.unwrap_or_default();
    mine.rights.must(MANAGE_CHANNELS)?;
    let access = access(&db, guild, me, &mine).await?;
    let ids: Vec<Id> = entries.iter().map(|(id, ..)| *id).collect();
    let named: Vec<Channel> = db.all(&NAMED, [(&ids, Type::INT8_ARRAY)]).await?;
    let named: HashMap<Id, Channel> = named.into_iter().map(|c| (c.id, c)).collect();
    for id in &ids {
        if named.get(id).ok_or_else(|| not_found("Channel"))?.guild_id != Some(guild) {
            return Err(bad_request("Channel does not belong to this guild"));
        }
    }
    let moves = entries.iter().filter_map(|(id, place, parent)| {
        let channel = named.get(id)?;
        Some(Move { channel, place: *place, to: parent.unwrap_or(channel.parent_id) })
    });
    let moves: Vec<Move> = moves.collect();
    let stay = must_be_allowed(&mine, &access, &moves)?;

    if moves.iter().zip(&entries).any(|(m, (_, _, parent))| m.channel.kind == "guild_category" && parent.flatten().is_some()) {
        return Err(bad_request("Categories cannot have a parent"));
    }
    must_be_categories(&db, guild, entries.iter().filter_map(|(_, _, parent)| parent.flatten()).collect()).await?;
    let moves: Vec<Move> = moves.into_iter().filter(|m| m.changes() && !stay.contains(&m.channel.id)).collect();
    let moved = if moves.is_empty() { Vec::new() } else { put(cx, me, guild, &moves).await? };
    // In another category other people see it. They get to know what it is
    // called and is about, and nobody else.
    let first = |id: Id| entries.iter().find(|(other, ..)| *other == id);
    let after = if moved.iter().any(|c| first(c.id).is_some_and(|(_, _, parent)| parent.is_some())) {
        rights_changed(&cx.app(), guild, None).await;
        let mine = rank(&db, guild, me).await?.unwrap_or_default();
        self::access(&db, guild, me, &mine).await?
    } else {
        access
    };
    for channel in &moved {
        tell(cx, guild, channel);
    }
    ok_with("channels", &moved.iter().filter(|c| after.rights(c.id).may(VIEW_CHANNEL)).collect::<Vec<_>>())
}

/// Which of them are left out. The phones send a new place for every channel,
/// also for those that nobody touched and that this person can't manage. Those
/// stay where they are; only to move one elsewhere is refused.
fn must_be_allowed(rank: &Rank, access: &Access, moves: &[Move]) -> Result<HashSet<Id>, Refusal> {
    let mut stay = HashSet::new();
    for one in moves {
        if !access.listed.contains(&one.channel.id) {
            return Err(not_found("Channel"));
        }
        let managed = access.rights(one.channel.id).must(MANAGE_CHANNELS);
        if one.goes_elsewhere() {
            managed?;
            must_be_movable(rank, access, one.channel, one.to)?;
        } else if one.changes() && managed.is_err() {
            stay.insert(one.channel.id);
        }
    }
    Ok(stay)
}

async fn must_be_categories(db: &Connection, guild: Id, wanted: HashSet<Id>) -> Result<(), Refusal> {
    if wanted.is_empty() {
        return Ok(());
    }
    let ids: Vec<Id> = wanted.into_iter().collect();
    let found: Vec<Around> = db.all(&AROUND, [(&ids, Type::INT8_ARRAY)]).await?;
    for around in &found {
        if around.guild_id != Some(guild) {
            return Err(bad_request("Parent channel does not belong to this guild"));
        }
        if around.kind != "guild_category" {
            return Err(bad_request("Parent must be a category"));
        }
    }
    if found.len() == ids.len() { Ok(()) } else { Err(not_found("Parent channel")) }
}

/// As they stand in the list afterwards. If a channel is named more than once,
/// the first place counts.
async fn put(cx: &Cx, me: Id, guild: Id, moves: &[Move<'_>]) -> Result<Vec<Channel>, Refusal> {
    let elsewhere: Vec<&Move> = moves.iter().filter(|m| m.goes_elsewhere()).collect();
    let mut named = HashSet::new();
    let firsts: Vec<&Move> = moves.iter().filter(|m| named.insert(m.channel.id)).collect();
    let ids: Vec<Id> = firsts.iter().map(|m| m.channel.id).collect();
    let places: Vec<i32> = firsts.iter().map(|m| m.place).collect();
    let targets: Vec<Option<&&Move>> = ids.iter().map(|id| elsewhere.iter().find(|m| m.channel.id == *id)).collect();
    let goes: Vec<bool> = targets.iter().map(|t| t.is_some()).collect();
    let from: Vec<Option<Id>> = firsts.iter().map(|m| m.channel.parent_id).collect();
    let to: Vec<Option<Id>> = targets.iter().map(|t| t.and_then(|m| m.to)).collect();

    let tx = cx.db.begin().await?;
    hold_layout(&tx, guild).await?;
    let mut joined: Vec<Id> = elsewhere.iter().filter_map(|m| m.to).collect();
    joined.sort_unstable();
    joined.dedup();
    for category in joined {
        hold_category(&tx, category).await?;
    }
    let new = [
        (&ids as _, Type::INT8_ARRAY),
        (&places as _, Type::INT4_ARRAY),
        (&goes as _, Type::BOOL_ARRAY),
        (&from as _, Type::INT8_ARRAY),
        (&to as _, Type::INT8_ARRAY),
        (&guild as _, Type::INT8),
        (&Millis::now() as _, Type::TIMESTAMPTZ),
    ];
    tx.run(&MOVE, new).await?;
    let moved: Vec<Channel> = tx.all(&MOVED, [(&ids, Type::INT8_ARRAY)]).await?;
    let is_now = |m: &Move| moved.iter().find(|c| c.id == m.channel.id).map(|c| c.parent_id);
    if elsewhere.iter().any(|m| is_now(m).is_some_and(|now| now != m.to)) {
        return Err(conflict(GONE_ELSEWHERE));
    }
    if moved.is_empty() {
        return Ok(moved);
    }
    let went = elsewhere.iter().filter(|m| is_now(m).is_some());
    let changes = json!({
        "changed": moved.len(),
        "channelIds": moved.iter().map(|c| c.id).collect::<Vec<_>>(),
        "reparented": went.map(|m| json!({ "id": m.channel.id, "from": m.channel.parent_id, "to": m.to })).collect::<Vec<_>>(),
    });
    Deed { guild, by: Some(me), what: "channel.reorder", to: ("guild", Some(guild)), changes }.note(cx, &tx).await?;
    tx.commit().await?;
    Ok(moved)
}
