//! Words that nobody may call themselves or others by, nor write in a server
//! (apps/api/src/services/security.ts and lib/text.ts).

use crate::names::{is_part_of_a_word, without_the_invisible};
use crate::refusal::{Refusal, bad_request};
use icu_normalizer::ComposingNormalizerBorrowed;
use memchr::memmem::Finder;
use std::ops::Range;
use zk_core::db::{Connection, Failed, Query};
use zk_core::row;

/// Each in one case.
#[derive(Default)]
pub struct Words(Vec<String>);

impl Words {
    pub fn new(words: impl IntoIterator<Item = String>) -> Words {
        Words(words.into_iter().map(|word| in_one_case(&word)).collect())
    }

    /// The first of them in a text, in small letters: whole and in any case,
    /// also if something invisible is hidden in it, or fancy letters.
    fn first_in(&self, text: &str) -> Option<String> {
        self.first_as_written(text).or_else(|| self.first_as_written(&in_plain_letters(text)))
    }

    pub fn first_as_written(&self, text: &str) -> Option<String> {
        let in_one_case = in_one_case(text);
        let first = self.0.iter().filter_map(|word| whole(&in_one_case, word)).min_by_key(|at| at.start)?;
        let [before, length] = [&in_one_case[..first.start], &in_one_case[first]].map(|part| part.chars().count());
        Some(text.chars().skip(before).take(length).collect::<String>().to_lowercase())
    }
}

/// Where a phrase stands first in a text with no letter right before or after
/// it. Both are in one case.
pub fn whole(text: &str, phrase: &str) -> Option<Range<usize>> {
    let (finder, mut from) = (Finder::new(phrase), 0);
    loop {
        let start = from + finder.find(&text.as_bytes()[from..])?;
        let end = start + phrase.len();
        let next = text[start..].chars().next()?;
        if !text[..start].ends_with(is_part_of_a_word) && !text[end..].starts_with(is_part_of_a_word) {
            return Some(start..end);
        }
        from = start + next.len_utf8();
    }
}

/// Small and capital letters are the same in it. It has as many as before.
pub fn in_one_case(text: &str) -> String {
    if text.is_ascii() { text.to_ascii_lowercase() } else { text.chars().map(either_case).collect() }
}

fn in_plain_letters(text: &str) -> String {
    // Twice: some letters become an invisible one.
    without_the_invisible(&ComposingNormalizerBorrowed::new_nfkc().normalize(&without_the_invisible(text)))
}

/// The same for a small and a capital letter, in the way of a regular
/// expression of JavaScript with the flags i and u.
fn either_case(c: char) -> char {
    /// Unless that takes more than one.
    fn only(mut letters: impl Iterator<Item = char>, or: char) -> char {
        letters.next().filter(|_| letters.next().is_none()).unwrap_or(or)
    }
    match c {
        // The i without a dot is a letter of its own.
        'ı' => c,
        // Each of these is there twice.
        '\u{1FD3}' => '\u{390}',
        '\u{1FE3}' => '\u{3B0}',
        '\u{FB05}' => '\u{FB06}',
        _ => {
            let capital = only(c.to_uppercase(), c);
            only(capital.to_lowercase(), capital)
        }
    }
}

row! {
    struct Listed { word: String }
}

/// None if the owner of the site switched that off.
const LISTED: Query = Query {
    name: "words for no name",
    sql: "
SELECT word FROM security_banned_words WHERE coalesce((SELECT word_filter_enabled FROM security_config LIMIT 1), true)
ORDER BY severity = 'watch', word",
};

async fn listed(db: &Connection) -> Result<Words, Failed> {
    let listed: Vec<Listed> = db.all(&LISTED, []).await?;
    Ok(Words::new(listed.into_iter().map(|l| l.word)))
}

/// `otherwise` is said to whoever chose such a name.
pub async fn must_be_decent(db: &Connection, name: &str, otherwise: &str) -> Result<(), Refusal> {
    if listed(db).await?.first_in(name).is_some() { Err(bad_request(otherwise)) } else { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::names::tests::vectors;
    use serde_json::Value;
    use sha2::{Digest as _, Sha256};
    use std::collections::HashMap;
    use zk_core::js;

    #[test]
    fn finds_what_node_finds() {
        let vectors = vectors();
        for of in vectors["found"].as_array().unwrap() {
            let words = Words::new(of[0].as_array().unwrap().iter().map(|w| w.as_str().unwrap().to_owned()));
            for sample in of[1].as_array().unwrap() {
                let text = sample[0].as_str().unwrap();
                assert_eq!(words.first_in(text).as_deref(), sample[1].as_str(), "{} in {text:?}", of[0]);
            }
        }
    }

    #[test]
    fn finds_the_phrases_that_node_finds() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/vectors/texts.json")).unwrap();
        for case in vectors["phrases"].as_array().unwrap() {
            let [text, phrase] = [0, 1].map(|n| case[n].as_str().unwrap());
            assert_eq!(whole(&in_one_case(text), &in_one_case(js::trim(phrase))).is_some(), case[2], "{phrase:?} in {text:?}");
        }
    }

    #[test]
    fn looks_on_where_one_is_part_of_another() {
        for (text, phrase, at) in [("xa a a", "a a", Some(3)), ("aaa aa", "aa", Some(4)), ("ab ab", "ab ab", Some(0)), ("éa a", "a", Some(4)), ("aa", "a", None), ("a", "", None)] {
            assert_eq!(whole(text, phrase).map(|at| at.start), at, "{phrase:?} in {text:?}");
        }
        // Whether something is a letter doesn't depend on its case.
        assert_eq!(('\0'..=char::MAX).find(|c| is_part_of_a_word(*c) != is_part_of_a_word(either_case(*c))), None);
    }

    #[test]
    fn takes_the_same_letters_for_the_same() {
        let vectors = vectors();
        let mut node: HashMap<char, usize> = HashMap::new();
        for (i, same) in vectors["same_letter"].as_array().unwrap().iter().enumerate() {
            node.extend(same.as_str().unwrap().chars().map(|c| (c, i)));
        }
        let mut ours: HashMap<char, Vec<char>> = HashMap::new();
        for c in '\0'..=char::MAX {
            ours.entry(either_case(c)).or_default().push(c);
        }
        let mut wrong = Vec::new();
        for same in ours.values().filter(|same| same.len() > 1) {
            // Letters that are newer than Node are in none of its lists.
            let of: Vec<_> = same.iter().filter_map(|c| node.remove(c)).collect();
            if of.windows(2).any(|w| w[0] != w[1]) || of.len() == 1 {
                wrong.push(same.clone());
            }
        }
        assert!(wrong.is_empty() && node.is_empty(), "together only here: {wrong:?}, only in Node: {node:?}");
    }

    #[test]
    fn makes_plain_letters_of_all_that_node_does() {
        let vectors = vectors();
        let ends: Vec<u32> = vectors["characters"]["unassigned"].as_array().unwrap().iter().map(|n| n.as_u64().unwrap() as u32).collect();
        let mut all = Sha256::new();
        for c in ('\0'..=char::MAX).filter(|c| !ends.chunks(2).any(|s| (s[0]..=s[1]).contains(&(*c as u32)))) {
            all.update(in_plain_letters(c.encode_utf8(&mut [0; 4])));
            all.update("\n");
        }
        let hash: String = all.finalize().iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hash, vectors["plain"].as_str().unwrap());
    }
}
