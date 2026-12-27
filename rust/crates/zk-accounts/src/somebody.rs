//! For tests: people whose password is "correct horse".

use zk_app::scene::Scene;
use zk_core::db::Query;

macro_rules! somebody {
    ($id:literal) => {
        concat!(
            "INSERT INTO users (id, email, username, display_name, password_hash) VALUES (",
            $id,
            ", '",
            $id,
            "@example.test', 'u",
            $id,
            "', 'u', 'scrypt-v1$000102030405060708090a0b0c0d0eff$0cd3940de4471eab8dd83a85790eab97fbbf8587e47076a15eacdbdf00d1ea2b03787a22bdc1706e7b681536771d290a61706eb1622bb7b0081686696a5cdd60')"
        )
    };
}
macro_rules! gone {
    ($id:literal) => {
        concat!("DELETE FROM users WHERE id = ", $id)
    };
}
/// They are signed in as well, by a session with the same id that can't be
/// ended before `LETS_GO`.
macro_rules! stuck {
    ($id:literal) => {
        [
            concat!("INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at) VALUES (", $id, ", ", $id, ", 'h", $id, "', now() + interval '1 day')"),
            crate::somebody::LETS_GO,
            "CREATE FUNCTION zk_stuck() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''not now''; END'",
            concat!("CREATE TRIGGER zk_stuck BEFORE UPDATE ON sessions FOR EACH ROW WHEN (OLD.user_id = ", $id, ") EXECUTE FUNCTION zk_stuck()"),
        ]
    };
}
pub(crate) use {gone, somebody, stuck};

pub const LETS_GO: &str = "DROP FUNCTION IF EXISTS zk_stuck CASCADE";

/// Whether there is such a row.
pub async fn there_is(scene: &Scene, sql: &'static str) -> bool {
    scene.other.any(&Query { name: "test", sql }, []).await.unwrap()
}
