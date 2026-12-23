//! What a client sends.

use bytes::Bytes;
use http_body_util::BodyExt as _;
use hyper::body::{Body, Frame, Incoming, SizeHint};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::time::timeout;

/// An answer may be there before all of an upload is. Whoever sends it hears
/// that only if the rest is still taken for a moment: as long, and as much, as
/// Node itself does.
const REST: Duration = Duration::from_millis(500);
const MOST_REST: usize = 64 * 1024 * 1024;

pub struct Upload(Option<Incoming>);

impl Upload {
    pub fn new(body: Incoming) -> Upload {
        Upload(Some(body))
    }

    pub fn none() -> Upload {
        Upload(None)
    }
}

impl Body for Upload {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        self.0.as_mut().map_or(Poll::Ready(None), |body| Pin::new(body).poll_frame(cx))
    }

    fn is_end_stream(&self) -> bool {
        self.0.as_ref().is_none_or(Body::is_end_stream)
    }

    fn size_hint(&self) -> SizeHint {
        self.0.as_ref().map_or(SizeHint::with_exact(0), Body::size_hint)
    }
}

/// Nobody wants more of it.
impl Drop for Upload {
    fn drop(&mut self) {
        let Some(mut body) = self.0.take().filter(|b| !b.is_end_stream()) else { return };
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
