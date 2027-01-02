//! What lies on the disk, for those who run the server
//! (`/admin/storage` in apps/api/src/routes/admin.ts). What it weighs and whose it is
//! comes from a measurement that is made behind it, see zk-app/src/storage.rs.

mod items;
mod smaller;
mod weights;

use crate::refusal::internal;
use crate::request::{Answer, Cx, With, ok};
use crate::routes::{Route, routes};
use crate::staff::{Staff, staff};
use crate::storage::sweep::sweep;
use crate::storage::{Kind, State};
use serde::{Serialize, Serializer};
use serde_json::json;
use zk_core::db::{Millis, Query};
use zk_core::id::Id;
use zk_core::row;

pub static ROUTES: &[Route] = routes![
    GET "/api/v1/admin/storage" => staff(overview),
    GET "/api/v1/admin/storage/items" => staff(items::list),
    DELETE "/api/v1/admin/storage/items/:id" => staff(items::delete),
    POST "/api/v1/admin/storage/items/:id/compress" => staff(smaller::make),
    GET "/api/v1/admin/storage/weights" => staff(weights::list),
    POST "/api/v1/admin/storage/measure" => staff(measure),
    POST "/api/v1/admin/storage/gc" => staff(clean_up),
];

async fn measure(cx: &Cx, _: Staff) -> Answer {
    cx.storage.measure().await;
    ok(&json!({ "measuring": true }))
}

async fn clean_up(cx: &Cx, _: Staff) -> Answer {
    ok(&sweep(cx, Id(0)).await?)
}

// ── What the answers have in common ─────────────────────────────────────────

const ON_A_PAGE: usize = 50;

#[derive(Default, Clone, Copy, Serialize)]
struct Weight {
    bytes: u64,
    files: usize,
}

impl Weight {
    fn add(&mut self, bytes: u64) {
        self.bytes += bytes;
        self.files += 1;
    }
}

/// Numbers, how old they are, and whether there will be newer ones in a moment.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Measured<T> {
    #[serde(flatten)]
    numbers: T,
    measured_at: Option<Millis>,
    measuring: bool,
}

impl<T> Measured<T> {
    fn now(state: &State, numbers: T) -> Measured<T> {
        Measured { numbers, measured_at: state.last.as_ref().map(|last| last.at), measuring: state.is_measuring() }
    }
}

/// Something for each kind, in this order.
#[derive(Default)]
struct ByKind<T>([T; Kind::ALL.len()]);

impl<T> ByKind<T> {
    fn of(&mut self, kind: Kind) -> &mut T {
        &mut self.0[kind as usize]
    }
}

impl<T: Serialize> Serialize for ByKind<T> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_map(Kind::ALL.iter().zip(&self.0))
    }
}

/// All that lies on the disk.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Totals {
    total_bytes: u64,
    total_count: usize,
    unused_bytes: u64,
    unused_count: usize,
}

impl Totals {
    fn of(kinds: &ByKind<Weight>) -> Totals {
        let unused = kinds.0[Kind::Unused as usize];
        Totals {
            total_bytes: kinds.0.iter().map(|kind| kind.bytes).sum(),
            total_count: kinds.0.iter().map(|kind| kind.files).sum(),
            unused_bytes: unused.bytes,
            unused_count: unused.files,
        }
    }
}

fn kinds(state: &State) -> ByKind<Weight> {
    let mut kinds = ByKind::<Weight>::default();
    state.items().for_each(|(_, item)| kinds.of(item.kind).add(item.file.bytes));
    kinds
}

// ── All of it in numbers ────────────────────────────────────────────────────

row! {
    struct Counts { attachments: i64, bytes: i64, avatars: i64, banners: i64, emojis: i64, stickers: i64 }
}

const COUNTS: Query = Query {
    name: "how many files there should be",
    sql: "
SELECT attachments, bytes, avatars, banners, (SELECT count(*) FROM guild_emojis) AS emojis, (SELECT count(*) FROM stickers) AS stickers
FROM (SELECT count(*) AS attachments, coalesce(sum(size), 0)::int8 AS bytes FROM attachments) sent,
  (SELECT count(avatar_url) AS avatars, count(banner_url) AS banners FROM users WHERE deleted_at IS NULL) people",
};

#[derive(Serialize)]
struct OnDisk {
    #[serde(flatten)]
    all: Totals,
    kinds: ByKind<Weight>,
}

async fn overview(cx: &Cx, _: Staff) -> Answer {
    // The first time it takes as long as the disk does.
    cx.stays_ours();
    let counted: Counts = cx.searches.one(&COUNTS, []).await?.ok_or_else(|| internal("nothing was counted"))?;
    cx.storage.must_be_measured().await?;
    let overview = move |state: &State| {
        let kinds = kinds(state);
        let storage = json!({
            "attachments": { "count": counted.attachments, "totalBytes": counted.bytes },
            "avatars": { "count": counted.avatars },
            "banners": { "count": counted.banners },
            "emojis": { "count": counted.emojis },
            "stickers": { "count": counted.stickers },
            "onDisk": OnDisk { all: Totals::of(&kinds), kinds },
        });
        ok(&Measured::now(state, With("storage", &storage)))
    };
    cx.storage.look(overview).await?
}
