//! What is large on its way to somebody, in pieces: few of them wait in memory
//! for a slow connection.

use bytes::Bytes;
use hyper::body::{Body, Frame, SizeHint};
use hyper::header::HeaderValue;
use std::io::{self, ErrorKind};
use std::path::Path;
use std::pin::Pin;
use std::task::{Context, Poll, ready};
use tokio::fs::File;
use tokio::io::{AsyncRead as _, ReadBuf};
use tokio::sync::mpsc::Receiver;
use zk_core::js;

const PIECE: usize = 64 * 1024;

pub struct Download {
    pub pieces: Pieces,
    pub kind: HeaderValue,
    /// Whether a browser may show it, and its name.
    pub disposition: HeaderValue,
}

pub enum Pieces {
    Of { file: File, left: u64 },
    /// Made on the way. An empty one says that this was all: if none comes, who
    /// made them has given up, and nobody is to take that for the whole.
    Made { first: Option<Vec<u8>>, others: Receiver<Vec<u8>> },
}

impl Download {
    /// `None`: there is no such file.
    pub async fn open(path: &Path, name: &str, kind: &str) -> Option<Download> {
        let file = File::open(path).await.ok()?;
        let about = file.metadata().await.ok().filter(|m| m.is_file())?;
        let shown = HeaderValue::from_str(kind).ok().filter(|_| may_be_shown(kind));
        let how = if shown.is_some() { "inline" } else { "attachment" };
        Some(Download {
            pieces: Pieces::Of { file, left: about.len() },
            kind: shown.unwrap_or(HeaderValue::from_static("application/octet-stream")),
            disposition: HeaderValue::from_str(&format!("{how}; {}", named(name))).ok()?,
        })
    }
}

/// In a page of ours, where a script could do whatever the person can: so
/// neither HTML nor SVG.
fn may_be_shown(kind: &str) -> bool {
    let kind = kind.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    match kind.split_once('/') {
        Some(("image", kind)) => matches!(kind, "png" | "jpeg" | "jpg" | "gif" | "webp" | "avif"),
        Some(("audio", kind)) => matches!(kind, "mpeg" | "mp3" | "mp4" | "ogg" | "webm" | "wav" | "x-wav" | "aac" | "flac"),
        Some(("video", kind)) => matches!(kind, "mp4" | "webm" | "quicktime"),
        _ => matches!(kind.as_str(), "application/pdf" | "text/plain"),
    }
}

/// For browsers of every age (https://www.rfc-editor.org/rfc/rfc6266).
fn named(name: &str) -> String {
    let name = name.replace(|c| matches!(c, '\0'..='\x1f' | '"' | '\\'), "_");
    let mut plain = String::new();
    for c in name.chars() {
        match c {
            ' '..='~' => plain.push(c),
            _ => plain.extend(std::iter::repeat_n('_', c.len_utf16())),
        }
    }
    if plain == name {
        return format!("filename=\"{plain}\"");
    }
    let whole = js::encode_component(&name).replace('\'', "%27").replace('(', "%28").replace(')', "%29").replace('*', "%2A");
    format!("filename=\"{plain}\"; filename*=UTF-8''{whole}")
}

impl Body for Pieces {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<io::Result<Frame<Bytes>>>> {
        let (file, left) = match &mut *self {
            Pieces::Of { file, left } => (file, left),
            Pieces::Made { first, others } => {
                let next = if first.is_some() { first.take() } else { ready!(others.poll_recv(cx)) };
                return Poll::Ready(match next {
                    Some(end) if end.is_empty() => None,
                    Some(piece) => Some(Ok(Frame::data(piece.into()))),
                    None => Some(Err(ErrorKind::UnexpectedEof.into())),
                });
            }
        };
        if *left == 0 {
            return Poll::Ready(None);
        }
        let mut piece = vec![0; PIECE.min(usize::try_from(*left).unwrap_or(PIECE))];
        let mut read = ReadBuf::new(&mut piece);
        ready!(Pin::new(file).poll_read(cx, &mut read))?;
        let size = read.filled().len();
        if size == 0 {
            return Poll::Ready(Some(Err(ErrorKind::UnexpectedEof.into())));
        }
        piece.truncate(size);
        *left -= size as u64;
        Poll::Ready(Some(Ok(Frame::data(piece.into()))))
    }

    fn is_end_stream(&self) -> bool {
        matches!(self, Pieces::Of { left: 0, .. })
    }

    fn size_hint(&self) -> SizeHint {
        if let Pieces::Of { left, .. } = self { SizeHint::with_exact(*left) } else { SizeHint::default() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt as _;
    use tokio::sync::mpsc;

    #[test]
    fn says_what_it_is_called() {
        for (name, said) in [
            ("a.png", r#"filename="a.png""#),
            ("it's (1).pdf", r#"filename="it's (1).pdf""#),
            ("say \"hi\"\\\r\n.png", r#"filename="say _hi____.png""#),
            ("ü🌷 (1)*.png", "filename=\"___ (1)*.png\"; filename*=UTF-8''%C3%BC%F0%9F%8C%B7%20%281%29%2A.png"),
        ] {
            assert_eq!(named(name), said);
        }
    }

    #[test]
    fn shows_nothing_that_can_do_something() {
        for kind in ["image/png", "Text/Plain; charset=latin1", "video/quicktime", "application/pdf"] {
            assert!(may_be_shown(kind), "{kind}");
        }
        for kind in ["", "image/svg+xml", "text/html", "image", "png", "application/javascript", "text/xml", "image/png/x", "image/ png"] {
            assert!(!may_be_shown(kind), "{kind}");
        }
    }

    #[tokio::test]
    async fn sends_all_of_it_and_no_more() {
        let path = std::env::temp_dir().join(zk_core::random::hex());
        let bytes: Vec<u8> = (0..300_000u32).map(|n| (n % 251) as u8).collect();
        std::fs::write(&path, &bytes).unwrap();
        let open = async || Download::open(&path, "a", "").await.unwrap().pieces;
        assert_eq!(open().await.size_hint().exact(), Some(300_000));
        assert_eq!(open().await.collect().await.unwrap().to_bytes(), bytes);
        // It becomes shorter meanwhile.
        let shorter = open().await;
        std::fs::write(&path, &bytes[..100_000]).unwrap();
        assert_eq!(shorter.collect().await.unwrap_err().kind(), ErrorKind::UnexpectedEof);
        std::fs::remove_file(&path).unwrap();
        assert!(Download::open(&path, "a", "").await.is_none());
        assert!(Download::open(path.parent().unwrap(), "a", "").await.is_none());
    }

    #[tokio::test]
    async fn what_is_made_on_the_way_says_when_it_was_all() {
        for (pieces, whole) in [(&["b", "c", ""][..], Some("abc")), (&[""], Some("a")), (&["b"], None), (&[], None)] {
            let (out, others) = mpsc::channel(3);
            for piece in pieces {
                out.send(Vec::from(*piece)).await.unwrap();
            }
            drop(out);
            let made = Pieces::Made { first: Some(b"a".into()), others };
            assert!(!made.is_end_stream());
            assert_eq!(made.size_hint().exact(), None);
            assert_eq!(made.collect().await.ok().map(|all| all.to_bytes()), whole.map(Bytes::from));
        }
    }
}
