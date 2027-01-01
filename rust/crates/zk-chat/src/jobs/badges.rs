//! Whoever has just connected may have earned a badge while they were away, like
//! the one for a year. The gateway leaves their ids in Redis.

use crate::app::App;
use crate::badges::look_over_each;
use crate::refusal::Refusal;
use std::sync::Arc;
use std::time::Duration;
use zk_core::id::Id;
use zk_core::redis::Reply;

const THEM: &str = "zekktris:gateway:achievements";
const PATIENCE: Duration = Duration::from_secs(2);
const AT_ONCE: usize = 25;

pub async fn of_those_who_came(app: &Arc<App>) -> Result<(), Refusal> {
    while !app.tasks.are_to_end() {
        // While Redis is away nobody is on the list.
        let taken = app.redis.ask(&["SPOP", THEM, &AT_ONCE.to_string()], PATIENCE).await;
        let taken = taken.ok().and_then(Reply::array).unwrap_or_default();
        let how_many = taken.len();
        look_over_each(app, taken.into_iter().filter_map(Reply::text).filter_map(|id| Id::parse(&id))).await;
        if how_many < AT_ONCE {
            break;
        }
    }
    Ok(())
}
