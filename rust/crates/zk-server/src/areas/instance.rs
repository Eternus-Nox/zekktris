//! About this server (apps/api/src/routes/instance.ts).

use crate::request::{Answer, Cx, ok, ok_with};
use crate::routes::{Route, routes};
use crate::signin::{anyone, person};
use serde::Serialize;
use std::collections::HashMap;
use zk_core::db::{Query, Type};
use zk_core::id::Id;
use zk_core::{js, row};

pub const ROUTES: &[Route] = routes![
    GET "/api/v1/instance/info" => anyone(info),
    GET "/api/v1/instance/monetization" => person(perks),
];

/// The apps ask for this before anyone signs in: whether there is a Zekktris
/// server at an address, and what it offers.
async fn info(cx: &Cx, (): ()) -> Answer {
    ok(&cx.about)
}

row! {
    struct Setting { key: String, value: String }
}

/// What an admin took back is still there, without a value.
const SETTINGS: Query = Query { name: "settings", sql: "SELECT key, value FROM instance_settings WHERE key = ANY($1) AND value IS NOT NULL" };

/// Which tier someone needs for a quality; `none` is for all.
#[derive(Serialize)]
struct Qualities {
    p1080: String,
    k2: String,
    k4: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    fps60: Option<String>,
}

/// How many megabytes a file may have. `None`: as many as the server takes.
#[derive(Serialize)]
struct UploadCaps {
    free: Option<i64>,
    scout: Option<i64>,
    guardian: Option<i64>,
    legend: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Perks {
    stream: Qualities,
    camera: Qualities,
    /// Free since there are no payments any more. Older apps still ask.
    appearance: &'static str,
    upload_caps_mb: UploadCaps,
}

/// What the tiers are good for. An admin can change it
/// (apps/api/src/services/monetization.ts).
async fn perks(cx: &Cx, _: Id) -> Answer {
    let keys = ["stream", "camera"].iter().flat_map(|of| ["p1080", "k2", "k4", "fps60"].map(|what| format!("monetize.{of}.{what}")));
    let keys: Vec<String> = keys.chain(["free", "scout", "guardian", "legend"].map(|tier| format!("upload.cap_mb.{tier}"))).collect();
    let set: Vec<Setting> = cx.db.all(&SETTINGS, [(&keys, Type::TEXT_ARRAY)]).await?;
    let set: HashMap<String, String> = set.into_iter().map(|s| (s.key, s.value)).collect();

    let tier = |key: &str, default: &str| {
        let known = set.get(key).filter(|tier| ["none", "scout", "guardian", "legend"].contains(&tier.as_str()));
        known.map_or(default, |tier| tier).to_owned()
    };
    let cap = |tier: &str| {
        let megabytes = js::number(set.get(&format!("upload.cap_mb.{tier}"))?);
        (megabytes.fract() == 0.0 && megabytes > 0.0).then_some(megabytes as i64)
    };
    let perks = Perks {
        stream: Qualities {
            p1080: tier("monetize.stream.p1080", "scout"),
            k2: tier("monetize.stream.k2", "guardian"),
            k4: tier("monetize.stream.k4", "legend"),
            fps60: Some(tier("monetize.stream.fps60", "scout")),
        },
        camera: Qualities {
            p1080: tier("monetize.camera.p1080", "none"),
            k2: tier("monetize.camera.k2", "guardian"),
            k4: tier("monetize.camera.k4", "legend"),
            fps60: None,
        },
        appearance: "none",
        upload_caps_mb: UploadCaps { free: cap("free"), scout: cap("scout"), guardian: cap("guardian"), legend: cap("legend") },
    };
    ok_with("config", &perks)
}
