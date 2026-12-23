//! The audit log: what those did who run a server. The apps have words for
//! every kind of deed, so its name is Node's.

use crate::request::Cx;
use serde_json::Value;
use zk_core::db::{Connection, Failed, Json, Query, Type};
use zk_core::id::Id;

pub struct Deed {
    pub guild: Id,
    pub by: Id,
    /// `emoji.rename`.
    pub what: &'static str,
    /// The kind of thing it was done to, and which one.
    pub to: (&'static str, Option<Id>),
    /// Null if there is nothing more to say.
    pub changes: Value,
}

const NOTE: Query = Query {
    name: "note in the audit log",
    sql: "
INSERT INTO audit_log_entries (id, guild_id, actor_id, action, target_type, target_id, changes)
VALUES ($1, $2, $3, $4, $5::audit_target, $6, $7)",
};

impl Deed {
    /// Together with the deed, in one transaction: neither is there without the
    /// other.
    pub async fn note(self, cx: &Cx, tx: &Connection) -> Result<(), Failed> {
        let changes = (!self.changes.is_null()).then(|| Json::of(&self.changes));
        let line = [
            (&cx.ids.next() as _, Type::INT8),
            (&self.guild as _, Type::INT8),
            (&self.by as _, Type::INT8),
            (&self.what as _, Type::TEXT),
            (&self.to.0 as _, Type::TEXT),
            (&self.to.1 as _, Type::INT8),
            (&changes as _, Type::JSONB),
        ];
        tx.run(&NOTE, line).await
    }
}
