//! One event, shared by everyone it goes to.
//!
//! Every client numbers what it receives, so the text of an event differs per
//! connection by its last field only: `{"op":0,"t":…,"d":…,"s":7}`. The rest
//! is written once and shared, in the send queues and in the replay buffers;
//! the number is added as the frame goes out. (The Node gateway kept a copy
//! per connection, up to 256 KB each.)

use std::rc::Rc;

/// The most bytes [`tail`] writes: `,"s":`, twenty digits, `}`.
pub const TAIL_MAX: usize = 26;

/// An event as it goes to many connections, up to its sequence number.
#[derive(Debug)]
pub struct Shared {
    /// `{"op":0,"t":"…","d":…`, with no closing brace.
    body: Box<[u8]>,
    /// When it was published (milliseconds, any fixed start).
    at_ms: u64,
}

/// Each thread makes its own, so counting the holders costs next to nothing.
pub type SharedFrame = Rc<Shared>;

impl Shared {
    /// `data` is the JSON of the payload, copied as it is.
    pub fn dispatch(event: &str, data: &str, at_ms: u64) -> SharedFrame {
        Self::dispatch_opt(event, Some(data), at_ms)
    }

    /// An event published without a payload has no `d` at all.
    pub fn dispatch_opt(event: &str, data: Option<&str>, at_ms: u64) -> SharedFrame {
        let mut body = Vec::with_capacity(24 + event.len() + data.map_or(0, str::len));
        body.extend_from_slice(b"{\"op\":0,\"t\":");
        serde_json::to_writer(&mut body, event).expect("a string into memory");
        if let Some(data) = data {
            body.extend_from_slice(b",\"d\":");
            body.extend_from_slice(data.as_bytes());
        }
        Rc::new(Shared { body: body.into_boxed_slice(), at_ms })
    }

    pub fn body(&self) -> &[u8] {
        &self.body
    }

    pub fn at_ms(&self) -> u64 {
        self.at_ms
    }

    /// Bytes of the whole message once numbered `seq`.
    pub fn message_len(&self, seq: u64) -> usize {
        self.body.len() + tail(seq).1
    }
}

/// What completes a [`Shared`] body for one connection: `,"s":<seq>}`. The
/// bytes, and how many of them count.
pub fn tail(seq: u64) -> ([u8; TAIL_MAX], usize) {
    let mut out = [0u8; TAIL_MAX];
    out[..5].copy_from_slice(b",\"s\":");
    let mut digits = itoa::Buffer::new();
    let digits = digits.format(seq).as_bytes();
    let end = 5 + digits.len();
    out[5..end].copy_from_slice(digits);
    out[end] = b'}';
    (out, end + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_body_and_its_tail_are_one_json_message() {
        for seq in [0, 7, 1024, u64::MAX] {
            let f = Shared::dispatch("MESSAGE_CREATE", r#"{"id":"1","content":"é \" }"}"#, 5);
            let (t, n) = tail(seq);
            let whole = [f.body(), &t[..n]].concat();
            assert_eq!(whole.len(), f.message_len(seq));
            let v: serde_json::Value = serde_json::from_slice(&whole).unwrap();
            assert_eq!(v["op"], 0);
            assert_eq!(v["t"], "MESSAGE_CREATE");
            assert_eq!(v["d"]["content"], "é \" }");
            assert_eq!(v["s"], seq);
        }
        let f = Shared::dispatch_opt("X", None, 0);
        assert_eq!([f.body(), &tail(1).0[..tail(1).1]].concat(), br#"{"op":0,"t":"X","s":1}"#);
        // Byte for byte what the Node gateway sends.
        let f = Shared::dispatch("X", "{}", 0);
        let (t, n) = tail(3);
        assert_eq!([f.body(), &t[..n]].concat(), br#"{"op":0,"t":"X","d":{},"s":3}"#);
    }
}
