//! Whether the computer counts as left alone: nobody has touched it for a while, or its screen is locked, or it
//! sleeps.
//!
//! The time since the last key or click can't say that alone. It doesn't jump when the screen locks: right after a
//! lock it is a few seconds, and by that the computer would be in use again for ten more minutes. So lock and sleep
//! are remembered until the computer is unlocked or wakes. The system's own "locked" counts too: it also knows of a
//! lock from before the app started.
//!
//! In case an unlock or a waking is never told, a reading also ends them when it shows that somebody is back: a key
//! or a click since the lock, and the system doesn't say "locked". (Somebody who types their password on the lock
//! screen isn't back yet.)

use crate::Ms;

/// One reading of the computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sample {
    /// Seconds since the last key, click or movement.
    pub untouched: u64,
    /// The system says the screen is locked.
    pub locked: bool,
}

#[derive(Debug)]
pub struct Idle {
    /// Seconds without a touch until the computer counts as left alone.
    after: u64,
    locked: bool,
    asleep: bool,
    /// The system's own "locked" in the last reading.
    says_locked: bool,
    /// When the first of `locked` and `asleep` began.
    since: Ms,
}

/// Every method that takes an `Option<Sample>` takes `None` when the computer couldn't be read.
impl Idle {
    pub fn new(after: u64) -> Idle {
        Idle { after, locked: false, asleep: false, says_locked: false, since: 0 }
    }

    /// Nobody can see the screen: locked or asleep, without any waiting.
    pub fn screen_off(&self) -> bool {
        self.locked || self.asleep || self.says_locked
    }

    /// A reading from time to time. `None`: nothing new is known.
    pub fn read(&mut self, sample: Option<Sample>, now: Ms) -> Option<bool> {
        if let Some(sample) = sample {
            self.says_locked = sample.locked;
        }
        if self.locked || self.asleep {
            if !self.is_back(sample, now) {
                return Some(true);
            }
            self.locked = false;
            self.asleep = false;
        }
        sample.map(|s| s.locked || s.untouched >= self.after)
    }

    /// Whole seconds: a touch in the same second as the lock isn't one after it.
    fn is_back(&self, sample: Option<Sample>, now: Ms) -> bool {
        sample.is_some_and(|s| !s.locked && s.untouched < (now - self.since) / 1000)
    }

    pub fn lock(&mut self, now: Ms) -> bool {
        self.begin(now);
        self.locked = true;
        true
    }

    pub fn sleep(&mut self, now: Ms) -> bool {
        self.begin(now);
        self.asleep = true;
        true
    }

    fn begin(&mut self, now: Ms) {
        if !self.locked && !self.asleep {
            self.since = now;
        }
    }

    /// The unlock itself is the proof: for a moment the system may still say "locked".
    pub fn unlock(&mut self, sample: Option<Sample>, now: Ms) -> bool {
        self.locked = false;
        self.says_locked = false;
        self.back(sample.map(|s| Sample { locked: false, ..s }), now)
    }

    /// Awake, but perhaps on the lock screen.
    pub fn wake(&mut self, sample: Option<Sample>, now: Ms) -> bool {
        self.asleep = false;
        self.back(sample, now)
    }

    fn back(&mut self, sample: Option<Sample>, now: Ms) -> bool {
        // Who unlocks or wakes a computer is there, also if it can't be read.
        self.read(sample, now).unwrap_or(false)
    }
}

// The cases of desktop/test/idle.test.ts.
#[cfg(test)]
mod tests {
    use super::*;

    const AFTER: u64 = 600;

    fn touched(untouched: u64) -> Option<Sample> {
        Some(Sample { untouched, locked: false })
    }
    fn touched_but_locked(untouched: u64) -> Option<Sample> {
        Some(Sample { untouched, locked: true })
    }

    #[test]
    fn idle_once_nobody_touched_it_for_long_enough_and_in_use_again_on_a_touch() {
        let mut idle = Idle::new(AFTER);
        assert_eq!(idle.read(touched(5), 0), Some(false));
        assert_eq!(idle.read(touched(599), 0), Some(false));
        assert_eq!(idle.read(touched(600), 0), Some(true));
        assert_eq!(idle.read(touched(2), 0), Some(false));
    }

    #[test]
    fn a_locked_screen_stays_idle_until_it_is_unlocked() {
        let mut idle = Idle::new(AFTER);
        assert!(idle.lock(1_000));
        // Right after a lock the last touch is only seconds ago.
        assert_eq!(idle.read(touched(3), 1_000), Some(true));
        assert_eq!(idle.read(touched(45), 1_000), Some(true));
        assert_eq!(idle.read(None, 1_000), Some(true));
        assert!(!idle.unlock(touched(0), 1_000));
        assert_eq!(idle.read(touched(30), 1_000), Some(false));
    }

    #[test]
    fn a_sleeping_computer_stays_idle_until_it_wakes() {
        let mut idle = Idle::new(AFTER);
        assert!(idle.sleep(1_000));
        assert_eq!(idle.read(touched(1), 1_000), Some(true));
        assert!(!idle.wake(touched(1), 1_000));
    }

    #[test]
    fn waking_on_the_lock_screen_stays_idle_until_the_unlock() {
        let mut idle = Idle::new(AFTER);
        idle.lock(1_000);
        idle.sleep(1_000);
        assert!(idle.wake(touched(0), 1_000));
        assert_eq!(idle.read(touched(10), 1_000), Some(true));
        assert!(!idle.unlock(touched(0), 1_000));
    }

    #[test]
    fn the_systems_own_locked_counts_with_or_without_word_of_a_lock() {
        let mut idle = Idle::new(AFTER);
        // Locked before the app started: no word of it ever comes.
        assert_eq!(idle.read(touched_but_locked(1), 0), Some(true));
        // Awake on the lock screen, without word of a lock.
        idle.sleep(0);
        assert!(idle.wake(touched_but_locked(0), 0));
        assert_eq!(idle.read(touched(0), 0), Some(false));
    }

    #[test]
    fn a_computer_that_cant_be_read_changes_nothing_unless_locked_or_asleep() {
        let mut idle = Idle::new(AFTER);
        assert_eq!(idle.read(None, 0), None);
        idle.lock(0);
        assert_eq!(idle.read(None, 0), Some(true));
        // Unlocked without a reading: somebody is back.
        assert!(!idle.unlock(None, 0));
    }

    #[test]
    fn an_unlock_nobody_told_of_is_found_by_a_touch_after_the_lock() {
        let mut idle = Idle::new(AFTER);
        idle.lock(1_000_000);
        let now = 1_060_000;
        // No touch since the lock (70 s ago, locked for 60): still away.
        assert_eq!(idle.read(touched(70), now), Some(true));
        // The password is being typed on the lock screen. That ends nothing yet.
        assert_eq!(idle.read(touched_but_locked(2), now), Some(true));
        assert_eq!(idle.read(None, now), Some(true));
        assert_eq!(idle.read(touched(5), now), Some(false));
        assert_eq!(idle.read(touched(20), now), Some(false));
    }

    #[test]
    fn a_waking_nobody_told_of_is_found_by_a_touch_after_the_sleep() {
        let mut idle = Idle::new(AFTER);
        idle.sleep(1_000_000);
        let now = 1_000_000 + 3_600_000;
        assert_eq!(idle.read(touched(3600), now), Some(true));
        assert_eq!(idle.read(touched(4), now), Some(false));
    }

    #[test]
    fn a_touch_has_to_be_newer_than_the_first_of_lock_and_sleep() {
        let mut idle = Idle::new(AFTER);
        idle.lock(1_000_000);
        idle.sleep(1_030_000);
        let now = 1_040_000;
        // 45 s without a touch: none since the lock, 40 s ago.
        assert_eq!(idle.read(touched(45), now), Some(true));
        assert_eq!(idle.read(touched(35), now), Some(false));
    }

    #[test]
    fn an_unlock_counts_even_if_the_system_still_says_locked_for_a_moment() {
        let mut idle = Idle::new(AFTER);
        idle.lock(1_000_000);
        assert!(!idle.unlock(touched_but_locked(0), 1_120_000));
    }

    #[test]
    fn the_screen_is_off_only_while_locked_or_asleep_not_because_nobody_types() {
        let mut idle = Idle::new(AFTER);
        idle.read(touched(5_000), 0);
        assert!(!idle.screen_off());
        idle.lock(0);
        assert!(idle.screen_off());
        idle.read(touched(3), 0);
        assert!(idle.screen_off());
        idle.unlock(touched_but_locked(0), 0);
        assert!(!idle.screen_off());
        idle.sleep(0);
        assert!(idle.screen_off());
        // Awake on the lock screen: the system says locked, until it doesn't.
        idle.wake(touched_but_locked(0), 0);
        assert!(idle.screen_off());
        idle.read(None, 0);
        assert!(idle.screen_off());
        idle.read(touched(2), 0);
        assert!(!idle.screen_off());
    }

    #[test]
    fn an_unlock_that_cant_be_read_turns_the_screen_on() {
        let mut idle = Idle::new(AFTER);
        idle.read(touched_but_locked(0), 0);
        assert!(idle.screen_off());
        idle.unlock(None, 0);
        assert!(!idle.screen_off());
    }
}
