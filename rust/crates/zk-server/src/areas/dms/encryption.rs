//! Whether a DM is encrypted from end to end. The key comes from a password
//! that its people tell each other elsewhere; it never gets here.
//!
//! What we have: the salt it is made with, the `verifier`, by which the apps
//! see whether somebody has typed the right password, and a hash of the
//! `purge proof`, which only someone with the key can make.

use crate::dms::{for_each, mine};
use crate::family::guardians;
use crate::refusal::{Refusal, conflict, forbidden};
use crate::request::{Answer, Cx, just_ok, ok};
use crate::rules::{Given, Notes, pattern};
use serde::Serialize;
use sha2::{Digest as _, Sha256};
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;
use zk_core::row;

row! {
    #[derive(Default)]
    struct Encryption { on: bool, salt: Option<String>, verifier: Option<String>, proof: Option<String>, last_message: Option<Id> }
}

/// It waits until everything that is being sent is there.
const HOLD: Query = Query {
    name: "encryption of a dm",
    sql: "
SELECT e2ee_enabled AS on, e2ee_salt AS salt, e2ee_verifier AS verifier, e2ee_purge_proof_hash AS proof, last_message_id AS last_message
FROM channels WHERE id = $1 FOR UPDATE",
};

const SET: Query = Query {
    name: "set the encryption of a dm",
    sql: "UPDATE channels SET e2ee_enabled = $2, e2ee_salt = $3, e2ee_verifier = $4, e2ee_purge_proof_hash = $5 WHERE id = $1",
};

impl Encryption {
    async fn of(tx: &Connection, dm: Id) -> Result<Encryption, Failed> {
        Ok(tx.one(&HOLD, [(&dm, Type::INT8)]).await?.unwrap_or_default())
    }

    async fn save(&self, tx: &Connection, dm: Id) -> Result<(), Failed> {
        let Encryption { on, salt, verifier, proof, .. } = self;
        tx.run(&SET, [(&dm as _, Type::INT8), (on as _, Type::BOOL), (salt as _, Type::TEXT), (verifier as _, Type::TEXT), (proof as _, Type::TEXT)]).await
    }

    /// The one they made it with. `false` also if it is off.
    fn is_verified_by(&self, verifier: &str) -> bool {
        self.verifier.as_deref().is_some_and(|ours| same(ours, verifier))
    }
}

/// Takes as long for two that differ in the first character as for two that
/// differ in the last one.
fn same(a: &str, b: &str) -> bool {
    aws_lc_rs::constant_time::verify_slices_are_equal(a.as_bytes(), b.as_bytes()).is_ok()
}

fn hash_of(proof: &str) -> String {
    Sha256::digest(proof).iter().map(|b| format!("{b:02x}")).collect()
}

fn base64(length: std::ops::RangeInclusive<usize>) -> impl Fn(Given, &mut Notes) -> String {
    let fits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b));
    pattern(length, fits, "Invalid string: must match pattern /^[A-Za-z0-9+/=]+$/")
}

/// A salt, and 32 bytes.
const SALT: std::ops::RangeInclusive<usize> = 20..=28;
const HASH: std::ops::RangeInclusive<usize> = 40..=48;

/// Each of its people sees it in their own way.
async fn tell(cx: &Cx, db: &Connection, dm: Id) -> Result<(), Failed> {
    for (who, theirs) in for_each(db, dm).await? {
        cx.publish("CHANNEL_UPDATE", &Audience::DmRecipient { user_id: who, channel_id: dm }, &theirs);
    }
    Ok(())
}

/// Of two who turn it on at once, the first one's password counts.
pub async fn turn_on(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let salt = sent.must("salt", base64(SALT));
    let verifier = sent.must("verifier", base64(HASH));
    let proof = sent.maybe("purgeProof", base64(HASH));
    sent.done()?;
    let db = cx.db.connection().await?;
    if let Some(other) = mine(&db, dm, me).await?.other
        && guardians(&db, &[me, other]).await?.read_along(me, other)
    {
        return Err(forbidden("End-to-end encryption is unavailable for this conversation while it is supervised."));
    }
    let tx = cx.db.begin().await?;
    let now = Encryption::of(&tx, dm).await?;
    if now.on {
        if now.salt.as_ref() == Some(&salt) && now.verifier.as_ref() == Some(&verifier) {
            return just_ok();
        }
        return Err(conflict(
            "This conversation is already encrypted (the other participant just turned it on). Enter their password to unlock it instead.",
        ));
    }
    let new = Encryption { on: true, salt: Some(salt), verifier: Some(verifier), proof: proof.as_deref().map(hash_of), ..now };
    new.save(&tx, dm).await?;
    tx.commit().await?;
    tell(cx, &db, dm).await?;
    just_ok()
}

/// For a DM that was encrypted before there were proofs. We can't check it, so
/// the first one counts.
pub async fn add_proof(cx: &Cx, me: Id) -> Answer {
    let dm = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let verifier = sent.must("verifier", base64(HASH));
    let proof = sent.must("purgeProof", base64(HASH));
    sent.done()?;
    let db = cx.db.connection().await?;
    mine(&db, dm, me).await?;
    let tx = cx.db.begin().await?;
    let mut now = Encryption::of(&tx, dm).await?;
    if !now.on || now.verifier.is_none() {
        return Err(conflict("This conversation is not encrypted."));
    }
    if !now.is_verified_by(&verifier) {
        return Err(forbidden("Unlock this conversation (enter the password) before registering its key."));
    }
    match &now.proof {
        Some(ours) if same(ours, &hash_of(&proof)) => return just_ok(),
        Some(_) => return Err(conflict("A different key is already registered for this conversation.")),
        None => now.proof = Some(hash_of(&proof)),
    }
    now.save(&tx, dm).await?;
    tx.commit().await?;
    tell(cx, &db, dm).await?;
    just_ok()
}

/// As many at a time as go in a second or so.
const AT_ONCE: usize = 5000;

/// What nobody can read once the key is gone: also what has no text, but an
/// encrypted file.
const PURGE: Query = Query {
    name: "purge what is encrypted",
    sql: "
DELETE FROM messages WHERE id IN (
  SELECT id FROM messages m WHERE channel_id = $1 AND id > $2 AND type <> 'system_pet' AND (
    content LIKE 'zkE2EE/%' OR EXISTS (SELECT 1 FROM attachments WHERE message_id = m.id AND filename ILIKE '%.zke')
  ) ORDER BY id LIMIT $3
) RETURNING id",
};

const STEP_BACK: Query = Query {
    name: "last message that is left",
    sql: "
UPDATE channels SET last_message_id = (
  SELECT max(id) FROM messages WHERE channel_id = $1 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AND type <> 'system_pet'
) WHERE id = $1",
};

async fn purge(tx: &Connection, dm: Id, last_message: Option<Id>) -> Result<Vec<Id>, Failed> {
    let mut gone: Vec<Id> = Vec::new();
    loop {
        let after = gone.last().copied().unwrap_or(Id(0));
        let mut more: Vec<Id> = tx.all(&PURGE, [(&dm as _, Type::INT8), (&after as _, Type::INT8), (&(AT_ONCE as i64) as _, Type::INT8)]).await?;
        more.sort();
        let that_was_all = more.len() < AT_ONCE;
        gone.append(&mut more);
        if that_was_all {
            break;
        }
    }
    if last_message.is_some_and(|last| gone.binary_search(&last).is_ok()) {
        tx.run(&STEP_BACK, [(&dm, Type::INT8)]).await?;
    }
    Ok(gone)
}

/// And delete all that is encrypted. The apps ask before.
pub async fn turn_off(cx: &Cx, me: Id) -> Answer {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Done {
        ok: bool,
        purged_count: usize,
    }
    #[derive(Serialize)]
    struct MessageDelete {
        id: Id,
        channel_id: Id,
        guild_id: Option<Id>,
    }
    let dm = cx.path_id("channelId")?;
    let mut sent = cx.body().await?;
    let verifier = sent.must("verifier", base64(HASH));
    let proof = sent.maybe("purgeProof", base64(HASH));
    sent.done()?;
    let db = cx.db.connection().await?;
    mine(&db, dm, me).await?;
    let tx = cx.db.begin().await?;
    let now = Encryption::of(&tx, dm).await?;
    if !now.on || now.verifier.is_none() {
        return ok(&Done { ok: true, purged_count: 0 });
    }
    may_turn_off(&now, &verifier, proof.as_deref())?;
    let gone = purge(&tx, dm, now.last_message).await?;
    Encryption::default().save(&tx, dm).await?;
    tx.commit().await?;
    tell(cx, &db, dm).await?;
    let everyone = crate::dms::audience(dm);
    for id in &gone {
        cx.publish("MESSAGE_DELETE", &everyone, &MessageDelete { id: *id, channel_id: dm, guild_id: None });
    }
    ok(&Done { ok: true, purged_count: gone.len() })
}

/// Everyone in the DM knows the verifier. Only the proof shows that somebody
/// has the key; without one of ours to compare it with, the verifier has to do.
fn may_turn_off(now: &Encryption, verifier: &str, proof: Option<&str>) -> Result<(), Refusal> {
    if !now.is_verified_by(verifier) {
        return Err(forbidden("Unlock this conversation (enter the password) before turning off encryption."));
    }
    match (&now.proof, proof) {
        (None, _) => Ok(()),
        (Some(ours), Some(proof)) if same(ours, &hash_of(proof)) => Ok(()),
        (Some(_), Some(_)) => Err(forbidden("This device's key couldn't be confirmed for this conversation, so nothing was deleted.")),
        (Some(_), None) => Err(forbidden("Update Zekktris to turn off encryption in this conversation.")),
    }
}
