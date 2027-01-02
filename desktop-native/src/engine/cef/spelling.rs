//! The red lines under wrong words. Chromium loads the words of a language from Google, and this app talks to its server
//! only. So the package brings them along for English, where the lists are small and free. Whoever uses their computer in
//! another language gets no red lines.

use serde_json::{Value, json};
use std::path::Path;
use std::{env, fs, io};

/// The kinds of English, and the file in which Chromium looks for the words of each: pack/linux/get-cef.sh gets them.
const ENGLISH: [(&str, &str); 4] =
    [("en-US", "en-US-10-1.bdic"), ("en-GB", "en-GB-10-1.bdic"), ("en-CA", "en-CA-10-1.bdic"), ("en-AU", "en-AU-10-1.bdic")];
/// Both here and there.
const FOLDER: &str = "Dictionaries";

/// Lays the words for this language where Chromium looks for them. Gives the language they are for, unless there are none.
pub fn bring_words(root: &Path, language: &str) -> io::Result<Option<&'static str>> {
    let Some((language, file)) = words_for(language) else { return Ok(None) };
    let words = fs::read(env::current_exe()?.with_file_name(FOLDER).join(file))?;
    let (folder, unfinished) = (root.join(FOLDER), root.join("words"));
    // Chromium throws away words that it can't read, and asks Google for new ones.
    if fs::read(folder.join(file)).is_ok_and(|its| its == words) {
        return Ok(Some(language));
    }
    fs::create_dir_all(&folder)?;
    fs::write(&unfinished, words)?;
    fs::rename(unfinished, folder.join(file))?;
    Ok(Some(language))
}

/// Like Chromium, which takes American words for every other kind of English.
fn words_for(language: &str) -> Option<(&'static str, &'static str)> {
    let is_english = language.split('-').next() == Some("en");
    is_english.then(|| *ENGLISH.iter().find(|(name, _)| *name == language).unwrap_or(&ENGLISH[0]))
}

/// What Chromium's preferences say about it: group, name and value.
pub fn preferences(language: Option<&str>) -> [(&'static str, &'static str, Value); 3] {
    [
        ("browser", "enable_spellchecking", json!(language.is_some())),
        ("spellcheck", "dictionaries", json!(language.as_slice())),
        // Without this Chromium would choose a language itself at its very first start.
        ("spellcheck", "dictionary", json!("")),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn there_are_words_for_english_only() {
        for (language, is) in [("en-US", Some("en-US")), ("en-GB", Some("en-GB")), ("en-NZ", Some("en-US")), ("en", Some("en-US")), ("de-DE", None), ("enm", None)] {
            assert_eq!(words_for(language).map(|(language, _)| language), is, "{language}");
        }
    }

    #[test]
    fn without_words_chromium_looks_for_none() {
        assert_eq!(preferences(Some("en-GB"))[1].2, json!(["en-GB"]));
        assert_eq!(preferences(None).map(|(_, _, value)| value), [json!(false), json!([]), json!("")]);
    }
}
