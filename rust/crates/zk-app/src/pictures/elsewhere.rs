//! Pictures on other people's servers, fetched for whoever sees them here
//! (apps/api/src/services/mediaProxy.ts).

use super::check::{Wrong, check};
use crate::outside::{Outside, Wanted, Why};
use crate::shared::Shared;
use crate::turns::{Turns, in_place};
use bytes::Bytes;
use std::collections::HashMap;
use std::mem::take;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::time::Instant;
use url::Url;

const PICTURE: Wanted = Wanted {
    // Not every kind that there is: nobody has to choose one that we don't show.
    accept: "image/webp,image/png,image/jpeg,image/gif,image/x-icon;q=0.9,*/*;q=0.5",
    longest: 5 * 1024 * 1024,
    // Many are called something else than they are.
    fits: |kind| !["html", "xml", "svg"].iter().any(|other| kind.contains(other)),
    also_a_part: false,
};
/// A little less than a request has that only reads (here.rs).
const PATIENCE: Duration = Duration::from_millis(4500);
/// Each may take as much memory as the longest.
const AT_ONCE: usize = 16;
/// A picture stays in memory until it was read, and one address gets so many KB of
/// them. Many may look at the same one: it counts once, for whoever was first.
const MOST_UNREAD: usize = 128 * 1024;

/// What is kept in memory, for many who see it at the same moment. After that
/// each app has it for a week.
const MOST: usize = 2000;
const MOST_BYTES: usize = 16 * 1024 * 1024;
const A_DAY: Duration = Duration::from_secs(24 * 60 * 60);
/// A server that is away may be back soon.
const A_WHILE: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, PartialEq)]
pub struct Picture {
    pub kind: &'static str,
    pub file: Bytes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Missing {
    Unreachable,
    NoPicture,
    TooLarge,
    /// Too many are being fetched, or wait to be read. That is over in a moment.
    Busy,
}

type Got = Result<Picture, Missing>;

pub struct Elsewhere {
    outside: Arc<Outside>,
    kept: Arc<Mutex<Kept>>,
    places: Arc<Semaphore>,
    unread: Arc<Turns<String>>,
    under_way: Shared<Got>,
}

impl Elsewhere {
    pub fn new(outside: Arc<Outside>) -> Elsewhere {
        Elsewhere { outside, kept: Arc::default(), places: Arc::new(Semaphore::new(AT_ONCE)), unread: Arc::new(Turns::new(MOST_UNREAD)), under_way: Shared::default() }
    }

    /// If it was fetched not long ago.
    pub fn kept(&self, address: &str) -> Option<Got> {
        self.kept.lock().expect("never poisoned").get(address)
    }

    /// What comes counts for `whom`, until it was read.
    pub async fn fetch(&self, address: &str, whom: &str) -> Got {
        let (outside, places, unread, kept) = (self.outside.clone(), self.places.clone(), self.unread.clone(), self.kept.clone());
        let (wanted, whom) = (address.to_owned(), whom.to_owned());
        let work = || async move {
            let Ok(_place) = places.try_acquire() else { return Err(Missing::Busy) };
            let mut got = fetch(&outside, &wanted).await;
            if let Ok(picture) = &mut got {
                let Some(place) = unread.many_now(whom, picture.file.len() / 1024) else { return Err(Missing::Busy) };
                picture.file = in_place(take(&mut picture.file), place);
            }
            kept.lock().expect("never poisoned").put(wanted, got.clone());
            got
        };
        self.under_way.get(address, work).await.unwrap_or(Err(Missing::Unreachable))
    }
}

async fn fetch(outside: &Outside, address: &str) -> Got {
    let unreachable = |url: &Url, why: Why| {
        // Not the whole address: that may be a secret.
        log!(Info, "no picture from elsewhere", host = url.host_str(), err = why.as_str());
        Missing::Unreachable
    };
    let url = Url::parse(address).map_err(|_| Missing::Unreachable)?;
    let fetched = outside.get(&url, &PICTURE, Instant::now() + PATIENCE).await.map_err(|why| unreachable(&url, why))?;
    let kind = check(&fetched.body).map_err(|wrong| match wrong {
        Wrong::NoPicture => Missing::NoPicture,
        Wrong::TooLarge => Missing::TooLarge,
    })?;
    // Copied, or the room that was made while it came would be kept with it.
    Ok(Picture { kind, file: Bytes::copy_from_slice(&fetched.body) })
}

#[derive(Default)]
struct Kept {
    all: HashMap<String, One>,
    bytes: usize,
    /// One more with every use.
    uses: u64,
}

struct One {
    got: Got,
    until: Instant,
    last_use: u64,
}

impl Kept {
    fn get(&mut self, address: &str) -> Option<Got> {
        self.uses += 1;
        let one = self.all.get_mut(address)?;
        if one.until <= Instant::now() {
            self.take(address);
            return None;
        }
        one.last_use = self.uses;
        Some(one.got.clone())
    }

    fn put(&mut self, address: String, got: Got) {
        self.take(&address);
        self.uses += 1;
        self.bytes += size(&address, &got);
        let until = Instant::now() + if got.is_ok() { A_DAY } else { A_WHILE };
        self.all.insert(address, One { got, until, last_use: self.uses });
        while self.all.len() > MOST || self.bytes > MOST_BYTES {
            let longest_unused = self.all.iter().min_by_key(|(_, one)| one.last_use).map(|(address, _)| address.clone());
            self.take(&longest_unused.expect("there is one"));
        }
    }

    fn take(&mut self, address: &str) {
        self.bytes -= self.all.remove(address).map_or(0, |one| size(address, &one.got));
    }
}

fn size(address: &str, got: &Got) -> usize {
    address.len() + got.as_ref().map_or(0, |picture| picture.file.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;
    use tokio::time::timeout;

    fn picture(size: usize) -> Got {
        Ok(Picture { kind: "image/png", file: Bytes::from(vec![0; size]) })
    }

    #[tokio::test(start_paused = true)]
    async fn fetches_only_so_many_at_a_time() {
        let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let elsewhere = Elsewhere::new(Arc::new(Outside::leading_to(silent.local_addr().unwrap())));
        let address = |n: usize| format!("http://1-1-1-1.test/{n}");
        for n in 0..AT_ONCE {
            assert!(timeout(Duration::from_millis(1), elsewhere.fetch(&address(n), "ann")).await.is_err());
        }
        assert_eq!((elsewhere.fetch(&address(AT_ONCE), "ann").await, elsewhere.kept(&address(AT_ONCE))), (Err(Missing::Busy), None));
        assert_eq!((elsewhere.fetch(&address(0), "ann").await, elsewhere.kept(&address(0))), (Err(Missing::Unreachable), Some(Err(Missing::Unreachable))));
        assert_eq!(elsewhere.fetch(&address(AT_ONCE), "ann").await, Err(Missing::Unreachable));
    }

    /// Ann has as much on its way as she may, but for one KB. What she gets no
    /// place for isn't there for her, and is for Ben, and then for her, too.
    #[tokio::test]
    async fn so_much_waits_to_be_read_for_one_address() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let elsewhere = Elsewhere::new(Arc::new(Outside::leading_to(server.local_addr().unwrap())));
        tokio::spawn(async move {
            let file = [b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01".as_slice(), &[0; 1000]].concat();
            loop {
                let (mut stream, _) = server.accept().await.unwrap();
                stream.read(&mut [0; 4096]).await.unwrap();
                stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ncontent-length: 1024\r\n\r\n").await.unwrap();
                stream.write_all(&file).await.unwrap();
            }
        });
        let fetch = async |name: &str, whom: &str| elsewhere.fetch(&format!("http://1-1-1-1.test/{name}"), whom).await.map(|picture| picture.file);
        let _most = elsewhere.unread.many_now("ann".into(), MOST_UNREAD - 1).unwrap();
        let cat = fetch("cat", "ann").await.unwrap();
        assert_eq!((cat.len(), fetch("dog", "ann").await), (1024, Err(Missing::Busy)));
        let dog = fetch("dog", "ben").await.unwrap();
        assert_eq!(elsewhere.kept("http://1-1-1-1.test/dog"), Some(Ok(Picture { kind: "image/png", file: dog })));
        elsewhere.kept.lock().unwrap().take("http://1-1-1-1.test/cat");
        assert_eq!(fetch("bird", "ann").await, Err(Missing::Busy), "somebody still reads the cat");
        drop(cat);
        assert!(fetch("bird", "ann").await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_what_was_used_last_and_not_for_ever() {
        let mut kept = Kept::default();
        kept.put("a".into(), picture(3));
        kept.put("b".into(), Err(Missing::NoPicture));
        assert_eq!((kept.get("a"), kept.get("b"), kept.get("c"), kept.bytes), (Some(picture(3)), Some(Err(Missing::NoPicture)), None, 5));
        tokio::time::advance(A_WHILE).await;
        assert_eq!((kept.get("a"), kept.get("b"), kept.bytes), (Some(picture(3)), None, 4));
        kept.put("a".into(), picture(5));
        assert_eq!((kept.get("a"), kept.bytes, kept.all.len()), (Some(picture(5)), 6, 1));
        tokio::time::advance(A_DAY).await;
        assert_eq!((kept.get("a"), kept.bytes, kept.all.len()), (None, 0, 0));

        // The oldest goes, but not if somebody has just looked at it.
        for i in 0..MOST {
            kept.put(format!("{i:04}"), picture(0));
        }
        kept.get("0000");
        kept.put("one".into(), picture(0));
        assert_eq!((kept.get("0000").is_some(), kept.get("0001"), kept.all.len()), (true, None, MOST));
        kept.put("two".into(), picture(MOST_BYTES - 8));
        assert_eq!((kept.all.len(), kept.bytes), (2, MOST_BYTES - 1), "with the one that was used last");
        kept.put("three".into(), picture(MOST_BYTES));
        assert_eq!((kept.all.len(), kept.bytes), (0, 0));
    }
}
