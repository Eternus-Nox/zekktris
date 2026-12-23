//! What is waiting to be written to one socket.
//!
//! Events are queued by reference, numbered and framed only as they are
//! written, and as many as fit go out in one system call. A slow reader costs
//! a few dozen bytes per waiting event, not a copy of each.

use crate::frame::{SharedFrame, TAIL_MAX, tail};
use crate::ws::{Opcode, frame_header};
use std::collections::VecDeque;
use std::io::{self, IoSlice};

/// Events written by one system call at most (three slices each).
const BATCH: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// The answer to a heartbeat. One still waiting answers them all.
    Ack,
    /// The answer to a ping, likewise.
    Pong,
    Other,
}

enum Item {
    Event { frame: SharedFrame, seq: u64 },
    /// A whole WebSocket frame for this connection alone.
    Whole { bytes: Box<[u8]>, kind: Kind },
}

impl Item {
    fn len(&self) -> usize {
        match self {
            Item::Event { frame, seq } => {
                let n = frame.message_len(*seq);
                frame_header(Opcode::Text, n).1 + n
            }
            Item::Whole { bytes, .. } => bytes.len(),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Flushed {
    All,
    /// The socket takes no more for now. Go on when it is writable.
    Blocked,
}

#[derive(Default)]
pub struct Outbox {
    items: VecDeque<Item>,
    /// Bytes of the first item that are out already.
    written: usize,
    /// Bytes not written yet, all items together.
    bytes: usize,
}

impl Outbox {
    pub fn event(&mut self, frame: SharedFrame, seq: u64) {
        self.add(Item::Event { frame, seq });
    }

    pub fn whole(&mut self, bytes: Vec<u8>, kind: Kind) {
        self.add(Item::Whole { bytes: bytes.into_boxed_slice(), kind });
    }

    fn add(&mut self, item: Item) {
        self.bytes += item.len();
        self.items.push_back(item);
    }

    /// Bytes waiting.
    pub fn waiting(&self) -> usize {
        self.bytes
    }

    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// Whether an answer of this kind is still waiting, so another needn't be
    /// queued behind it. One already under way counts too: it arrives after
    /// what it would answer was sent.
    pub fn has(&self, kind: Kind) -> bool {
        self.items.iter().any(|i| matches!(i, Item::Whole { kind: k, .. } if *k == kind))
    }

    /// Write as much as `write` (one vectored write) takes.
    pub fn flush(&mut self, mut write: impl FnMut(&[IoSlice<'_>]) -> io::Result<usize>) -> io::Result<Flushed> {
        while !self.items.is_empty() {
            match self.write_batch(&mut write) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => self.advance(n),
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(Flushed::Blocked),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        // A burst's worth of room isn't kept for a connection that is quiet.
        if self.items.capacity() > 64 {
            self.items = VecDeque::new();
        }
        Ok(Flushed::All)
    }

    fn write_batch(&self, write: &mut impl FnMut(&[IoSlice<'_>]) -> io::Result<usize>) -> io::Result<usize> {
        let mut heads = [([0u8; 10], 0usize); BATCH];
        let mut tails = [([0u8; TAIL_MAX], 0usize); BATCH];
        for ((item, head), t) in self.items.iter().zip(&mut heads).zip(&mut tails) {
            if let Item::Event { frame, seq } = item {
                *t = tail(*seq);
                *head = frame_header(Opcode::Text, frame.body().len() + t.1);
            }
        }
        let mut slices = [IoSlice::new(&[]); BATCH * 3];
        let mut n = 0;
        let mut skip = self.written;
        for ((item, head), t) in self.items.iter().zip(&heads).zip(&tails) {
            let parts: [&[u8]; 3] = match item {
                Item::Event { frame, .. } => [&head.0[..head.1], frame.body(), &t.0[..t.1]],
                Item::Whole { bytes, .. } => [bytes, &[], &[]],
            };
            for part in parts {
                let from = skip.min(part.len());
                skip -= from;
                if from < part.len() {
                    slices[n] = IoSlice::new(&part[from..]);
                    n += 1;
                }
            }
        }
        write(&slices[..n])
    }

    fn advance(&mut self, mut n: usize) {
        self.bytes -= n;
        n += self.written;
        while let Some(front) = self.items.front() {
            let len = front.len();
            if n < len {
                break;
            }
            n -= len;
            self.items.pop_front();
        }
        self.written = n;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::Shared;
    use crate::ws::frame;
    use proptest::prelude::*;

    fn expected(items: &[(Option<u64>, String)]) -> Vec<u8> {
        items
            .iter()
            .flat_map(|(seq, text)| match seq {
                Some(s) => frame(Opcode::Text, format!(r#"{{"op":0,"t":"X","d":{text},"s":{s}}}"#).as_bytes()),
                None => frame(Opcode::Text, text.as_bytes()),
            })
            .collect()
    }
    fn queue(items: &[(Option<u64>, String)]) -> Outbox {
        let mut o = Outbox::default();
        for (seq, text) in items {
            match seq {
                Some(s) => o.event(Shared::dispatch("X", text, 0), *s),
                None => o.whole(frame(Opcode::Text, text.as_bytes()), Kind::Other),
            }
        }
        o
    }

    #[test]
    fn everything_goes_out_in_one_call_when_the_socket_takes_it() {
        let items: Vec<_> = (1..=20).map(|s| (Some(s), format!("\"{}\"", "m".repeat(s as usize * 9)))).collect();
        let mut o = queue(&items);
        assert_eq!(o.waiting(), expected(&items).len());
        let (mut out, mut calls) = (Vec::new(), 0);
        let r = o.flush(|s| {
            calls += 1;
            s.iter().for_each(|b| out.extend_from_slice(b));
            Ok(s.iter().map(|b| b.len()).sum())
        });
        assert_eq!((r.unwrap(), calls, out), (Flushed::All, 1, expected(&items)));
        assert!(o.is_empty() && o.waiting() == 0);
    }

    #[test]
    fn an_answer_still_waiting_is_known() {
        let mut o = Outbox::default();
        assert!(!o.has(Kind::Ack));
        o.whole(frame(Opcode::Text, b"{\"op\":11}"), Kind::Ack);
        assert!(o.has(Kind::Ack) && !o.has(Kind::Pong));
        let mut first = true;
        // Half of it is out.
        let r = o.flush(|_| if std::mem::take(&mut first) { Ok(3) } else { Err(io::ErrorKind::WouldBlock.into()) });
        assert_eq!(r.unwrap(), Flushed::Blocked);
        assert!(o.has(Kind::Ack));
        o.flush(|s| Ok(s.iter().map(|b| b.len()).sum())).unwrap();
        assert!(!o.has(Kind::Ack));
    }

    #[test]
    fn a_dead_socket_is_an_error() {
        let mut o = queue(&[(Some(1), "{}".into())]);
        assert!(o.flush(|_| Err(io::ErrorKind::BrokenPipe.into())).is_err());
        assert!(o.flush(|_| Ok(0)).is_err());
    }

    proptest! {
        // However little the socket takes at a time, and whatever is added in
        // between: the same bytes, once, in order.
        #[test]
        fn partial_writes_lose_and_repeat_nothing(
            items in proptest::collection::vec((proptest::option::of(1u64..100_000), "[a-z]{0,200}"), 1..60),
            sizes in proptest::collection::vec(0usize..700, 1..200),
            split in 0usize..60,
        ) {
            let items: Vec<_> = items.into_iter().map(|(s, t)| (s, format!("\"{t}\""))).collect();
            let (now, later) = items.split_at(split.min(items.len()));
            let mut o = queue(now);
            let mut out: Vec<u8> = Vec::new();
            let mut sizes = sizes.into_iter().chain(std::iter::repeat(usize::MAX));
            let mut added = false;
            loop {
                let r = o.flush(|s| {
                    let room = sizes.next().unwrap();
                    if room == 0 { return Err(io::ErrorKind::WouldBlock.into()); }
                    let mut left = room;
                    for b in s {
                        let k = left.min(b.len());
                        out.extend_from_slice(&b[..k]);
                        left -= k;
                    }
                    Ok(room - left)
                }).unwrap();
                prop_assert_eq!(o.waiting() + out.len(), expected(if added { &items } else { now }).len());
                if !added {
                    added = true;
                    for (seq, text) in later {
                        match seq {
                            Some(s) => o.event(Shared::dispatch("X", text, 0), *s),
                            None => o.whole(frame(Opcode::Text, text.as_bytes()), Kind::Other),
                        }
                    }
                    continue;
                }
                if r == Flushed::All { break; }
            }
            prop_assert_eq!(out, expected(&items));
        }
    }
}
