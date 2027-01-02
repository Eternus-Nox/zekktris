//! A picture that is made smaller because somebody on the staff wants it
//! (`compressStorageItem` in Node). What people send is made smaller at once, so these
//! are old ones, or came from an app that couldn't do it while nobody here could.

use super::items::named;
use crate::disk::{on_disk, replace};
use crate::js;
use crate::locks::lock;
use crate::refusal::bad_request;
use crate::request::{Answer, Cx, ok};
use crate::staff::Staff;
use crate::storage::{disk, owners};
use serde::Serialize;
use std::fs::{self, File, Metadata};
use std::io;
use std::path::{Path, PathBuf};
use tokio::sync::Mutex;
use tokio::task::spawn_blocking;
use zk_core::db::{Millis, Query, Type, changing};
use zk_core::id::Id;

const SIDE: u32 = 1920;
const QUALITY: u32 = 80;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Made {
    changed: bool,
    before_bytes: u64,
    after_bytes: u64,
}

const SMALLER: Query = Query {
    name: "a file in a message is smaller",
    sql: "
UPDATE attachments SET url = $2, filename = $3, content_type = 'image/webp', size = $4, width = $5, height = $6, compressed_at = $7 WHERE id = $1",
};

pub async fn make(cx: &Cx, me: Staff) -> Answer {
    /// Or the second of two would begin with what the first is about to take away.
    static TURN: Mutex<()> = Mutex::const_new(());
    let id = named(cx)?;
    let _turn = TURN.lock().await;
    // This can take a minute, so nothing is locked yet. If somebody else has changed the
    // file meanwhile, it begins anew with what is there then.
    loop {
        let uploads = cx.uploads.folder.clone();
        let (picture, file) = on_disk(move || Picture::find(&uploads, id)).await?.ok_or_else(|| bad_request("File not found"))?;
        if !matches!(&*picture.name.rsplit('.').next().unwrap_or_default().to_lowercase(), "png" | "jpg" | "jpeg" | "webp") {
            return Err(bad_request("Only PNG, JPEG and WebP images can be compressed"));
        }
        if !cx.media.is_there() {
            return Err(bad_request("Image compression is unavailable on this server (zk-media is not installed)"));
        }
        let before = picture.about.len();
        let webp = cx.media.webp(file, SIDE, QUALITY, me.who).await.filter(|webp| (webp.data.len() as u64) < before);
        let Some(webp) = webp else { return ok(&Made { changed: false, before_bytes: before, after_bytes: before }) };

        let (after, width, height) = (webp.data.len() as u64, webp.width as i32, webp.height as i32);
        let new = picture.smaller_name();
        let (old, made) = (picture.folder.join(&picture.name), picture.folder.join(&new));
        // With its key. Anybody may name any address as their picture, and whoever has
        // only guessed the number of a file would get to know the key.
        let address = picture.key.as_ref().map_or_else(|| format!("/cdn/{id}/"), |key| format!("/cdn/{id}/{key}/"));
        let to = address.clone() + &js::encode_component(&new);
        let is_another = old != made;

        let tx = cx.db.begin().await?;
        lock(&tx, "cdnfile", id).await?;
        changing();
        // The old one stays for now if it is called something else.
        let (from, was, at) = (old.clone(), picture.about, made.clone());
        if !on_disk(move || replace(&from, &was, &at, &webp.data)).await? {
            continue;
        }
        let row = [
            (&id as _, Type::INT8), (&to as _, Type::TEXT), (&new as _, Type::TEXT), (&(after as i64) as _, Type::INT8), (&width as _, Type::INT4), (&height as _, Type::INT4),
            (&Millis::now() as _, Type::TIMESTAMPTZ),
        ];
        let moved = async {
            tx.run(&SMALLER, row).await?;
            owners::move_to(&tx, id, &address, &to).await
        };
        if let Err(why) = moved.await {
            // Everybody still looks for the old one.
            if is_another {
                spawn_blocking(move || fs::remove_file(made)).await.ok();
            }
            return Err(why.into());
        }
        // If this goes wrong nobody knows which of the two they look for, so both stay.
        tx.commit().await?;
        if is_another {
            spawn_blocking(move || fs::remove_file(old)).await.ok();
        }
        cx.storage.changed(&[id]).await;
        return ok(&Made { changed: true, before_bytes: before, after_bytes: after });
    }
}

/// As it was when it was read.
struct Picture {
    folder: PathBuf,
    key: Option<String>,
    name: String,
    about: Metadata,
}

impl Picture {
    fn find(uploads: &Path, id: Id) -> io::Result<Option<(Picture, File)>> {
        let Some(inside) = disk::read(uploads, id).and_then(|file| file.name) else { return Ok(None) };
        let (key, name) = inside.split_once('/').map_or((None, &*inside), |(key, name)| (Some(key.to_owned()), name));
        let folder = uploads.join(id.to_string()).join(key.as_deref().unwrap_or_default());
        let file = File::open(folder.join(name))?;
        Ok(Some((Picture { name: name.to_owned(), key, about: file.metadata()?, folder }, file)))
    }

    fn smaller_name(&self) -> String {
        let name = self.name.rsplit_once('.').map_or(&*self.name, |(name, _)| name);
        format!("{name}.webp")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_core::random;

    #[test]
    fn finds_it_with_or_without_a_key() {
        const KEY: &str = "Aa0_-Aa0_-Aa0_-Aa0_-Aa";
        let uploads = std::env::temp_dir().join(random::hex());
        for (id, file, made) in [(Id(1), format!("{KEY}/a b.PNG"), "a b.webp"), (Id(2), "a.webp".into(), "a.webp"), (Id(3), "a".into(), "a.webp")] {
            let path = uploads.join(id.to_string()).join(&file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "large").unwrap();
            let (found, _) = Picture::find(&uploads, id).unwrap().unwrap();
            assert_eq!((found.folder.join(&found.name), found.key.is_some(), found.about.len(), &*found.smaller_name()), (path, file.contains(KEY), 5, made));
        }
        assert!(Picture::find(&uploads, Id(4)).unwrap().is_none());
        fs::remove_dir_all(uploads).unwrap();
    }
}
