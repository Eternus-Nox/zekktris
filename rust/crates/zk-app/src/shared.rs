//! Whoever wants what somebody else is waiting for already waits for the same:
//! when a channel opens, many ask for the same picture at once.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::watch::{self, Receiver};

pub struct Shared<T>(Arc<Mutex<HashMap<String, Receiver<Option<T>>>>>);

impl<T> Default for Shared<T> {
    fn default() -> Shared<T> {
        Shared(Arc::default())
    }
}

impl<T: Clone + Send + Sync + 'static> Shared<T> {
    /// What comes of `work`, or of what is under way for `what`. It goes on to
    /// its end, whoever waits for that. `None`: it broke down.
    pub async fn get<W: Future<Output = T> + Send + 'static>(&self, what: &str, work: impl FnOnce() -> W) -> Option<T> {
        let mut coming = self.coming(what, work);
        coming.wait_for(Option::is_some).await.ok()?.clone()
    }

    fn coming<W: Future<Output = T> + Send + 'static>(&self, what: &str, work: impl FnOnce() -> W) -> Receiver<Option<T>> {
        let mut all = self.0.lock().expect("never poisoned");
        if let Some(coming) = all.get(what) {
            return coming.clone();
        }
        let (tell, coming) = watch::channel(None);
        all.insert(what.to_owned(), coming.clone());
        let (all, what, work) = (self.0.clone(), what.to_owned(), tokio::spawn(work()));
        tokio::spawn(async move {
            let done = work.await.ok();
            all.lock().expect("never poisoned").remove(&what);
            tell.send_replace(done);
        });
        coming
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::Duration;
    use tokio::time::{sleep, timeout};

    #[tokio::test]
    async fn does_it_once_for_all_who_want_it() {
        let (shared, times) = (Shared::default(), &AtomicU32::new(0));
        let get = |what: &'static str| {
            shared.get(what, move || {
                let time = times.fetch_add(1, Ordering::Relaxed);
                async move {
                    sleep(Duration::from_millis(30)).await;
                    assert_ne!(what, "breaks");
                    (what, time)
                }
            })
        };
        // The one who asked first doesn't wait to the end.
        assert!(timeout(Duration::from_millis(5), get("a")).await.is_err());
        let (a, b, again) = tokio::join!(get("a"), get("b"), get("a"));
        assert_eq!((a, b, again), (Some(("a", 0)), Some(("b", 1)), Some(("a", 0))));
        assert_eq!((get("a").await, get("breaks").await), (Some(("a", 2)), None));
        assert!(shared.0.lock().unwrap().is_empty());
    }
}
