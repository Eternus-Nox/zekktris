//! For tests: people nobody knows anything about.

use zk_app::scene::Scene;
use zk_core::db::Query;

macro_rules! somebody {
    ($id:literal $(, $column:literal $value:literal)*) => {
        concat!(
            "INSERT INTO users (id, email, username, display_name, password_hash" $(, ", ", $column)*,
            ") VALUES (", $id, ", '", $id, "@example.test', 'u", $id, "', 'u', 'x'" $(, ", ", $value)*, ")"
        )
    };
}
/// With what goes with them, and what the log says about them.
macro_rules! gone {
    ($from:literal, $to:literal) => {
        concat!(
            "WITH lines AS (DELETE FROM security_events WHERE user_id BETWEEN ", $from, " AND ", $to, " OR actor_id BETWEEN ", $from, " AND ", $to,
            ") DELETE FROM users WHERE id BETWEEN ", $from, " AND ", $to
        )
    };
}
pub(crate) use {gone, somebody};

/// Whether there is such a row.
pub async fn there_is(scene: &Scene, sql: &'static str) -> bool {
    scene.other.any(&Query { name: "test", sql }, []).await.unwrap()
}
