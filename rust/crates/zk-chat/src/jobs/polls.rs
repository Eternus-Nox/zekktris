//! Polls whose time is over.

use crate::app::App;
use crate::refusal::Refusal;
use serde::Serialize;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Serialize)]
    struct Ended { poll_id: Id, message_id: Id, channel_id: Id, guild_id: Option<Id>, closed_at: Option<Millis> }
}

/// Also one in a message that was deleted, but there is nothing to tell then.
const END: Query = Query {
    name: "end polls",
    sql: "
WITH ended AS (UPDATE polls SET closed_at = $1 WHERE closed_at IS NULL AND expires_at <= $1 RETURNING id, message_id, closed_at)
SELECT e.id AS poll_id, m.id AS message_id, m.channel_id, c.guild_id, e.closed_at
FROM ended e JOIN messages m ON m.id = e.message_id JOIN channels c ON c.id = m.channel_id WHERE m.deleted_at IS NULL ORDER BY e.id",
};

/// The apps change that in the message they have: much less than all of it. Who
/// votes later is refused anyway.
pub async fn end(app: &Arc<App>) -> Result<(), Refusal> {
    let ended: Vec<Ended> = app.db.all(&END, [(&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    for poll in &ended {
        let whoever_sees_it = Audience::Channel { channel_id: poll.channel_id, guild_id: poll.guild_id, but_not: None };
        app.publish("MESSAGE_POLL_UPDATE", &whoever_sees_it, poll);
    }
    if !ended.is_empty() {
        log!(Info, "polls ended", count = ended.len());
    }
    Ok(())
}
