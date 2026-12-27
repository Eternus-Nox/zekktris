//! Names, and what else people write about themselves and what is theirs, by
//! the rules of apps/api/src/lib/validation.ts. What nobody can see is taken
//! out of a name: it could pass for somebody else's, or for none at all.

use crate::rules::{Given, Notes, Size, string, text, text_or_null};
use icu_properties::props::{DefaultIgnorableCodePoint, ExtendedPictographic, GeneralCategory, GeneralCategoryGroup, RegionalIndicator, VariationSelector};
use icu_properties::{CodePointMapData, CodePointSetData};
use std::ops::RangeInclusive;
use zk_core::js;
use zk_core::json::Value;

/// More isn't even read: with room for whatever comes along when a name is
/// pasted.
const LONGEST: usize = 1024;
const BREAKS: [char; 5] = ['\t', '\n', '\r', '\u{2028}', '\u{2029}'];

// ── Characters ──────────────────────────────────────────────────────────────

fn is_of(kind: GeneralCategoryGroup, c: char) -> bool {
    kind.contains(CodePointMapData::<GeneralCategory>::new().get(c))
}

/// Alone it shows nothing. (Nor does the empty cell of braille.)
fn is_invisible(c: char) -> bool {
    c.is_control() && !matches!(c, '\t' | '\n' | '\r')
        || c == '\u{2800}'
        || is_of(GeneralCategoryGroup::Format, c)
        || CodePointSetData::new::<DefaultIgnorableCodePoint>().contains(c)
}

/// They join or part the letters around them, as Persian and many emoji need.
fn is_joiner(c: char) -> bool {
    matches!(c, '\u{200C}' | '\u{200D}')
}

fn is_mark(c: char) -> bool {
    is_of(GeneralCategoryGroup::Mark, c)
}

/// Of a word: whatever stands next to such a one belongs to the same.
pub fn is_part_of_a_word(c: char) -> bool {
    c == '_' || is_mark(c) || is_of(GeneralCategoryGroup::Letter, c) || is_of(GeneralCategoryGroup::Number, c)
}

/// Whether there is anything to see.
fn shows(name: &str) -> bool {
    !name.chars().all(|c| js::is_space(c) || is_mark(c) || c.is_control() || is_invisible(c))
}

pub fn without_the_invisible(text: &str) -> String {
    text.chars().filter(|c| !is_invisible(*c)).collect()
}

/// A name as it is kept.
fn clean(name: &str) -> String {
    let mut kept = String::with_capacity(name.len());
    let mut rest = name.chars();
    while let Some(c) = rest.next() {
        // The flags of England, Scotland and Wales are spelt with letters that
        // nobody sees. Anywhere else those are a hidden text.
        if c == '\u{1F3F4}' {
            let spelt = rest.as_str().trim_start_matches(|c| ('\u{E0020}'..='\u{E007E}').contains(&c));
            let letters = &rest.as_str()[..rest.as_str().len() - spelt.len()];
            if let Some(after) = spelt.strip_prefix('\u{E007F}').filter(|_| !letters.is_empty()) {
                kept.push(c);
                kept.push_str(letters);
                kept.push('\u{E007F}');
                rest = after.chars();
                continue;
            }
        }
        if !is_invisible(c) || is_joiner(c) || CodePointSetData::new::<VariationSelector>().contains(c) {
            kept.push(c);
        }
    }
    let mut name = kept.trim_start_matches(|c| js::is_space(c) || is_joiner(c));
    // At the end a joiner may be part of a letter: after a mark, in Malayalam.
    while let Some(c) = name.chars().next_back() {
        let before = &name[..name.len() - c.len_utf8()];
        if !js::is_space(c) && (!is_joiner(c) || before.chars().next_back().is_some_and(is_mark)) {
            break;
        }
        name = before;
    }
    name.to_owned()
}

/// For texts of more than a line. The invisible characters that do harm there:
/// controls, those of no width, and those that turn the direction around.
pub fn harmless(text: &str) -> String {
    let harms = |c: char| {
        c.is_control() && !matches!(c, '\n' | '\t')
            || matches!(c, '\u{200B}'..='\u{200D}' | '\u{FEFF}' | '\u{2060}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
    };
    text.chars().filter(|c| !harms(*c)).collect()
}

/// For what comes in a file. By the rules below, but what breaks them is put
/// right instead of refused.
pub fn name_from_file(name: Option<&str>, most: usize, otherwise: &str) -> String {
    let lines: Vec<&str> = name.unwrap_or_default().split(BREAKS).filter(|line| !line.is_empty()).collect();
    let name = clean(first_of(&clean(&lines.join(" ")), most));
    if shows(&name) { name } else { otherwise.to_owned() }
}

/// For a text of ours that quotes a name. Empty if nothing of it shows.
pub fn on_a_line(name: &str, most: usize) -> String {
    let words: Vec<&str> = name.split(js::is_space).filter(|word| !word.is_empty()).collect();
    first_of(&clean(&words.join(" ")), most).to_owned()
}

pub fn text_from_file(text: Option<&str>, most: usize) -> Option<String> {
    text.map(|text| first_of(&harmless(text), most).to_owned())
}

/// The first so many characters.
fn first_of(text: &str, most: usize) -> &str {
    text.char_indices().nth(most).map_or(text, |(end, _)| &text[..end])
}

// ── Rules ───────────────────────────────────────────────────────────────────

/// `None` if it is no text, or far too long: then `too_long` is all that is said.
fn cleaned(value: Given, too_long: &str, notes: &mut Notes) -> Option<String> {
    let size = Size::of(&value);
    let name = string(value, notes);
    let fits = size.within(&(0..=LONGEST), None, Some(too_long), notes);
    name.filter(|_| fits).map(|name| clean(&name))
}

fn too_long(most: usize) -> String {
    format!("Too big: expected string to have <={most} characters")
}

fn on_one_line(name: &str, what: &str, notes: &mut Notes) {
    if name.contains(BREAKS) {
        notes.wrong("custom", format!("{what} cannot contain line breaks or tabs"));
    }
}

fn not_blank(name: &str, what: &str, notes: &mut Notes) {
    // An empty one is too short already.
    if !name.is_empty() && !shows(name) {
        notes.wrong("custom", format!("{what} cannot be blank"));
    }
}

/// One that there has to be. `what` is the name for it: "Server name".
pub fn name(what: &str, length: RangeInclusive<usize>) -> impl Fn(Given, &mut Notes) -> String {
    move |value, notes| {
        let Some(name) = cleaned(value, &too_long(*length.end()), notes) else { return String::new() };
        Size::of_text(&name).within(&length, None, None, notes);
        on_one_line(&name, what, notes);
        not_blank(&name, what, notes);
        name
    }
}

/// One that there can be. If nothing of it shows it is empty.
pub fn name_or_none(what: &str, most: usize) -> impl Fn(Given, &mut Notes) -> String {
    move |value, notes| {
        let name = cleaned(value, &too_long(most), notes).filter(|name| shows(name)).unwrap_or_default();
        Size::of_text(&name).within(&(0..=most), None, None, notes);
        on_one_line(&name, what, notes);
        name
    }
}

/// What somebody has beside their name. An empty one is none.
pub fn tag(value: Given, notes: &mut Notes) -> Option<String> {
    let is_far_too_long = matches!(&value, Some(Value::Text(text)) if text.chars().count() > LONGEST);
    text_or_null(name_or_none("Name tag", 4))(value.filter(|_| !is_far_too_long), notes).filter(|tag| !tag.is_empty())
}

/// What a person or a bot is called.
pub fn display_name(value: Given, notes: &mut Notes) -> String {
    const WHAT: &str = "Display name";
    const TOO_LONG: &str = "Display name must be at most 32 characters";
    let Some(name) = cleaned(value, TOO_LONG, notes) else { return String::new() };
    Size::of_text(&name).within(&(1..=32), Some("Display name cannot be empty"), Some(TOO_LONG), notes);
    on_one_line(&name, WHAT, notes);
    not_blank(&name, WHAT, notes);
    let is_emoji = |c| CodePointSetData::new::<ExtendedPictographic>().contains(c) || CodePointSetData::new::<RegionalIndicator>().contains(c);
    if name.chars().any(is_emoji) {
        notes.wrong("custom", "Display name cannot contain emoji");
    }
    let mut rest = name.chars();
    match rest.next() {
        // JavaScript makes a capital of no letter that takes it two units.
        Some(first) if first.len_utf16() == 1 => first.to_uppercase().chain(rest).collect(),
        _ => name,
    }
}

/// What a person or a bot is found by.
pub fn username(value: Given, notes: &mut Notes) -> String {
    let size = Size::of(&value);
    let name = string(value, notes).map(|name| js::trim(&name).to_lowercase());
    let size = name.as_deref().map_or(size, Size::of_text);
    size.within(&(2..=32), Some("Username must be at least 2 characters"), Some("Username must be at most 32 characters"), notes);
    let Some(name) = name else { return String::new() };
    let fits = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.".contains(&b);
    if name.is_empty() || name.contains("..") || !name.bytes().all(fits) {
        notes.wrong("invalid_format", "Username may only contain a-z, 0-9, underscore, and period");
    }
    name
}

/// More than a line. What does harm is taken out, and counts.
pub fn long_text(most: usize) -> impl Fn(Given, &mut Notes) -> String {
    move |value, notes| harmless(&text(0..=most)(value, notes))
}

/// About someone or something: more than a line, and without what does harm.
pub fn about(most: usize) -> impl Fn(Given, &mut Notes) -> String {
    move |value, notes| {
        let text = string(value, notes).map(|text| harmless(&text)).unwrap_or_default();
        Size::of_text(&text).within(&(0..=most), None, None, notes);
        text
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::rules::Fields;
    use serde_json::{Value as Json, json};
    use zk_core::json::Value;

    /// tools/name-vectors.mjs asked Node.
    pub fn vectors() -> Json {
        serde_json::from_str(include_str!("../tests/vectors/names.json")).unwrap()
    }

    /// The characters in stretches of `[first, last, first, last, …]`.
    fn listed(vectors: &Json, which: &str) -> Vec<bool> {
        let mut all = vec![false; 0x11_0000];
        let ends: Vec<usize> = vectors["characters"][which].as_array().unwrap().iter().map(|n| n.as_u64().unwrap() as usize).collect();
        for stretch in ends.chunks(2) {
            all[stretch[0]..=stretch[1]].fill(true);
        }
        all
    }

    /// Unicode grows every year, and Node's may be a year older or younger. So
    /// only the characters count that both know.
    #[test]
    fn knows_every_character_as_node_does() {
        let vectors = vectors();
        let unassigned = listed(&vectors, "unassigned");
        let judge = |rule: fn(Given, &mut Notes) -> String, name: String| {
            let mut fields = Fields::new(vec![("v".into(), Value::Text(name))]);
            fields.must("v", rule);
            fields.done().is_ok()
        };
        let kinds: [(&str, Box<dyn Fn(char) -> bool>); 5] = [
            ("removed", Box::new(|c| clean(&format!("x{c}x")) == "xx")),
            ("trimmed", Box::new(|c| clean(&format!("x{c}")) == "x")),
            ("shown", Box::new(|c| shows(c.encode_utf8(&mut [0; 4])))),
            ("part_of_a_word", Box::new(is_part_of_a_word)),
            ("no_emoji", Box::new(move |c| judge(display_name, format!("X{c}X")))),
        ];
        for (kind, is) in kinds {
            let node = listed(&vectors, kind);
            let differ: Vec<char> = ('\0'..=char::MAX).filter(|c| !unassigned[*c as usize] && is(*c) != node[*c as usize]).collect();
            assert!(differ.is_empty(), "{kind}: {differ:?}");
        }
    }

    #[test]
    fn puts_right_what_comes_in_a_file_as_node_does() {
        let vectors = vectors();
        let samples = vectors["from_a_file"].as_array().unwrap();
        assert!(samples.len() > 30);
        for sample in samples {
            let (given, most) = (sample[0].as_str(), sample[1].as_u64().unwrap() as usize);
            let ours = json!([name_from_file(given, most, "Role"), text_from_file(given, most)]);
            assert_eq!(ours, sample[2], "{given:?} {most}");
        }
    }

    #[test]
    fn judges_names_as_node_does() {
        let vectors = vectors();
        let rule = |rule: &str, fields: &mut Fields| match rule {
            "server_name" => fields.must("v", name("Server name", 2..=100)),
            "display_name" => fields.must("v", display_name),
            "nickname" => fields.must("v", name_or_none("Nickname", 32)),
            "tag" => fields.must("v", name_or_none("Name tag", 4)),
            "username" => fields.must("v", username),
            "about" => fields.must("v", about(200)),
            _ => panic!("{rule}"),
        };
        let mut wrong = Vec::new();
        for (name, samples) in vectors["judged"].as_object().unwrap() {
            for sample in samples.as_array().unwrap() {
                let mut fields = Fields::new(vec![("v".into(), Value::parse(&sample[0].to_string()).unwrap())]);
                let read = rule(name, &mut fields);
                let ours = match fields.done() {
                    Ok(()) => json!({ "data": read }),
                    Err(refused) => {
                        let mut issues = serde_json::from_str::<Json>(&refused.body()).unwrap()["error"]["details"]["issues"].take();
                        issues.as_array_mut().unwrap().iter_mut().for_each(|i| i["path"] = json!([]));
                        json!({ "issues": issues })
                    }
                };
                if ours != sample[1] {
                    wrong.push(format!("{name} {}\n  ours {ours}\n  node {}", sample[0].to_string().chars().take(80).collect::<String>(), sample[1]));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }
}
