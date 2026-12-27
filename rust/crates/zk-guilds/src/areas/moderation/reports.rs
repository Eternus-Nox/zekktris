//! What members tell the moderators of their server.

use super::bans::ban_them;
use super::{reader, server_for};
use crate::audit::Deed;
use crate::lists::distinct;
use crate::locks::lock;
use crate::messages::delete::delete_one;
use crate::people::{PublicUser, must_exist, people};
use crate::refusal::{Refusal, bad_request, not_found, too_often};
use crate::request::{Answer, Cx, created, ok, ok_with};
use crate::rights::{
    BAN_MEMBERS, KICK_MEMBERS, MANAGE_GUILD, MANAGE_MESSAGES, MODERATE_MEMBERS, Permission, READ_MESSAGE_HISTORY, VIEW_CHANNEL,
    any_place, in_server, must_belong, place,
};
use crate::rules::one_of;
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tokio::try_join;
use zk_core::db::{Connection, Millis, Query, Type};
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

/// The columns of a [`StoredReport`].
macro_rules! of_report {
    () => {
        "id, guild_id, reporter_id, target_type, target_user_id, message_id, channel_id, message_content, reason, details, status, handled_by_id,
  handled_at, resolution_note, created_at"
    };
}

/// Nobody is shown those about themselves, or who filed them.
const REPORTS: Query = Query {
    name: "reports",
    sql: concat!(
        "SELECT ",
        of_report!(),
        " FROM reports
WHERE guild_id = $1 AND ($2 = 'all' OR status = $2) AND ($3::text IS NULL OR target_type = $3) AND id < $4
  AND target_user_id IS DISTINCT FROM $6
ORDER BY id DESC LIMIT $5"
    ),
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
    if let (Some(person), None) = (person, &reported) {
        must_exist(&db, person).await?;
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

// ── Handling one ────────────────────────────────────────────────────────────

const REPORT: Query = Query {
    name: "one report",
    sql: concat!("SELECT ", of_report!(), " FROM reports WHERE guild_id = $1 AND id = $2 AND target_user_id IS DISTINCT FROM $3"),
};

row! {
    struct Written { channel_id: Id, is_there: bool }
}

const WRITTEN: Query = Query { name: "where a message is", sql: "SELECT channel_id, deleted_at IS NULL AS is_there FROM messages WHERE id = $1" };

const HANDLED: Query = Query {
    name: "handle a report",
    sql: concat!(
        "UPDATE reports SET status = $2, handled_by_id = $3, handled_at = $4, resolution_note = $5 WHERE id = $1 AND guild_id = $6 RETURNING ",
        of_report!()
    ),
};

pub async fn handle(cx: &Cx, me: Id) -> Answer {
    let mut path = cx.path();
    let (guild, id) = (path.id("guildId"), path.id("reportId"));
    path.done()?;
    let mut body = cx.body().await?;
    let action = body.must("action", one_of(&["resolve", "dismiss"]));
    let note = body.maybe_text("note", 0..=1000);
    let deed = body.maybe("moderation", one_of(&["none", "ban", "delete_message"]));
    body.done()?;

    let (db, _) = server_for(cx, me, MODERATORS).await?;
    let report: Option<StoredReport> = db.one(&REPORT, [(&guild, Type::INT8), (&id, Type::INT8), (&me, Type::INT8)]).await?;
    let report = report.ok_or_else(|| not_found("Report"))?;
    // Whoever dismisses it does nothing about it.
    let deed = deed.filter(|_| action == "resolve").unwrap_or("none");
    match deed {
        "ban" => {
            let who = report.target_user_id.ok_or_else(|| bad_request("This report has no user to ban"))?;
            let reason = note.clone().unwrap_or_else(|| format!("Report {id}"));
            ban_them(cx, &db, me, guild, who, Some(&reason)).await?;
        }
        "delete_message" => delete_what_it_is_about(cx, &db, me, &report).await?,
        _ => {}
    }

    let is_message = report.target_type == "message";
    let (status, what) = if action == "resolve" { ("resolved", "report.resolve") } else { ("dismissed", "report.dismiss") };
    let handled = [
        (&id as _, Type::INT8),
        (&status as _, Type::TEXT),
        (&me as _, Type::INT8),
        (&Millis::now() as _, Type::TIMESTAMPTZ),
        (&note as _, Type::TEXT),
        (&guild as _, Type::INT8),
    ];
    let tx = cx.db.begin().await?;
    let mut handled: StoredReport = tx.one(&HANDLED, handled).await?.ok_or_else(|| not_found("Report"))?;
    let to = if is_message { ("message", report.message_id) } else { ("member", report.target_user_id) };
    let changes = json!({ "reportId": id, "reason": report.reason, "moderation": deed });
    Deed { guild, by: Some(me), what, to, changes }.because(cx, &tx, note.as_deref()).await?;
    tx.commit().await?;
    if handled.message_content.is_some() && !reader(&db, guild, me).await?(handled.channel_id) {
        handled.message_content = None;
    }
    ok_with("report", &Report { stored: handled, reporter: None, target_user: None })
}

/// They have to be allowed to where the message is. If nothing is left of it,
/// where it was; and if nobody knows that either, in the whole server.
async fn delete_what_it_is_about(cx: &Cx, db: &Connection, me: Id, report: &StoredReport) -> Result<(), Refusal> {
    let about = report.message_id.filter(|_| report.target_type == "message");
    let message = about.ok_or_else(|| bad_request("This report is not about a message"))?;
    let written: Option<Written> = db.one(&WRITTEN, [(&message, Type::INT8)]).await?;
    match written.as_ref().map(|w| w.channel_id).or(report.channel_id) {
        Some(channel) => any_place(db, channel, me).await?.map(|p| p.rights).unwrap_or_default().must_all(&[VIEW_CHANNEL, MANAGE_MESSAGES])?,
        None => in_server(db, report.guild_id, me).await?.unwrap_or_default().must(MANAGE_MESSAGES)?,
    }
    // Somebody else may have been faster.
    if let Some(Written { channel_id, is_there: true }) = written {
        delete_one(cx, Some(report.guild_id), channel_id, message, None).await?;
    }
    Ok(())
}
