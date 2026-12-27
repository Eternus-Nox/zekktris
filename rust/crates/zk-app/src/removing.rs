//! A server is deleted, or an account: what goes, in which order, and what
//! stays (apps/api/src/services/purge.ts).

pub mod account;
pub mod server;

use crate::app::App;
use zk_core::db::{Failed, Param, Query, Type};
use zk_core::id::Id;

/// So many messages go in one step.
const AT_ONCE: i64 = 500;

const THEIR_FILES: Query = Query { name: "files of messages", sql: "SELECT id FROM attachments WHERE message_id = ANY($1)" };
const REMOVE_THEM: Query = Query { name: "remove messages", sql: "DELETE FROM messages WHERE id = ANY($1)" };

/// Removes the messages that `which` finds, and says which they were and what
/// files they had.
async fn take_some<const N: usize>(app: &App, which: &Query, of: [Param<'_>; N]) -> Result<(Vec<Id>, Vec<Id>), Failed> {
    let tx = app.db.begin().await?;
    let messages: Vec<Id> = tx.all(which, of).await?;
    if messages.is_empty() {
        return Ok((messages, Vec::new()));
    }
    let files = tx.all(&THEIR_FILES, [(&messages, Type::INT8_ARRAY)]).await?;
    tx.run_long(&REMOVE_THEM, [(&messages, Type::INT8_ARRAY)]).await?;
    tx.commit().await?;
    Ok((messages, files))
}
