//! Whoever has been muted for a while is taken to the channel for people who are
//! away, if the server has one. Nobody can speak there.

use crate::app::App;
use crate::areas::voice::moving::{Moved, take};
use crate::calls::{Seat, put_out};
use crate::refusal::Refusal;
use crate::rights::{CONNECT, place};
use std::sync::Arc;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    struct To { to: Id }
}

/// A server keeps the setting when the channel is deleted.
const AWAY: Query = Query {
    name: "who is away",
    sql: "
SELECT v.user_id, v.channel_id, v.guild_id, c.id AS to FROM voice_states v
JOIN guilds g ON g.id = v.guild_id AND g.deleted_at IS NULL JOIN channels c ON c.id = g.afk_channel_id AND c.deleted_at IS NULL
WHERE v.self_mute AND v.self_mute_at < $1 - make_interval(secs => g.afk_timeout_seconds) AND v.channel_id <> c.id
ORDER BY v.guild_id, v.user_id",
};

pub async fn move_them(app: &Arc<App>) -> Result<(), Refusal> {
    let db = app.db.connection().await?;
    let away: Vec<(Seat, To)> = db.all(&AWAY, [(&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    let mut moved = Vec::new();
    for (seat, To { to }) in away {
        match move_one(app, &db, seat, to).await {
            Ok(one) => moved.extend(one),
            // The others have been moved, and have to hear of it.
            Err(why) => log!(Warn, "somebody who is away was not moved", userId = seat.user_id, err = why.to_string()),
        }
    }
    drop(db);
    if moved.is_empty() {
        return Ok(());
    }
    log!(Info, "people who are away were moved", count = moved.len());
    put_out(app, &moved.iter().map(|one| one.from).collect::<Vec<_>>()).await;
    for one in moved {
        one.tell(app);
    }
    Ok(())
}

/// Their app goes there by itself. If it weren't let in they would be out of
/// their call, and still be seen there.
async fn move_one(app: &App, db: &Connection, seat: Seat, to: Id) -> Result<Option<Moved>, Failed> {
    if !place(db, to, seat.user_id).await?.is_some_and(|place| place.rights.may(CONNECT)) {
        return Ok(None);
    }
    take(app, db, seat, to, true).await
}
