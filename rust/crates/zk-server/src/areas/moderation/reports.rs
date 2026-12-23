//! What members tell the moderators of their server.

use super::{reader, server_for};
use crate::lists::distinct;
use crate::locks::lock;
use crate::people::{PublicUser, people};
use crate::refusal::{bad_request, not_found, too_often};
use crate::request::{Answer, Cx, created, ok};
use crate::rights::{
    BAN_MEMBERS, KICK_MEMBERS, MANAGE_GUILD, MANAGE_MESSAGES, MODERATE_MEMBERS, Permission, READ_MESSAGE_HISTORY, VIEW_CHANNEL,
    must_belong, place,
};
use crate::rules::one_of;
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tokio::try_join;
use zk_core::db::{Millis, Query, Type};
use zk_core::id::Id;
use zk_core::limits::Limit;
use zk_core::row;

/// Whoever may do one of these is a moderator.
const MODERATORS: &[Permission] = &[MANAGE_MESSAGES, KICK_MEMBERS, BAN_MEMBERS, MODERATE_MEMBERS, MANAGE_GUILD];

row! {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StoredReport {
        id: Id,
        guild_id: Id,
        #[serde(skip)]
        reporter_id: Option<Id>,
        target_type: String,
        #[serde(skip)]
        target_user_id: Option<Id>,
        message_id: Option<Id>,
        channel_id: Option<Id>,
        message_content: Option<String>,
        reason: String,
        details: Option<String>,
        status: String,
        handled_by_id: Option<Id>,
        handled_at: Option<Millis>,
        resolution_note: Option<String>,
        created_at: Millis,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    #[serde(flatten)]
    stored: StoredReport,
    reporter: Option<Arc<PublicUser>>,
    target_user: Option<Arc<PublicUser>>,
}

/// Nobody is shown those about themselves, or who filed them.
const REPORTS: Query = Query {
    name: "reports",
    sql: "
SELECT id, guild_id, reporter_id, target_type, target_user_id, message_id, channel_id, message_content, reason, details, status, handled_by_id,
  handled_at, resolution_note, created_at
FROM reports
WHERE guild_id = $1 AND ($2 = 'all' OR status = $2) AND ($3::text IS NULL OR target_type = $3) AND id < $4
  AND target_user_id IS DISTINCT FROM $6
ORDER BY id DESC LIMIT $5",
};

row! {
    struct Open { reports: i64 }
}

const OPEN: Query = Query {
    name: "open reports",
    sql: "SELECT count(*) AS reports FROM reports WHERE guild_id = $1 AND status = 'open' AND target_user_id IS DISTINCT FROM $2",
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reports {
    reports: Vec<Report>,
    open_count: i64,
}

pub async fn all(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut query = cx.query();
    let status = query.maybe_one_of("status", &["open", "resolved", "dismissed", "all"]).unwrap_or("open");
    let about = query.maybe_one_of("targetType", &["message", "user"]);
    let before = query.maybe_id("before").unwrap_or(Id(i64::MAX));
    let limit = query.maybe_number("limit", 1..=100).unwrap_or(50);
    query.done()?;

    let (db, _) = server_for(cx, me, MODERATORS).await?;
    let which = [(&guild as _, Type::INT8), (&status as _, Type::TEXT), (&about as _, Type::TEXT), (&before as _, Type::INT8), (&limit as _, Type::INT8), (&me as _, Type::INT8)];
    let (stored, open) = try_join!(db.all(&REPORTS, which), db.one(&OPEN, [(&guild, Type::INT8), (&me, Type::INT8)]))?;
    let (mut stored, open): (Vec<StoredReport>, Option<Open>) = (stored, open);
    if stored.iter().any(|r| r.message_content.is_some()) {
        let reads = reader(&db, guild, me).await?;
        for report in &mut stored {
            report.message_content.take_if(|_| !reads(report.channel_id));
        }
    }
    let people = people(&db, &distinct(stored.iter().flat_map(|r| [r.reporter_id, r.target_user_id]))).await?;
    let person = |id: Option<Id>| id.and_then(|id| people.get(&id).cloned());
    let reports = stored.into_iter().map(|stored| Report { reporter: person(stored.reporter_id), target_user: person(stored.target_user_id), stored }).collect();
    ok(&Reports { reports, open_count: open.map_or(0, |o| o.reports) })
}

const FILED: Limit = Limit { name: "report-create", most: 10, within: Duration::from_secs(600) };

row! {
    struct Reported { author_id: Option<Id>, channel_id: Id, content: String }
}

/// Not one that nobody can read any more.
const MESSAGE: Query = Query {
    name: "reported message",
    sql: "SELECT author_id, channel_id, content FROM messages WHERE id = $1 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > now())",
};

row! {
    struct Filed { id: Id }
}

/// Who has reported the same before gets that one, as long as it is open.
const SAME: Query = Query {
    name: "same report",
    sql: "
SELECT id FROM reports
WHERE guild_id = $1 AND reporter_id = $2 AND status = 'open' AND target_type = $3
  AND CASE $3 WHEN 'message' THEN message_id = $4 ELSE target_user_id = $5 END
ORDER BY id LIMIT 1",
};
const FILE: Query = Query {
    name: "file a report",
    sql: "
INSERT INTO reports (id, guild_id, reporter_id, target_type, target_user_id, message_id, channel_id, message_content, reason, details)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
};
const PERSON: Query = Query { name: "is there such a person", sql: "SELECT 1 FROM users WHERE id = $1" };

pub async fn file(cx: &Cx, me: Id) -> Answer {
    let guild = cx.path_id("guildId")?;
    let mut body = cx.body().await?;
    let about = body.must("targetType", one_of(&["message", "user"]));
    let person = body.maybe_id("targetUserId");
    let message = body.maybe_id("messageId");
    let reason = body.must("reason", one_of(&["spam", "harassment", "nsfw", "violence", "other"]));
    let details = body.maybe_text("details", 0..=1000);
    body.done()?;

    let db = cx.db.connection().await?;
    must_belong(&db, guild, me).await?;
    FILED.count(&cx.redis, &me.to_string()).await.map_err(too_often)?;

    let (person, message, reported) = if about == "message" {
        let message = message.ok_or_else(|| bad_request("messageId is required to report a message"))?;
        // Only one that they can read themselves: nobody else learns that
        // there is such a message.
        let gone = || not_found("Message");
        let reported: Reported = db.one(&MESSAGE, [(&message, Type::INT8)]).await?.ok_or_else(gone)?;
        let place = place(&db, reported.channel_id, me).await?.filter(|p| p.guild_id == Some(guild)).ok_or_else(gone)?;
        if !place.rights.may(VIEW_CHANNEL) || !place.rights.may(READ_MESSAGE_HISTORY) {
            return Err(gone());
        }
        (reported.author_id, Some(message), Some(reported))
    } else {
        (Some(person.ok_or_else(|| bad_request("targetUserId is required to report a user"))?), None, None)
    };
    if person == Some(me) {
        return Err(bad_request("You can’t report yourself"));
    }
    if reported.is_none() && !db.any(&PERSON, [(&person, Type::INT8)]).await? {
        return Err(not_found("User"));
    }

    let same = [
        (&guild as _, Type::INT8),
        (&me as _, Type::INT8),
        (&about as _, Type::TEXT),
        (&message as _, Type::INT8),
        (&person as _, Type::INT8),
    ];
    let tx = cx.db.begin().await?;
    // One at a time, or two taps on the button would be two reports.
    lock(&tx, "reports", me).await?;
    let same: Option<Filed> = tx.one(&SAME, same).await?;
    let id = match same {
        Some(Filed { id }) => id,
        None => {
            let id = cx.ids.next();
            let (channel, content) = (reported.as_ref().map(|r| r.channel_id), reported.as_ref().map(|r| &r.content));
            let report = [
                (&id as _, Type::INT8),
                (&guild as _, Type::INT8),
                (&me as _, Type::INT8),
                (&about as _, Type::TEXT),
                (&person as _, Type::INT8),
                (&message as _, Type::INT8),
                (&channel as _, Type::INT8),
                (&content as _, Type::TEXT),
                (&reason as _, Type::TEXT),
                (&details as _, Type::TEXT),
            ];
            tx.run(&FILE, report).await?;
            id
        }
    };
    tx.commit().await?;
    // What it says is for the moderators.
    created(&json!({ "ok": true, "reportId": id }))
}
