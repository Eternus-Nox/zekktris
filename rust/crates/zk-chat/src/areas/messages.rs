//! The messages of a channel (apps/api/src/routes/messages.ts).

mod delete;
mod edit;
mod own_reactions;
mod pins;
mod polls;
mod reactions;
mod send;
mod threads;

use crate::messages::{Attachment, Stored, message, messages, stored};
use crate::receipts;
use crate::refusal::not_found;
use crate::request::{Answer, Cx, ok_with};
use crate::rights::readable;
use crate::routes::{Route, routes};
use crate::signin::{account, siri_with_files};
use crate::{attachments, stored_messages, there};
use serde::Serialize;
use tokio::try_join;
use zk_core::db::{Connection, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/channels/:channelId/messages" => account(list),
    POST "/api/v1/channels/:channelId/messages" => siri_with_files(send::send),
    GET "/api/v1/channels/:channelId/messages/:messageId" => account(show),
    PATCH "/api/v1/channels/:channelId/messages/:messageId" => account(edit::edit),
    DELETE "/api/v1/channels/:channelId/messages/:messageId" => account(delete::delete),
    POST "/api/v1/channels/:channelId/messages/purge" => account(delete::empty),
    GET "/api/v1/channels/:channelId/messages/:messageId/reactions/*emoji" => account(reactions::who),
    DELETE "/api/v1/channels/:channelId/messages/:messageId/reactions" => account(reactions::clear),
    DELETE "/api/v1/channels/:channelId/messages/:messageId/reactions/*emoji" => account(reactions::clear_emoji),
    DELETE "/api/v1/channels/:channelId/messages/:messageId/reactions/*emoji/:userId" => account(reactions::remove),
    PUT "/api/v1/channels/:channelId/messages/:messageId/reactions/*emoji/@me" => account(own_reactions::react),
    DELETE "/api/v1/channels/:channelId/messages/:messageId/reactions/*emoji/@me" => account(own_reactions::take_back),
    GET "/api/v1/channels/:channelId/pins" => account(pins::pins),
    PUT "/api/v1/channels/:channelId/pins/:messageId" => account(pins::pin),
    DELETE "/api/v1/channels/:channelId/pins/:messageId" => account(pins::unpin),
    POST "/api/v1/channels/:channelId/polls/:pollId/options/:optionId/vote" => account(polls::vote),
    DELETE "/api/v1/channels/:channelId/polls/:pollId/options/:optionId/vote" => account(polls::take_back),
    POST "/api/v1/channels/:channelId/polls/:pollId/end" => account(polls::end),
    GET "/api/v1/channels/:channelId/attachments" => account(gallery),
    POST "/api/v1/channels/:channelId/messages/:messageId/threads" => account(threads::start),
    POST "/api/v1/channels/:channelId/posts" => account(threads::post),
];

async fn list(cx: &Cx, me: Id) -> Answer {
    let channel = cx.path_id("channelId")?;
    let mut query = cx.query();
    let [before, after, around] = ["before", "after", "around"].map(|name| query.maybe_id(name));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    if around.is_some() && (before.is_some() || after.is_some()) {
        query.refuse("around is mutually exclusive with before/after");
    }
    query.done()?;

    let db = cx.db.connection().await?;
    let place = readable(&db, channel, me).await?;
    let rows = match (around, after, before) {
        (Some(around), ..) => page_around(&db, channel, around, limit).await?,
        (None, Some(after), None) => page(&db, &OLDEST, channel, after.0, i64::MAX, limit).await?,
        _ => page(&db, &NEWEST, channel, after.map_or(-1, |id| id.0), before.map_or(i64::MAX, |id| id.0), limit).await?,
    };
    if place.is_dm() {
        let unseen: Vec<Id> = rows.iter().filter(|m| m.unseen && m.author_id != Some(me)).map(|m| m.id).collect();
        if !unseen.is_empty() {
            cx.tasks.run(receipts::viewed(cx.app(), channel, place.kind == "dm", unseen, me));
        }
    }
    let messages: Vec<_> = messages(cx, &db, rows, me).await?.into_iter().map(|m| m.asked_by(me)).collect();
    ok_with("messages", &messages)
}

/// Between two ids, the newest first.
const NEWEST: Query = Query {
    name: "newest messages",
    sql: stored_messages!(
        concat!("SELECT * FROM messages WHERE channel_id = $1 AND id > $2 AND id < $3 AND ", there!("messages"), " ORDER BY id DESC LIMIT $4"),
        "m.id DESC"
    ),
};
const OLDEST: Query = Query {
    name: "oldest messages",
    sql: stored_messages!(
        concat!("SELECT * FROM messages WHERE channel_id = $1 AND id > $2 AND id < $3 AND ", there!("messages"), " ORDER BY id LIMIT $4"),
        "m.id"
    ),
};

async fn page(db: &Connection, query: &Query, channel: Id, after: i64, before: i64, limit: i64) -> Result<Vec<Stored>, Failed> {
    db.all(query, [(&channel, Type::INT8), (&after, Type::INT8), (&before, Type::INT8), (&limit, Type::INT8)]).await
}

/// Half of them older, then the message itself if it is still there, then
/// newer ones. Of both kinds at least one.
async fn page_around(db: &Connection, channel: Id, around: Id, limit: i64) -> Result<Vec<Stored>, Failed> {
    let half = (limit / 2).max(1);
    let (mut rows, mut from_there) = try_join!(
        page(db, &NEWEST, channel, -1, around.0, half),
        page(db, &OLDEST, channel, around.0 - 1, i64::MAX, (limit - half).max(2)),
    )?;
    if from_there.first().is_some_and(|m| m.id != around) {
        from_there.truncate((limit - half).max(1) as usize);
    }
    rows.reverse();
    rows.append(&mut from_there);
    Ok(rows)
}

async fn show(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (channel, id) = (path.id("channelId"), path.id("messageId"));
    path.done()?;

    let db = cx.db.connection().await?;
    readable(&db, channel, me).await?;
    let found = stored(&db, channel, id).await?.ok_or_else(|| not_found("Message"))?;
    ok_with("message", &message(cx, &db, found, me).await?.asked_by(me))
}

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Sent { message_id: Id, author_id: Option<Id>, created_at: Millis }
}

const GALLERY: Query = Query {
    name: "gallery",
    sql: attachments!(
        concat!(
            "JOIN messages m ON m.id = f.message_id WHERE m.channel_id = $1 AND f.id < $2 AND NOT f.is_thumbnail AND NOT f.is_voice_message AND ",
            there!("m"),
            " AND ($3::text IS NULL OR ($3 = 'media') = (f.content_type LIKE 'image/%' OR f.content_type LIKE 'video/%'))
ORDER BY f.id DESC LIMIT $4"
        ),
        ", m.id AS message_id, m.author_id, m.created_at"
    ),
};

/// All files of a channel, the newest first. Of an encrypted one the app sorts
/// them itself: what they are can't be seen here.
async fn gallery(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    struct Shown {
        #[serde(flatten)]
        file: Attachment,
        #[serde(flatten)]
        sent: Sent,
    }
    let channel = cx.path_id("channelId")?;
    let mut query = cx.query();
    let before = query.maybe_id("before").unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    let kind = query.maybe_one_of("kind", &["media", "files"]);
    query.done()?;

    // Where there are few files it looks through those of all channels.
    let db = cx.searches.connection().await?;
    readable(&db, channel, me).await?;
    let files: Vec<(Attachment, Sent)> =
        db.all_anew(&GALLERY, [(&channel, Type::INT8), (&before, Type::INT8), (&kind, Type::TEXT), (&limit, Type::INT8)]).await?;
    ok_with("attachments", &files.into_iter().map(|(file, sent)| Shown { file, sent }).collect::<Vec<_>>())
}
