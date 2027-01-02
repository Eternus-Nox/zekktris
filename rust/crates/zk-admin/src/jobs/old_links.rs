//! What was sent before there were keys lies at an address that somebody could
//! guess: its id is hardly more than the time, and many names are always the same.
//! Each of those gets one (apps/api/src/services/cdnRekey.ts), and its old address
//! leads nowhere any more. Once it is through there is nothing left to do but to
//! look at what has come since.
//!
//! The pictures of people and servers keep their addresses: everybody may see them.

use crate::disk::on_disk;
use crate::refusal::Refusal;
use std::ffi::OsString;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::Path;
use std::sync::Arc;
use zk_app::app::App;
use zk_app::files::{file_in, is_key, new_key};
use zk_app::ids::first_at;
use zk_app::locks::lock;
use zk_app::storage::disk::{all_in, id_of};
use zk_core::db::{Millis, Query, Type, changing};
use zk_core::id::Id;
use zk_core::row;

const AT_ONCE: i64 = 300;
/// A row comes a moment after its id was made, and clocks differ a little.
const MARGIN_MS: i64 = 30 * 60 * 1000;

row! {
    struct Covered { value: String }
}

/// Every file with a lower id has its key.
const COVERED: Query = Query { name: "how far files have keys", sql: "SELECT value FROM instance_settings WHERE key = 'cdn.attachment_rekey_v1.covered_below' AND value IS NOT NULL" };
const COVER: Query = Query {
    name: "so far files have keys",
    sql: "
INSERT INTO instance_settings (key, value, updated_at) VALUES ('cdn.attachment_rekey_v1.covered_below', $1, now())
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
WHERE CASE WHEN instance_settings.value ~ '^[0-9]{1,20}$' THEN instance_settings.value::numeric < excluded.value::numeric ELSE true END",
};

row! {
    struct Which { id: Id }
}
row! {
    struct Old { message_id: Id, filename: String, url: String }
}

const SOME: Query = Query { name: "files without a key", sql: "SELECT id FROM attachments WHERE id >= $1 AND url ~ '^/cdn/[0-9]+/[^/]+$' ORDER BY id LIMIT $2" };
const ONE: Query = Query { name: "one file without a key", sql: "SELECT 1 FROM attachments WHERE id = ANY($1) AND url ~ '^/cdn/[0-9]+/[^/]+$' LIMIT 1" };
const STILL: Query = Query { name: "a file without a key", sql: "SELECT message_id, filename, url FROM attachments WHERE id = $1 AND url ~ '^/cdn/[0-9]+/[^/]+$' FOR UPDATE" };

// Wherever its address stands: with itself, with the file whose smaller picture it is,
// and with every message that it was passed on with.
const OWN: Query = Query { name: "a file gets a key", sql: "UPDATE attachments SET url = $2 WHERE id = $1" };
const SMALLER: Query = Query { name: "a smaller picture gets a key", sql: "UPDATE attachments SET thumbnail_url = $3 WHERE message_id = $1 AND thumbnail_url = $2" };
const PASSED_ON: Query = Query {
    name: "a file that was passed on gets a key",
    sql: "
UPDATE messages SET forwarded_attachments = replace(forwarded_attachments::text, to_json($2::text)::text, to_json($3::text)::text)::jsonb
WHERE forwarded_from_message_id = $1 AND strpos(forwarded_attachments::text, to_json($2::text)::text) > 0",
};

#[derive(Debug, PartialEq, Eq)]
enum Became {
    Moved,
    /// It has a key now, but there is nothing at its address.
    Empty,
    /// Its address is that of something else, which would be lost.
    Another,
    /// It had one already, or is gone.
    Nothing,
}

pub async fn give_keys(app: &Arc<App>) -> Result<(), Refusal> {
    let covered: Option<Covered> = app.db.one(&COVERED, []).await?;
    let from = covered.and_then(|covered| Id::parse(&covered.value)).unwrap_or(Id(0));
    let mut through = first_at(Millis(Millis::now().0 - MARGIN_MS));
    let (mut next, mut moved, mut empty, mut others, mut failed) = (from, 0, 0, 0, 0);
    'all: loop {
        let some: Vec<Which> = app.db.connection().await?.all_long(&SOME, [(&next, Type::INT8), (&AT_ONCE, Type::INT8)]).await?;
        let Some(last) = some.last() else { break };
        if next == from && !is_one_there(app).await? {
            return Ok(());
        }
        next = Id(last.id.0 + 1);
        for Which { id } in some {
            if app.tasks.are_to_end() {
                through = through.min(id);
                break 'all;
            }
            match give_key(app, id).await {
                Ok(Became::Moved) => moved += 1,
                Ok(Became::Empty) => empty += 1,
                Ok(Became::Another) => others += 1,
                Ok(Became::Nothing) => {}
                // It would be the same with all others.
                Err(why) if why.fault.as_ref().is_some_and(|fault| fault.passes) => return Err(why),
                Err(why) => {
                    log!(Warn, "a file gets its key another time", attachmentId = id, err = why.why());
                    (through, failed) = (through.min(id), failed + 1);
                }
            }
        }
    }
    if through > from {
        app.db.run(&COVER, [(&through.0.to_string(), Type::TEXT)]).await?;
    }
    if moved + empty + others + failed > 0 {
        log!(Info, "old files have a key in their address now", moved = moved, empty = empty, others = others, failed = failed);
    }
    Ok(())
}

/// Otherwise the folder isn't there yet, or is another one, and nothing would find
/// those files again at their new addresses.
async fn is_one_there(app: &App) -> Result<bool, Refusal> {
    let uploads = app.uploads.folder.clone();
    let there: Vec<Id> = on_disk(move || Ok(all_in(&uploads)?.iter().filter_map(id_of).collect())).await?;
    Ok(app.db.any(&ONE, [(&there, Type::INT8_ARRAY)]).await?)
}

async fn give_key(app: &App, id: Id) -> Result<Became, Refusal> {
    let tx = app.db.begin().await?;
    lock(&tx, "cdnfile", id).await?;
    let Some(Old { message_id, filename, url }) = tx.one(&STILL, [(&id, Type::INT8)]).await? else { return Ok(Became::Nothing) };
    let Some((_, name)) = file_in(&url).filter(|(of, _)| *of == id) else { return Ok(Became::Another) };
    let folder = app.uploads.folder.join(id.to_string());
    let begun = on_disk({
        let folder = folder.clone();
        move || begun(&folder, &filename)
    });
    let begun = begun.await?;
    let (is_begun, key) = (begun.is_some(), begun.unwrap_or_else(new_key));
    let now = format!("/cdn/{id}/{key}/{name}");
    changing();
    tx.run(&OWN, [(&id as _, Type::INT8), (&now as _, Type::TEXT)]).await?;
    for copies in [&SMALLER, &PASSED_ON] {
        tx.run(copies, [(&message_id as _, Type::INT8), (&url as _, Type::TEXT), (&now as _, Type::TEXT)]).await?;
    }
    // The files before all of this counts: if we end in between, the next time goes on
    // with the key that they have by then.
    let is_moved = on_disk(move || move_below(&folder, &key)).await?;
    tx.commit().await?;
    if !is_moved && !is_begun {
        return Ok(Became::Empty);
    }
    app.storage.changed(&[id]).await;
    Ok(Became::Moved)
}

/// The key of a time that didn't come to its end, rather one that has the file.
fn begun(folder: &Path, name: &str) -> io::Result<Option<String>> {
    let keys = inside(folder)?.into_iter().filter(|(_, is_folder)| *is_folder).filter_map(|(key, _)| key.into_string().ok());
    Ok(keys.filter(|key| is_key(key)).min_by_key(|key| (!folder.join(key).join(name).is_file(), key.clone())))
}

/// All that lies there, also what a crash has left: it could be loaded just as well.
/// Whether there was anything.
fn move_below(folder: &Path, key: &str) -> io::Result<bool> {
    let files: Vec<OsString> = inside(folder)?.into_iter().filter(|(_, is_folder)| !is_folder).map(|(name, _)| name).collect();
    let below = folder.join(key);
    if !files.is_empty() && !below.is_dir() {
        fs::create_dir(&below)?;
    }
    files.iter().try_for_each(|file| fs::rename(folder.join(file), below.join(file)))?;
    Ok(!files.is_empty())
}

/// What is in a folder, and whether that is one, too. Nothing if it isn't there.
fn inside(folder: &Path) -> io::Result<Vec<(OsString, bool)>> {
    match fs::read_dir(folder) {
        Err(why) if why.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        all => all?.map(|one| one.and_then(|one| Ok((one.file_name(), one.file_type()?.is_dir())))).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_app::files::key_in;
    use zk_app::scene::Scene;
    use zk_app::storage::Storage;

    const GONE: [&str; 3] = [
        "DELETE FROM messages WHERE channel_id = 7771",
        "DELETE FROM channels WHERE id = 7771",
        "DELETE FROM instance_settings WHERE key = 'cdn.attachment_rekey_v1.covered_below'",
    ];
    const THERE: [&str; 3] = [
        "INSERT INTO channels (id, type) VALUES (7771, 'dm')",
        r#"INSERT INTO messages (id, channel_id, content, forwarded_from_message_id, forwarded_attachments) VALUES (7772, 7771, '', NULL, NULL), (7773, 7771, '', 7772,
           '[{"url": "/cdn/7774/a%20b.webp", "filename": "a b.webp"}, {"url": "/cdn/7779/a%20b.webp"}, "/cdn/7774/a%20b.webpx"]')"#,
        "INSERT INTO attachments (id, message_id, filename, content_type, size, url, thumbnail_url) VALUES
           (7774, 7772, 'a b.webp', 'x', 5, '/cdn/7774/a%20b.webp', '/cdn/7775/thumb.webp'), (7775, 7772, 'thumb.webp', 'x', 5, '/cdn/7775/thumb.webp', NULL),
           (7776, 7772, 'c', 'x', 5, '/cdn/7776/c', NULL), (7777, 7772, 'd', 'x', 5, '/cdn/7774/d', NULL)",
    ];
    const KEY: &str = "Aa0_-Aa0_-Aa0_-Aa0_-Aa";

    row! {
        struct Address { url: String, smaller: String, passed_on: String }
    }
    const ADDRESS: Query = Query {
        name: "test",
        sql: "
SELECT a.url, coalesce(a.thumbnail_url, '') AS smaller, m.forwarded_attachments::text AS passed_on
FROM attachments a JOIN messages m ON m.id = 7773 WHERE a.id = $1",
    };

    #[tokio::test]
    async fn each_gets_a_key_wherever_its_address_stands() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let mut app = Arc::into_inner(App::for_tests().unwrap()).unwrap();
        app.uploads.folder = std::env::temp_dir().join(zk_core::random::hex());
        app.storage = Storage::new(app.uploads.folder.clone(), app.db.clone());
        let at = |path: &str| app.uploads.folder.join(path);
        // The smaller one has been under way before, twice.
        for folder in ["7774", "7775/----------------------", &format!("7775/{KEY}")] {
            fs::create_dir_all(at(folder)).unwrap();
        }
        for file in ["7774/a b.webp", "7774/.left", &format!("7775/{KEY}/thumb.webp")] {
            fs::write(at(file), file).unwrap();
        }
        app.storage.must_be_measured().await.unwrap();
        let mut became = Vec::new();
        for id in [7774, 7775, 7776, 7777, 7774, 7770] {
            became.push(give_key(&app, Id(id)).await.unwrap());
        }
        assert_eq!(became, [Became::Moved, Became::Moved, Became::Empty, Became::Another, Became::Nothing, Became::Nothing]);

        let address = async |id| app.db.one::<Address, 1>(&ADDRESS, [(&Id(id), Type::INT8)]).await.unwrap().unwrap();
        let Address { url, smaller, passed_on } = address(7774).await;
        let key = key_in(&url).expect("a key").to_owned();
        assert_eq!(url, format!("/cdn/7774/{key}/a%20b.webp"));
        assert_eq!(smaller, format!("/cdn/7775/{KEY}/thumb.webp"));
        assert_eq!(address(7775).await.url, smaller);
        assert_eq!(passed_on, format!(r#"[{{"url": "{url}", "filename": "a b.webp"}}, {{"url": "/cdn/7779/a%20b.webp"}}, "/cdn/7774/a%20b.webpx"]"#));
        assert!(key_in(&address(7776).await.url).is_some() && !at("7776").exists());
        assert_eq!(address(7777).await.url, "/cdn/7774/d");
        assert!(at(&format!("7774/{key}/a b.webp")).is_file() && at(&format!("7774/{key}/.left")).is_file() && !at("7774/a b.webp").exists());
        // Those who look at what lies on the disk find it where it is now.
        let known = app.storage.look(|all| all.items().find_map(|(id, item)| item.file.name.clone().filter(|_| id == Id(7774)))).await.unwrap();
        assert_eq!(known.unwrap(), format!("{key}/a b.webp"));
        fs::remove_dir_all(&app.uploads.folder).unwrap();
        scene.ends().await;
    }

    #[tokio::test]
    async fn what_cannot_be_done_now_is_left_for_the_next_time() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let mut app = Arc::into_inner(App::for_tests().unwrap()).unwrap();
        app.uploads.folder = std::env::temp_dir().join(zk_core::random::hex());
        let app = Arc::new(app);
        // Its folder isn't there, or has no files in it, or only others, or has it and the
        // program stops.
        for (folder, stops) in [("", false), ("lost+found", false), ("1", false), ("7774", true)] {
            if !folder.is_empty() {
                fs::create_dir_all(app.uploads.folder.join(folder)).unwrap();
            }
            if stops {
                app.tasks.wind_down();
            }
            give_keys(&app).await.unwrap();
            let old: Option<Address> = app.db.one(&ADDRESS, [(&Id(7774), Type::INT8)]).await.unwrap();
            assert_eq!(old.unwrap().url, "/cdn/7774/a%20b.webp", "{folder}");
            let covered: Option<Covered> = app.db.one(&COVERED, []).await.unwrap();
            assert!(covered.is_none_or(|covered| Id::parse(&covered.value).unwrap() <= Id(7774)), "{folder}");
        }
        fs::remove_dir_all(&app.uploads.folder).unwrap();
        scene.ends().await;
    }
}
