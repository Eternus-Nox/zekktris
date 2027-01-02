//! Events begin and end.

use crate::app::App;
use crate::events::{StoredEvent, events};
use crate::push::{Notification, notify_each};
use crate::refusal::Refusal;
use crate::rights::who_sees;
use crate::stored_events;
use std::collections::HashSet;
use std::sync::Arc;
use zk_core::db::{Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

const BEGIN: Query = Query {
    name: "events that begin",
    sql: stored_events!("UPDATE scheduled_events SET status = 'active', updated_at = $2 WHERE status = 'scheduled' AND start_at <= $2 RETURNING *"),
};

/// One without an end goes on until somebody ends it.
const END: Query = Query {
    name: "events that end",
    sql: stored_events!("UPDATE scheduled_events SET status = 'completed', updated_at = $2 WHERE status = 'active' AND end_at <= $2 RETURNING *"),
};

pub async fn begin_and_end(app: &Arc<App>) -> Result<(), Refusal> {
    let (nobody, now) = (Id(0), Millis::now());
    let db = app.db.connection().await?;
    let begun: Vec<StoredEvent> = db.all(&BEGIN, [(&nobody, Type::INT8), (&now, Type::TIMESTAMPTZ)]).await?;
    let ended: Vec<StoredEvent> = db.all(&END, [(&nobody, Type::INT8), (&now, Type::TIMESTAMPTZ)]).await?;
    if begun.is_empty() && ended.is_empty() {
        return Ok(());
    }
    log!(Info, "events", begun = begun.len(), ended = ended.len());
    // Nobody has to come to what is over already: that was while the server was
    // off.
    let over: HashSet<Id> = ended.iter().map(|event| event.id).collect();
    let starts: Vec<Start> = begun.iter().filter(|event| !over.contains(&event.id)).map(Start::of).collect();
    for event in events(app, &db, begun.into_iter().chain(ended).collect()).await? {
        app.publish("SCHEDULED_EVENT_UPDATE", &event.audience(), &event.without_answers());
    }
    app.tasks.run(call_in(app.clone(), starts));
    Ok(())
}

struct Start {
    event: Id,
    guild: Id,
    channel: Option<Id>,
    says: String,
}

impl Start {
    fn of(event: &StoredEvent) -> Start {
        let says = match (event.location_kind.as_str(), event.location_text.as_deref().filter(|text| !text.is_empty())) {
            ("voice_channel", _) => format!("{} — tap to join", event.name),
            (_, Some(place)) => format!("{} — {place}", event.name),
            (_, None) => event.name.clone(),
        };
        Start { event: event.id, guild: event.guild_id, channel: event.location_channel_id, says }
    }
}

/// It may have a name that only those who see its channel are to read.
const WHO_COMES: Query = Query {
    name: "who comes to an event",
    sql: "
SELECT r.user_id AS id FROM event_rsvps r JOIN guild_members m ON m.guild_id = $2 AND m.user_id = r.user_id
WHERE r.event_id = $1 AND r.status IN ('going', 'maybe') ORDER BY r.user_id",
};

row! {
    struct Server { name: String }
}

const SERVER: Query = Query { name: "name of a server", sql: "SELECT name FROM guilds WHERE id = $1" };

/// Whoever said they come, or perhaps, gets a notification. One event after the
/// other: many can begin at the full hour.
async fn call_in(app: Arc<App>, starts: Vec<Start>) {
    for start in starts {
        if let Err(why) = told(&app, &start).await {
            log!(Warn, "cannot say that an event begins", eventId = start.event, err = why.to_string());
        }
    }
}

async fn told(app: &Arc<App>, Start { event, guild, channel, says }: &Start) -> Result<(), Failed> {
    let db = app.db.connection().await?;
    let mut whom: Vec<Id> = db.all(&WHO_COMES, [(event, Type::INT8), (guild, Type::INT8)]).await?;
    if let Some(channel) = channel {
        whom = who_sees(&db, *channel, &whom).await?;
    }
    if whom.is_empty() {
        return Ok(());
    }
    let server: Option<Server> = db.one(&SERVER, [(guild, Type::INT8)]).await?;
    drop(db);
    let what = Notification {
        title: format!("{}: Event starting now", server.map_or("a server".into(), |server| server.name)),
        body: says.clone(),
        url: format!("/channels/{guild}"),
        // If it is moved, the next one takes the place of this one.
        tag: format!("event-{event}"),
        kind: Some("message"),
        ..Notification::default()
    };
    notify_each(app.clone(), &whom, Arc::new(move |_| what.clone())).await;
    Ok(())
}
