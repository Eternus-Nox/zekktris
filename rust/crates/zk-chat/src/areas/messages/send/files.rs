//! The files that go with a message.

use super::{Size, Voice};
use crate::form::{Field, Form};
use crate::messages::notify::is_zke;
use crate::perks;
use crate::refusal::{Refusal, bad_request};
use crate::request::Cx;
use crate::rules::Fields;
use crate::store::{MB, Sent, Stored};
use serde::Serialize;
use std::collections::BTreeMap;
use zk_core::db::{Connection, Failed, Json, Query, Type};
use zk_core::id::Id;
use zk_core::js;
use zk_core::json::Value;
use zk_core::row;

/// One of them, as it came.
pub struct Came {
    pub file: Sent,
    /// A smaller picture of it. Of an encrypted one only the app can make that,
    /// and it is encrypted too.
    preview: Option<Sent>,
    /// For the same reason the app says how large it is.
    size: Option<Size>,
}

/// Who sends files sends a form. Its field `payload_json` is what all others
/// send.
pub async fn read(cx: &Cx) -> Result<(Fields, Form), Refusal> {
    if !cx.sends_a_form() {
        return Ok((cx.body_of_any_kind().await?, Form::default()));
    }
    let is_ours = |name: &str| name == "files" || at(name, "files").or(at(name, "thumbs")).is_some();
    let mut form = cx.form_with(cx.uploads.most * MB, is_ours).await?;
    let said = match form.text("payload_json").filter(|json| !json.is_empty()) {
        Some(json) => Value::parse(&json).ok_or_else(|| bad_request("payload_json is not valid JSON"))?,
        None => Value::Object(Vec::new()),
    };
    Ok((Fields::of(said)?, form))
}

/// Which of them a field is about: `files[0]` is the first, `thumbs[0]` a
/// smaller picture of it.
fn at(name: &str, field: &str) -> Option<usize> {
    let digits = name.strip_prefix(field)?.strip_prefix('[')?.strip_suffix(']')?;
    if digits.len() <= 3 && digits.bytes().all(|b| b.is_ascii_digit()) { digits.parse().ok() } else { None }
}

impl Came {
    pub fn all(form: Form, sizes: &[Option<Size>], most: u64) -> Result<Vec<Came>, Refusal> {
        let (mut files, mut previews) = (BTreeMap::new(), BTreeMap::new());
        for (name, field) in form.0 {
            let Field::File(file) = field else { continue };
            if let Some(at) = at(&name, "thumbs") {
                previews.insert(at, file);
            // Older apps don't number them.
            } else if let Some(at) = at(&name, "files").or((name == "files").then_some(files.len())) {
                files.insert(at, file);
            }
        }
        if files.len() as u64 > most {
            return Err(bad_request(&format!("At most {most} attachments per message")));
        }
        let came = |(at, file)| Came { file, preview: previews.remove(&at), size: sizes.get(at).copied().flatten() };
        let files = files.into_iter().map(came).collect();
        if previews.is_empty() { Ok(files) } else { Err(bad_request("thumbnail without a matching attachment")) }
    }

    /// By what the app says of it: nobody can look into it.
    pub fn is_encrypted(&self) -> bool {
        is_zke(&self.file.name)
    }

    pub fn has_preview(&self) -> bool {
        self.preview.is_some()
    }
}

// ── Where they stay ─────────────────────────────────────────────────────────

/// One of them, where it is to stay.
pub struct Kept {
    file: Stored,
    preview: Option<Stored>,
    size: Option<Size>,
    /// The preview was made by the app.
    is_sealed: bool,
}

row! {
    struct Cap { megabytes: Option<String> }
}

/// An admin can let some send larger files than others.
const CAP: Query = Query {
    name: "how large a file may be",
    sql: concat!(
        "SELECT s.value AS megabytes FROM users u ",
        perks!(),
        " LEFT JOIN instance_settings s ON s.key = 'upload.cap_mb.' || coalesce(perks.tier, 'free') WHERE u.id = $1"
    ),
};

async fn cap(cx: &Cx, db: &Connection, me: Id) -> Result<u64, Failed> {
    let cap: Option<Cap> = db.one(&CAP, [(&me, Type::INT8)]).await?;
    let megabytes = cap.and_then(|cap| cap.megabytes).map_or(0.0, |text| js::number(&text));
    let is_set = megabytes > 0.0 && megabytes.fract() == 0.0;
    Ok(if is_set { cx.uploads.most.min(megabytes as u64) } else { cx.uploads.most })
}

pub async fn keep(cx: &Cx, db: &Connection, files: Vec<Came>, me: Id) -> Result<Vec<Kept>, Refusal> {
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let cap = cap(cx, db, me).await?;
    // One after the other: the apps show them in the order of their ids.
    let mut kept = Vec::new();
    for Came { file, preview, size } in files {
        let file = cx.keep(file, cap, me).await?;
        let is_sealed = preview.is_some();
        let preview = match preview {
            Some(preview) => Some(cx.keep(preview, cx.uploads.most, me).await?),
            None if file.is_a_picture() => cx.keep_smaller(&file, me).await?,
            None => None,
        };
        kept.push(Kept { file, preview, size, is_sealed });
    }
    Ok(kept)
}

/// Of the table. What has none here is `null` there.
#[derive(Serialize)]
struct Attachment<'a> {
    id: Id,
    filename: &'a str,
    content_type: &'static str,
    size: u64,
    url: &'a str,
    width: Option<i64>,
    height: Option<i64>,
    is_voice_message: bool,
    duration_seconds: Option<i64>,
    waveform: Option<&'a str>,
    thumbnail_url: Option<&'a str>,
    is_thumbnail: bool,
}

impl<'a> Attachment<'a> {
    fn new(file: &'a Stored, size: Option<Size>, preview: Option<&'a Stored>) -> Attachment<'a> {
        Attachment {
            id: file.id,
            filename: &file.name,
            content_type: file.kind,
            size: file.size,
            url: &file.address,
            width: file.width.map(i64::from).or(size.and_then(|size| size.width)),
            height: file.height.map(i64::from).or(size.and_then(|size| size.height)),
            is_voice_message: false,
            duration_seconds: None,
            waveform: None,
            thumbnail_url: preview.map(|preview| &*preview.address),
            is_thumbnail: false,
        }
    }
}

const ATTACH: Query = Query {
    name: "attach files",
    sql: "
INSERT INTO attachments (id, message_id, filename, content_type, size, url, width, height, is_voice_message, duration_seconds, waveform, thumbnail_url, is_thumbnail)
SELECT id, $1, filename, content_type, size, url, width, height, is_voice_message, duration_seconds, waveform, thumbnail_url, is_thumbnail
FROM jsonb_populate_recordset(NULL::attachments, $2)",
};

/// To a message that was just created. A preview is a file like any other, so
/// that it is found and goes with the rest.
pub async fn attach(tx: &Connection, message: Id, files: &[Kept], voice: Option<&Voice>) -> Result<(), Failed> {
    if files.is_empty() {
        return Ok(());
    }
    let mut rows = Vec::new();
    for Kept { file, preview, size, .. } in files {
        rows.push(Attachment {
            is_voice_message: voice.is_some(),
            duration_seconds: voice.map(|voice| voice.seconds),
            waveform: voice.map(|voice| &*voice.waveform),
            ..Attachment::new(file, *size, preview.as_ref())
        });
        rows.extend(preview.as_ref().map(|preview| Attachment { is_thumbnail: true, ..Attachment::new(preview, None, None) }));
    }
    tx.run(&ATTACH, [(&message as _, Type::INT8), (&Json::of(&rows) as _, Type::JSONB)]).await
}

/// Those whose previews the app has made.
pub fn sealed(files: &[Kept]) -> Vec<Id> {
    files.iter().filter(|kept| kept.is_sealed).map(|kept| kept.file.id).collect()
}

/// Right before the commit.
pub fn stay(files: Vec<Kept>) {
    for Kept { file, preview, .. } in files {
        file.stays();
        preview.map(Stored::stays);
    }
}
