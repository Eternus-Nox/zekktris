//! Words that nobody may call themselves or others by (apps/api/src/services/
//! security.ts and lib/text.ts).

use crate::names::{is_part_of_a_word, without_the_invisible};
use crate::refusal::{Refusal, bad_request};
use icu_normalizer::ComposingNormalizerBorrowed;
use zk_core::db::{Connection, Failed, Query};
use zk_core::row;

pub struct Words(Vec<Vec<char>>);

impl Words {
    fn new(words: impl IntoIterator<Item = String>) -> Words {
        Words(words.into_iter().map(|word| word.chars().map(either_case).collect()).collect())
    }

    /// The first of them in a text, in small letters: whole and in any case,
    /// also if something invisible is hidden in it, or fancy letters.
    fn first_in(&self, text: &str) -> Option<String> {
        self.first_as_written(text).or_else(|| self.first_as_written(&in_plain_letters(text)))
    }

    fn first_as_written(&self, text: &str) -> Option<String> {
        let text: Vec<char> = text.chars().collect();
        let folded: Vec<char> = text.iter().copied().map(either_case).collect();
        let is_word = |at: usize| text.get(at).copied().is_some_and(is_part_of_a_word);
        let begins = |at: &usize| *at == 0 || !is_word(at - 1);
        (0..text.len()).filter(begins).find_map(|at| {
            let here = |word: &&Vec<char>| folded[at..].starts_with(word) && !is_word(at + word.len());
            self.0.iter().find(here).map(|word| text[at..at + word.len()].iter().collect::<String>().to_lowercase())
        })
    }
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
    name: "banned words",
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
    use sha2::{Digest as _, Sha256};
    use std::collections::HashMap;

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
