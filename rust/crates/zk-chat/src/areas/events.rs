//! Events of a server (apps/api/src/routes/guilds.ts, users.ts,
//! services/events.ts).
//!
//! One that takes place in a channel is there only for those who see the
//! channel.

mod answers;
mod changes;

use crate::events::{Event, StoredEvent, events};
use crate::lists::{distinct, unless_none};
use crate::refusal::{Refusal, not_found};
use crate::request::{Answer, Cx, ok_with};
use crate::rights::{ADMINISTRATOR, Rights, VIEW_CHANNEL, in_server, place, view, views};
use crate::routes::{Route, routes};
use crate::signin::account;
use crate::stored_events;
use serde::Serialize;
use std::collections::HashMap;
use zk_core::db::{Connection, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/guilds/:guildId/events" => account(list),
    POST "/api/v1/guilds/:guildId/events" => account(changes::plan),
    GET "/api/v1/guilds/:guildId/events/:eventId" => account(show),
    PATCH "/api/v1/guilds/:guildId/events/:eventId" => account(changes::change),
    POST "/api/v1/guilds/:guildId/events/:eventId/image" => account(changes::show),
    POST "/api/v1/guilds/:guildId/event-image-uploads" => account(changes::upload),
    DELETE "/api/v1/guilds/:guildId/events/:eventId" => account(changes::remove),
    GET "/api/v1/guilds/:guildId/events/:eventId/attendees" => account(answers::all),
    PUT "/api/v1/guilds/:guildId/events/:eventId/rsvp" => account(answers::give),
    DELETE "/api/v1/guilds/:guildId/events/:eventId/rsvp" => account(answers::take_back),
    GET "/api/v1/users/@me/events" => account(mine),
];

const EVENTS: Query = Query {
    name: "events",
    sql: stored_events!(
        "SELECT * FROM scheduled_events
  WHERE guild_id = $2 AND status = ANY($3) AND ($4 OR location_channel_id IS NULL OR location_channel_id = ANY($5))
  ORDER BY start_at, id LIMIT $6"
    ),
};

async fn list(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut query = cx.query();
    let all = ["scheduled", "active", "completed", "canceled"];
    let status = query.maybe_one_of("status", &all);
    let past = query.maybe_flag("includeArchived").unwrap_or(false);
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    query.done()?;

    let db = cx.db.connection().await?;
    let view = view(&db, guild, me, None).await?.ok_or_else(|| not_found("Guild"))?;
    let statuses: Vec<&str> = match status {
        Some(one) => vec![one],
        None if past => all.into(),
        None => all[..2].into(),
    };
    // An administrator finds one in a deleted channel too, to move it.
    let everywhere = view.rights.may(ADMINISTRATOR);
    let channels: Vec<Id> = view.channels.into_keys().collect();
    let which = [
        (&me as _, Type::INT8),
        (&guild as _, Type::INT8),
        (&statuses as _, Type::TEXT_ARRAY),
        (&everywhere as _, Type::BOOL),
        (&channels as _, Type::INT8_ARRAY),
        (&limit as _, Type::INT8),
    ];
    let stored = db.all(&EVENTS, which).await?;
    ok_with("events", &events(cx, &db, stored).await?)
}

const EVENT: Query = Query { name: "event", sql: stored_events!("SELECT * FROM scheduled_events WHERE guild_id = $2 AND id = $3") };

fn in_path(cx: &Cx) -> Result<(Id, Id), Refusal> {
    let mut path = cx.path();
    let ids = (path.id("guildId"), path.id("eventId"));
    path.done().map(|()| ids)
}

/// An event, if there is one for someone with these rights in the server.
async fn seen(db: &Connection, (guild, id): (Id, Id), me: Id, rights: Rights) -> Result<StoredEvent, Refusal> {
    let event: Option<StoredEvent> = db.one(&EVENT, [(&me, Type::INT8), (&guild, Type::INT8), (&id, Type::INT8)]).await?;
    let event = event.ok_or_else(|| not_found("Event"))?;
    let shown = match event.location_channel_id {
        None => true,
        Some(channel) => match place(db, channel, me).await?.filter(|p| p.guild_id == Some(guild)) {
            Some(place) => place.rights.may(VIEW_CHANNEL),
            None => rights.may(ADMINISTRATOR),
        },
    };
    if shown { Ok(event) } else { Err(not_found("Event")) }
}

/// The same for anyone in the server.
async fn seen_by_member(db: &Connection, (guild, id): (Id, Id), me: Id) -> Result<StoredEvent, Refusal> {
    let rights = in_server(db, guild, me).await?.ok_or_else(|| not_found("Guild"))?;
    seen(db, (guild, id), me, rights).await
}

async fn show(cx: &Cx, me: Id) -> Answer {
    let ids = in_path(cx)?;
    let db = cx.db.connection().await?;
    let stored = seen_by_member(&db, ids, me).await?;
    ok_with("event", &events(cx, &db, vec![stored]).await?.first())
}

const MINE: Query = Query {
    name: "events of a person",
    sql: stored_events!(
        "SELECT planned.* FROM event_rsvps r
  JOIN scheduled_events planned ON planned.id = r.event_id
  JOIN guilds g ON g.id = planned.guild_id
  JOIN guild_members m ON m.guild_id = g.id AND m.user_id = r.user_id
  WHERE r.user_id = $1 AND r.status IN ('going', 'maybe') AND planned.status IN ('scheduled', 'active') AND g.deleted_at IS NULL
  ORDER BY planned.start_at, planned.id LIMIT 50"
    ),
};

row! {
    struct Host { id: Id, name: String, icon_url: Option<String> }
}

const HOSTS: Query = Query { name: "hosts", sql: "SELECT id, name, icon_url FROM guilds WHERE id = ANY($1)" };

/// To which they are going, or might.
async fn mine(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Planned {
        event: Event,
        guild_name: String,
        guild_icon_url: Option<String>,
    }
    let db = cx.db.connection().await?;
    let mut stored: Vec<StoredEvent> = db.all(&MINE, [(&me, Type::INT8)]).await?;
    let guilds = distinct(stored.iter().map(|e| Some(e.guild_id)));
    let views = views(&db, &guilds, me, None).await?;
    stored.retain(|e| {
        let shown = |channel| views.get(&e.guild_id).is_some_and(|v| v.rights.may(ADMINISTRATOR) || v.channels.contains_key(&channel));
        e.location_channel_id.is_none_or(shown)
    });
    let hosts: Vec<Host> = unless_none(&guilds, db.all(&HOSTS, [(&guilds, Type::INT8_ARRAY)])).await?;
    let hosts: HashMap<Id, Host> = hosts.into_iter().map(|h| (h.id, h)).collect();
    let of: Vec<Id> = stored.iter().map(|e| e.guild_id).collect();
    let planned = events(cx, &db, stored).await?.into_iter().zip(of).filter_map(|(event, guild)| {
        let host = hosts.get(&guild)?;
        Some(Planned { event, guild_name: host.name.clone(), guild_icon_url: host.icon_url.clone() })
    });
    ok_with("events", &planned.collect::<Vec<_>>())
}
