//! Of what takes long each person gets so many at a time. Nobody waits for what
//! somebody else has too many of.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use zk_core::id::Id;

pub struct Turns {
    most: usize,
    each: Mutex<HashMap<Id, Arc<Semaphore>>>,
}

impl Turns {
    pub fn new(most: usize) -> Turns {
        Turns { most, each: Mutex::default() }
    }

    fn of(&self, who: Id) -> Arc<Semaphore> {
        let mut each = self.each.lock().expect("never poisoned");
        // But for those that somebody has or waits for.
        each.retain(|_, theirs| Arc::strong_count(theirs) > 1);
        each.entry(who).or_insert_with(|| Arc::new(Semaphore::new(self.most))).clone()
    }

    /// Waits for those that they have already.
    pub async fn next(&self, who: Id) -> OwnedSemaphorePermit {
        self.of(who).acquire_owned().await.expect("never closed")
    }

    /// `None` if they have as many as they may.
    pub fn now(&self, who: Id) -> Option<OwnedSemaphorePermit> {
        self.of(who).try_acquire_owned().ok()
    }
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
    }
}
