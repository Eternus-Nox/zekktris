//! What people uploaded (apps/api/src/services/uploads.ts, whose sweep takes
//! away sooner or later what nobody shows).

use crate::app::App;
use crate::changes::Changes;
use crate::request::{LARGEST_BACKUP, LARGEST_BODY};
use crate::store::MB;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hyper::Method;
use hyper::header::CONTENT_TYPE;
use hyper::http::request::Parts;
use std::fs;
use std::io::ErrorKind;
use std::mem;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::task::spawn_blocking;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::{js, random, row};

pub struct Uploads {
    pub folder: PathBuf,
    /// In megabytes, for one file.
    pub most: u64,
    /// 0: a film may be as large as anything else.
    pub most_of_a_film: u64,
    pub most_in_a_message: u64,
}

impl Uploads {
    /// So many bytes may come with a request (apps/api/src/server.ts).
    pub fn most_in(&self, head: &Parts) -> u64 {
        if head.uri.path() == "/api/v1/admin/backup/restore" {
            return LARGEST_BACKUP;
        }
        let is_form = head.headers.get(CONTENT_TYPE).is_some_and(|kind| kind.as_bytes().starts_with(b"multipart/form-data"));
        if head.method != Method::POST || !is_form {
            return LARGEST_BODY;
        }
        let files = self.most * MB * self.most_in_a_message + 4 * MB;
        match head.uri.path().rsplit('/').next() {
            // More than such a picture may have, so that it can be told.
            Some("avatar" | "banner" | "icon") => files.min(64 * MB),
            Some("emojis" | "event-image-uploads" | "image" | "messages" | "stickers") => files,
            _ => LARGEST_BODY,
        }
    }
}

/// Nobody can guess it, and that is all it is for.
pub fn new_key() -> String {
    URL_SAFE_NO_PAD.encode(random::bytes::<16>())
}

pub fn is_key(text: &str) -> bool {
    text.len() == 22 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Which file an address of ours leads to, and what stands behind its id.
pub fn file_in(address: &str) -> Option<(Id, &str)> {
    let (id, rest) = address.strip_prefix("/cdn/")?.split_once('/')?;
    Some((Id::parse(id)?, rest))
}

/// The key in an address: `/cdn/<id>/<key>/<name>`. Older ones have none.
pub fn key_in(address: &str) -> Option<&str> {
    let (key, name) = file_in(address)?.1.split_once('/')?;
    (is_key(key) && !name.is_empty() && !name.contains('/')).then_some(key)
}

/// A name that leads nowhere else.
fn is_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains('/') && !is_key(name)
}

/// Where what is at an address lies, below the folder for uploads.
pub fn path_at(address: &str) -> Option<(Id, PathBuf)> {
    let (id, rest) = file_in(address)?;
    let folder = PathBuf::from(id.to_string());
    let (folder, name) = match key_in(address) {
        Some(key) => (folder.join(key), &rest[key.len() + 1..]),
        None => (folder, rest),
    };
    Some((id, folder.join(js::decode_component(name).filter(|name| is_name(name))?)))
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

/// A picture that nobody may need any more.
struct Picture {
    id: Id,
    /// Below the folder for uploads, what goes with it: the folder that the key
    /// names, or of an older one the file itself.
    place: PathBuf,
}

/// Only what the whole address leads to, so that nobody can have a file deleted
/// whose number they guess.
fn picture_at(address: &str) -> Option<Picture> {
    let (id, rest) = file_in(address)?;
    let last = match key_in(address) {
        Some(key) => key.to_owned(),
        None if rest.contains('/') => return None,
        None => js::decode_component(rest).filter(|name| is_name(name))?,
    };
    Some(Picture { id, place: PathBuf::from(id.to_string()).join(last) })
}

row! {
    struct Shown { id: Id }
}

/// Anyone may name any address as their picture, that of a photo in someone
/// else's message too. And a message shows what a webhook looked like when it
/// wrote it.
const SHOWN: Query = Query {
    name: "pictures that are shown",
    sql: "
SELECT a.id FROM attachments a JOIN messages m ON m.id = a.message_id JOIN channels c ON c.id = m.channel_id
WHERE a.id = ANY($1) AND m.deleted_at IS NULL AND c.deleted_at IS NULL
UNION ALL
SELECT split_part(url, '/', 3)::bigint FROM (
  SELECT avatar_url FROM users UNION ALL SELECT banner_url FROM users
  UNION ALL SELECT icon_url FROM guilds UNION ALL SELECT banner_url FROM guilds
  UNION ALL SELECT avatar_url FROM guild_members UNION ALL SELECT avatar_url FROM webhooks
  UNION ALL SELECT url FROM guild_emojis UNION ALL SELECT url FROM stickers
  UNION ALL SELECT image_url FROM scheduled_events UNION ALL SELECT dm_icon_url FROM channels
) shown (url) WHERE url LIKE '/cdn/%/%' AND split_part(url, '/', 3) = ANY($1::text[])
UNION ALL
SELECT split_part(author_override_avatar, '/', 3)::bigint FROM messages
WHERE left(split_part(author_override_avatar, '/', 3), 20) = ANY($1::text[]) AND author_override_avatar LIKE '/cdn/%' AND deleted_at IS NULL",
};

/// Pictures of which nobody knows yet whether something still shows them.
#[derive(Default)]
pub struct Unused {
    waiting: std::sync::Mutex<Vec<Picture>>,
    looking: tokio::sync::Mutex<()>,
}

/// Deletes files, and of the pictures at some addresses those that nothing
/// shows any more. Goes on by itself, after the commit that nobody needs them
/// for.
pub fn remove(app: &Arc<App>, files: Vec<Id>, pictures: Vec<String>) {
    app.unused.waiting.lock().expect("never poisoned").extend(pictures.iter().filter_map(|address| picture_at(address)));
    let all = app.clone();
    app.tasks.run(async move {
        delete(&all, files).await;
        // To look takes long, so one look is for all that wait.
        let _turn = all.unused.looking.lock().await;
        let pictures = mem::take(&mut *all.unused.waiting.lock().expect("never poisoned"));
        if let Err(why) = delete_unused(&all, pictures).await {
            log!(Warn, "pictures were left for the sweep", err = why.to_string());
        }
    });
}

/// Says how many are gone.
pub async fn delete(app: &App, files: Vec<Id>) -> usize {
    delete_each(app, files).await.len()
}

/// Says which are gone.
pub async fn delete_each(app: &App, files: Vec<Id>) -> Vec<Id> {
    let (folder, mut all) = (app.uploads.folder.clone(), files.clone());
    let gone = spawn_blocking(move || {
        all.retain(|id| remove_one(&folder.join(id.to_string())));
        all
    });
    let gone = gone.await.unwrap_or_default();
    app.storage.changed(&files).await;
    gone
}

/// Which of them something shows.
pub async fn shown(db: &Connection, files: &[Id]) -> Result<Vec<Id>, Failed> {
    let shown: Vec<Shown> = db.all(&SHOWN, [(&files, Type::INT8_ARRAY)]).await?;
    Ok(shown.into_iter().map(|one| one.id).collect())
}

async fn delete_unused(app: &App, mut pictures: Vec<Picture>) -> Result<(), Failed> {
    // The disk first: to find out who else shows one is to look at everyone's
    // pictures, and anybody can make up addresses.
    let folder = app.uploads.folder.clone();
    let there = spawn_blocking(move || {
        pictures.iter_mut().for_each(|p| p.place = folder.join(&p.place));
        pictures.retain(|p| p.place.exists());
        pictures
    });
    let mut pictures = there.await.unwrap_or_default();
    if pictures.is_empty() {
        return Ok(());
    }
    let ids: Vec<Id> = pictures.iter().map(|p| p.id).collect();
    let shown = shown(&app.searches.connection().await?, &ids).await?;
    pictures.retain(|p| !shown.contains(&p.id));
    let remove = move || pictures.iter().for_each(|p| remove_picture(&p.place));
    spawn_blocking(remove).await.ok();
    app.storage.changed(&ids).await;
    Ok(())
}

fn remove_picture(place: &Path) {
    remove_one(place);
    // Only if that was all.
    place.parent().and_then(|folder| fs::remove_dir(folder).ok());
}

/// Pictures that were there and aren't any more. `before`: under the names that
/// the changes have for them.
pub fn replaced<const N: usize>(app: &Arc<App>, changes: &Changes, before: [(&str, Option<String>); N]) {
    let gone = |(name, before): (&str, Option<String>)| {
        let now = changes.get(name)?.as_str();
        before.filter(|before| Some(before.as_str()) != now)
    };
    let gone: Vec<String> = before.into_iter().filter_map(gone).collect();
    if !gone.is_empty() {
        remove(app, Vec::new(), gone);
    }
}

/// With all that is in it: each file has a folder to itself. Whether it is gone.
pub fn remove_one(place: &Path) -> bool {
    let removed = if place.is_dir() { fs::remove_dir_all(place) } else { fs::remove_file(place) };
    let left = removed.err().filter(|why| why.kind() != ErrorKind::NotFound);
    if let Some(why) = &left {
        log!(Warn, "a file was left for the sweep", err = why.kind().to_string());
    }
    left.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::Request;

    #[test]
    fn lets_much_in_only_where_files_belong() {
        let uploads = Uploads { folder: "/".into(), most: 100, most_of_a_film: 0, most_in_a_message: 10 };
        let most = |method: Method, path: &str, kind: &str| {
            let request = Request::builder().method(method).uri(format!("/api/v1{path}")).header(CONTENT_TYPE, kind);
            uploads.most_in(&request.body(()).unwrap().into_parts().0) / MB
        };
        const FORM: &str = "multipart/form-data; boundary=x";
        for (path, megabytes) in [
            ("/channels/5/messages", 1004),
            ("/users/@me/avatar", 64),
            ("/users/@me/banner", 64),
            ("/guilds/5/icon", 64),
            ("/guilds/5/banner", 64),
            ("/webhooks/5/avatar", 64),
            ("/users/@me/bots/5/avatar", 64),
            ("/guilds/5/emojis", 1004),
            ("/guilds/5/stickers", 1004),
            ("/guilds/5/event-image-uploads", 1004),
            ("/guilds/5/events/6/image", 1004),
            ("/guilds/import", 8),
            ("/channels/5/messages/purge", 8),
        ] {
            assert_eq!(most(Method::POST, path, FORM), megabytes, "{path}");
            assert_eq!(most(Method::POST, path, "application/json"), 8, "{path}");
            assert_eq!(most(Method::PATCH, path, FORM), 8, "{path}");
        }
        for kind in [FORM, "application/json"] {
            assert_eq!(most(Method::POST, "/admin/backup/restore", kind), 100);
        }
        for path in ["/admin/backup", "/admin/backup/restore/", "/admin/backup/restored"] {
            assert_eq!(most(Method::POST, path, "application/json"), 8, "{path}");
        }
    }

    const KEY: &str = "Aa0_-Aa0_-Aa0_-Aa0_-Aa";

    #[test]
    fn knows_what_an_address_leads_to() {
        let place = |address: &str| picture_at(address).map(|p| (p.id.0, p.place.to_str().unwrap().to_owned()));
        for (address, id, expected) in [
            (format!("/cdn/12/{KEY}/a.png"), 12, format!("12/{KEY}")),
            (format!("/cdn/012/{KEY}/%zz"), 12, format!("12/{KEY}")),
            ("/cdn/12/a.png".into(), 12, "12/a.png".into()),
            ("/cdn/12/%C3%BC%20b.png".into(), 12, "12/ü b.png".into()),
            ("/cdn/12/...".into(), 12, "12/...".into()),
        ] {
            assert_eq!(place(&address), Some((id, expected)), "{address}");
        }
        let odd = [format!("/cdn/12/{KEY}"), format!("/cdn/12/{KEY}/"), format!("/cdn/12/{KEY}/a/b"), format!("/cdn/12/x{KEY}/a.png")];
        let none = ["", "/cdn/", "/cdn/12", "/cdn/12/", "/cdn//a.png", "/cdn/12/.", "/cdn/12/..", "/cdn/12/%2e%2e", "/cdn/12/a%2Fb", "/cdn/12/%", "/cdn/12/%ff", "/cdn/12//a.png"];
        let other = ["/cdn/x/a", "/cdn/-1/a", "/cdn/../a", "/cdn/ 1/a", "/CDN/1/a", "https://a.test/cdn/1/a", "/cdn/99999999999999999999/a"];
        for address in odd.iter().map(String::as_str).chain(none).chain(other) {
            assert_eq!(place(address), None, "{address}");
            assert_eq!(path_at(address), None, "{address}");
        }
        for (address, path) in [
            (format!("/cdn/12/{KEY}/a%20b.png"), format!("12/{KEY}/a b.png")),
            ("/cdn/012/%C3%BC.png".into(), "12/ü.png".into()),
        ] {
            assert_eq!(path_at(&address), Some((Id(12), path.into())), "{address}");
        }
        for name in ["..", "%2e%2e", "..%2F..%2Fa", "%zz"] {
            assert_eq!(path_at(&format!("/cdn/12/{KEY}/{name}")), None, "{name}");
        }
    }

    #[test]
    fn deletes_a_picture_and_nothing_else() {
        let all = std::env::temp_dir().join(zk_core::random::hex());
        let there = |place: &str| all.join(place).exists();
        for place in [format!("12/{KEY}/a.png"), "13/old.png".into(), "13/other.png".into(), "14/old.png".into()] {
            fs::create_dir_all(all.join(&place).parent().unwrap()).unwrap();
            fs::write(all.join(place), "x").unwrap();
        }
        for gone in [format!("12/{KEY}").as_str(), "13/old.png", "14/old.png", "15/old.png"] {
            remove_picture(&all.join(gone));
            assert!(!there(gone), "{gone}");
        }
        assert!(!there("12") && there("13/other.png") && !there("14") && all.exists());
        fs::remove_dir_all(all).unwrap();
    }
}
