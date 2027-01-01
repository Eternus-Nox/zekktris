//! Sending a message.

mod files;
#[cfg(test)]
mod tests;

use self::files::{Came, Kept};
use super::edit::content;
use crate::app::App;
use crate::badges::look_over_once_a_minute;
use crate::bots;
use crate::dms::{Mine, everyone_in, is_encrypted, listen, mine, must_be_let_write};
use crate::gates::{LAST_MESSAGE, Said, Sending, must_be_allowed, must_be_let_send, must_have_waited};
use crate::locks::lock_writer;
use crate::mentions::Mentions;
use crate::messages::create::{New, Poll, create};
use crate::messages::notify::{self, News};
use crate::messages::{Message, Stored, message, previews, stored};
use crate::mutes::must_not_be_muted;
use crate::people::is_false;
use crate::pets::{Care, care};
use crate::pokes;
use crate::receipts::{ReadState, start_timers, waits};
use crate::refusal::{Refusal, bad_request, conflict, forbidden, not_found, too_often};
use crate::request::{Answer, Cx, Reply, With, created};
use crate::rights::{EMBED_LINKS, Place, must_hold_messages, readable, seen};
use crate::rules::{Fields, Given, Notes, flag, id, list, number_within, object, or_null, some, text, whole};
use crate::signin::{Caller, Known};
use crate::streaks;
use crate::watch_words::{Written, look_for};
use crate::{stored_messages, there};
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tokio::join;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Json, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::js::{len16, trim};
use zk_core::json::Value;
use zk_core::limits::Limit;
use zk_core::row;

/// How fast people write into a server is counted in memory (`house_rules`).
const TO_A_DM: Limit = Limit { name: "dm-send", most: 20, within: Duration::from_secs(10) };

// ── What somebody wants to send ─────────────────────────────────────────────

struct Draft {
    by: Known,
    text: String,
    reply_to: Option<Id>,
    poll: Option<Question>,
    forward: Option<Id>,
    sticker: Option<Id>,
    voice: Option<Voice>,
    /// By this the app knows its message again, and we know a send again that
    /// comes twice.
    nonce: Option<String>,
    /// And by this each time it tried.
    attempt: Option<String>,
    /// They saw what is above it. Not whoever has their watch send something.
    is_a_read: bool,
    sizes: Vec<Option<Size>>,
}

struct Question {
    text: String,
    answers: Vec<String>,
    multiple_choice: bool,
    hours: f64,
}

struct Voice {
    seconds: i64,
    waveform: String,
}

/// In pixels, of a picture that we can't look at.
#[derive(Clone, Copy)]
struct Size {
    width: Option<i64>,
    height: Option<i64>,
}

/// Never a reason to refuse anything.
fn attempt(value: Given, _: &mut Notes) -> Option<String> {
    let fits = |text: &String| (1..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b));
    if let Some(Value::Text(text)) = value { Some(text).filter(fits) } else { None }
}

impl Draft {
    fn of(mut body: Fields, by: Known) -> Result<Draft, Refusal> {
        let question = object(|poll| Question {
            text: poll.text("question", 1..=300),
            answers: poll.must("options", some(2..=10, text(1..=80))),
            multiple_choice: poll.maybe("multipleChoice", flag).unwrap_or(false),
            hours: poll.must("durationHours", number_within(1..=168)),
        });
        let voice = object(|voice| Voice { seconds: voice.must("durationSeconds", whole(1..=300)), waveform: voice.text("waveform", 1..=2048) });
        let size = object(|file| {
            let [width, height] = ["width", "height"].map(|side| file.maybe(side, whole(1..=100_000)));
            file.maybe("hasThumbnail", flag);
            Size { width, height }
        });
        let draft = Draft {
            by,
            text: body.maybe("content", content).unwrap_or_default(),
            reply_to: body.unless_null("replyToId", id),
            poll: body.maybe("poll", question),
            forward: body.maybe_id("forwardFromMessageId"),
            sticker: body.maybe_id("stickerId"),
            voice: body.maybe("voiceMessage", voice),
            nonce: body.maybe_text("nonce", 0..=64).filter(|nonce| !nonce.is_empty()),
            attempt: body.maybe("attemptId", attempt).flatten(),
            // Siri can't show them anything, whatever is said here.
            is_a_read: !body.maybe("notARead", flag).unwrap_or(false) && !matches!(by, Known::Siri { .. }),
            sizes: body.maybe("attachments", list(50, or_null(size))).unwrap_or_default(),
        };
        body.done().map(|()| draft)
    }

    /// The token, if it is one that Postgres can keep. Every app's is. A bot may
    /// say the same each time, and only hears it again.
    fn token(&self) -> Option<&str> {
        let can_be_kept = |nonce: &&str| nonce.bytes().all(|b| (b' '..=b'~').contains(&b));
        self.nonce.as_deref().filter(can_be_kept).filter(|_| !matches!(self.by, Known::Bot(_)))
    }

    /// Of the poll, for everybody to read.
    fn asks(&self) -> Option<String> {
        self.poll.as_ref().map(|poll| [&poll.text].into_iter().chain(&poll.answers).map(String::as_str).collect::<Vec<_>>().join("\n"))
    }

    fn is_empty(&self) -> bool {
        trim(&self.text).is_empty() && self.poll.is_none() && self.sticker.is_none() && self.forward.is_none()
    }
}

impl Question {
    fn poll(&self) -> Result<Poll, Refusal> {
        let fits = |text: &str, most: usize| (1..=most).contains(&len16(text));
        let question = trim(&self.text);
        if !fits(question, 300) {
            return Err(bad_request("Poll question must be 1-300 chars"));
        }
        let options: Vec<String> = self.answers.iter().map(|answer| trim(answer).to_owned()).collect();
        if !options.iter().all(|option| fits(option, 80)) {
            return Err(bad_request("Each option must be 1-80 chars"));
        }
        if options.iter().enumerate().any(|(i, option)| options[..i].contains(option)) {
            return Err(bad_request("Poll options must be unique"));
        }
        let ends_at = Millis(Millis::now().0 + (self.hours * 3_600_000.0) as i64);
        Ok(Poll { question: question.to_owned(), options, multiple_choice: self.multiple_choice, ends_at })
    }
}

/// As it goes out to everyone, and back to whoever sent it.
#[derive(Serialize)]
struct Echo<'a> {
    #[serde(flatten)]
    message: &'a Message,
    #[serde(skip_serializing_if = "Option::is_none")]
    nonce: Option<&'a str>,
    #[serde(rename = "attemptId", skip_serializing_if = "Option::is_none")]
    attempt: Option<&'a str>,
    /// It was stored by an earlier attempt.
    #[serde(skip_serializing_if = "is_false")]
    repeated: bool,
}

/// What is said to Siri goes to people they write with. What they can read
/// elsewhere it doesn't bring there.
fn must_not_be_siri(by: Known, does: &str) -> Result<(), Refusal> {
    if let Known::Siri { .. } = by { Err(forbidden(&format!("An intent token {does}"))) } else { Ok(()) }
}

pub async fn send(cx: &Cx, Caller { who: me, by }: Caller) -> Answer {
    let channel = cx.path_id("channelId")?;
    let db = cx.db.connection().await?;
    must_not_be_muted(&db, me).await?;
    let mut place = seen(&db, channel, me).await?;
    if !place.is_dm() {
        must_not_be_siri(by, "can only send direct messages")?;
    }
    let (body, form) = files::read(cx).await?;
    let draft = Draft::of(body, by)?;
    let files = Came::all(form, &draft.sizes, cx.uploads.most_in_a_message)?;
    if cx.took_its_time() {
        must_not_be_muted(&db, me).await?;
        place = seen(&db, channel, me).await?;
    }
    if draft.forward.is_some() {
        must_not_be_siri(by, "cannot forward messages")?;
    }

    // The first copy of a send may still be under way, and be the one that this
    // is refused for.
    let unless_stored = async |refusal: Refusal| match repeated(cx, &db, channel, me, draft.token()).await {
        Ok(Some(answer)) => Ok(answer),
        Err(why) if why.status.as_u16() == 409 => Err(why),
        _ => Err(refusal),
    };
    if let Some(answer) = repeated(cx, &db, channel, me, draft.token()).await? {
        return Ok(answer);
    }
    must_hold_messages(&place)?;
    if let Err(refusal) = must_be_let_in(cx, &db, &place, me, &draft, !files.is_empty()).await {
        return unless_stored(refusal).await;
    }
    let mut dm = None;
    if place.is_dm() {
        let mine = mine(&db, channel, me).await?;
        if let Some(other) = mine.other {
            must_be_let_write(&db, me, other).await?;
        }
        let text = (!draft.text.is_empty()).then(|| is_encrypted(&draft.text));
        if text == Some(true) || files.iter().any(|file| file.is_encrypted() || file.has_preview()) {
            mine.must_take_encrypted(&db, me).await?;
        }
        if text == Some(false) || draft.poll.is_some() || !files.iter().all(Came::is_encrypted) {
            mine.must_take_readable(&db, me).await?;
        }
        dm = Some(mine);
    }
    let copy = match draft.forward {
        Some(source) => Some(copy_of(cx, &db, &place, source, me).await?),
        None => None,
    };
    if let Some(sticker) = draft.sticker {
        must_belong_here(&db, &place, sticker, &draft, !files.is_empty()).await?;
    }
    if draft.voice.is_some() {
        must_be_a_recording(&place, &draft, &files)?;
    }
    let poll = draft.poll.as_ref().map(Question::poll).transpose()?;
    let files = files::keep(cx, &db, files, me).await?;
    if draft.is_empty() && files.is_empty() {
        return Err(bad_request("Message must have content or attachments"));
    }
    let mentions = Mentions::of(&db, &draft.text, channel, place.guild_id, place.rights).await?;

    let sent = match store(cx, &db, &place, me, &draft, Parts { copy, poll, mentions, files }).await {
        Ok(sent) => sent,
        Err(refusal) => return unless_stored(refusal).await,
    };
    tell(cx, &db, &place, me, &draft, &sent).await;
    let answer = created(&With("message", &Echo { message: &sent.message, nonce: draft.nonce.as_deref(), attempt: None, repeated: false }));
    cx.tasks.run(go_on(cx.app(), Done { place, dm, by: me, text: draft.text, sent }));
    answer
}

async fn must_be_let_in(cx: &Cx, db: &Connection, place: &Place, me: Id, draft: &Draft, has_files: bool) -> Result<(), Refusal> {
    if place.is_dm() {
        return TO_A_DM.count(&cx.redis, &format!("{me}:{}", place.id)).await.map_err(too_often);
    }
    let asks = draft.asks();
    let sending = Sending { text: &draft.text, nonce: draft.token(), besides: asks.as_deref(), after: Some(&LAST_MESSAGE), has_files };
    must_be_let_send(&cx.app(), db, place, me, &sending).await
}

row! {
    struct Gone { is_gone: bool }
}

const SENT_WITH: Query = Query {
    name: "a message by its token",
    sql: stored_messages!(
        "SELECT * FROM messages WHERE channel_id = $1 AND author_id = $2 AND client_nonce = $3",
        "m.id",
        ", m.deleted_at IS NOT NULL OR coalesce(m.expires_at <= now(), false) AS is_gone"
    ),
};

/// A send can arrive twice: its message was stored, but the answer got lost on
/// the way, and the app sent it again. Then it gets that message, and nobody
/// hears of it a second time. `None`: it is a new one.
async fn repeated(cx: &Cx, db: &Connection, channel: Id, me: Id, token: Option<&str>) -> Result<Option<Reply>, Refusal> {
    let Some(token) = token else { return Ok(None) };
    let found: Option<(Stored, Gone)> = db.one(&SENT_WITH, [(&channel, Type::INT8), (&me, Type::INT8), (&token, Type::TEXT)]).await?;
    let Some((stored, Gone { is_gone })) = found else { return Ok(None) };
    if is_gone {
        return Err(conflict("This message was sent, then deleted").with(json!({ "reason": "deleted" })));
    }
    let id = stored.id;
    let message = message(cx, db, stored, me).await?;
    log!(Info, "repeated send answered with the stored message", channelId = channel, messageId = id);
    created(&With("message", &Echo { message: &message, nonce: Some(token), attempt: None, repeated: true })).map(Some)
}

// ── What goes with it ───────────────────────────────────────────────────────

row! {
    struct Source { channel_id: Id, is_gone: bool }
}

row! {
    /// A message as it is now, for one that passes it on: whoever reads that
    /// may have no right to see what becomes of it.
    #[derive(Serialize)]
    struct Copy {
        forwarded_from_message_id: Id,
        forwarded_content: String,
        forwarded_author_name: Option<String>,
        forwarded_author_avatar: Option<String>,
        forwarded_channel_name: Option<String>,
        forwarded_created_at: Millis,
        forwarded_attachments: Json,
    }
}

const SOURCE: Query = Query {
    name: "a message to pass on",
    sql: concat!(
        "
SELECT m.channel_id, NOT (",
        there!("m"),
        ") AS is_gone, m.id AS forwarded_from_message_id, m.content AS forwarded_content, author.display_name AS forwarded_author_name,
  author.avatar_url AS forwarded_author_avatar, channel.name AS forwarded_channel_name, m.created_at AS forwarded_created_at, (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', f.id::text, 'url', f.url, 'filename', f.filename, 'contentType', f.content_type, 'size', f.size
    ) ORDER BY f.id), '[]') FROM attachments f WHERE f.message_id = m.id AND NOT f.is_thumbnail
  ) AS forwarded_attachments
FROM messages m JOIN channels channel ON channel.id = m.channel_id LEFT JOIN users author ON author.id = m.author_id WHERE m.id = $1"
    ),
};

async fn copy_of(cx: &Cx, db: &Connection, to: &Place, source: Id, me: Id) -> Result<Copy, Refusal> {
    let found: Option<(Source, Copy)> = db.one(&SOURCE, [(&source, Type::INT8)]).await?;
    let (source, copy) = found.ok_or_else(|| not_found("Source message"))?;
    if source.is_gone {
        return Err(bad_request("Cannot forward a deleted message"));
    }
    readable(db, source.channel_id, me).await?;
    if let Some(guild) = to.guild_id {
        let said = Said { guild, channel: to.id, by: me, text: &copy.forwarded_content, is_a_message: false, nonce: None, through: None };
        must_be_allowed(&cx.app(), db, &said).await?;
    }
    Ok(copy)
}

const STICKER: Query = Query { name: "whose sticker", sql: "SELECT guild_id AS id FROM stickers WHERE id = $1" };

async fn must_belong_here(db: &Connection, place: &Place, sticker: Id, draft: &Draft, has_files: bool) -> Result<(), Refusal> {
    if has_files {
        return Err(bad_request("Cannot combine sticker with attachments"));
    }
    if draft.poll.is_some() {
        return Err(bad_request("Cannot combine sticker with a poll"));
    }
    if draft.forward.is_some() {
        return Err(bad_request("Cannot combine sticker with a forward"));
    }
    let whose: Option<Id> = db.one(&STICKER, [(&sticker, Type::INT8)]).await?;
    let whose = whose.ok_or_else(|| not_found("Sticker"))?;
    if Some(whose) == place.guild_id { Ok(()) } else { Err(bad_request("Sticker not available in this channel")) }
}

/// What a voice message is, and nothing besides.
fn must_be_a_recording(place: &Place, draft: &Draft, files: &[Came]) -> Result<(), Refusal> {
    let refused = |why| Err(bad_request(why));
    let [recording] = files else { return refused("Voice messages require exactly one attached audio file") };
    // An encrypted one may be said to be anything: nobody can tell.
    if !recording.file.kind.starts_with("audio/") && !(place.is_dm() && recording.is_encrypted()) {
        return refused("Voice message attachment must be an audio file");
    }
    if !trim(&draft.text).is_empty() {
        return refused("Voice messages cannot have text content");
    }
    if draft.poll.is_some() {
        return refused("Cannot combine voice message with a poll");
    }
    if draft.forward.is_some() { refused("Cannot combine voice message with a forward") } else { Ok(()) }
}

// ── Storing it ──────────────────────────────────────────────────────────────

/// All that has been looked at, and may be stored.
struct Parts {
    copy: Option<Copy>,
    poll: Option<Poll>,
    mentions: Mentions,
    files: Vec<Kept>,
}

/// It is stored.
struct Sent {
    id: Id,
    at: Millis,
    message: Arc<Message>,
    /// The files that came with a preview.
    sealed: Vec<Id>,
    /// Their read mark, if it stays behind what is waiting for them.
    mark: Option<ReadState>,
    is_late: bool,
}

const TO_ANSWER: Query =
    Query { name: "a message to answer", sql: concat!("SELECT 1 FROM messages WHERE id = $1 AND channel_id = $2 AND ", there!("messages")) };

/// The columns that not every message has.
#[derive(Serialize)]
struct More<'a> {
    reply_to_id: Option<Id>,
    sticker_id: Option<Id>,
    client_nonce: Option<&'a str>,
    #[serde(flatten)]
    copy: Option<Copy>,
}

/// All or nothing. What goes out is made before the commit: after it nothing can
/// go wrong any more.
async fn store(cx: &Cx, db: &Connection, place: &Place, me: Id, draft: &Draft, parts: Parts) -> Result<Sent, Refusal> {
    let Parts { copy, poll, mentions, files } = parts;
    let (id, channel) = (cx.ids.next(), place.id);
    let tx = cx.db.begin().await?;
    if place.is_slow() {
        // Of two at once only one may go.
        lock_writer(&tx, channel, me).await?;
        must_have_waited(&tx, place, &LAST_MESSAGE, me).await?;
    }
    if let Some(reply_to) = draft.reply_to
        && !tx.any(&TO_ANSWER, [(&reply_to, Type::INT8), (&channel, Type::INT8)]).await?
    {
        return Err(bad_request("replyToId does not refer to a message in this channel"));
    }
    let mark = if draft.is_a_read || !place.is_dm() { None } else { waits(&tx, channel, id, me).await? };
    let more = Json::of(&More { reply_to_id: draft.reply_to, sticker_id: draft.sticker, client_nonce: draft.token(), copy });
    let new = New { id, channel, by: me, text: &draft.text, mentions, more, is_a_read: mark.is_none() };
    let mut stored = create(&tx, new).await.map_err(|why| {
        // There is one with this token now, and it can't be found.
        let unclear = || conflict("Couldn't tell if this message was sent. Check the conversation before sending it again.").with(json!({ "reason": "already_sent" }));
        if why.is_taken() { unclear() } else { why.into() }
    })?;
    if let Some(poll) = &poll {
        let ids: Vec<Id> = (0..=poll.options.len()).map(|_| cx.ids.next()).collect();
        stored = poll.write(&tx, stored, &ids).await?;
    }
    files::attach(&tx, id, &files, draft.voice.as_ref()).await?;
    let at = stored.created_at;
    let message = Arc::new(message(cx, &tx, stored, Id(0)).await?);
    let sealed = files::sealed(&files);
    files::stay(files);
    let is_late = match tx.commit().await {
        Ok(()) => false,
        Err(why) => {
            must_be_stored(db, channel, id, why).await?;
            true
        }
    };
    Ok(Sent { id, at, message, sealed, mark, is_late })
}

/// Postgres may have done it, and only its answer was lost.
async fn must_be_stored(db: &Connection, channel: Id, id: Id, why: Failed) -> Result<(), Refusal> {
    if stored(db, channel, id).await?.is_none() {
        return Err(why.into());
    }
    log!(Warn, "send finished from its stored message: the commit was not acknowledged", channelId = channel, messageId = id, err = why.to_string());
    Ok(())
}

// ── Telling everyone ────────────────────────────────────────────────────────

/// What the apps are waiting for.
async fn tell(cx: &Cx, db: &Connection, place: &Place, me: Id, draft: &Draft, sent: &Sent) {
    let (channel, message) = (place.id, &sent.message);
    if place.is_dm() {
        match everyone_in(db, channel).await {
            Ok(everyone) => listen(cx, channel, &everyone),
            Err(why) => log!(Warn, "cannot look up who is in a dm", channelId = channel, err = why.to_string()),
        }
    }
    let nonce = draft.nonce.as_deref();
    let echo = Echo { message, nonce, attempt: draft.attempt.as_deref().filter(|_| nonce.is_some()), repeated: false };
    cx.publish("MESSAGE_CREATE", &place.audience(), &echo);
    if let Some(mark) = &sent.mark {
        // Their apps take it for read by now.
        mark.tell(cx, me);
    } else if draft.is_a_read && place.is_dm() {
        start_timers(cx, db, channel, place.kind == "dm", sent.id, me).await;
    }
}

struct Done {
    place: Place,
    dm: Option<Mine>,
    by: Id,
    text: String,
    sent: Sent,
}

const WRITTEN_IN: Query = Query {
    name: "somebody wrote in a thread",
    sql: "UPDATE channels SET thread_last_activity_at = $2, thread_archived_at = NULL, updated_at = $2 WHERE id = $1 AND type = 'public_thread'",
};

/// What nobody waits for. Each goes on whatever becomes of the others.
async fn go_on(app: Arc<App>, done: Done) {
    let Done { place, dm, by, text, sent: Sent { id, at, message, sealed, is_late, .. } } = done;
    let channel = place.id;
    let other = dm.as_ref().and_then(|dm| dm.other);
    let is_between_two = dm.as_ref().is_some_and(Mine::is_between_two);
    let failed = |what: &'static str| move |why: Failed| log!(Warn, what, channelId = channel, err = why.to_string());
    if let Some(other) = other {
        // Whoever holds a connection of theirs notes that it has arrived.
        let arrived = json!({ "messageId": id, "channelId": channel, "authorId": by, "recipientId": other });
        app.publish("_zk.internal.dm_delivery", &Audience::User { user_id: other }, &arrived);
    }
    let bump = async {
        if place.kind == "public_thread" {
            app.db.run(&WRITTEN_IN, [(&channel, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ)]).await.unwrap_or_else(failed("thread activity bump failed"));
        }
    };
    let watched = async {
        let written = Written { text: &text, before: "", by, to: other, channel, message: id };
        look_for(&app, &written).await.unwrap_or_else(failed("looking for watched words failed"));
    };
    let shown = async {
        if !trim(&text).is_empty() && place.rights.may(EMBED_LINKS) {
            previews::show(app.clone(), place.clone(), id, text.clone()).await.unwrap_or_else(failed("no previews under a message"));
        }
    };
    let heard = async {
        if let Some(guild) = place.guild_id {
            bots::hear(app.clone(), guild, channel, by, &*message).await.unwrap_or_else(failed("bot event delivery failed"));
        }
    };
    let counted = async {
        if is_between_two {
            answer_poke(&app, channel, by).await.unwrap_or_else(failed("poke resolve failed"));
            if let Some(other) = other {
                streaks::wrote(&app, channel, by, other, at).await.unwrap_or_else(failed("a streak was not counted"));
            }
            let files = &message.attachments;
            let with_photo = !sealed.is_empty() || files.iter().any(|file| file.content_type.starts_with("image/"));
            let what = Care::Wrote { with_voice: files.iter().any(|file| file.is_voice_message), with_photo };
            care(&app, channel, by, what, at).await.unwrap_or_else(failed("pet activity failed"));
        }
        look_over_once_a_minute(app.clone(), by);
    };
    let news = News { place: place.clone(), message: message.clone(), sealed: sealed.clone(), dm, is_late };
    join!(notify::tell(app.clone(), news), bump, watched, shown, heard, counted);
}

async fn answer_poke(app: &App, dm: Id, me: Id) -> Result<(), Failed> {
    let db = app.db.connection().await?;
    if pokes::answer(&db, dm, me).await? { pokes::tell(app, &db, me, dm).await } else { Ok(()) }
}
