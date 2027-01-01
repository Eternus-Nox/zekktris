//! DMs (apps/api/src/routes/dms.ts, and messages.ts for pokes).

mod encryption;
mod pets;
mod pokes;
mod settings;

use crate::areas::voice::leaving::{has_hung_up, leave};
use crate::dms::{dms, for_each, is_closed, listen};
use crate::family::kept_apart;
use crate::open_to;
use crate::refusal::{Refusal, bad_request, internal, not_found, too_often};
use crate::request::{Answer, Cx, With, created, just_ok, ok_with};
use crate::rights::place;
use crate::routes::{Route, routes};
use crate::signin::{account, siri_too};
use std::time::Duration;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/users/@me/channels" => siri_too(list),
    POST "/api/v1/users/@me/channels" => account(open),
    DELETE "/api/v1/users/@me/channels/:channelId" => account(close),
    GET "/api/v1/users/@me/channels/:channelId/settings" => account(settings::settings),
    PATCH "/api/v1/users/@me/channels/:channelId/settings" => account(settings::set_timer),
    PATCH "/api/v1/users/@me/channels/:channelId/notification-preview" => account(settings::set_preview),
    PUT "/api/v1/users/@me/channels/:channelId/e2ee-enable" => account(encryption::turn_on),
    PUT "/api/v1/users/@me/channels/:channelId/e2ee-purge-proof" => account(encryption::add_proof),
    DELETE "/api/v1/users/@me/channels/:channelId/e2ee-disable" => account(encryption::turn_off),
    GET "/api/v1/users/@me/channels/:channelId/pet" => account(pets::show),
    PATCH "/api/v1/users/@me/channels/:channelId/pet" => account(pets::rename),
    POST "/api/v1/users/@me/channels/:channelId/pet/invite" => account(pets::invite),
    POST "/api/v1/users/@me/channels/:channelId/pet/accept" => account(pets::accept),
    POST "/api/v1/users/@me/channels/:channelId/pet/decline" => account(pets::decline),
    POST "/api/v1/channels/:channelId/poke" => siri_too(pokes::poke),
    GET "/api/v1/channels/:channelId/pokes" => account(pokes::received),
    POST "/api/v1/channels/:channelId/pokes/dismiss" => account(pokes::dismiss),
];

async fn list(cx: &Cx, me: Id) -> Answer {
    ok_with("channels", &dms(&cx.db.connection().await?, me).await?)
}

const IS_OPEN: Query = Query { name: "open to me", sql: concat!("SELECT 1 FROM users u WHERE u.id = $1 AND ", open_to!("$2")) };

/// It may be there twice, from when one of them had closed it.
const BETWEEN: Query = Query {
    name: "dm of two",
    sql: "
SELECT c.id FROM dm_recipients mine JOIN dm_recipients theirs USING (channel_id) JOIN channels c ON c.id = channel_id
WHERE mine.user_id = $1 AND theirs.user_id = $2 AND c.type = 'dm' ORDER BY c.id LIMIT 1",
};

async fn between(db: &Connection, me: Id, other: Id) -> Result<Option<Id>, Failed> {
    db.one(&BETWEEN, [(&me, Type::INT8), (&other, Type::INT8)]).await
}

/// The one with somebody. If there is none, there is one from now on.
async fn open(cx: &Cx, me: Id) -> Answer {
    let mut sent = cx.body().await?;
    let other = sent.id("recipientId");
    sent.done()?;
    if other == me {
        return Err(bad_request("Cannot DM yourself"));
    }
    let db = cx.db.connection().await?;
    // Why it can't be isn't said, nor whether there is such a person.
    if !db.any(&IS_OPEN, [(&other, Type::INT8), (&me, Type::INT8)]).await? || kept_apart(&db, me, &[other]).await?.contains(&other) {
        return Err(not_found("User"));
    }
    let (dm, is_new) = match between(&db, me, other).await? {
        Some(dm) => (dm, false),
        None => create(cx, me, other).await?,
    };
    let everyone = for_each(&db, dm).await?;
    if is_new {
        listen(cx, dm, &everyone.iter().map(|(who, _)| *who).collect::<Vec<_>>());
        for (who, dm) in &everyone {
            cx.publish("CHANNEL_CREATE", &Audience::User { user_id: *who }, dm);
        }
    }
    let (_, mine) = everyone.iter().find(|(who, _)| *who == me).ok_or_else(|| internal("the DM is gone"))?;
    created(&With("channel", mine))
}

/// Closing one and opening the next, again and again, would fill the other
/// one's list until their app can't load it any more.
const NEW: Limit = Limit { name: "dm-new", most: 10, within: Duration::from_secs(24 * 60 * 60) };

const LOCK: Query = Query { name: "lock a pair", sql: "SELECT pg_advisory_xact_lock(hashtext($1))" };

const BOTH_ARE_HERE: Query = Query {
    name: "are both here",
    sql: "SELECT 1 FROM users WHERE id IN ($1, $2) AND banned_at IS NULL AND deleted_at IS NULL HAVING count(*) = 2",
};

const CREATE: Query = Query {
    name: "create a dm",
    sql: "
WITH dm AS (INSERT INTO channels (id, type, position) VALUES ($1, 'dm', 0) RETURNING id)
INSERT INTO dm_recipients (channel_id, user_id) SELECT id, unnest(ARRAY[$2, $3]) FROM dm",
};

/// `false`: somebody was faster, and it is theirs.
async fn create(cx: &Cx, me: Id, other: Id) -> Result<(Id, bool), Refusal> {
    let pair = format!("dm:{}:{}", me.min(other), me.max(other));
    NEW.count(&cx.redis, &pair).await.map_err(too_often)?;
    let tx = cx.db.begin().await?;
    tx.run(&LOCK, [(&pair, Type::TEXT)]).await?;
    if let Some(dm) = between(&tx, me, other).await? {
        return Ok((dm, false));
    }
    if !tx.any(&BOTH_ARE_HERE, [(&me, Type::INT8), (&other, Type::INT8)]).await? {
        return Err(not_found("User"));
    }
    let dm = cx.ids.next();
    tx.run(&CREATE, [(&dm, Type::INT8), (&me, Type::INT8), (&other, Type::INT8)]).await?;
    tx.commit().await?;
    Ok((dm, true))
}

/// Only for the one who does it. The others keep all of it, and if they write
/// to each other again it is in a new one.
async fn close(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    let nothing = || not_found("DM channel");
    let place = place(&db, dm, me).await?.ok_or_else(nothing)?;
    if let Some(seat) = leave(&cx.app(), &db, me, dm, false).await? {
        has_hung_up(cx, seat, None).await;
    }
    is_closed(cx, crate::dms::close(&db, dm, me).await?.ok_or_else(nothing)?, me);
    if place.kind == "dm" {
        pets::leave_with(cx, dm).await;
    }
    just_ok()
}
