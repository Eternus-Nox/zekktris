//! What a client sends: as it comes, or once it has been read.

use bytes::{Bytes, BytesMut};
use http_body_util::BodyExt as _;
use hyper::body::{Body, Frame, Incoming, SizeHint};
use std::pin::{Pin, pin};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::time::timeout;

/// An answer may be there before all of an upload is. Whoever sends it hears
/// that only if the rest is still taken for a moment: as long, and as much, as
/// Node itself does.
const REST: Duration = Duration::from_millis(500);
const MOST_REST: usize = 64 * 1024 * 1024;

/// Why there isn't all of it.
pub enum Incomplete {
    TooLong,
    BrokenOff,
}

/// All of it in one piece, and no more than `most` bytes.
pub async fn all_of(body: impl Body<Data = Bytes>, most: usize) -> Result<Bytes, Incomplete> {
    all_while(body, |length| if length > most { Err(Incomplete::TooLong) } else { Ok(()) }).await
}

/// The same, as long as nothing is said against so many bytes. They are copied:
/// each piece keeps the whole buffer that it was read into, and from somebody who
/// sends one byte at a time that would be 8 KB for each of them.
pub async fn all_while<Why: From<Incomplete>>(body: impl Body<Data = Bytes>, mut may_be: impl FnMut(usize) -> Result<(), Why>) -> Result<Bytes, Why> {
    let (mut body, mut all) = (pin!(body), BytesMut::new());
    while let Some(frame) = body.frame().await {
        let Ok(piece) = frame.map_err(|_| Incomplete::BrokenOff)?.into_data() else { continue };
        may_be(all.len() + piece.len())?;
        all.extend_from_slice(&piece);
    }
    Ok(all.freeze())
}

pub struct Upload(Rest);

enum Rest {
    Coming(Incoming),
    Read(Bytes),
    Nothing,
}

impl Upload {
    pub fn new(body: Incoming) -> Upload {
        Upload(Rest::Coming(body))
    }

    pub fn read(body: Bytes) -> Upload {
        Upload(if body.is_empty() { Rest::Nothing } else { Rest::Read(body) })
    }

    pub fn none() -> Upload {
        Upload(Rest::Nothing)
    }
}

impl Body for Upload {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        if let Rest::Coming(body) = &mut self.0 {
            return Pin::new(body).poll_frame(cx);
        }
        Poll::Ready(match std::mem::replace(&mut self.0, Rest::Nothing) {
            Rest::Read(body) => Some(Ok(Frame::data(body))),
            _ => None,
        })
    }

    fn is_end_stream(&self) -> bool {
        match &self.0 {
            Rest::Coming(body) => body.is_end_stream(),
            Rest::Read(_) => false,
            Rest::Nothing => true,
        }
    }

    fn size_hint(&self) -> SizeHint {
        match &self.0 {
            Rest::Coming(body) => body.size_hint(),
            Rest::Read(body) => SizeHint::with_exact(body.len() as u64),
            Rest::Nothing => SizeHint::with_exact(0),
        }
    }
}

/// Nobody wants more of it.
impl Drop for Upload {
    fn drop(&mut self) {
        let Rest::Coming(mut body) = std::mem::replace(&mut self.0, Rest::Nothing) else { return };
        if body.is_end_stream() {
            return;
        }
        tokio::spawn(async move {
            let mut left = MOST_REST;
            let rest = async {
                while let Some(Ok(frame)) = body.frame().await {
                    let Some(l) = left.checked_sub(frame.data_ref().map_or(0, Bytes::len)) else { break };
                    left = l;
                }
            };
            timeout(REST, rest).await.ok();
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// Comes one byte at a time, each in a buffer that is known to be gone.
    struct Drops {
        left: Vec<u8>,
        breaks_off: bool,
        buffers: Arc<()>,
        most_at_once: usize,
    }

    struct Buffer([u8; 1], #[allow(dead_code)] Arc<()>);

    impl AsRef<[u8]> for Buffer {
        fn as_ref(&self) -> &[u8] {
            &self.0
        }
    }

    impl Body for Drops {
        type Data = Bytes;
        type Error = ();

        fn poll_frame(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, ()>>> {
            self.most_at_once = self.most_at_once.max(Arc::strong_count(&self.buffers) - 1);
            Poll::Ready(match self.left.pop() {
                Some(byte) => Some(Ok(Frame::data(Bytes::from_owner(Buffer([byte], self.buffers.clone()))))),
                None => self.breaks_off.then_some(Err(())),
            })
        }
    }

    fn drops(text: &str) -> Drops {
        Drops { left: text.bytes().rev().collect(), breaks_off: false, buffers: Arc::default(), most_at_once: 0 }
    }

    #[tokio::test]
    async fn keeps_what_came_and_not_the_buffers_it_came_in() {
        let mut body = drops("Zekktris");
        assert_eq!(all_of(&mut body, 8).await.ok().unwrap(), "Zekktris");
        assert_eq!(body.most_at_once, 0);
        assert!(matches!(all_of(drops("Zekktris"), 7).await, Err(Incomplete::TooLong)));
        assert!(matches!(all_of(Drops { breaks_off: true, ..drops("Zekk") }, 8).await, Err(Incomplete::BrokenOff)));
        assert!(all_of(drops(""), 0).await.ok().unwrap().is_empty());
    }
}
