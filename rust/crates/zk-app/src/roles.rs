//! The roles that members take by themselves, by choosing one or by reacting to
//! a message (apps/api/src/services/members.ts).

use crate::app::App;
use crate::audit::Deed;
use crate::servers::{member, rights_changed};
use serde_json::json;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Failed, Query, Type};
use zk_core::id::Id;

const HOLD: Query = Query { name: "hold a member", sql: "SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2 FOR NO KEY UPDATE" };

/// Nobody takes them out of the server until the transaction ends, or roles
/// would be left behind that they have again if they come back. `false`: they
/// aren't in it.
pub async fn hold_member(tx: &Connection, guild: Id, who: Id) -> Result<bool, Failed> {
    tx.any(&HOLD, [(&guild, Type::INT8), (&who, Type::INT8)]).await
}

pub struct OwnRole {
    pub guild: Id,
    pub who: Id,
    pub role: Id,
}

const TAKE: Query = Query {
    name: "give a role",
    sql: "INSERT INTO member_roles (guild_id, user_id, role_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1",
};
const GIVE_BACK: Query = Query {
    name: "take a role back",
    sql: "DELETE FROM member_roles WHERE guild_id = $1 AND user_id = $2 AND role_id = $3 RETURNING 1",
};

impl OwnRole {
    /// `called`: by this name the audit log knows it. `false`: they have it
    /// already.
    pub async fn take(&self, app: &App, tx: &Connection, called: &'static str) -> Result<bool, Failed> {
        self.change(app, tx, &TAKE, called).await
    }

    /// `false`: they didn't have it.
    pub async fn give_back(&self, app: &App, tx: &Connection, called: &'static str) -> Result<bool, Failed> {
        self.change(app, tx, &GIVE_BACK, called).await
    }

    async fn change(&self, app: &App, tx: &Connection, change: &Query, what: &'static str) -> Result<bool, Failed> {
        let OwnRole { guild, who, role } = self;
        let changed = tx.any(change, [(guild, Type::INT8), (who, Type::INT8), (role, Type::INT8)]).await?;
        if changed {
            Deed { guild: *guild, by: Some(*who), what, to: ("member", Some(*who)), changes: json!({ "roleId": role }) }.note(app, tx).await?;
        }
        Ok(changed)
    }

    /// The channels it opens to them, or closes, and what everyone sees of it:
    /// their colour, their place in the list.
    pub async fn tell(&self, app: &Arc<App>, db: &Connection) -> Result<(), Failed> {
        rights_changed(app, self.guild, Some(self.who)).await;
        if let Some(member) = member(db, self.guild, self.who).await? {
            app.publish("GUILD_MEMBER_UPDATE", &Audience::Guild { guild_id: self.guild }, &member);
        }
        Ok(())
    }
}
