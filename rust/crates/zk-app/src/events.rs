//! Events of a server, as the apps get them.

use crate::app::App;
use crate::lists::distinct;
use crate::people::{PublicUser, people};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Millis};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct StoredEvent {
        pub id: Id,
        pub guild_id: Id,
        #[serde(skip)]
        creator_id: Option<Id>,
        pub name: String,
        description: Option<String>,
        pub start_at: Millis,
        pub end_at: Option<Millis>,
        pub location_kind: String,
        pub location_channel_id: Option<Id>,
        pub location_text: Option<String>,
        pub status: String,
        #[serde(skip)]
        pub image_url: Option<String>,
        created_at: Millis,
        updated_at: Millis,
        #[serde(skip)]
        going: i64,
        #[serde(skip)]
        maybe: i64,
        #[serde(skip)]
        declined: i64,
        /// What whoever asks has answered.
        my_rsvp: Option<String>,
    }
}

/// The statement for [`StoredEvent`] rows, around one that picks or changes
/// some of `scheduled_events`. `$1` is who asks.
#[macro_export]
macro_rules! stored_events {
    ($picked:literal) => {
        concat!(
            "WITH e AS (",
            $picked,
            ")
SELECT e.id, e.guild_id, e.creator_id, e.name, e.description, e.start_at, e.end_at, e.location_kind, e.location_channel_id,
  e.location_text, e.status, e.image_url, e.created_at, e.updated_at, answers.going, answers.maybe, answers.declined, answers.my_rsvp
FROM e
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE status = 'going') AS going, count(*) FILTER (WHERE status = 'maybe') AS maybe,
    count(*) FILTER (WHERE status = 'declined') AS declined, max(status) FILTER (WHERE user_id = $1) AS my_rsvp
  FROM event_rsvps WHERE event_id = e.id
) answers
ORDER BY e.start_at, e.id"
        )
    };
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(flatten)]
    stored: StoredEvent,
    creator: Option<Arc<PublicUser>>,
    image_url: Option<String>,
    rsvp_counts: Answers,
}

impl Event {
    /// Without what whoever asked has answered: each app would take that for
    /// the answer of its own person.
    pub fn for_all(&self) -> Value {
        self.without(&["myRsvp"])
    }

    /// For those who have it already: what has changed is the event, not who
    /// comes.
    pub fn without_answers(&self) -> Value {
        self.without(&["myRsvp", "rsvpCounts"])
    }

    fn without(&self, names: &[&str]) -> Value {
        let mut event = json!(self);
        if let Some(fields) = event.as_object_mut() {
            fields.retain(|name, _| !names.contains(&name.as_str()));
        }
        event
    }

    pub fn audience(&self) -> Audience {
        audience(self.stored.guild_id, self.stored.location_channel_id)
    }
}

/// Whoever sees the channel it is in, or all of the server.
pub fn audience(guild: Id, channel: Option<Id>) -> Audience {
    channel.map_or(Audience::Guild { guild_id: guild }, |channel| Audience::Channel { channel_id: channel, guild_id: Some(guild), but_not: None })
}

#[derive(Debug, Serialize)]
struct Answers {
    going: i64,
    maybe: i64,
    declined: i64,
}

pub async fn events(app: &App, db: &Connection, stored: Vec<StoredEvent>) -> Result<Vec<Event>, Failed> {
    let people = people(db, &distinct(stored.iter().map(|e| e.creator_id))).await?;
    let event = |stored: StoredEvent| Event {
        creator: stored.creator_id.and_then(|id| people.get(&id).cloned()),
        image_url: stored.image_url.as_deref().and_then(|url| app.pictures.address(url)),
        rsvp_counts: Answers { going: stored.going, maybe: stored.maybe, declined: stored.declined },
        stored,
    };
    Ok(stored.into_iter().map(event).collect())
}
