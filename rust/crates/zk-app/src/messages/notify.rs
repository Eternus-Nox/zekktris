//! What phones and browsers say of a new message, and who is told
//! (apps/api/src/services/messagePush.ts, and the end of its route).

use super::create::waits_for;
use super::{Attachment, Message};
use crate::app::App;
use crate::dms::{Mine, is_encrypted};
use crate::hidden::without_hidden;
use crate::push::{Notification, notify_each};
use crate::rights::{Place, who_sees};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::try_join;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::js::{cut16, len16};
use zk_core::row;

/// A message that was just sent.
pub struct News {
    pub place: Place,
    pub message: Arc<Message>,
    /// The files that came with a thumbnail of their own: encrypted pictures.
    pub sealed: Vec<Id>,
    /// `None` in a server.
    pub dm: Option<Mine>,
    /// It was there for a while before anyone was told, and some may have read
    /// it.
    pub is_late: bool,
}

/// Everyone who wants to hear of it, on all they have.
pub async fn tell(app: Arc<App>, news: News) {
    if let Err(why) = told(&app, &news).await {
        let files = news.message.attachments.len();
        log!(Warn, "message push fan-out failed", channelId = news.place.id, isDM = news.dm.is_some(), attachments = files, err = why.to_string());
    }
}

async fn told(app: &Arc<App>, news: &News) -> Result<(), Failed> {
    let News { place, message, sealed, dm, .. } = news;
    let db = app.db.connection().await?;
    let author = message.stored.author_id.unwrap_or(Id(0));
    let whom = who_hears(&db, news, author).await?;
    if whom.is_empty() {
        return Ok(());
    }
    let ids: Vec<Id> = whom.iter().map(|person| person.id).collect();
    let is_private = async {
        match dm {
            Some(dm) => dm.is_encrypted(&db, author).await,
            None => Ok(false),
        }
    };
    let (waiting, is_private) = try_join!(waiting(&db, &ids), is_private)?;
    let looks = Looks::of(message, place, sealed, is_private, &app.about.public_url);
    drop(db);
    let shows: HashMap<Id, bool> = whom.iter().map(|person| (person.id, person.shows.unwrap_or(looks.are_shown))).collect();
    let what = move |who: Id| {
        let look = if shows.get(&who) == Some(&true) { &looks.shown } else { &looks.hidden };
        Notification { badge: Some(waiting.get(&who).copied().unwrap_or(0)), ..look.clone() }
    };
    notify_each(app.clone(), &ids, Arc::new(what)).await;
    Ok(())
}

// ── Who ─────────────────────────────────────────────────────────────────────

row! {
    /// Somebody who wants to hear of it, and has something to hear it with.
    struct Person {
        id: Id,
        /// Whether it says what is in it, if they have chosen.
        shows: Option<bool>,
    }
}

macro_rules! has_a_device {
    ($who:literal) => {
        concat!(
            "(EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id = ",
            $who,
            ") OR EXISTS (SELECT 1 FROM apns_device_tokens WHERE platform IN ('ios', 'android') AND user_id = ",
            $who,
            "))"
        )
    };
}

async fn who_hears(db: &Connection, news: &News, author: Id) -> Result<Vec<Person>, Failed> {
    let News { place, message, dm, is_late, .. } = news;
    let mut whom = match (dm, place.guild_id) {
        (Some(_), _) => db.all(&OF_A_DM, [(&place.id, Type::INT8), (&author, Type::INT8)]).await?,
        (None, Some(guild)) => of_a_server(db, guild, place, message, author).await?,
        (None, None) => Vec::new(),
    };
    if *is_late {
        let read: Vec<Id> = db.all(&HAVE_READ, [(&place.id, Type::INT8), (&message.stored.id, Type::INT8)]).await?;
        whom.retain(|person| !read.contains(&person.id));
    }
    Ok(whom)
}

/// Somebody who wants to hear only of mentions hears of all that is said here:
/// it is said to them.
const OF_A_DM: Query = Query {
    name: "who hears of a dm",
    sql: concat!(
        "
SELECT d.user_id AS id, chosen.show_content AS shows FROM dm_recipients d
LEFT JOIN dm_notification_prefs chosen ON chosen.channel_id = d.channel_id AND chosen.user_id = d.user_id
LEFT JOIN notification_overrides here ON here.user_id = d.user_id AND here.target_type = 'channel' AND here.target_id = d.channel_id
WHERE d.channel_id = $1 AND d.user_id <> $2 AND here.level IS DISTINCT FROM 'nothing' AND ",
        has_a_device!("d.user_id"),
        " ORDER BY 1"
    ),
};

/// What they want in a channel counts, else what they want in the server.
/// Without that they hear of everything. `$4`: it is said to everyone, `$5`: to
/// these.
const OF_A_SERVER: Query = Query {
    name: "who hears of a server",
    sql: concat!(
        "
SELECT m.user_id AS id, true AS shows FROM guild_members m
LEFT JOIN notification_overrides here ON here.user_id = m.user_id AND here.target_type = 'channel' AND here.target_id = $2
LEFT JOIN notification_overrides there ON there.user_id = m.user_id AND there.target_type = 'guild' AND there.target_id = $1
WHERE m.guild_id = $1 AND m.user_id <> $3 AND ",
        has_a_device!("m.user_id"),
        "
  AND CASE coalesce(here.level, there.level) WHEN 'nothing' THEN false WHEN 'mentions' THEN $4 OR m.user_id = ANY($5) ELSE true END
ORDER BY 1"
    ),
};

const MEMBERS: Query = Query { name: "all other members", sql: "SELECT user_id AS id FROM guild_members WHERE guild_id = $1 AND user_id <> $2 ORDER BY 1" };

/// Most who are in a large server want to hear nothing, or have no device: whom
/// of the others a channel is open to is worked out only for the rest.
async fn of_a_server(db: &Connection, guild: Id, place: &Place, message: &Message, author: Id) -> Result<Vec<Person>, Failed> {
    let stored = &message.stored;
    if stored.mentions_everyone {
        let everyone: Vec<Id> = db.all(&MEMBERS, [(&guild, Type::INT8), (&author, Type::INT8)]).await?;
        waits_for(db, place.id, stored.id, &who_sees(db, place.id, &everyone).await?).await?;
    }
    let asked = [
        (&guild as _, Type::INT8),
        (&place.id as _, Type::INT8),
        (&author as _, Type::INT8),
        (&stored.mentions_everyone as _, Type::BOOL),
        (&stored.mentioned_user_ids as _, Type::INT8_ARRAY),
    ];
    let mut people: Vec<Person> = db.all(&OF_A_SERVER, asked).await?;
    let sees = who_sees(db, place.id, &people.iter().map(|person| person.id).collect::<Vec<_>>()).await?;
    people.retain(|person| sees.binary_search(&person.id).is_ok());
    Ok(people)
}

/// Those who have read exactly up to there. Further on is also the mark of
/// whoever has written since, and they needn't have seen this.
const HAVE_READ: Query = Query { name: "who has read one", sql: "SELECT user_id AS id FROM read_states WHERE channel_id = $1 AND last_message_id = $2" };

row! {
    struct Waiting { id: Id, waiting: i64 }
}

/// The number on the app's icon: DMs with something new, and mentions. Those in
/// a server somebody has left are still there.
const WAITING: Query = Query {
    name: "what waits for people",
    sql: "
SELECT who AS id, (
  SELECT count(*) FROM dm_recipients d JOIN channels c ON c.id = d.channel_id
  LEFT JOIN read_states mark ON mark.channel_id = c.id AND mark.user_id = who
  WHERE d.user_id = who AND c.deleted_at IS NULL AND c.last_message_id > coalesce(mark.last_message_id, -1)
) + (
  SELECT coalesce(sum(mark.mention_count), 0) FROM read_states mark JOIN channels c ON c.id = mark.channel_id
  WHERE mark.user_id = who AND mark.mention_count > 0 AND c.deleted_at IS NULL
    AND (c.guild_id IS NULL OR EXISTS (SELECT 1 FROM guild_members WHERE guild_id = c.guild_id AND user_id = who))
) AS waiting
FROM unnest($1::int8[]) who",
};

pub async fn waiting(db: &Connection, whom: &[Id]) -> Result<HashMap<Id, i64>, Failed> {
    let all: Vec<Waiting> = db.all(&WAITING, [(&whom, Type::INT8_ARRAY)]).await?;
    Ok(all.into_iter().map(|of| (of.id, of.waiting)).collect())
}

// ── What ────────────────────────────────────────────────────────────────────

/// In UTF-16 units, like all lengths here: a lock screen shows less.
const LONGEST: usize = 230;
/// An encrypted text goes along if it is no longer than that. A phone can read
/// it by itself.
const LONGEST_SEALED: usize = 3300;
/// What the address of a picture takes besides itself.
const AROUND_A_PICTURE: usize = 24;

const SOMETHING_NEW: [&str; 2] = ["New message", "Open app to see message."];

/// How somebody is told of a message.
struct Looks {
    shown: Notification,
    /// Who it is from and what it says both stay off the lock screen.
    hidden: Notification,
    /// To whoever hasn't chosen.
    are_shown: bool,
}

impl Looks {
    /// `is_private`: only what we can't read goes into this DM. `site`: where
    /// this server is.
    fn of(message: &Message, place: &Place, sealed: &[Id], is_private: bool, site: &str) -> Looks {
        let (text, files, author) = (&message.stored.content, &message.attachments, &message.author);
        let is_dm = place.guild_id.is_none();
        let is_sealed = |file: &Attachment| sealed.contains(&file.id) || is_zke(&file.filename);
        let text_is_sealed = is_encrypted(text);
        let message_is_sealed = text_is_sealed || files.iter().any(is_sealed);
        let is_private = is_dm && (is_private || message_is_sealed);

        let name = author.as_ref().map_or("Someone", |author| &author.display_name);
        let of = |channel: &str| format!("  ·  #{channel}");
        let suffix = if is_dm { String::new() } else { of(place.name.as_deref().unwrap_or("a channel")) };
        let says = if text_is_sealed { String::new() } else { shortened(&without_hidden(text), LONGEST.saturating_sub(len16(&suffix)).max(40)) };
        let says = if says.is_empty() { what_is_in(files, sealed) } else { says };
        let [title, body] = match (is_dm, text_is_sealed) {
            (false, true) => SOMETHING_NEW.map(str::to_owned),
            (false, false) => [name.to_owned(), says + &suffix],
            (true, false) if !message_is_sealed || !says.is_empty() => [name.to_owned(), says],
            (true, _) => [name.to_owned(), "Encrypted message".to_owned()],
        };

        let at_home = |path: &String| format!("{site}{path}");
        // One we can't look at only a phone with the key can show.
        let picture = if is_dm && message_is_sealed {
            files.iter().find(|file| sealed.contains(&file.id) && file.thumbnail_url.is_some()).and_then(|file| file.thumbnail_url.as_ref())
        } else {
            files.iter().find(|file| is_a_photo(file)).map(|file| file.thumbnail_url.as_ref().unwrap_or(&file.url))
        };
        let picture = picture.filter(|_| !place.nsfw).map(at_home);
        let room = LONGEST_SEALED.saturating_sub(picture.as_ref().map_or(0, |address| len16(address) + AROUND_A_PICTURE));
        let group = match place.kind.as_str() {
            _ if !is_dm => Some(format!("#{}", place.name.as_deref().unwrap_or("a channel"))),
            "group_dm" => Some(place.name.clone().unwrap_or("Group".into())),
            _ => None,
        };
        let picture_is = if is_dm && message_is_sealed { "e2eeImageUrl" } else { "imageUrl" };
        let photos = files.iter().filter(|file| is_a_photo(file) || sealed.contains(&file.id)).count();
        let hidden = json!({ "channelId": place.id, "messageId": message.stored.id, "isE2EE": is_private });
        let shown = json!({
            "channelId": place.id,
            "messageId": message.stored.id,
            "authorId": message.stored.author_id,
            "authorName": name,
            "isE2EE": is_private,
            "senderAvatar": author.as_ref().and_then(|author| author.avatar_url.as_ref()).map(at_home),
            "groupName": group,
            "e2ee": Some(text).filter(|_| is_dm && text_is_sealed && len16(text) <= room),
            "imageCount": picture.as_ref().map(|_| photos),
            picture_is: picture,
        });

        let like_all = Notification {
            url: place.guild_id.map_or_else(|| format!("/channels/@me/{}", place.id), |guild| format!("/channels/{guild}/{}", place.id)),
            tag: place.id.to_string(),
            kind: Some("message"),
            // An iPhone that gets it twice shows it once.
            collapse_id: Some(format!("msg-{}", message.stored.id)),
            ..Notification::default()
        };
        let [new, open] = SOMETHING_NEW.map(str::to_owned);
        Looks {
            // An iPhone puts the face of the sender beside it.
            shown: Notification { title, body, mutable_content: true, data: what_there_is(shown), ..like_all.clone() },
            hidden: Notification { title: new, body: open, data: what_there_is(hidden), ..like_all },
            are_shown: !is_private,
        }
    }
}

fn what_there_is(data: Value) -> Map<String, Value> {
    let Value::Object(mut data) = data else { return Map::new() };
    data.retain(|_, value| !value.is_null());
    data
}

fn shortened(text: &str, most: usize) -> String {
    if len16(text) > most { format!("{}…", cut16(text, most - 1)) } else { text.to_owned() }
}

/// Named by the apps for what they have encrypted.
pub fn is_zke(name: &str) -> bool {
    let end = name.len().saturating_sub(4);
    name.get(end..).is_some_and(|end| end.eq_ignore_ascii_case(".zke"))
}

fn is_one(file: &Attachment, kind: &str) -> bool {
    !is_zke(&file.filename) && file.content_type.get(..kind.len()).is_some_and(|begin| begin.eq_ignore_ascii_case(kind))
}

/// One we can look at.
fn is_a_photo(file: &Attachment) -> bool {
    is_one(file, "image/")
}

/// Instead of a text.
fn what_is_in(files: &[Attachment], sealed: &[Id]) -> String {
    let photos = files.iter().filter(|file| is_a_photo(file) || sealed.contains(&file.id)).count();
    let films = files.iter().filter(|file| is_one(file, "video/")).count();
    match (files.len(), photos, films) {
        (0, ..) => String::new(),
        _ if files[0].is_voice_message => "🎤 Voice message".into(),
        (_, 1, _) => "📷 Photo".into(),
        (_, 2.., _) => format!("📷 {photos} photos"),
        (_, _, 1) => "🎥 Video".into(),
        (_, _, 2..) => format!("🎥 {films} videos"),
        (1, ..) => "📎 Attachment".into(),
        (files, ..) => format!("📎 {files} attachments"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::Stored;
    use crate::people::PublicUser;
    use crate::push::written;
    use crate::rights::{Rights, place};
    use crate::scene::Scene;
    use zk_core::db::Millis;

    const MESSAGE: Id = Id(i64::MAX);
    const CHANNEL: Id = Id(123_456_789_012_345_678);
    const AUTHOR: Id = Id(5);

    fn said(content: String, author: &Value, files: &Value, has_voice: bool) -> Message {
        let text = |of: &Value| of.as_str().map(str::to_owned);
        let file = |(n, file): (usize, &Value)| Attachment {
            message_id: MESSAGE,
            id: Id(n as i64),
            filename: text(&file["filename"]).unwrap(),
            content_type: text(&file["contentType"]).unwrap(),
            size: 1,
            url: text(&file["url"]).unwrap(),
            width: None,
            height: None,
            is_voice_message: has_voice,
            duration_seconds: None,
            waveform: None,
            thumbnail_url: text(&file["thumbnailUrl"]),
            blob_expired_at: None,
        };
        Message {
            stored: Stored {
                id: MESSAGE,
                channel_id: CHANNEL,
                author_id: Some(AUTHOR),
                kind: "default".into(),
                content,
                reply_to_id: None,
                pinned: false,
                edited_at: None,
                mentions_everyone: false,
                mentioned_user_ids: Vec::new(),
                mentioned_role_ids: Vec::new(),
                embeds: None,
                sticker_id: None,
                forwarded_from_message_id: None,
                webhook_id: None,
                author_override_name: None,
                author_override_avatar: None,
                delivered_at: None,
                viewed_at: None,
                expire_after_seconds: None,
                metadata: None,
                created_at: Millis(0),
                unseen: true,
                expires_at: None,
                client_nonce: None,
                tells: false,
                poll_id: None,
                source_author_id: None,
                source_channel_id: None,
                source_channel_name: None,
                source_channel_kind: None,
                source_live: false,
                source_content: None,
                source_created_at: Millis(0),
            },
            author: Some(Arc::new(PublicUser::for_tests(AUTHOR, author[0].as_str().unwrap(), author[1].as_str()))),
            attachments: files.as_array().unwrap().iter().enumerate().map(file).collect(),
            reactions: Vec::new(),
            poll: None,
            sticker: None,
            forwarded_from: None,
            nonce: None,
            expires_at: None,
        }
    }

    /// As Node writes it (rust/tools/push-vectors.mjs).
    #[test]
    fn says_what_node_says() {
        let vectors: Value = serde_json::from_str(include_str!("../../tests/vectors/pushes.json")).unwrap();
        let cases = vectors["cases"].as_array().unwrap();
        assert!(cases.len() > 300);
        for case in cases {
            let of = |kind: &str, n: usize| &vectors[kind][case[n].as_str().unwrap()];
            let (is, files, wanted) = (of("places", 0), of("files", 3), &case[5]);
            let place = Place {
                id: CHANNEL,
                kind: is["kind"].as_str().unwrap().into(),
                name: is["name"].as_str().map(Into::into),
                guild_id: is["guild"].as_str().and_then(Id::parse),
                live: true,
                is_archived: false,
                slow_mode: 0,
                nsfw: is["nsfw"] == true,
                belongs: true,
                rights: Rights::default(),
            };
            let text: String = of("texts", 2).as_array().unwrap().iter().map(|piece| piece[0].as_str().unwrap().repeat(piece[1].as_u64().unwrap() as usize)).collect();
            let has_voice = case[3].as_str().unwrap().to_lowercase().contains("voice");
            let sealed: Vec<Id> = (0..).zip(files.as_array().unwrap()).filter(|(_, file)| file["isSealed"] == true).map(|(n, _)| Id(n)).collect();
            let message = said(text.clone(), of("authors", 1), files, has_voice);

            let looks = Looks::of(&message, &place, &sealed, case[4] == true, vectors["site"].as_str().unwrap());
            let badge = Some(9999);
            let [shown, hidden] = [looks.shown, looks.hidden].map(|look| Notification { badge, ..look });
            let what = format!("{case}");
            let in_full = |look: &Notification| {
                let mut all = json!(look);
                all["data"] = json!(look.data);
                if all["data"].get("e2ee") == Some(&json!(text)) {
                    all["data"]["e2ee"] = "the text".into();
                }
                all
            };
            assert_eq!(in_full(&shown), wanted["shown"], "{what}");
            if place.guild_id.is_none() {
                assert_eq!(looks.are_shown, wanted["isShown"] == true, "{what}");
                let mut nothing = wanted["shown"].clone();
                nothing.as_object_mut().unwrap().remove("mutableContent");
                nothing["title"] = "New message".into();
                nothing["body"] = "Open app to see message.".into();
                nothing["data"] = json!({ "channelId": CHANNEL, "messageId": MESSAGE, "isE2EE": wanted["shown"]["data"]["isE2EE"] });
                assert_eq!(in_full(&hidden), nothing, "{what}");
            }

            let [apple, google] = written(&shown).map(|json| serde_json::from_str::<Value>(&json).unwrap());
            let google = &google["message"]["data"];
            let kept = |all: &Value| shown.data.keys().filter(|name| all.get(name).is_some()).count();
            assert_eq!(json!([kept(&apple), kept(google)]), wanted["kept"], "{what}");
            assert_eq!(json!([apple.to_string().len(), google.to_string().len(), json!(shown).to_string().len()]), wanted["sizes"], "{what}");
        }
    }

    const GONE: [&str; 2] = ["DELETE FROM guilds WHERE id = 7700", "DELETE FROM users WHERE id BETWEEN 7701 AND 7704"];
    /// A server of four, all with a browser. One has read the message, one
    /// further than that, and one nothing.
    const THERE: [&str; 6] = [
        "INSERT INTO users (id, email, username, display_name, password_hash) SELECT n, n || '@x', 'u' || n, 'u', 'x' FROM generate_series(7701, 7704) n",
        "INSERT INTO guilds (id, name, owner_id) VALUES (7700, 'g', 7701)",
        "INSERT INTO guild_members (guild_id, user_id) SELECT 7700, n FROM generate_series(7701, 7704) n",
        "INSERT INTO roles (id, guild_id, name, permissions) VALUES (7700, 7700, 'everyone', 2)",
        "INSERT INTO channels (id, guild_id, type) VALUES (7710, 7700, 'guild_text')",
        "INSERT INTO read_states (user_id, channel_id, last_message_id) VALUES (7702, 7710, 7720), (7703, 7710, 7721)",
    ];
    const DEVICES: &str = "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) SELECT n, n, 'https://x.test/' || n, '', '' FROM generate_series(7701, 7704) n";

    #[tokio::test]
    async fn whoever_has_read_a_late_one_hears_nothing_of_it() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        scene.run(&[DEVICES]).await;
        let db = scene.app.db.connection().await.unwrap();
        let place = place(&db, Id(7710), Id(7701)).await.unwrap().unwrap();
        let mut message = said("hi".into(), &json!(["u", null]), &json!([]), false);
        message.stored.id = Id(7720);
        let mut news = News { place, message: Arc::new(message), sealed: Vec::new(), dm: None, is_late: false };
        for (is_late, them) in [(false, vec![7702, 7703, 7704]), (true, vec![7703, 7704])] {
            news.is_late = is_late;
            let whom = who_hears(&db, &news, Id(7701)).await.unwrap();
            assert_eq!(whom.iter().map(|person| person.id.0).collect::<Vec<_>>(), them);
        }
        drop(db);
        scene.ends().await;
    }
}
