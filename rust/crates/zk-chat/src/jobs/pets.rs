//! What the clock does to the pets.

use crate::app::App;
use crate::pets;
use crate::refusal::Refusal;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use zk_core::db::Millis;

/// When it was done last. Whatever a start leaves out the apps see when they
/// open the DM.
static BEFORE: AtomicI64 = AtomicI64::new(0);

pub async fn look_after(app: &Arc<App>) -> Result<(), Refusal> {
    let now = Millis::now();
    let before = Some(BEFORE.swap(now.0, Ordering::Relaxed)).filter(|before| *before > 0).map(Millis);
    Ok(pets::look_after_all(app, before, now).await?)
}
