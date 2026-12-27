//! For the tests of what two do at the same moment.

use crate::refusal::Refusal;
use crate::request::{Answer, Reply};
use std::time::Duration;
use tokio::time::sleep;
use zk_core::db::{Db, Query, for_tests};

/// Somebody else is in the middle of something with the same people, and has
/// done `there` by the time that `ours` gets its turn.
pub async fn after<const N: usize>(there: [&'static str; N], ours: impl Future<Output = Answer> + Send + 'static) -> Result<Reply, Refusal> {
    between(there, ours, "SELECT 1").await
}

/// And has `then` still to do. Neither may keep the other from its end.
pub async fn between<const N: usize>(there: [&'static str; N], ours: impl Future<Output = Answer> + Send + 'static, then: &'static str) -> Result<Reply, Refusal> {
    let config = for_tests().expect("whoever calls this has a database");
    let other = Db::start(&config, 0).with_changes(&config, 1, 0).begin().await.unwrap();
    let run = async |sql| other.rows(&Query { name: "test", sql }, &[]).await.unwrap();
    for sql in there {
        run(sql).await;
    }
    let ours = tokio::spawn(ours);
    sleep(Duration::from_millis(200)).await;
    run(then).await;
    other.commit().await.unwrap();
    ours.await.unwrap()
}
