//! Of what takes long each person gets so many at a time. Nobody waits for what
//! somebody else has too many of.

use bytes::Bytes;
use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Arc, Mutex};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use zk_core::id::Id;

pub struct Turns<Whose = Id> {
    most: usize,
    each: Mutex<HashMap<Whose, Arc<Semaphore>>>,
}

impl<Whose: Eq + Hash> Turns<Whose> {
    pub fn new(most: usize) -> Turns<Whose> {
        Turns { most, each: Mutex::default() }
    }

    fn of(&self, who: Whose) -> Arc<Semaphore> {
        let mut each = self.each.lock().expect("never poisoned");
        // But for those that somebody has or waits for.
        each.retain(|_, theirs| Arc::strong_count(theirs) > 1);
        each.entry(who).or_insert_with(|| Arc::new(Semaphore::new(self.most))).clone()
    }

    /// Waits for those that they have already.
    pub async fn next(&self, who: Whose) -> OwnedSemaphorePermit {
        self.of(who).acquire_owned().await.expect("never closed")
    }

    /// `None` if they have as many as they may.
    pub fn now(&self, who: Whose) -> Option<OwnedSemaphorePermit> {
        self.many_now(who, 1)
    }

    /// The same for more than one. All they may have is enough for any number.
    pub fn many_now(&self, who: Whose, many: usize) -> Option<OwnedSemaphorePermit> {
        self.of(who).try_acquire_many_owned(many.min(self.most) as u32).ok()
    }
}

/// What waits in memory to be read, and has its place until the last of it is gone.
pub fn in_place(bytes: Bytes, place: OwnedSemaphorePermit) -> Bytes {
    struct InPlace(Bytes, #[expect(dead_code)] OwnedSemaphorePermit);
    impl AsRef<[u8]> for InPlace {
        fn as_ref(&self) -> &[u8] {
            &self.0
        }
    }
    Bytes::from_owner(InPlace(bytes, place))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::time::sleep;

    /// Ann wants three at once, and Ben one a moment later: he is second.
    #[tokio::test]
    async fn one_of_each_person_at_a_time() {
        let (turns, few) = (Arc::new(Turns::new(1)), Arc::new(Semaphore::new(1)));
        let done = Arc::new(Mutex::new(Vec::new()));
        let work = |who: i64| {
            let (turns, few, done) = (turns.clone(), few.clone(), done.clone());
            tokio::spawn(async move {
                let _theirs = turns.next(Id(who)).await;
                let _one = few.acquire().await.unwrap();
                done.lock().unwrap().push(who);
                sleep(Duration::from_millis(5)).await;
            })
        };
        for one in [1, 1, 1, 2].map(work) {
            one.await.unwrap();
        }
        assert_eq!(*done.lock().unwrap(), [1, 2, 1, 1]);
        drop(turns.next(Id(3)).await);
        assert_eq!(turns.each.lock().unwrap().len(), 1, "nobody else waits any more");
    }

    #[test]
    fn no_more_than_so_many() {
        let turns = Turns::new(2);
        let (first, _second) = (turns.now(Id(1)).unwrap(), turns.now(Id(1)).unwrap());
        assert!(turns.now(Id(1)).is_none());
        assert!(turns.now(Id(2)).is_some());
        drop(first);
        assert!(turns.now(Id(1)).is_some());
        // More than there are is all of them.
        let all = turns.many_now(Id(3), 7);
        assert!(all.is_some() && turns.now(Id(3)).is_none());
    }
}
