//! Who is coming to an event.

use super::{in_path, seen_by_member};
use crate::people::{PublicUser, people};
use crate::refusal::bad_request;
use crate::request::{Answer, Cx, just_ok, ok_with};
use crate::rights::{must_belong, must_have_agreed};
use crate::rules::one_of;
use serde::Serialize;
use std::sync::Arc;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const CHOICES: &[&str] = &["going", "maybe", "declined"];

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StoredRsvp {
        event_id: Id,
        #[serde(skip)]
        user_id: Id,
        status: String,
        created_at: Millis,
        updated_at: Millis,
    }
}

#[derive(Serialize)]
struct Rsvp {
    #[serde(flatten)]
    stored: StoredRsvp,
    user: Arc<PublicUser>,
}

const RSVPS: Query = Query {
    name: "attendees",
    sql: "
SELECT event_id, user_id, status, created_at, updated_at FROM event_rsvps
WHERE event_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY created_at, user_id LIMIT $3",
};

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let ids = in_path(cx)?;
    let mut query = cx.query();
    let status = query.maybe_one_of("status", CHOICES);
    let limit = query.maybe_number("limit", 1..=200).unwrap_or(100);
    query.done()?;

    let db = cx.db.connection().await?;
    seen_by_member(&db, ids, me).await?;
    let stored: Vec<StoredRsvp> = db.all(&RSVPS, [(&ids.1, Type::INT8), (&status, Type::TEXT), (&limit, Type::INT8)]).await?;
    let people = people(&db, &stored.iter().map(|r| r.user_id).collect::<Vec<_>>()).await?;
    let rsvps: Vec<Rsvp> = stored.into_iter().filter_map(|stored| Some(Rsvp { user: people.get(&stored.user_id)?.clone(), stored })).collect();
    ok_with("attendees", &rsvps)
}

const GIVE: Query = Query {
    name: "answer an event",
    sql: "
INSERT INTO event_rsvps (event_id, user_id, status) VALUES ($1, $2, $3)
ON CONFLICT (event_id, user_id) DO UPDATE SET status = excluded.status, updated_at = $4",
};

pub async fn give(cx: &Cx, me: Id) -> Answer {
    let (guild, id) = in_path(cx)?;
    let mut body = cx.body().await?;
    let answer = body.must("status", one_of(CHOICES));
    body.done()?;

    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    must_have_agreed(&db, guild, me).await?;
    match seen_by_member(&db, (guild, id), me).await?.status.as_str() {
        "canceled" => return Err(bad_request("Cannot RSVP to a canceled event")),
        "completed" => return Err(bad_request("Cannot RSVP to a completed event")),
        _ => {}
    }
    db.run(&GIVE, [(&id, Type::INT8), (&me, Type::INT8), (&answer, Type::TEXT), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    just_ok()
}

const TAKE_BACK: Query = Query { name: "no answer to an event", sql: "DELETE FROM event_rsvps WHERE event_id = $1 AND user_id = $2" };

pub async fn take_back(cx: &Cx, me: Id) -> Answer {
    let ids = in_path(cx)?;
    let db = cx.db.connection().await?;
    seen_by_member(&db, ids, me).await?;
    db.run(&TAKE_BACK, [(&ids.1, Type::INT8), (&me, Type::INT8)]).await?;
    just_ok()
}
