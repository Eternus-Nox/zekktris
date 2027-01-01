//! What is done here without being asked (zk_app::jobs).

use crate::areas::family::in_time::{forget_unanswered, let_grown_up_go, let_go_of_bots};
use zk_app::jobs::{HOUR, Job, MINUTE, first_after, jobs, once_after};

pub static ALL: &[Job] = jobs![
    "bots-as-guardians", |_| once_after(5 * MINUTE) => let_go_of_bots,
    "children-of-age", |settings| settings.of_age.and_then(|every| first_after(5 * MINUTE, every)) => let_grown_up_go,
    "unanswered-requests", |_| first_after(5 * MINUTE, 24 * HOUR) => forget_unanswered,
];
