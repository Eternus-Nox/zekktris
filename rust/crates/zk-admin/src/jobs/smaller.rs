//! A picture that was sent a week ago is written once more, with less in it
//! (apps/api/src/services/imageCompression.ts): by now hardly anybody looks at it
//! closely. It keeps its name, its kind and its sides.

use crate::disk::{on_disk, replace};
use crate::refusal::Refusal;
use std::fs::{File, Metadata};
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::Arc;
use zk_app::app::App;
use zk_app::files::key_in;
use zk_app::locks::lock;
use zk_app::storage::disk;
use zk_core::db::{Millis, Query, Type, changing};
use zk_core::id::Id;
use zk_core::row;

const AFTER_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// In less there is little to gain, and much to lose: those are small pictures.
const AT_LEAST: i64 = 64 * 1024;
/// So many each time. It is work for the processor.
const AT_ONCE: i64 = 50;

row! {
    #[derive(PartialEq)]
    struct Sent { id: Id, filename: String, url: String, content_type: String, size: i64 }
}

const NEXT: Query = Query {
    name: "files that nobody has made smaller",
    sql: "
SELECT id, filename, url, content_type, size FROM attachments
WHERE compressed_at IS NULL AND created_at < $1 AND blob_expired_at IS NULL ORDER BY created_at LIMIT $2",
};
const STILL: Query = Query {
    name: "a file that nobody has made smaller",
    sql: "SELECT id, filename, url, content_type, size FROM attachments WHERE id = $1 AND compressed_at IS NULL AND blob_expired_at IS NULL",
};
const DONE: Query = Query { name: "a file was looked at", sql: "UPDATE attachments SET compressed_at = $2, size = $3 WHERE id = $1" };

pub async fn make(app: &Arc<App>) -> Result<(), Refusal> {
    let Some(quality) = app.jobs.settings.pictures_again.filter(|_| app.media.is_there()) else { return Ok(()) };
    let until = Millis(Millis::now().0 - AFTER_MS);
    let some: Vec<Sent> = app.db.connection().await?.all_long(&NEXT, [(&until, Type::TIMESTAMPTZ), (&AT_ONCE, Type::INT8)]).await?;
    let (mut smaller, mut saved) = (0, 0);
    for sent in &some {
        if app.tasks.are_to_end() {
            break;
        }
        match look_at(app, sent, quality).await {
            Ok(0) => {}
            Ok(bytes) => (smaller, saved) = (smaller + 1, saved + bytes),
            Err(why) => log!(Warn, "a picture is made smaller another day", attachmentId = sent.id, err = why.why()),
        }
    }
    if !some.is_empty() {
        log!(Info, "pictures were looked at, and some are smaller now", count = some.len(), smaller = smaller, bytesSaved = saved);
    }
    Ok(())
}

/// How much smaller it is now. Once it was looked at nobody does so again, also if
/// something is wrong with it: a few of those would be in the way of all others.
async fn look_at(app: &App, sent: &Sent, quality: u32) -> Result<u64, Refusal> {
    let is_one = matches!(&*sent.content_type, "image/jpeg" | "image/png" | "image/webp") && sent.size >= AT_LEAST;
    let stays = |why: Refusal| log!(Warn, "a picture stays as large as it is", attachmentId = sent.id, err = why.why());
    let (mut made, mut size) = (None, sent.size);
    if is_one {
        match find(app, sent).await {
            // This can take a while, so nothing is locked yet.
            Ok(Found::Here(picture, file)) => {
                let again = app.media.same(file, quality).await.filter(|again| (again.data.len() as i64) < size);
                made = again.map(|again| (picture, again.data));
            }
            // Its row will say so soon.
            Ok(Found::Elsewhere) => return Ok(0),
            Ok(Found::Nowhere) => {}
            Err(why) => stays(why),
        }
    }

    let tx = app.db.begin().await?;
    lock(&tx, "cdnfile", sent.id).await?;
    let now: Option<Sent> = tx.one(&STILL, [(&sent.id, Type::INT8)]).await?;
    if now.as_ref() != Some(sent) {
        return Ok(0);
    }
    if let Some((picture, data)) = made {
        let smaller = data.len() as i64;
        changing();
        match on_disk(move || replace(&picture.path, &picture.about, &picture.path, &data)).await {
            Ok(true) => size = smaller,
            Ok(false) => return Ok(0),
            Err(why) => stays(why),
        }
    }
    tx.run(&DONE, [(&sent.id, Type::INT8), (&Millis::now(), Type::TIMESTAMPTZ), (&size, Type::INT8)]).await?;
    tx.commit().await?;
    if size < sent.size {
        app.storage.changed(&[sent.id]).await;
    }
    Ok((sent.size - size).unsigned_abs())
}

enum Found {
    Here(Picture, File),
    /// Not where its row says: somebody is giving it another key.
    Elsewhere,
    Nowhere,
}

async fn find(app: &App, sent: &Sent) -> Result<Found, Refusal> {
    let (uploads, id, name) = (app.uploads.folder.clone(), sent.id, sent.filename.clone());
    let inside = key_in(&sent.url).map_or_else(|| name.clone(), |key| format!("{key}/{name}"));
    on_disk(move || {
        let path = uploads.join(id.to_string()).join(&inside);
        match File::open(&path).and_then(|file| Ok((file.metadata()?, file))) {
            Ok((about, file)) if about.is_file() => Ok(Found::Here(Picture { path, about }, file)),
            Err(why) if why.kind() != ErrorKind::NotFound => Err(why),
            _ => {
                let other = disk::read(&uploads, id).and_then(|file| file.name);
                let is_it = |other: &str| other != inside && other.rsplit('/').next() == Some(&*name);
                Ok(if other.is_some_and(|other| is_it(&other)) { Found::Elsewhere } else { Found::Nowhere })
            }
        }
    })
    .await
}

/// As it was when it was read.
struct Picture {
    path: PathBuf,
    about: Metadata,
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_app::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM messages WHERE channel_id = 7761", "DELETE FROM channels WHERE id = 7761"];
    const THERE: [&str; 3] = [
        "INSERT INTO channels (id, type) VALUES (7761, 'dm')",
        "INSERT INTO messages (id, channel_id, content) VALUES (7762, 7761, '')",
        "INSERT INTO attachments (id, message_id, filename, content_type, size, url) VALUES (7763, 7762, 'a.zip', 'application/zip', 70000, '/cdn/7763/a.zip')",
    ];
    const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended('cdnfile:7763', 0))";

    #[tokio::test]
    async fn what_changes_meanwhile_is_looked_at_another_day() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let (app, is_done) = (&scene.app, async || scene.app.db.one::<Sent, 1>(&STILL, [(&Id(7763), Type::INT8)]).await.unwrap());
        let sent = is_done().await.unwrap();
        let change = [LOCK, "UPDATE attachments SET url = '/cdn/7763/Aa0_-Aa0_-Aa0_-Aa0_-Aa/a.zip' WHERE id = 7763"];
        assert_eq!(scene.meanwhile(&change, look_at(app, &sent, 75)).await, Ok(0));
        let now = is_done().await.unwrap();
        assert!(now != sent);
        assert_eq!(look_at(app, &now, 75).await, Ok(0));
        assert!(is_done().await.is_none());
        scene.ends().await;
    }
}
