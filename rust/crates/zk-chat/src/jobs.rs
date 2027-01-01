//! What is done here without being asked (zk_app::jobs).

mod away;
mod badges;
mod disappearing;
mod events;
mod gone;
mod pets;
mod polls;
mod scheduled;
mod streaks;
mod threads;

use zk_app::jobs::{Job, MINUTE, SECOND, When, every, first_after, jobs};

pub static ALL: &[Job] = jobs![
    "achievements", |_| every(SECOND) => badges::of_those_who_came,
    "afk", |_| every(30 * SECOND) => away::move_them,
    "disappearing-messages", |_| every(10 * SECOND) => disappearing::delete,
    "events", |_| every(MINUTE) => events::begin_and_end,
    "left-the-gateway", |_| every(2 * SECOND).map(When::after_the_gateways) => gone::take_them_out,
    "pets", |_| every(10 * MINUTE) => pets::look_after,
    "polls", |_| every(MINUTE) => polls::end,
    "scheduled-messages", |_| every(MINUTE) => scheduled::send,
    // Also soon after the start: with many of them a whole day could be missed.
    "streak-warnings", |settings| settings.streak_warning.and(first_after(30 * SECOND, 30 * MINUTE)) => streaks::warn,
    "threads", |_| every(MINUTE) => threads::put_away,
];
