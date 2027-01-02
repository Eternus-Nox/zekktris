//! Takes away what nothing shows any more (apps/api/src/services/uploads.ts): a picture
//! for an event that nobody made in the end, or what was in a message that is deleted.

use super::{Item, Kind, disk, owners};
use crate::app::App;
use crate::files;
use crate::locks::lock;
use serde::Serialize;
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};
use tokio::task::spawn_blocking;
use zk_core::db::{Failed, changing};
use zk_core::id::Id;

/// So long somebody may still be at the form that they have uploaded a picture for.
const GRACE: Duration = Duration::from_secs(60 * 60);
/// So many are taken away in one step.
const AT_ONCE: usize = 50;

#[derive(Serialize)]
pub struct Swept {
    /// Whatever lies in the folder for uploads.
    pub scanned: usize,
    pub deleted: usize,
}

/// Of those with a higher id than `since`.
pub async fn sweep(app: &App, since: Id) -> Result<Swept, Failed> {
    let uploads = app.uploads.folder.clone();
    let there = spawn_blocking(move || disk::all_in(&uploads)).await.ok().and_then(Result::ok).unwrap_or_default();
    let mut items = there.iter().filter_map(disk::id_of).map(|id| (id, Item::default())).collect();
    owners::find(&app.searches.connection().await?, &mut items, None).await?;
    items.retain(|id, item| *id > since && item.kind == Kind::Unused);
    let unused: Vec<Id> = items.into_keys().collect();
    let mut deleted = 0;
    for some in unused.chunks(AT_ONCE) {
        deleted += remove_unused(app, some.to_vec()).await?;
    }
    Ok(Swept { scanned: there.len(), deleted })
}

async fn remove_unused(app: &App, mut some: Vec<Id>) -> Result<usize, Failed> {
    let uploads = app.uploads.folder.clone();
    let old = spawn_blocking(move || {
        some.retain(|id| is_old(&uploads.join(id.to_string())));
        some
    });
    let mut old = old.await.unwrap_or_default();
    if old.is_empty() {
        return Ok(0);
    }
    let tx = app.db.begin().await?;
    for id in &old {
        lock(&tx, "cdnfile", *id).await?;
    }
    // Meanwhile somebody may have made one their picture.
    let shown = files::shown(&tx, &old).await?;
    old.retain(|id| !shown.contains(id));
    changing();
    let deleted = files::delete(app, old).await;
    tx.commit().await?;
    Ok(deleted)
}

fn is_old(folder: &Path) -> bool {
    let about = fs::metadata(folder).ok().filter(|about| about.is_dir());
    let changed = about.and_then(|about| about.modified().ok());
    changed.is_some_and(|at| SystemTime::now().duration_since(at).is_ok_and(|ago| ago >= GRACE))
}
