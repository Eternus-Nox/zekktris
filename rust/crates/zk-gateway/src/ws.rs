//! WebSocket framing (RFC 6455), the server's side of it.
//!
//! Ten thousand quiet connections shouldn't each hold a read buffer, so
//! [`Decoder`] works on a buffer the caller shares between them and keeps
//! bytes of its own only while a frame, or a fragmented message, is half-way
//! in. There are no extensions: none is offered at the handshake.

use std::fmt;

/// Bytes of the longest header a client frame can have: two, a 64-bit length
/// and the mask.
const MAX_CLIENT_HEADER: usize = 14;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opcode {
    Text = 0x1,
    Close = 0x8,
    Pong = 0xa,
}

/// What a client sent, borrowed from the read buffer.
#[derive(Debug, PartialEq, Eq)]
pub enum Incoming<'a> {
    /// A whole message. `binary` ones carry the same JSON as text.
    Message { data: &'a [u8], binary: bool },
    Ping(&'a [u8]),
    Pong(&'a [u8]),
    /// Part of a message whose end is still to come: this many bytes. No app
    /// sends any; it counts against what a client may send.
    Fragment(usize),
    /// The code and reason it gave (nothing, or both), to be sent back as they
    /// are. Nothing after it counts.
    Close(&'a [u8]),
}

/// What to do after a frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Then {
    GoOn,
    /// The connection is ending: nothing after this is read.
    Stop,
    /// Keep the rest for the next call.
    Pause,
}

/// Why a connection has to end, as the close code that says so.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    /// 1002: the bytes aren't what RFC 6455 allows a client to send.
    Protocol(&'static str),
    /// 1007: a text message, or a close reason, that isn't UTF-8.
    NotUtf8,
    /// 1009: longer than this server takes.
    TooBig,
}

impl FrameError {
    pub fn close_code(self) -> u16 {
        match self {
            FrameError::Protocol(_) => 1002,
            FrameError::NotUtf8 => 1007,
            FrameError::TooBig => 1009,
        }
    }
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FrameError::Protocol(what) => f.write_str(what),
            FrameError::NotUtf8 => f.write_str("text is not UTF-8"),
            FrameError::TooBig => f.write_str("message too big"),
        }
    }
}

#[derive(Clone, Copy)]
struct Header {
    fin: bool,
    opcode: u8,
    mask: [u8; 4],
    header_len: usize,
    payload_len: usize,
}

/// The header at the front of `buf`; `None` while it isn't all there.
fn parse_header(buf: &[u8], max_message: usize) -> Result<Option<Header>, FrameError> {
    let [first, second, ..] = *buf else {
        return Ok(None);
    };
    if first & 0x70 != 0 {
        return Err(FrameError::Protocol("reserved bits set"));
    }
    if second & 0x80 == 0 {
        return Err(FrameError::Protocol("frame is not masked"));
    }
    let (fin, opcode) = (first & 0x80 != 0, first & 0x0f);
    if !matches!(opcode, 0x0 | 0x1 | 0x2 | 0x8 | 0x9 | 0xa) {
        return Err(FrameError::Protocol("unknown opcode"));
    }
    let short = second & 0x7f;
    if opcode >= 0x8 {
        if !fin {
            return Err(FrameError::Protocol("fragmented control frame"));
        }
        if short > 125 {
            return Err(FrameError::Protocol("control frame too long"));
        }
    }
    let (payload_len, mask_at) = match short {
        126 => match buf.get(2..4) {
            Some(b) => (u64::from(u16::from_be_bytes([b[0], b[1]])), 4),
            None => return Ok(None),
        },
        127 => match buf.get(2..10).and_then(|b| <[u8; 8]>::try_from(b).ok()) {
            Some(b) => (u64::from_be_bytes(b), 10),
            None => return Ok(None),
        },
        n => (u64::from(n), 2),
    };
    // Before waiting for a byte of it: the length alone is reason enough.
    let payload_len = usize::try_from(payload_len)
        .ok()
        .filter(|&n| n <= max_message)
        .ok_or(FrameError::TooBig)?;
    let Some(mask) = buf.get(mask_at..mask_at + 4).and_then(|m| <[u8; 4]>::try_from(m).ok()) else {
        return Ok(None);
    };
    Ok(Some(Header { fin, opcode, mask, header_len: mask_at + 4, payload_len }))
}

fn unmask(payload: &mut [u8], mask: [u8; 4]) {
    let word = u64::from_ne_bytes([mask[0], mask[1], mask[2], mask[3], mask[0], mask[1], mask[2], mask[3]]);
    let mut chunks = payload.chunks_exact_mut(8);
    for chunk in &mut chunks {
        let v = u64::from_ne_bytes(chunk.try_into().expect("eight bytes")) ^ word;
        chunk.copy_from_slice(&v.to_ne_bytes());
    }
    for (i, b) in chunks.into_remainder().iter_mut().enumerate() {
        *b ^= mask[i % 4];
    }
}

/// The codes a close frame may carry (RFC 6455, 7.4).
fn valid_close_code(code: u16) -> bool {
    matches!(code, 1000..=1003 | 1007..=1014 | 3000..=4999)
}

/// Reads one client's frames. Give it every byte that arrives, in order.
pub struct Decoder {
    max_message: usize,
    /// A frame that isn't all there yet.
    partial: Vec<u8>,
    /// A message still missing its last fragment: its kind, and the bytes so
    /// far.
    message: Option<(bool, Vec<u8>)>,
    closed: bool,
}

impl Decoder {
    pub fn new(max_message: usize) -> Self {
        Decoder { max_message, partial: Vec::new(), message: None, closed: false }
    }

    /// Bytes held for this client between reads.
    #[cfg(test)]
    fn held(&self) -> usize {
        self.partial.capacity() + self.message.as_ref().map_or(0, |(_, m)| m.capacity())
    }

    /// Take in `data` (which is unmasked in place) and hand each thing it
    /// completes to `sink`, in order. After an error, or a close from the
    /// client, nothing more is read.
    pub fn feed(
        &mut self,
        data: &mut [u8],
        mut sink: impl FnMut(Incoming<'_>) -> Then,
    ) -> Result<(), FrameError> {
        if self.closed {
            return Ok(());
        }
        if self.partial.is_empty() {
            let used = self.frames(data, &mut sink)?;
            if !self.closed && used < data.len() {
                self.partial.extend_from_slice(&data[used..]);
            }
        } else {
            let mut buf = std::mem::take(&mut self.partial);
            buf.extend_from_slice(data);
            let used = self.frames(&mut buf, &mut sink)?;
            if !self.closed && used < buf.len() {
                if used > 0 {
                    buf.drain(..used);
                    buf.shrink_to(MAX_CLIENT_HEADER);
                }
                self.partial = buf;
            }
        }
        Ok(())
    }

    /// Work through the whole frames at the front of `buf`. How many bytes
    /// they were.
    fn frames(
        &mut self,
        buf: &mut [u8],
        sink: &mut impl FnMut(Incoming<'_>) -> Then,
    ) -> Result<usize, FrameError> {
        let mut at = 0;
        while let Some(h) = parse_header(&buf[at..], self.max_message).inspect_err(|_| self.closed = true)? {
            let from = at + h.header_len;
            let Some(payload) = buf.get_mut(from..from + h.payload_len) else {
                break;
            };
            unmask(payload, h.mask);
            at = from + h.payload_len;
            match self.frame(h, payload, sink) {
                Ok(Then::GoOn) => {}
                Ok(Then::Pause) => break,
                Ok(Then::Stop) => {
                    self.closed = true;
                    break;
                }
                Err(e) => {
                    self.closed = true;
                    return Err(e);
                }
            }
        }
        Ok(at)
    }

    /// One whole, unmasked frame.
    fn frame(
        &mut self,
        h: Header,
        payload: &[u8],
        sink: &mut impl FnMut(Incoming<'_>) -> Then,
    ) -> Result<Then, FrameError> {
        match h.opcode {
            0x8 => {
                match payload {
                    [] => {}
                    [_] => return Err(FrameError::Protocol("close frame of one byte")),
                    [a, b, reason @ ..] => {
                        if !valid_close_code(u16::from_be_bytes([*a, *b])) {
                            return Err(FrameError::Protocol("invalid close code"));
                        }
                        if std::str::from_utf8(reason).is_err() {
                            return Err(FrameError::NotUtf8);
                        }
                    }
                }
                sink(Incoming::Close(payload));
                Ok(Then::Stop)
            }
            0x9 => Ok(sink(Incoming::Ping(payload))),
            0xa => Ok(sink(Incoming::Pong(payload))),
            0x0 => {
                let Some((_, so_far)) = &mut self.message else {
                    return Err(FrameError::Protocol("continuation of nothing"));
                };
                if so_far.len() + payload.len() > self.max_message {
                    return Err(FrameError::TooBig);
                }
                so_far.extend_from_slice(payload);
                if !h.fin {
                    return Ok(sink(Incoming::Fragment(payload.len())));
                }
                let (binary, data) = self.message.take().expect("checked above");
                Self::whole(&data, binary, sink)
            }
            _ => {
                if self.message.is_some() {
                    return Err(FrameError::Protocol("message inside a fragmented one"));
                }
                let binary = h.opcode == 0x2;
                if h.fin {
                    return Self::whole(payload, binary, sink);
                }
                self.message = Some((binary, payload.to_vec()));
                Ok(sink(Incoming::Fragment(payload.len())))
            }
        }
    }

    fn whole(
        data: &[u8],
        binary: bool,
        sink: &mut impl FnMut(Incoming<'_>) -> Then,
    ) -> Result<Then, FrameError> {
        if !binary && std::str::from_utf8(data).is_err() {
            return Err(FrameError::NotUtf8);
        }
        Ok(sink(Incoming::Message { data, binary }))
    }
}

/// The header of an unfragmented server frame (never masked): the bytes, and
/// how many of them count.
pub fn frame_header(opcode: Opcode, payload_len: usize) -> ([u8; 10], usize) {
    let mut h = [0u8; 10];
    h[0] = 0x80 | opcode as u8;
    match payload_len {
        n @ 0..=125 => {
            h[1] = n as u8;
            (h, 2)
        }
        n @ 126..=0xffff => {
            h[1] = 126;
            h[2..4].copy_from_slice(&(n as u16).to_be_bytes());
            (h, 4)
        }
        n => {
            h[1] = 127;
            h[2..10].copy_from_slice(&(n as u64).to_be_bytes());
            (h, 10)
        }
    }
}

/// A whole server frame in one piece: acks, pongs, closes, and anything else
/// that goes to one connection only.
pub fn frame(opcode: Opcode, payload: &[u8]) -> Vec<u8> {
    let (h, n) = frame_header(opcode, payload.len());
    let mut out = Vec::with_capacity(n + payload.len());
    out.extend_from_slice(&h[..n]);
    out.extend_from_slice(payload);
    out
}

/// A close frame. `reason` is cut to what a control frame holds.
pub fn close_frame(code: u16, reason: &str) -> Vec<u8> {
    let mut end = reason.len().min(123);
    while !reason.is_char_boundary(end) {
        end -= 1;
    }
    let mut payload = Vec::with_capacity(2 + end);
    payload.extend_from_slice(&code.to_be_bytes());
    payload.extend_from_slice(&reason.as_bytes()[..end]);
    frame(Opcode::Close, &payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// What a client puts on the wire.
    fn client(first: u8, payload: &[u8], mask: [u8; 4]) -> Vec<u8> {
        let mut out = vec![first];
        match payload.len() {
            n @ 0..=125 => out.push(0x80 | n as u8),
            n @ 126..=0xffff => {
                out.push(0x80 | 126);
                out.extend_from_slice(&(n as u16).to_be_bytes());
            }
            n => {
                out.push(0x80 | 127);
                out.extend_from_slice(&(n as u64).to_be_bytes());
            }
        }
        out.extend_from_slice(&mask);
        out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        out
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Got {
        Message(Vec<u8>, bool),
        Ping(Vec<u8>),
        Pong(Vec<u8>),
        Close(Vec<u8>),
        Fragment(usize),
    }
    fn own(i: Incoming<'_>) -> Got {
        match i {
            Incoming::Message { data, binary } => Got::Message(data.to_vec(), binary),
            Incoming::Ping(p) => Got::Ping(p.to_vec()),
            Incoming::Pong(p) => Got::Pong(p.to_vec()),
            Incoming::Close(c) => Got::Close(c.to_vec()),
            Incoming::Fragment(n) => Got::Fragment(n),
        }
    }
    fn read(chunks: &[&[u8]]) -> (Vec<Got>, Result<(), FrameError>, Decoder) {
        let mut d = Decoder::new(64 * 1024);
        let mut got = Vec::new();
        for c in chunks {
            let r = d.feed(&mut c.to_vec(), |i| {
                got.push(own(i));
                Then::GoOn
            });
            if r.is_err() {
                return (got, r, d);
            }
        }
        (got, Ok(()), d)
    }
    const M: [u8; 4] = [0x37, 0xfa, 0x21, 0x3d];

    #[test]
    fn reads_the_rfcs_own_example_and_holds_nothing_after() {
        // RFC 6455, 5.7: a single-frame masked text message, "Hello".
        let wire = [0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58];
        let (got, r, d) = read(&[&wire]);
        assert_eq!(r, Ok(()));
        assert_eq!(got, [Got::Message(b"Hello".to_vec(), false)]);
        assert_eq!(d.held(), 0);
    }

    #[test]
    fn several_frames_in_one_read_and_one_frame_over_several() {
        let mut wire = client(0x81, b"{\"op\":1}", M);
        wire.extend(client(0x89, b"hi", M));
        wire.extend(client(0x82, &[1, 2, 3], M));
        let want = [
            Got::Message(b"{\"op\":1}".to_vec(), false),
            Got::Ping(b"hi".to_vec()),
            Got::Message(vec![1, 2, 3], true),
        ];
        assert_eq!(read(&[&wire]).0, want);
        let bytes: Vec<&[u8]> = wire.chunks(1).collect();
        let (got, r, d) = read(&bytes);
        assert_eq!((got.as_slice(), r), (want.as_slice(), Ok(())));
        assert_eq!(d.partial.len(), 0);
    }

    #[test]
    fn joins_fragments_with_control_frames_in_between() {
        let wire = [
            client(0x01, b"{\"op\"", M),
            client(0x8a, b"", M),
            client(0x00, b":", M),
            client(0x89, b"x", M),
            client(0x80, b"1}", M),
        ]
        .concat();
        assert_eq!(
            read(&[&wire]).0,
            [
                Got::Fragment(5),
                Got::Pong(vec![]),
                Got::Fragment(1),
                Got::Ping(b"x".to_vec()),
                Got::Message(b"{\"op\":1}".to_vec(), false)
            ]
        );
    }

    #[test]
    fn refuses_what_a_client_may_not_send() {
        let unmasked = [0x81, 0x01, b'x'];
        let cases: Vec<(Vec<u8>, u16)> = vec![
            (unmasked.to_vec(), 1002),
            (client(0xc1, b"x", M), 1002), // a reserved bit: compression was never agreed
            (client(0x83, b"x", M), 1002), // unknown opcode
            (client(0x8b, b"x", M), 1002),
            (client(0x09, b"x", M), 1002),       // fragmented ping
            (client(0x89, &[0; 126], M), 1002),  // ping too long
            (client(0x80, b"x", M), 1002),       // continues nothing
            ([client(0x01, b"a", M), client(0x81, b"b", M)].concat(), 1002),
            (client(0x88, &[3], M), 1002),       // half a close code
            (client(0x88, &1005u16.to_be_bytes(), M), 1002),
            (client(0x88, &999u16.to_be_bytes(), M), 1002),
            (client(0x88, &5000u16.to_be_bytes(), M), 1002),
            (client(0x88, &[0x03, 0xe8, 0xff], M), 1007),
            (client(0x81, &[0xff, 0xfe], M), 1007),
            // A character cut between two fragments is fine; one never finished isn't.
            ([client(0x01, &[0xe2, 0x82], M), client(0x80, b"x", M)].concat(), 1007),
        ];
        for (wire, code) in cases {
            let (_, r, mut d) = read(&[&wire]);
            assert_eq!(r.map_err(FrameError::close_code), Err(code), "{wire:02x?}");
            // Nothing after it is read.
            let mut more = client(0x81, b"late", M);
            assert_eq!(d.feed(&mut more, |_| panic!("read on")), Ok(()));
        }
        let euro = [client(0x01, &[0xe2, 0x82], M), client(0x80, &[0xac], M)].concat();
        assert_eq!(read(&[&euro]).0, [Got::Fragment(2), Got::Message("€".into(), false)]);
    }

    #[test]
    fn refuses_a_length_before_waiting_for_it() {
        // 64 KiB is the most; the header alone of anything longer is enough.
        let ok = client(0x81, &vec![b'a'; 64 * 1024], M);
        assert_eq!(read(&[&ok]).1, Ok(()));
        let mut long = client(0x81, &vec![b'a'; 64 * 1024 + 1], M);
        long.truncate(14);
        assert_eq!(read(&[&long]).1, Err(FrameError::TooBig));
        let huge = [&[0x82, 0xff][..], &u64::MAX.to_be_bytes(), &M].concat();
        assert_eq!(read(&[&huge]).1, Err(FrameError::TooBig));
        // Nor can fragments add up to more.
        let half = vec![b'a'; 40 * 1024];
        let parts = [client(0x01, &half, M), client(0x80, &half, M)].concat();
        assert_eq!(read(&[&parts]).1, Err(FrameError::TooBig));
    }

    #[test]
    fn a_close_ends_it() {
        let said = b"\x0f\xa0bye";
        let wire = [client(0x88, said, M), client(0x81, b"late", M)].concat();
        assert_eq!(read(&[&wire]).0, [Got::Close(said.to_vec())]);
        assert_eq!(read(&[&client(0x88, b"", M)]).0, [Got::Close(vec![])]);
        // As does the caller.
        let mut d = Decoder::new(1024);
        let mut n = 0;
        let mut two = [client(0x81, b"a", M), client(0x81, b"b", M)].concat();
        d.feed(&mut two, |_| {
            n += 1;
            Then::Stop
        })
        .unwrap();
        d.feed(&mut [], |_| panic!("after the end")).unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn a_pause_keeps_the_rest() {
        let wire = [client(0x81, b"a", M), client(0x81, b"b", M), client(0x81, b"c", M)].concat();
        for cut in 0..wire.len() {
            let (mut first, mut rest) = (wire[..cut].to_vec(), wire[cut..].to_vec());
            let mut d = Decoder::new(1024);
            let mut got = Vec::new();
            for data in [&mut first, &mut rest, &mut vec![], &mut vec![]] {
                d.feed(data, |i| {
                    got.push(own(i));
                    Then::Pause
                })
                .unwrap();
            }
            d.feed(&mut [], |i| {
                got.push(own(i));
                Then::GoOn
            })
            .unwrap();
            let want: Vec<Got> = ["a", "b", "c"].map(|t| Got::Message(t.into(), false)).into();
            assert_eq!(got, want, "{cut}");
        }
    }

    #[test]
    fn server_frames_have_the_shortest_header() {
        assert_eq!(frame(Opcode::Text, b"Hello"), [0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f]);
        assert_eq!(frame(Opcode::Text, &[b'a'; 126])[..4], [0x81, 126, 0, 126]);
        assert_eq!(frame(Opcode::Text, &vec![b'a'; 65535])[..4], [0x81, 126, 0xff, 0xff]);
        assert_eq!(frame(Opcode::Text, &vec![b'a'; 65536])[..10], [0x81, 127, 0, 0, 0, 0, 0, 1, 0, 0]);
        assert_eq!(close_frame(4008, "rate limited")[..4], [0x88, 14, 0x0f, 0xa8]);
        let long = "é".repeat(100);
        let c = close_frame(1000, &long);
        assert!(c.len() <= 2 + 125 && std::str::from_utf8(&c[4..]).is_ok());
    }

    proptest! {
        // Whatever arrives, however it is cut up: no panic, the same answer as
        // in one piece, and never more held than one frame and one message.
        #[test]
        fn any_bytes_in_any_pieces(wire in proptest::collection::vec(any::<u8>(), 0..400), cuts in proptest::collection::vec(1usize..40, 0..40)) {
            let whole = read(&[&wire]);
            let mut pieces = Vec::new();
            let mut rest = wire.as_slice();
            for c in cuts {
                let n = c.min(rest.len());
                pieces.push(&rest[..n]);
                rest = &rest[n..];
            }
            pieces.push(rest);
            let cut = read(&pieces);
            prop_assert_eq!(&whole.0, &cut.0);
            prop_assert_eq!(whole.1, cut.1);
            prop_assert!(cut.2.held() <= 4 * (64 * 1024 + MAX_CLIENT_HEADER));
        }

        #[test]
        fn valid_messages_come_through(msgs in proptest::collection::vec(("[ -~é€😀]{0,300}", any::<[u8; 4]>(), 1usize..6), 0..8), cut in 1usize..50) {
            let mut wire = Vec::new();
            for (text, mask, parts) in &msgs {
                let b = text.as_bytes();
                let size = b.len().div_ceil(*parts).max(1);
                let mut pieces: Vec<&[u8]> = b.chunks(size).collect();
                if pieces.is_empty() { pieces.push(&[]); }
                let last = pieces.len() - 1;
                for (i, p) in pieces.iter().enumerate() {
                    let first = if i == 0 { 0x01 } else { 0x00 } | if i == last { 0x80 } else { 0 };
                    wire.extend(client(first, p, *mask));
                }
            }
            let want: Vec<Got> = msgs.iter().map(|(t, ..)| Got::Message(t.as_bytes().to_vec(), false)).collect();
            let pieces: Vec<&[u8]> = wire.chunks(cut).collect();
            let (mut got, r, d) = read(&pieces);
            got.retain(|g| !matches!(g, Got::Fragment(_)));
            prop_assert_eq!(r, Ok(()));
            prop_assert_eq!(got, want);
            prop_assert_eq!(d.partial.len(), 0);
        }
    }
}
