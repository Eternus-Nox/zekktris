//! What the program asks of the system. Each system has a file with the same functions.

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
pub use mac::*;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::*;

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
compile_error!("the program doesn't know this system yet: src/system/ has no file for it");

/// The first line or the question itself is set in bold, the rest stands below.
fn split(text: &str) -> (&str, &str) {
    let text = text.trim();
    let line = text.find('\n').unwrap_or(text.len());
    let question = text.find("? ").map_or(text.len(), |at| at + 1);
    let (first, rest) = text.split_at(line.min(question));
    (first, rest.trim())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_question_is_set_apart_from_the_rest() {
        for (text, question, rest) in [
            ("Delete this message?", "Delete this message?", ""),
            ("Delete the event \"x\"? This cannot be undone.", "Delete the event \"x\"?", "This cannot be undone."),
            ("Two lines\nSecond? Yes.", "Two lines", "Second? Yes."),
            ("  No question. Two sentences.  ", "No question. Two sentences.", ""),
            ("", "", ""),
        ] {
            assert_eq!(split(text), (question, rest), "{text}");
        }
    }
}
