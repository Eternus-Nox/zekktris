//! What people have uploaded (apps/api/src/routes/cdn.ts).
//!
//! In production Caddy sends the files, and only what isn't there comes here.
//! Anybody may load a file whose address they know: a browser can't show who
//! asks for a picture. So the address has a key in it that can't be guessed.

use crate::download::Download;
use crate::files::{is_key, key_in};
use crate::refusal::not_found;
use crate::request::{Answer, Cx, Reply};
use crate::routes::{Route, routes};
use crate::rules::pattern;
use crate::signin::anyone;
use tokio::fs;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

pub const ROUTES: &[Route] = routes![
    GET "/cdn/:attachmentId/*filename" => anyone(older),
    GET "/cdn/:attachmentId/:key/*filename" => anyone(show),
];

async fn show(cx: &Cx, (): ()) -> Answer {
    let mut path = cx.path();
    let id = path.id("attachmentId");
    let key = path.must("key", pattern(0..=usize::MAX, is_key, "Invalid string: must match pattern /^[A-Za-z0-9_-]{22}$/"));
    let name = path.text("filename", 1..=512);
    path.done()?;
    send(cx, id, Some(&key), &name).await
}

/// From before there were keys. Or with one, if its slash came as `%2F`.
async fn older(cx: &Cx, (): ()) -> Answer {
    let mut path = cx.path();
    let id = path.id("attachmentId");
    let name = path.text("filename", 1..=512);
    path.done()?;
    match name.split_once('/') {
        None => send(cx, id, None, &name).await,
        Some((key, name)) if is_key(key) && !name.is_empty() => send(cx, id, Some(key), name).await,
        Some(_) => Err(not_found("Attachment")),
    }
}

row! {
    struct Attached { filename: String, content_type: String, url: String }
}

const ATTACHED: Query = Query {
    name: "file of a message",
    sql: "
SELECT a.filename, a.content_type, a.url FROM attachments a JOIN messages m ON m.id = a.message_id JOIN channels c ON c.id = m.channel_id
WHERE a.id = $1",
};

/// By its whole address, $1: nobody gets at a file by its id alone. That is $2,
/// by which it is found among the messages.
const SHOWN: Query = Query {
    name: "picture at an address",
    sql: "
SELECT 1 FROM users WHERE avatar_url = $1 OR banner_url = $1 UNION ALL SELECT 1 FROM guilds WHERE icon_url = $1 OR banner_url = $1
UNION ALL SELECT 1 FROM guild_members WHERE avatar_url = $1 UNION ALL SELECT 1 FROM webhooks WHERE avatar_url = $1
UNION ALL SELECT 1 FROM guild_emojis WHERE url = $1 UNION ALL SELECT 1 FROM stickers WHERE url = $1
UNION ALL SELECT 1 FROM scheduled_events WHERE image_url = $1 UNION ALL SELECT 1 FROM channels WHERE dm_icon_url = $1
UNION ALL SELECT 1 FROM messages WHERE left(split_part(author_override_avatar, '/', 3), 20) = $2 AND author_override_avatar LIKE '/cdn/%'
  AND author_override_avatar = $1 AND deleted_at IS NULL LIMIT 1",
};

async fn send(cx: &Cx, id: Id, key: Option<&str>, name: &str) -> Answer {
    // It would lead into another folder.
    if name.contains('/') {
        return Err(not_found("Attachment"));
    }
    let folder = key.map_or_else(|| id.to_string(), |key| format!("{id}/{key}"));
    let path = cx.uploads.folder.join(&folder).join(name);
    // The disk first. The questions to the database look at everyone's picture,
    // and anybody can ask for files that aren't there.
    if !fs::metadata(&path).await.is_ok_and(|about| about.is_file()) {
        return Err(not_found("Attachment"));
    }
    let address = format!("/cdn/{folder}/{}", js::encode_component(name));
    let attached: Vec<Attached> = cx.db.all(&ATTACHED, [(&id, Type::INT8)]).await?;
    let (is_there, kind) = match attached.first() {
        Some(file) => (file.filename == name && key_in(&file.url) == key, file.content_type.as_str()),
        None => {
            let which = [(&address as _, Type::TEXT), (&id.to_string() as _, Type::TEXT)];
            (cx.searches.any(&SHOWN, which).await?, kind_of_picture(name))
        }
    };
    if !is_there {
        return Err(not_found("Attachment"));
    }
    let file = Download::open(&path, name, kind).await;
    Ok(Reply { file: Some(file.ok_or_else(|| not_found("Attachment file"))?), ..Reply::default() })
}

pub fn kind_of_picture(name: &str) -> &'static str {
    let name = name.to_ascii_lowercase();
    match name.rsplit_once('.').map_or("", |(_, kind)| kind) {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}
