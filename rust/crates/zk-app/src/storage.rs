//! What the stored files weigh, and whose they are
//! (apps/api/src/services/storageWeights.ts): Admin > Storage shows it.
//!
//! To look at every folder takes long, so nobody waits for it. The last finished
//! measurement stays in memory, and when that is older than 15 minutes a new one is
//! made behind it. Whoever here writes or deletes a file says so (`changed`), and it is
//! right at once. Node has a measurement of its own: what its jobs delete or make
//! smaller is in this one until the next.

mod activity;
pub mod disk;
pub mod owners;
pub mod sweep;

use self::activity::Activity;
use self::disk::File;
use crate::refusal::{Refusal, internal};
use serde::{Serialize, Serializer};
use std::collections::{BTreeMap, BTreeSet};
use std::mem;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, watch};
use tokio::task::spawn_blocking;
use tokio::time::sleep;
use zk_core::db::{Connection, Db, Failed, Millis};
use zk_core::id::Id;

const GOOD_FOR: Duration = Duration::from_secs(15 * 60);
/// After one that failed, or a page that keeps asking would begin one each time.
const AFTER_FAILURE: Duration = Duration::from_secs(60);
/// After the start of the program, so that the first who looks finds one. Node, which
/// starts at the same moment, is done with its own by then.
const AFTER_START: Duration = Duration::from_secs(3 * 60);

/// What a file is used for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Kind {
    Attachment,
    Avatar,
    Banner,
    Emoji,
    Sticker,
    Other,
    #[default]
    Unused,
}

impl Kind {
    pub const ALL: [Kind; 7] = [Kind::Attachment, Kind::Avatar, Kind::Banner, Kind::Emoji, Kind::Sticker, Kind::Other, Kind::Unused];

    pub fn name(self) -> &'static str {
        match self {
            Kind::Attachment => "attachment",
            Kind::Avatar => "avatar",
            Kind::Banner => "banner",
            Kind::Emoji => "emoji",
            Kind::Sticker => "sticker",
            Kind::Other => "other",
            Kind::Unused => "unused",
        }
    }
}

impl Serialize for Kind {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(self.name())
    }
}

#[derive(Default)]
pub struct Item {
    pub file: File,
    pub kind: Kind,
    /// Whose it is: of an attachment where it was sent and who did, of a picture who
    /// or what it shows, of an emoji who added it.
    pub guild: Option<Id>,
    pub user: Option<Id>,
    /// Sent in a direct chat.
    pub is_direct: bool,
}

impl Item {
    fn found_in(&mut self, kind: Kind, guild: Option<Id>, user: Option<Id>) {
        if self.kind == Kind::Unused {
            self.kind = kind;
        }
        self.belongs_to(guild, user);
    }

    fn belongs_to(&mut self, guild: Option<Id>, user: Option<Id>) {
        (self.guild, self.user) = (self.guild.or(guild), self.user.or(user));
    }
}

pub struct Measurement {
    /// When it began.
    pub at: Millis,
    pub items: BTreeMap<Id, Item>,
    pub activity: Activity,
}

impl Measurement {
    /// What the folder of a file is like now. One that it doesn't know comes with the next.
    fn take(&mut self, id: Id, file: Option<File>) {
        match file {
            None => drop(self.items.remove(&id)),
            Some(file) => {
                if let Some(item) = self.items.get_mut(&id) {
                    item.file = file;
                }
            }
        }
    }
}

pub struct State {
    pub last: Option<Measurement>,
    /// Closed if there is none going on.
    running: watch::Receiver<()>,
    failed: Option<Instant>,
    /// What has changed while one is: it may have been read before.
    touched: BTreeSet<Id>,
}

impl State {
    /// In the order of their ids, which is the one in which they came.
    pub fn items(&self) -> impl Iterator<Item = (Id, &Item)> {
        self.last.iter().flat_map(|last| &last.items).map(|(id, item)| (*id, item))
    }

    pub fn is_measuring(&self) -> bool {
        self.running.has_changed().is_ok()
    }
}

#[derive(Clone)]
pub struct Storage(Arc<Inner>);

struct Inner {
    uploads: PathBuf,
    db: Db,
    state: Mutex<State>,
}

impl Storage {
    pub fn new(uploads: PathBuf, db: Db) -> Storage {
        let state = State { last: None, running: watch::channel(()).1, failed: None, touched: BTreeSet::new() };
        Storage(Arc::new(Inner { uploads, db, state: Mutex::new(state) }))
    }

    // ── For those who look ──────────────────────────────────────────────────

    /// Measures now, unless it is being done already.
    pub async fn measure(&self) {
        self.begin(&mut *self.0.state.lock().await);
    }

    pub fn measure_soon(&self) {
        let all = self.clone();
        tokio::spawn(async move {
            sleep(AFTER_START).await;
            all.measure_if_old().await;
        });
    }

    pub async fn measure_if_old(&self) {
        self.begin_if_old(&mut *self.0.state.lock().await);
    }

    /// Waits for a measurement if there has never been one, and only then.
    pub async fn must_be_measured(&self) -> Result<(), Refusal> {
        let mut running = {
            let mut state = self.0.state.lock().await;
            if state.last.is_some() {
                self.begin_if_old(&mut state);
                return Ok(());
            }
            self.begin(&mut state);
            state.running.clone()
        };
        running.changed().await.ok(); // It is over.
        let is_there = self.0.state.lock().await.last.is_some();
        if is_there { Ok(()) } else { Err(internal("the storage could not be measured")) }
    }

    /// To go through many files takes a moment, so that is done where nobody waits
    /// behind it.
    pub async fn look<T: Send + 'static>(&self, at: impl FnOnce(&State) -> T + Send + 'static) -> Result<T, Refusal> {
        let all = self.0.clone();
        spawn_blocking(move || at(&all.state.blocking_lock())).await.map_err(internal)
    }

    // ── For those who change something ──────────────────────────────────────

    /// Said by whoever has written or deleted files, when it is done.
    pub async fn changed(&self, ids: &[Id]) {
        let known = {
            let mut state = self.0.state.lock().await;
            if state.is_measuring() {
                state.touched.extend(ids);
            }
            let is_known = |id: &&Id| state.last.as_ref().is_some_and(|last| last.items.contains_key(id));
            ids.iter().filter(is_known).copied().collect::<Vec<_>>()
        };
        if known.is_empty() {
            return;
        }
        let files = self.read(known).await;
        if let Some(last) = &mut self.0.state.lock().await.last {
            files.into_iter().for_each(|(id, file)| last.take(id, file));
        }
    }

    /// Whether a file is in use, although the page said that it isn't. That and the
    /// measurement can be some time old, and since then somebody may have sent the
    /// photo. From then on the measurement knows it.
    pub async fn is_used_after_all(&self, db: &Connection, id: Id, was_shown_unused: bool) -> Result<bool, Failed> {
        let known = self.0.state.lock().await.last.as_ref().and_then(|last| Some(last.items.get(&id)?.kind != Kind::Unused));
        match known {
            Some(true) => return Ok(was_shown_unused),
            None if !was_shown_unused => return Ok(false),
            _ => {}
        }
        let Some((_, Some(file))) = self.read(vec![id]).await.pop() else { return Ok(false) };
        let mut found = BTreeMap::from([(id, Item { file, ..Item::default() })]);
        owners::find(db, &mut found, Some(id)).await?;
        let Some((_, found)) = found.pop_first().filter(|(_, item)| item.kind != Kind::Unused) else { return Ok(false) };
        if let Some(item) = self.0.state.lock().await.last.as_mut().and_then(|last| last.items.get_mut(&id)) {
            *item = found;
        }
        Ok(true)
    }

    async fn read(&self, ids: Vec<Id>) -> Vec<(Id, Option<File>)> {
        let all = self.0.clone();
        let read = move || ids.into_iter().map(|id| (id, disk::read(&all.uploads, id))).collect();
        spawn_blocking(read).await.unwrap_or_default()
    }

    // ── Measuring ───────────────────────────────────────────────────────────

    fn begin_if_old(&self, state: &mut State) {
        let is_old = state.last.as_ref().is_none_or(|last| Millis::now().0 - last.at.0 > GOOD_FOR.as_millis() as i64);
        if is_old && state.failed.is_none_or(|at| at.elapsed() > AFTER_FAILURE) {
            self.begin(state);
        }
    }

    fn begin(&self, state: &mut State) {
        if state.is_measuring() {
            return;
        }
        let (ends, running) = watch::channel(());
        (state.running, state.touched) = (running, BTreeSet::new());
        let all = self.clone();
        tokio::spawn(async move {
            match all.find_out().await {
                Ok(found) => all.finish(found, ends).await,
                Err(why) => {
                    log!(Warn, "measuring the storage failed", err = why);
                    all.0.state.lock().await.failed = Some(Instant::now());
                    drop(ends);
                }
            }
        });
    }

    async fn find_out(&self) -> Result<Measurement, String> {
        let (at, all) = (Millis::now(), self.0.clone());
        // The disk first: a file is there before its row is.
        let files = spawn_blocking(move || disk::read_all(&all.uploads)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
        let mut items = files.into_iter().map(|(id, file)| (id, Item { file, ..Item::default() })).collect();
        let found = async {
            let db = self.0.db.connection().await?;
            owners::find(&db, &mut items, None).await?;
            activity::find(&db, at).await
        };
        let activity = found.await.map_err(|why: Failed| why.to_string())?;
        Ok(Measurement { at, items, activity })
    }

    async fn finish(&self, mut found: Measurement, ends: watch::Sender<()>) {
        loop {
            let mut state = self.0.state.lock().await;
            let touched = mem::take(&mut state.touched);
            if touched.is_empty() {
                let old = state.last.replace(found);
                state.failed = None;
                drop(ends);
                drop(state);
                // So many names take a moment.
                spawn_blocking(move || drop(old));
                return;
            }
            drop(state);
            let files = self.read(touched.into_iter().collect()).await;
            files.into_iter().for_each(|(id, file)| found.take(id, file));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use zk_core::random;

    struct Shelf {
        folder: PathBuf,
        storage: Storage,
    }

    impl Shelf {
        /// With two files that are 1 and 2 bytes long.
        fn new() -> Option<Shelf> {
            let folder = std::env::temp_dir().join(random::hex());
            let storage = Storage::new(folder.clone(), Db::start(&zk_core::db::for_tests()?, 1));
            let shelf = Shelf { folder, storage };
            shelf.put(1, 1);
            shelf.put(2, 2);
            Some(shelf)
        }

        fn put(&self, id: i64, bytes: usize) {
            let folder = self.folder.join(id.to_string());
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join("a.png"), vec![0; bytes]).unwrap();
        }

        fn take(&self, id: i64) {
            fs::remove_dir_all(self.folder.join(id.to_string())).unwrap();
        }

        async fn known(&self) -> Vec<(i64, u64)> {
            self.storage.look(|state| state.items().map(|(id, item)| (id.0, item.file.bytes)).collect()).await.unwrap()
        }

        /// The one that is going on, until it is over.
        async fn running(&self) -> watch::Receiver<()> {
            self.storage.0.state.lock().await.running.clone()
        }

        async fn is_measuring(&self) -> bool {
            self.storage.0.state.lock().await.is_measuring()
        }

        async fn lies_back(&self, time: Duration) {
            self.storage.0.state.lock().await.last.as_mut().unwrap().at.0 -= time.as_millis() as i64;
        }
    }

    impl Drop for Shelf {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.folder).or_else(|_| fs::remove_file(&self.folder)).ok();
        }
    }

    #[tokio::test]
    async fn one_at_a_time_and_only_when_the_last_is_old() {
        let Some(shelf) = Shelf::new() else { return };
        shelf.storage.must_be_measured().await.unwrap();
        assert_eq!(shelf.known().await, [(1, 1), (2, 2)]);

        shelf.put(3, 3);
        shelf.lies_back(GOOD_FOR - Duration::from_secs(5)).await;
        shelf.storage.measure_if_old().await;
        shelf.storage.must_be_measured().await.unwrap();
        assert!(!shelf.is_measuring().await);
        shelf.lies_back(Duration::from_secs(6)).await;
        // Nobody waits for the new one.
        shelf.storage.must_be_measured().await.unwrap();
        assert_eq!(shelf.known().await.len(), 2);
        let mut running = shelf.running().await;
        shelf.storage.measure().await;
        assert!(running.same_channel(&shelf.running().await));
        running.changed().await.unwrap_err();
        assert_eq!(shelf.known().await.len(), 3);
        shelf.storage.measure().await;
        assert!(shelf.is_measuring().await);
    }

    #[tokio::test]
    async fn after_a_failure_it_takes_its_time() {
        let Some(shelf) = Shelf::new() else { return };
        fs::remove_dir_all(&shelf.folder).unwrap();
        fs::write(&shelf.folder, "no folder").unwrap();
        assert!(shelf.storage.must_be_measured().await.is_err());
        shelf.storage.measure_if_old().await;
        assert!(!shelf.is_measuring().await);

        let long_ago = Instant::now().checked_sub(AFTER_FAILURE + Duration::from_secs(1)).unwrap();
        shelf.storage.0.state.lock().await.failed = Some(long_ago);
        shelf.storage.measure_if_old().await;
        shelf.running().await.changed().await.unwrap_err();
        // Whoever can't do without one doesn't wait for that.
        fs::remove_file(&shelf.folder).unwrap();
        shelf.put(1, 1);
        shelf.storage.must_be_measured().await.unwrap();
        assert_eq!(shelf.known().await, [(1, 1)]);
    }

    #[tokio::test]
    async fn knows_what_has_changed_meanwhile() {
        let Some(shelf) = Shelf::new() else { return };
        shelf.put(3, 3);
        let (ends, running) = watch::channel(());
        shelf.storage.0.state.lock().await.running = running;
        let found = shelf.storage.find_out().await.unwrap();
        shelf.take(1);
        shelf.put(2, 20);
        shelf.put(4, 4);
        shelf.storage.changed(&[1, 2, 4].map(Id)).await;
        shelf.storage.finish(found, ends).await;
        assert!(!shelf.is_measuring().await);
        assert_eq!(shelf.known().await, [(2, 20), (3, 3)]);

        shelf.take(2);
        shelf.put(3, 30);
        assert_eq!(shelf.known().await, [(2, 20), (3, 3)]);
        shelf.storage.changed(&[2, 3, 4].map(Id)).await;
        assert_eq!(shelf.known().await, [(3, 30)]);
        assert!(shelf.storage.0.state.lock().await.touched.is_empty());
    }
}
