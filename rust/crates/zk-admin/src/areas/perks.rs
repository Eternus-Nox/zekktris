//! What each tier of perks is good for, as admins set it
//! (apps/api/src/routes/admin.ts, apps/api/src/services/monetization.ts).
//!
//! It counts at once here, and in Node after half a minute at the latest.

use crate::request::{Answer, Cx, ok_with};
use crate::routes::{Route, routes};
use crate::rules::{Fields, object, one_of, or_null, whole};
use crate::staff::{Staff, said, staff};
use zk_app::tiers::{TIERS, Tiers};
use zk_core::db::{Millis, Query, Type};

pub static ROUTES: &[Route] = routes![PUT "/api/v1/admin/monetization" => staff(set)];

const SET: Query = Query {
    name: "set the perks",
    sql: "
INSERT INTO instance_settings (key, value, updated_at) SELECT key, value, $3 FROM unnest($1::text[], $2::text[]) AS given (key, value)
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
};

/// What isn't given stays as it is.
async fn set(cx: &Cx, me: Staff) -> Answer {
    let mut body = cx.body().await?;
    let set = body.must("config", object(given));
    body.done()?;
    me.must_still_be_admin(cx).await?;
    let (keys, values): (Vec<String>, Vec<Option<String>>) = set.into_iter().unzip();
    let db = cx.db.connection().await?;
    db.run(&SET, [(&keys as _, Type::TEXT_ARRAY), (&values as _, Type::TEXT_ARRAY), (&Millis::now() as _, Type::TIMESTAMPTZ)]).await?;
    let what = if keys.is_empty() { "no changes".to_owned() } else { keys.join(", ") };
    said(me.did("staff_monetization", &format!("Updated perk settings ({what})")).note(cx, &db).await);
    ok_with("config", &Tiers::read(&db).await?)
}

/// By the names that they have in the database, in the order of Node's log.
fn given(config: &mut Fields) -> Vec<(String, Option<String>)> {
    let qualities = |of: &'static str, names: &'static [&'static str]| {
        object(move |given| {
            let tier = |name: &&'static str| Some((format!("monetize.{of}.{name}"), Some(given.maybe(name, one_of(&TIERS))?.to_owned())));
            let set: Vec<_> = names.iter().filter_map(tier).collect();
            given.nothing_else();
            set
        })
    };
    let caps = object(|given| {
        let cap = |tier: &&'static str| Some((format!("upload.cap_mb.{tier}"), given.maybe(tier, or_null(whole(1..=10_000)))?.map(|megabytes| megabytes.to_string())));
        let set: Vec<_> = ["free", "scout", "guardian", "legend"].iter().filter_map(cap).collect();
        given.nothing_else();
        set
    });
    let mut all = config.maybe("stream", qualities("stream", &["p1080", "k2", "k4", "fps60"])).unwrap_or_default();
    all.extend(config.maybe("camera", qualities("camera", &["p1080", "k2", "k4"])).unwrap_or_default());
    all.sort_by_key(|(name, _)| name.ends_with("fps60"));
    // That is free for everybody by now, but older apps send all of it.
    config.maybe("appearance", one_of(&TIERS));
    all.extend(config.maybe("uploadCapsMb", caps).unwrap_or_default());
    config.nothing_else();
    all
}
