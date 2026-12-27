//! Channels, as the apps get them.

use crate::people::is_false;
use serde::Serialize;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    /// Of a server. A DM has more.
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Channel {
        pub id: Id,
        #[serde(rename = "type")]
        pub kind: String,
        pub guild_id: Option<Id>,
        pub parent_id: Option<Id>,
        name: Option<String>,
        topic: Option<String>,
        pub position: i32,
        nsfw: bool,
        rate_limit_per_user: i32,
        voice_disabled: bool,
        last_message_id: Option<Id>,
        parent_message_id: Option<Id>,
        pub thread_archived_at: Option<Millis>,
        thread_last_activity_at: Option<Millis>,
        thread_auto_archive_minutes: Option<i32>,
        pub thread_resolved_at: Option<Millis>,
        link_url: Option<String>,
        created_at: Millis,
        /// Not everyone may do the same in it. Only the list of a server says so.
        #[serde(skip_serializing_if = "is_false")]
        restricted: bool,
    }
}

/// The statement for [`Channel`] rows: when one is restricted, which rows `c`
/// of `channels` it is about, and what is to come after the columns.
#[macro_export]
macro_rules! channels {
    ($restricted:literal, $which:literal) => {
        $crate::channels!($restricted, $which, "")
    };
    ($restricted:literal, $which:literal, $more:literal) => {
        concat!(
            "SELECT c.id, c.type::text AS kind, c.guild_id, c.parent_id, c.name, c.topic, c.position, c.nsfw, c.rate_limit_per_user, c.voice_disabled,
  c.last_message_id, c.parent_message_id, c.thread_archived_at, c.thread_last_activity_at, c.thread_auto_archive_minutes, c.thread_resolved_at,
  c.link_url, c.created_at, ",
            $restricted,
            " AS restricted",
            $more,
            " FROM channels c ",
            $which
        )
    };
}

const CHANNEL: Query = Query { name: "channel", sql: channels!("false", "WHERE c.id = $1") };

/// Also one that was deleted.
pub async fn channel(db: &Connection, id: Id) -> Result<Option<Channel>, Failed> {
    db.one(&CHANNEL, [(&id, Type::INT8)]).await
}
