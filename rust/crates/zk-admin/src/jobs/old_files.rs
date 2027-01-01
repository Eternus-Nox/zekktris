//! What was sent long ago gives back its space (apps/api/src/services/uploads.ts), or
//! the disk would only fill. The file itself goes; the message stays, with the smaller
//! picture that came along. Whatever has none stays as it is, unless a setting says
//! otherwise: there the file is the only copy. So does what is pinned.

use crate::refusal::Refusal;
use std::sync::Arc;
use zk_app::app::App;
use zk_app::files::{delete_each, file_in};
use zk_app::jobs::OldFiles;
use zk_app::locks::lock;
use zk_core::db::{Millis, Query, Type, changing};
use zk_core::id::Id;
use zk_core::row;

const ROWS_AT_ONCE: i64 = 1000;
/// So many go in one step.
const AT_ONCE: usize = 50;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

row! {
    struct Old { id: Id, size: i64, thumbnail_url: Option<String> }
}

macro_rules! old {
    ($($which:literal),*) => {
        concat!(
            "SELECT a.id, a.size, a.thumbnail_url FROM attachments a JOIN messages m ON m.id = a.message_id",
            " WHERE NOT a.is_thumbnail AND a.blob_expired_at IS NULL AND m.created_at < $1 AND m.deleted_at IS NULL AND NOT m.pinned AND ", $($which),*
        )
    };
}

const SOME: Query = Query { name: "files that were sent long ago", sql: old!("a.id > $2 ORDER BY a.id LIMIT $3") };
const STILL: Query = Query { name: "whether these files may go", sql: old!("a.id = ANY($2)") };

row! {
    struct There { id: Id }
}

const THERE: Query = Query { name: "smaller pictures that are there", sql: "SELECT id FROM attachments WHERE id = ANY($1) AND blob_expired_at IS NULL" };
const GONE: Query = Query { name: "files are gone", sql: "UPDATE attachments SET blob_expired_at = $2 WHERE id = ANY($1)" };

#[derive(Default)]
struct Sum {
    files: usize,
    bytes: i64,
}

impl Sum {
    fn add(&mut self, files: &[Old]) {
        self.files += files.len();
        self.bytes += files.iter().map(|file| file.size).sum::<i64>();
    }

    fn mb(&self) -> u64 {
        self.bytes.unsigned_abs() / (1024 * 1024)
    }
}

pub async fn delete(app: &Arc<App>) -> Result<(), Refusal> {
    let Some(OldFiles { days, only_say, without_smaller_too }) = app.jobs.settings.old_files else { return Ok(()) };
    let until = Millis(Millis::now().0 - days * DAY_MS);
    let (mut after, mut gone, mut only_copies) = (Id(0), Sum::default(), Sum::default());
    'all: loop {
        let db = app.db.connection().await?;
        let some: Vec<Old> = db.all_long(&SOME, [(&until, Type::TIMESTAMPTZ), (&after, Type::INT8), (&ROWS_AT_ONCE, Type::INT8)]).await?;
        let Some(last) = some.last() else { break };
        after = last.id;

        // That there is an address doesn't say that there is something at it.
        let smaller = |file: &Old| Some(file_in(file.thumbnail_url.as_deref()?)?.0);
        let smaller_ones: Vec<Id> = some.iter().filter_map(smaller).collect();
        let there: Vec<There> = db.all(&THERE, [(&smaller_ones, Type::INT8_ARRAY)]).await?;
        let has_one = |file: &Old| smaller(file).is_some_and(|id| there.iter().any(|there| there.id == id));
        let (go, stay): (Vec<Old>, Vec<Old>) = some.into_iter().partition(|file| without_smaller_too || has_one(file));
        only_copies.add(&stay);
        if only_say {
            gone.add(&go);
            continue;
        }
        for some in go.chunks(AT_ONCE) {
            if app.tasks.are_to_end() {
                break 'all;
            }
            gone.add(&delete_some(app, until, some.iter().map(|file| file.id).collect()).await?);
        }
    }
    if gone.files + only_copies.files > 0 {
        let what = if only_say { "old files would give back their space" } else { "old files gave back their space" };
        log!(Info, what, files = gone.files, mb = gone.mb(), onlyCopies = only_copies.files, theirMb = only_copies.mb());
    }
    Ok(())
}

/// Says which.
async fn delete_some(app: &App, until: Millis, some: Vec<Id>) -> Result<Vec<Old>, Refusal> {
    let tx = app.db.begin().await?;
    for id in &some {
        lock(&tx, "cdnfile", *id).await?;
    }
    // Meanwhile somebody may have pinned it.
    let mut still: Vec<Old> = tx.all(&STILL, [(&until, Type::TIMESTAMPTZ), (&some, Type::INT8_ARRAY)]).await?;
    changing();
    let gone = delete_each(app, still.iter().map(|file| file.id).collect()).await;
    // Only now: if we end before this, the next time finds nothing there and notes it.
    // A file that is noted and still there would stay for ever.
    tx.run(&GONE, [(&gone, Type::INT8_ARRAY), (&Millis::now(), Type::TIMESTAMPTZ)]).await?;
    tx.commit().await?;
    still.retain(|file| gone.contains(&file.id));
    Ok(still)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use zk_app::scene::Scene;

    const GONE: [&str; 2] = ["DELETE FROM messages WHERE channel_id = 7751", "DELETE FROM channels WHERE id = 7751"];
    const THERE: [&str; 3] = [
        "INSERT INTO channels (id, type) VALUES (7751, 'dm')",
        "INSERT INTO messages (id, channel_id, content, created_at) VALUES (7752, 7751, '', now() - interval '100 days'), (7753, 7751, '', now() - interval '100 days')",
        "INSERT INTO attachments (id, message_id, filename, content_type, size, url) VALUES (7754, 7752, 'a', 'x', 5, 'x'), (7755, 7753, 'a', 'x', 7, 'x')",
    ];

    #[tokio::test]
    async fn what_somebody_pins_at_the_last_moment_stays() {
        let Some(scene) = Scene::with(&GONE, &THERE).await else { return };
        let mut app = Arc::into_inner(App::for_tests().unwrap()).unwrap();
        app.uploads.folder = std::env::temp_dir().join(zk_core::random::hex());
        let both = [Id(7754), Id(7755)];
        let is_there = |id: Id| app.uploads.folder.join(id.to_string()).exists();
        for id in both {
            fs::create_dir_all(app.uploads.folder.join(id.to_string())).unwrap();
        }
        let pin = ["SELECT pg_advisory_xact_lock(hashtextextended('cdnfile:7754', 0))", "UPDATE messages SET pinned = true WHERE id = 7752"];
        let gone = scene.meanwhile(&pin, delete_some(&app, Millis::now(), both.to_vec())).await.unwrap();
        assert_eq!(gone.iter().map(|file| (file.id, file.size)).collect::<Vec<_>>(), [(Id(7755), 7)]);
        assert_eq!(both.map(is_there), [true, false]);
        let noted: Vec<There> = app.db.all(&THERE_STILL, []).await.unwrap();
        assert_eq!(noted.iter().map(|one| one.id).collect::<Vec<_>>(), [Id(7754)]);
        fs::remove_dir_all(&app.uploads.folder).unwrap();
        scene.ends().await;
    }

    const THERE_STILL: Query = Query { name: "test", sql: "SELECT id FROM attachments WHERE id IN (7754, 7755) AND blob_expired_at IS NULL" };
}
