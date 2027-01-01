//! What each tier of perks is good for (apps/api/src/services/monetization.ts).
//! An admin can change it.

use serde::Serialize;
use std::collections::HashMap;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::{js, row};

/// The first one is no tier: that everybody has.
pub const TIERS: [&str; 4] = ["none", "scout", "guardian", "legend"];

row! {
    struct Setting { key: String, value: String }
}

/// What an admin took back is still there, without a value.
const SETTINGS: Query = Query { name: "settings", sql: "SELECT key, value FROM instance_settings WHERE key = ANY($1) AND value IS NOT NULL" };

/// Which tier someone needs for a quality.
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

/// As the apps get it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tiers {
    stream: Qualities,
    camera: Qualities,
    /// Free since there are no payments any more. Older apps still ask.
    appearance: &'static str,
    upload_caps_mb: UploadCaps,
}

impl Tiers {
    pub async fn read(db: &Connection) -> Result<Tiers, Failed> {
        let keys = ["stream", "camera"].iter().flat_map(|of| ["p1080", "k2", "k4", "fps60"].map(|what| format!("monetize.{of}.{what}")));
        let keys: Vec<String> = keys.chain(["free", "scout", "guardian", "legend"].map(|tier| format!("upload.cap_mb.{tier}"))).collect();
        let set: Vec<Setting> = db.all(&SETTINGS, [(&keys, Type::TEXT_ARRAY)]).await?;
        let set: HashMap<String, String> = set.into_iter().map(|s| (s.key, s.value)).collect();

        let tier = |key: &str, default: &str| {
            let known = set.get(key).filter(|tier| TIERS.contains(&tier.as_str()));
            known.map_or(default, |tier| tier).to_owned()
        };
        let cap = |tier: &str| {
            let megabytes = js::number(set.get(&format!("upload.cap_mb.{tier}"))?);
            (megabytes.fract() == 0.0 && megabytes > 0.0).then_some(megabytes as i64)
        };
        Ok(Tiers {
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
        })
    }
}
