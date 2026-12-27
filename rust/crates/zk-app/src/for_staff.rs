//! What the staff can read about what has happened (`logEvent` in
//! apps/api/src/services/security.ts).

use crate::app::App;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;

#[derive(Default)]
pub struct Event<'a> {
    /// The apps have words for every kind, so its name is Node's.
    pub kind: &'a str,
    /// Whom it is about.
    pub about: Option<Id>,
    /// Who did it, if somebody did.
    pub by: Option<Id>,
    pub guild: Option<Id>,
    pub channel: Option<Id>,
    pub detail: &'a str,
    /// What they had written.
    pub text: Option<&'a str>,
}

const NOTE: Query = Query {
    name: "note for the staff",
    sql: "INSERT INTO security_events (id, kind, user_id, actor_id, guild_id, channel_id, detail, content_snapshot) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
};

impl Event<'_> {
    pub async fn note(self, app: &App, db: &Connection) -> Result<(), Failed> {
        let line = [
            (&app.ids.next() as _, Type::INT8),
            (&self.kind as _, Type::TEXT),
            (&self.about as _, Type::INT8),
            (&self.by as _, Type::INT8),
            (&self.guild as _, Type::INT8),
            (&self.channel as _, Type::INT8),
            (&self.detail as _, Type::TEXT),
            (&self.text as _, Type::TEXT),
        ];
        db.run(&NOTE, line).await
    }
}
