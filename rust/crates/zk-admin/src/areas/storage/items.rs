//! The files one by one (`listStorageItems` and `deleteStorageItem` in Node).

use super::{ByKind, Measured, ON_A_PAGE, Totals, kinds};
use crate::locks::lock;
use crate::refusal::{Refusal, bad_request, conflict, internal};
use crate::request::{Answer, Cx, ok};
use crate::staff::Staff;
use crate::storage::{Item, Kind, State};
use crate::{files, js};
use serde::Serialize;
use std::cmp::Reverse;
use tokio::task::spawn_blocking;
use zk_core::db::changing;
use zk_core::id::Id;

/// The first of each name. What is odd is left out, and nothing is refused for it.
fn given(cx: &Cx, name: &str) -> Option<String> {
    let all = cx.head.uri.query().map(js::query).unwrap_or_default();
    all.into_iter().find(|(n, _)| n == name).map(|(_, value)| value)
}

// ── A list of them ──────────────────────────────────────────────────────────

struct Wanted {
    page: usize,
    kinds: Vec<Kind>,
    first: First,
    /// In small letters.
    words: String,
    guild: Option<Id>,
    user: Option<Id>,
}

enum First {
    Largest,
    Smallest,
    Newest,
}

pub async fn list(cx: &Cx, _: Staff) -> Answer {
    // The first time it takes as long as the disk does.
    cx.stays_ours();
    let page = given(cx, "page").filter(|page| page.len() <= 6 && page.bytes().all(|b| b.is_ascii_digit()));
    let category = given(cx, "category").unwrap_or_else(|| "all".into());
    // With zeros in front it is the number of nobody.
    let id = |name| given(cx, name).and_then(|text| Id::parse(&text).map(|id| if id.to_string() == text { id } else { Id(-1) }));
    let wanted = Wanted {
        page: page.and_then(|page| page.parse().ok()).unwrap_or(1).max(1),
        kinds: Kind::ALL.into_iter().filter(|kind| category == "all" || category == kind.name()).collect(),
        first: match given(cx, "sort").as_deref() {
            Some("smallest") => First::Smallest,
            Some("recent") => First::Newest,
            _ => First::Largest,
        },
        words: js::trim(&given(cx, "q").unwrap_or_default()).to_lowercase(),
        guild: id("guildId"),
        user: id("userId"),
    };
    cx.storage.must_be_measured().await?;
    cx.storage.look(move |state| ok(&Measured::now(state, listing(state, &wanted)))).await?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Listing<'a> {
    items: Vec<Listed<'a>>,
    page: usize,
    page_size: usize,
    /// So many there are in this list, and so heavy they are together.
    total: usize,
    filtered_bytes: u64,
    #[serde(flatten)]
    all: Totals,
    category_counts: ByKind<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Listed<'a> {
    id: Id,
    filename: Option<&'a str>,
    format: Option<String>,
    compressed: Option<bool>,
    size_bytes: u64,
    mtime_ms: i64,
    category: Kind,
    referenced: bool,
    guild_id: Option<Id>,
}

fn listing<'a>(state: &'a State, wanted: &Wanted) -> Listing<'a> {
    // Of somebody's direct chats only how much they have sent there, and not what: a list
    // of somebody's private photos is nothing to look after a disk with.
    let name_of = |item: &'a Item| item.file.name.as_deref().filter(|_| wanted.user.is_none() || !item.is_direct);
    let is_called = |id: Id, item| name_of(item).map_or_else(|| id.to_string(), str::to_lowercase).contains(&wanted.words);

    let of_them = |(_, item): &(Id, &Item)| wanted.guild.is_none_or(|guild| item.guild == Some(guild)) && wanted.user.is_none_or(|user| item.user == Some(user));
    let (mut category_counts, mut found, mut filtered_bytes) = (ByKind::default(), Vec::new(), 0);
    for (id, item) in state.items().filter(of_them) {
        *category_counts.of(item.kind) += 1;
        if wanted.kinds.contains(&item.kind) && (wanted.words.is_empty() || is_called(id, item)) {
            found.push((id, item));
            filtered_bytes += item.file.bytes;
        }
    }
    // Those that are equal stay in the order of their ids.
    match wanted.first {
        First::Largest => found.sort_by_key(|(_, item)| Reverse(item.file.bytes)),
        First::Smallest => found.sort_by_key(|(_, item)| item.file.bytes),
        First::Newest => found.sort_by_key(|(_, item)| Reverse(item.file.changed)),
    }
    let listed = |(id, item): &(Id, &'a Item)| {
        let format = item.file.name.as_deref().and_then(|name| Some(name.rsplit_once('.')?.1.to_lowercase()));
        Listed {
            id: *id,
            filename: name_of(item),
            compressed: format.as_deref().and_then(is_compressed),
            format,
            size_bytes: item.file.bytes,
            mtime_ms: item.file.changed.0,
            category: item.kind,
            referenced: item.kind != Kind::Unused,
            guild_id: item.guild,
        }
    };
    Listing {
        items: found.iter().skip((wanted.page - 1) * ON_A_PAGE).take(ON_A_PAGE).map(listed).collect(),
        page: wanted.page,
        page_size: ON_A_PAGE,
        total: found.len(),
        filtered_bytes,
        all: Totals::of(&kinds(state)),
        category_counts,
    }
}

/// By its name alone. `None`: it isn't a picture of a kind that we know.
fn is_compressed(format: &str) -> Option<bool> {
    match format {
        "jpg" | "jpeg" | "webp" | "avif" => Some(true),
        "png" | "gif" | "bmp" | "tiff" | "tif" => Some(false),
        _ => None,
    }
}

// ── One that goes ───────────────────────────────────────────────────────────

pub fn named(cx: &Cx) -> Result<Id, Refusal> {
    cx.path_id("id").map_err(|_| bad_request("Invalid storage item id"))
}

/// Also if it is in use: whoever wants that has been asked whether they do. Only not if
/// the page called it unused, and that isn't true any more.
pub async fn delete(cx: &Cx, _: Staff) -> Answer {
    let id = named(cx)?;
    let was_shown_unused = given(cx, "unused").as_deref() == Some("1");
    let tx = cx.db.begin().await?;
    lock(&tx, "cdnfile", id).await?;
    if cx.storage.is_used_after_all(&tx, id, was_shown_unused).await? {
        return Err(conflict("This file is in use now, so it was not deleted. Load the list again to see it."));
    }
    let folder = cx.uploads.folder.join(id.to_string());
    let was_there = spawn_blocking(move || folder.exists()).await.map_err(internal)?;
    changing();
    let deleted = files::delete(cx, vec![id]).await;
    tx.commit().await?;
    if was_there && deleted == 0 {
        return Err(internal("a stored file could not be deleted"));
    }
    ok(&serde_json::json!({ "deleted": was_there }))
}
