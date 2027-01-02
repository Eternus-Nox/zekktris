//! Previews of links: what a page says about itself (apps/api/src/services/
//! embeds.ts and embedCache.ts). They are kept for a while in Redis, where Node
//! finds them, too.

mod page;

use crate::outside::{Outside, Wanted};
use crate::pictures::Pictures;
use crate::shared::Shared;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use memchr::memmem;
use page::{Page, shortened};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::task::spawn_blocking;
use tokio::time::Instant;
use url::Url;
use zk_core::js;
use zk_core::redis::{Redis, Reply};

/// A page may have as much, and most begin with what counts.
const PAGE: Wanted = Wanted {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    longest: 2 * 1024 * 1024,
    fits: |kind| kind.contains("html"),
    also_a_part: true,
};
/// Each may take twice as much memory as that.
const AT_ONCE: usize = 32;
/// A little less than a request has that only reads (here.rs).
const PATIENCE: Duration = Duration::from_millis(4500);
const PATIENCE_WITH_REDIS: Duration = Duration::from_millis(250);

/// Of one text.
const MOST_LINKS: usize = 5;
const LONGEST_ADDRESS: usize = 1024;
/// In seconds. A page that is away may be back soon.
const KEPT: &str = "21600";
const KEPT_WITHOUT: &str = "600";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    url: String,
    kind: String,
    title: Option<String>,
    description: Option<String>,
    image_url: Option<String>,
    site_name: Option<String>,
    favicon_url: Option<String>,
}

impl Preview {
    /// `None`: there is nothing to show.
    fn read(link: &str, at: &Url, page: &str) -> Option<Preview> {
        let page = Page::read(page);
        let address = |written: &str| at.join(written).ok().filter(|url| ["http", "https"].contains(&url.scheme())).map(String::from);
        let title = page.says("og:title").or_else(|| page.title());
        let description = page.says("og:description").or_else(|| page.says("description"));
        let picture = page.says("og:image").or_else(|| page.says("twitter:image")).and_then(|written| address(&written));
        if title.is_none() && description.is_none() && picture.is_none() {
            return None;
        }
        let icon = page.icon().unwrap_or_else(|| "/favicon.ico".into());
        let cut = |text: Option<String>, most| text.map(|text| shortened(&text, most));
        Some(Preview {
            url: shortened(link, LONGEST_ADDRESS),
            kind: "link".into(),
            title: cut(title, 200),
            description: cut(description, 400),
            image_url: cut(picture, LONGEST_ADDRESS),
            site_name: cut(page.says("og:site_name"), 80),
            favicon_url: cut(address(&icon), LONGEST_ADDRESS),
        })
    }

    /// For the apps: they load no picture from anybody else.
    pub fn shown(self, pictures: &Pictures) -> Preview {
        let ours = |address: Option<String>| address.and_then(|address| pictures.address(&address));
        Preview { image_url: ours(self.image_url), favicon_url: ours(self.favicon_url), ..self }
    }
}

/// Those in a text, each one once, without the marks at the end that belong to
/// the sentence.
pub fn links(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let (mut links, mut read) = (Vec::new(), 0);
    for colon in memmem::find_iter(bytes, b"://") {
        let start = ["https", "http"].into_iter().find_map(|scheme| {
            let start = colon.checked_sub(scheme.len()).filter(|start| *start >= read)?;
            bytes[start..colon].eq_ignore_ascii_case(scheme.as_bytes()).then_some(start)
        });
        let Some(start) = start else { continue };
        let rest = &text[colon + 3..];
        let length = rest.find(|c| js::is_space(c) || matches!(c, '<' | '>' | '"')).unwrap_or(rest.len());
        if length == 0 {
            continue;
        }
        read = colon + 3 + length;
        let link = text[start..read].trim_end_matches(['.', ',', ';', '!', '?', ')']);
        if !links.contains(&link) {
            links.push(link);
        }
        if links.len() == MOST_LINKS {
            break;
        }
    }
    links
}

pub struct Previews(Arc<Fetches>);

struct Fetches {
    outside: Arc<Outside>,
    redis: Redis,
    places: Semaphore,
    under_way: Shared<Option<Preview>>,
}

impl Previews {
    pub fn new(outside: Arc<Outside>, redis: Redis) -> Previews {
        Previews(Arc::new(Fetches { outside, redis, places: Semaphore::new(AT_ONCE), under_way: Shared::default() }))
    }

    /// Of one of the [`links`]. Nobody looks again when the answer is `for_good`:
    /// it isn't to be that the page was away a moment ago.
    pub async fn of(&self, link: &str, for_good: bool) -> Option<Preview> {
        let until = Instant::now() + PATIENCE;
        let key = format!("zekktris:embed:v1:{}", URL_SAFE_NO_PAD.encode(Sha256::digest(link)));
        let kept = self.0.redis.ask(&["GET", &key], PATIENCE_WITH_REDIS).await.ok().and_then(Reply::text);
        let kept: Option<Option<Preview>> = kept.and_then(|kept| serde_json::from_str(&kept).ok());
        if let Some(kept) = kept.filter(|kept| kept.is_some() || !for_good) {
            return kept;
        }
        let (fetches, wanted) = (self.0.clone(), link.to_owned());
        self.0.under_way.get(link, || async move { fetches.fetch(wanted, key, until).await }).await.flatten()
    }

    /// As the page is now, whatever was kept of it. For whoever runs this.
    pub async fn anew(&self, link: &str) -> Option<Preview> {
        self.0.look(link.to_owned(), Instant::now() + PATIENCE).await.flatten()
    }
}

impl Fetches {
    async fn fetch(&self, link: String, key: String, until: Instant) -> Option<Preview> {
        let preview = self.look(link, until).await?;
        if let Ok(kept) = serde_json::to_string(&preview) {
            let how_long = if preview.is_some() { KEPT } else { KEPT_WITHOUT };
            // It is on its way with that, and nobody has to wait for the answer.
            drop(self.redis.ask(&["SET", &key, &kept, "EX", how_long], PATIENCE_WITH_REDIS));
        }
        preview
    }

    /// `None`: too many are being fetched, so nobody can say. Why there is no
    /// preview is only in the log.
    async fn look(&self, link: String, until: Instant) -> Option<Option<Preview>> {
        let Ok(_place) = self.places.try_acquire() else {
            log!(Warn, "embed: no preview of a link, too many are being fetched");
            return None;
        };
        let host = Url::parse(&link).ok().and_then(|url| url.host_str().map(str::to_owned));
        let why = match self.read(link, until).await {
            Ok(Some(preview)) => return Some(Some(preview)),
            Ok(None) => "it says nothing about itself",
            Err(why) => why,
        };
        // Not the whole link: that may be a secret.
        log!(Info, "embed: no preview of a link", host = host, err = why);
        Some(None)
    }

    async fn read(&self, link: String, until: Instant) -> Result<Option<Preview>, &'static str> {
        let address = Url::parse(&link).map_err(|_| "not an address")?;
        let page = self.outside.get(&address, &PAGE, until).await.map_err(|why| why.as_str())?;
        // Others are not to wait while a long one is read.
        let read = spawn_blocking(move || Preview::read(&link, &page.at, &String::from_utf8_lossy(&page.body)));
        read.await.map_err(|_| "cannot be read")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use tokio::net::TcpListener;
    use tokio::time::timeout;
    use zk_core::redis::Address;

    fn vectors() -> Value {
        serde_json::from_str(include_str!("../tests/vectors/previews.json")).unwrap()
    }

    #[test]
    fn finds_the_links_that_node_finds() {
        let vectors = vectors();
        for case in vectors["texts"].as_array().unwrap() {
            let text = case[0].as_str().unwrap();
            assert_eq!(serde_json::to_value(links(text)).unwrap(), case[1], "{text:?}");
        }
    }

    #[test]
    fn reads_a_page_as_node_reads_it() {
        let vectors = vectors();
        let at = vectors["at"].as_str().unwrap();
        let mut some = 0;
        for case in vectors["pages"].as_array().unwrap() {
            let page = case[0].as_str().unwrap();
            let preview = Preview::read(at, &Url::parse(at).unwrap(), page);
            some += usize::from(preview.is_some());
            assert_eq!(serde_json::to_value(preview).unwrap(), case[1], "{page:?}");
        }
        assert!(some > 200, "{some}");
    }

    #[tokio::test(start_paused = true)]
    async fn fetches_each_once_and_only_so_many_at_a_time() {
        let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let outside = Arc::new(Outside::leading_to(silent.local_addr().unwrap()));
        let previews = Previews::new(outside, Redis::start(Address::parse("redis://127.0.0.1:1").unwrap()));
        let under_way = async |n: usize| timeout(Duration::from_millis(1), previews.of(&format!("http://1-1-1-1.test/{n}"), false)).await.is_err();
        for n in 0..AT_ONCE {
            assert!(under_way(n).await);
        }
        assert!(under_way(0).await, "it waits with the first one");
        assert!(!under_way(AT_ONCE).await);
        assert_eq!(timeout(Duration::from_millis(1), previews.anew("http://1-1-1-1.test/0")).await, Ok(None), "nor for whoever runs this");
        let began = Instant::now();
        assert_eq!(previews.of("http://1-1-1-1.test/0", false).await, None);
        assert!(began.elapsed() < PATIENCE, "{:?}", began.elapsed());
        assert!(under_way(AT_ONCE).await);
    }
}
