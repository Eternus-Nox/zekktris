//! Words that a message hides, ||like these||: in the apps they lie under a fog.
//! Where only a line of the message is shown, they are left out. Which ones they
//! are is decided as in packages/shared/src/hiddenText.ts.

use memchr::{memchr, memchr2, memmem};
use std::borrow::Cow;

const BARS: &[u8] = b"||";
const FENCE: &[u8] = b"```";

pub fn without_hidden(text: &str) -> Cow<'_, str> {
    let bytes = text.as_bytes();
    let (mut shown, mut read, mut at) = (String::new(), 0, 0);
    while let Some(next) = memchr2(b'`', b'|', &bytes[at..]).map(|n| at + n) {
        if let Some(behind) = past_code(bytes, next) {
            at = behind;
        } else if !bytes[next..].starts_with(BARS) {
            at = next + 1;
        } else {
            // Something besides spaces, line ends and bars has to stand between them.
            let words = next + BARS.len();
            let Some(first) = bytes[words..].iter().position(|byte| !b" \t\n\r|".contains(byte)) else { break };
            // Nothing further on can end either.
            let Some(end) = memmem::find(&bytes[words + first..], BARS) else { break };
            shown.push_str(&text[read..next]);
            shown.push_str("[hidden]");
            read = words + first + end + BARS.len();
            at = read;
        }
    }
    if read == 0 {
        return Cow::Borrowed(text);
    }
    shown.push_str(&text[read..]);
    Cow::Owned(shown)
}

/// Bars in code are bars: where the code ends that begins there.
fn past_code(bytes: &[u8], at: usize) -> Option<usize> {
    let code = &bytes[at..];
    if code.starts_with(FENCE)
        && let Some(end) = memmem::find(&code[FENCE.len()..], FENCE)
    {
        return Some(at + 2 * FENCE.len() + end);
    }
    if code[0] != b'`' || code.len() < 3 || code[1] == b'`' {
        return None;
    }
    memchr(b'`', &code[2..]).map(|end| at + 2 + end + 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn leaves_out_what_the_apps_hide() {
        let cases: Vec<(String, String)> = serde_json::from_str(include_str!("../../../../packages/shared/test/hidden-text.json")).unwrap();
        assert!(cases.len() > 25);
        for (text, shown) in cases {
            assert_eq!(without_hidden(&text), shown, "{text:?}");
        }
    }

    #[test]
    fn is_quick_with_a_text_made_to_take_long() {
        for (piece, times) in [("|| ", 40_000), ("||a ", 40_001), ("`", 100_001), ("``` ", 30_001), ("||`a", 30_000)] {
            let text = piece.repeat(times);
            let began = Instant::now();
            without_hidden(&text);
            assert!(began.elapsed() < Duration::from_secs(1), "{piece:?}");
        }
    }
}
