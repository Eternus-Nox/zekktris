//! What a session has been sent lately, for a client that reconnects.
//!
//! A client that loses its connection comes back with the number of the last
//! event it saw. If nothing it needs is gone from here, what came after is
//! sent again under the same numbers; otherwise it starts over with IDENTIFY.
//! What is kept was already filtered for this session when it was sent, so
//! nothing has to be checked again.
//!
//! An event that went to ten thousand people takes ten thousand pointers here,
//! not ten thousand copies. Changes of online status aren't kept at all (in a
//! large server they would push the messages out): a client that comes back is
//! told the current ones instead. So the numbers kept have holes, and what
//! decides whether a client can be resumed is the last number thrown away.

use crate::frame::SharedFrame;
use std::collections::VecDeque;

/// The bounds the Node gateway has (gateway/resume.ts): past any of them the
/// oldest go, and a client that needed those can't resume.
pub const MAX_FRAMES: usize = 1024;
pub const MAX_AGE_MS: u64 = 3 * 60 * 1000;
pub const MAX_BYTES: usize = 256 * 1024;

#[derive(Default)]
pub struct Replay {
    frames: VecDeque<(u64, SharedFrame)>,
    /// The number of the newest event thrown away: a client has to have seen
    /// this one, or it can't go on from here.
    lost: u64,
    bytes: usize,
}

impl Replay {
    /// Keep an event that was sent, or would have been, under `seq`. Numbers
    /// only go up.
    pub fn push(&mut self, seq: u64, frame: SharedFrame, now_ms: u64) {
        debug_assert!(self.frames.back().is_none_or(|(last, _)| *last < seq));
        self.bytes += frame.body().len();
        self.frames.push_back((seq, frame));
        self.prune(now_ms);
    }

    /// The client has everything up to `seen`: it says so with every
    /// heartbeat, and never asks for less when it comes back. That keeps the
    /// buffer of a live session to about half a minute.
    pub fn forget(&mut self, seen: u64) {
        while let Some((seq, _)) = self.frames.front()
            && *seq <= seen
        {
            self.drop_first();
        }
        self.lost = self.lost.max(seen);
        self.give_back_room();
    }

    /// READY goes out as number `seq`. A client that never got it doesn't know
    /// this session, or has to load everything again: it can't resume.
    pub fn restart(&mut self, seq: u64) {
        *self = Replay { lost: seq, ..Replay::default() };
    }

    /// Drop what is past the bounds. Also run now and then for a session that
    /// receives nothing, so it doesn't hold on to old events.
    pub fn prune(&mut self, now_ms: u64) {
        let oldest = now_ms.saturating_sub(MAX_AGE_MS);
        while let Some((_, front)) = self.frames.front() {
            let over = self.frames.len() > MAX_FRAMES
                || front.at_ms() < oldest
                // The newest stays, however long it is.
                || (self.bytes > MAX_BYTES && self.frames.len() > 1);
            if !over {
                break;
            }
            self.drop_first();
        }
        self.give_back_room();
    }

    fn drop_first(&mut self) {
        if let Some((seq, frame)) = self.frames.pop_front() {
            self.lost = seq;
            self.bytes -= frame.body().len();
        }
    }

    fn give_back_room(&mut self) {
        if self.frames.is_empty() {
            self.frames = VecDeque::new();
        } else if self.frames.capacity() > 64 && self.frames.len() < self.frames.capacity() / 4 {
            self.frames.shrink_to(self.frames.len() * 2);
        }
    }

    /// What a client that last saw `seen` has missed of the events kept here,
    /// in order. `None` when it can't be resumed: some of what it missed is
    /// gone, or it claims to have seen more than the `last` that was sent.
    pub fn since(&self, seen: u64, last: u64) -> Option<impl Iterator<Item = (u64, &SharedFrame)>> {
        if seen < self.lost || seen > last {
            return None;
        }
        let from = self.frames.partition_point(|(seq, _)| *seq <= seen);
        Some(self.frames.range(from..).map(|(seq, f)| (*seq, f)))
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.frames.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::Shared;
    use std::rc::Rc;

    fn frame(data: &str, at: u64) -> SharedFrame {
        Shared::dispatch("X", data, at)
    }
    fn missed(r: &Replay, seen: u64, last: u64) -> Option<Vec<u64>> {
        r.since(seen, last).map(|it| it.map(|(s, _)| s).collect())
    }

    #[test]
    fn replays_exactly_what_was_missed() {
        let mut r = Replay::default();
        assert_eq!(missed(&r, 0, 0), Some(vec![]));
        // 3 and 6 were changes of status: numbered, not kept.
        for seq in [1, 2, 4, 5] {
            r.push(seq, frame("{}", seq), seq);
        }
        assert_eq!(missed(&r, 6, 6), Some(vec![]));
        assert_eq!(missed(&r, 5, 6), Some(vec![]));
        assert_eq!(missed(&r, 3, 6), Some(vec![4, 5]));
        assert_eq!(missed(&r, 2, 6), Some(vec![4, 5]));
        assert_eq!(missed(&r, 0, 6), Some(vec![1, 2, 4, 5]));
        assert_eq!(missed(&r, 7, 6), None); // from the future
        assert_eq!(missed(&r, u64::MAX, 6), None);
    }

    #[test]
    fn a_client_too_far_behind_starts_over() {
        let mut r = Replay::default();
        for seq in 1..=MAX_FRAMES as u64 + 3 {
            r.push(seq * 2, frame("{}", 1000), 1000);
        }
        let last = (MAX_FRAMES as u64 + 3) * 2;
        assert_eq!(r.len(), MAX_FRAMES);
        // 2, 4 and 6 are gone: whoever saw 6 (or the 7 that wasn't kept) is
        // fine, whoever last saw 5 isn't.
        assert_eq!(missed(&r, 5, last), None);
        assert_eq!(missed(&r, 6, last).unwrap().len(), MAX_FRAMES);
        assert_eq!(missed(&r, 7, last).unwrap()[0], 8);
    }

    #[test]
    fn drops_what_is_old_or_too_much() {
        let mut r = Replay::default();
        r.push(1, frame("{}", 0), 0);
        r.push(2, frame("{}", 100), 100);
        r.push(3, frame("{}", MAX_AGE_MS + 50), MAX_AGE_MS + 50);
        assert_eq!((r.len(), r.lost), (2, 1));
        r.prune(10 * MAX_AGE_MS); // nothing came since
        assert_eq!((r.len(), r.lost, r.bytes), (0, 3, 0));
        assert_eq!(missed(&r, 3, 3), Some(vec![]));
        assert_eq!(missed(&r, 2, 3), None);

        let now = 10 * MAX_AGE_MS;
        let big = format!("\"{}\"", "a".repeat(100 * 1024));
        for seq in 4..9 {
            r.push(seq, frame(&big, now), now);
        }
        assert_eq!((r.len(), r.lost), (2, 6));
        let huge = format!("\"{}\"", "a".repeat(MAX_BYTES * 2));
        r.push(9, frame(&huge, now), now);
        assert_eq!((r.len(), r.lost), (1, 8)); // the newest always stays
    }

    #[test]
    fn many_sessions_share_one_copy() {
        let f = frame("{}", 1);
        let mut sessions: Vec<Replay> = (0..1000).map(|_| Replay::default()).collect();
        for s in &mut sessions {
            s.push(1, f.clone(), 1);
        }
        assert_eq!(Rc::strong_count(&f), 1001);
    }

    #[test]
    fn a_heartbeat_empties_it_up_to_what_the_client_has() {
        let mut r = Replay::default();
        for seq in 1..=100 {
            r.push(seq, frame("{}", 0), 0);
        }
        r.forget(98);
        assert_eq!((r.len(), missed(&r, 98, 100)), (2, Some(vec![99, 100])));
        assert_eq!(missed(&r, 97, 100), None);
        r.forget(98);
        r.forget(3); // said late: changes nothing
        assert_eq!(missed(&r, 98, 100), Some(vec![99, 100]));
        r.forget(100);
        assert_eq!((r.len(), r.bytes, r.frames.capacity()), (0, 0, 0));
        assert_eq!(missed(&r, 100, 100), Some(vec![]));
        // One that wasn't kept, a status, counts as seen too.
        r.push(102, frame("{}", 0), 0);
        r.forget(101);
        assert_eq!(missed(&r, 101, 102), Some(vec![102]));
    }

    #[test]
    fn nobody_resumes_across_a_ready() {
        let mut r = Replay::default();
        r.push(4, frame("{}", 0), 0);
        r.restart(5);
        assert_eq!((missed(&r, 4, 5), missed(&r, 5, 5)), (None, Some(vec![])));
        r.push(6, frame("{}", 0), 0);
        assert_eq!(missed(&r, 5, 6), Some(vec![6]));
    }
}
