//! On how many days in a row the two people of a DM have written to each other
//! (apps/api/src/services/streaks.ts). Only when they did counts, never what.

use crate::app::App;
use crate::badges::look_over;
use crate::locks::lock_streak;
use serde_json::json;
use std::sync::Arc;
use zk_core::bus::Audience;
use zk_core::db::{Connection, Day, Failed, Millis, Query, Type};
use zk_core::id::Id;
use zk_core::row;

/// It goes no higher.
const MOST: i32 = 10_000;

row! {
    #[derive(Debug, Clone, Default, PartialEq)]
    pub struct Streak {
        /// When the one with the lower id wrote last, and the other one.
        pub last_day_a: Option<Day>,
        pub last_day_b: Option<Day>,
        /// And before that. What was sent right before midnight can be behind
        /// what was sent right after it.
        prev_day_a: Option<Day>,
        prev_day_b: Option<Day>,
        /// The last day on which both did.
        pub last_counted_day: Option<Day>,
        days: i32,
        best: i32,
    }
}

const STREAK: Query = Query {
    name: "streak of a dm",
    sql: "
SELECT last_day_a, last_day_b, prev_day_a, prev_day_b, last_counted_day, streak AS days, best_streak AS best FROM dm_streaks WHERE channel_id = $1",
};

pub async fn streak(db: &Connection, dm: Id) -> Result<Option<Streak>, Failed> {
    db.one(&STREAK, [(&dm, Type::INT8)]).await
}

impl Streak {
    /// Unless it is broken: they have today to go on with that of yesterday.
    pub fn days(&self, today: Day) -> i32 {
        if self.last_counted_day.is_some_and(|day| day == today || day == today.later(-1)) { self.days.min(MOST) } else { 0 }
    }

    /// Whether both wrote on that day, as far back as it goes.
    pub fn counts(&self, day: Day) -> bool {
        self.last_counted_day.is_some_and(|last| last >= day && last.later(1 - i64::from(self.days)) <= day)
    }

    /// After one of them has written.
    fn after(&self, is_a: bool, today: Day) -> Streak {
        let mut after = self.clone();
        let (last, before) = if is_a { (&mut after.last_day_a, &mut after.prev_day_a) } else { (&mut after.last_day_b, &mut after.prev_day_b) };
        if *last > Some(today) {
            *before = (*before).max(Some(today));
        } else if *last != Some(today) {
            *before = last.replace(today);
        }
        let other = if is_a { [self.last_day_b, self.prev_day_b] } else { [self.last_day_a, self.prev_day_a] };
        if other.contains(&Some(today)) && self.last_counted_day < Some(today) {
            after.days = if self.last_counted_day == Some(today.later(-1)) { (self.days + 1).min(MOST) } else { 1 };
            after.best = self.best.max(after.days);
            after.last_counted_day = Some(today);
        }
        after
    }
}

const SAVE: Query = Query {
    name: "save a streak",
    sql: "
INSERT INTO dm_streaks (channel_id, user_a_id, user_b_id, last_day_a, last_day_b, prev_day_a, prev_day_b, last_counted_day, streak, best_streak)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
ON CONFLICT (channel_id) DO UPDATE SET last_day_a = $4, last_day_b = $5, prev_day_a = $6, prev_day_b = $7, last_counted_day = $8, streak = $9,
  best_streak = $10, updated_at = now()",
};

/// Somebody has written to the `other` one.
pub async fn wrote(app: &Arc<App>, dm: Id, me: Id, other: Id, at: Millis) -> Result<(), Failed> {
    let is_a = me < other;
    let today = Day::of(at);
    // Most are one of many on that day.
    let known = streak(&app.db.connection().await?, dm).await?;
    if known.is_some_and(|known| known.after(is_a, today) == known) {
        return Ok(());
    }
    let tx = app.db.begin().await?;
    lock_streak(&tx, dm).await?;
    let before = streak(&tx, dm).await?.unwrap_or_default();
    let after = before.after(is_a, today);
    let row = [
        (&dm as _, Type::INT8),
        (&me.min(other) as _, Type::INT8),
        (&me.max(other) as _, Type::INT8),
        (&after.last_day_a as _, Type::TEXT),
        (&after.last_day_b as _, Type::TEXT),
        (&after.prev_day_a as _, Type::TEXT),
        (&after.prev_day_b as _, Type::TEXT),
        (&after.last_counted_day as _, Type::TEXT),
        (&after.days as _, Type::INT4),
        (&after.best as _, Type::INT4),
    ];
    tx.run(&SAVE, row).await?;
    tx.commit().await?;
    if after.days != before.days {
        app.publish("DM_STREAK_UPDATE", &Audience::Users { user_ids: vec![me, other] }, &json!({ "channel_id": dm, "streak": after.days }));
        look_over(app.clone(), me);
        look_over(app.clone(), other);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TODAY: Day = Day(20_000);

    #[test]
    fn counts_the_days_on_which_both_wrote() {
        let mut streak = Streak::default();
        let mut wrote = |is_a: bool, day: i32| {
            streak = streak.after(is_a, TODAY.later(day.into()));
            (streak.days, streak.best)
        };
        assert_eq!([wrote(true, 0), wrote(true, 0), wrote(false, 0), wrote(false, 0)], [(0, 0), (0, 0), (1, 1), (1, 1)]);
        assert_eq!([wrote(false, 1), wrote(true, 1)], [(1, 1), (2, 2)]);
        // A day on which only one did.
        assert_eq!([wrote(true, 2), wrote(true, 3), wrote(false, 3)], [(2, 2), (2, 2), (1, 2)]);
        // Sent before midnight, and seen after what came then: both days count.
        assert_eq!([wrote(true, 5), wrote(false, 5), wrote(false, 4)], [(1, 2), (1, 2), (1, 2)]);
        assert_eq!([wrote(true, 7), wrote(false, 6), wrote(true, 6), wrote(false, 7)], [(1, 2), (1, 2), (2, 2), (3, 3)]);
    }

    #[test]
    fn keeps_the_day_before_the_last() {
        let on = |last: i64, before: Option<i64>| Streak { last_day_a: Some(TODAY.later(last)), prev_day_a: before.map(|day| TODAY.later(day)), ..Streak::default() };
        assert_eq!(on(-1, None).after(true, TODAY), on(0, Some(-1)));
        assert_eq!(on(0, Some(-3)).after(true, TODAY), on(0, Some(-3)));
        assert_eq!(on(1, None).after(true, TODAY), on(1, Some(0)));
        assert_eq!(on(1, Some(-1)).after(true, TODAY), on(1, Some(0)));
        assert_eq!(on(3, Some(2)).after(true, TODAY), on(3, Some(2)));
    }

    #[test]
    fn knows_which_days_it_counts() {
        let streak = Streak { last_counted_day: Some(TODAY), days: 3, ..Streak::default() };
        assert_eq!([1, 0, -1, -2, -3].map(|day| streak.counts(TODAY.later(day))), [false, true, true, true, false]);
        assert_eq!([0, 1, 2].map(|day| streak.days(TODAY.later(day))), [3, 3, 0]);
        let at_the_top = Streak { days: MOST, best: MOST, last_day_b: Some(TODAY.later(1)), ..streak };
        assert_eq!(at_the_top.after(true, TODAY.later(1)).days, MOST);
    }
}
