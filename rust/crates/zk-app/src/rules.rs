//! What a value that somebody sent has to be: one rule for each kind, put
//! together the way the schemas in Node are. What is wrong is said in the words
//! of zod, which those are made with; the apps show them.
//!
//! A rule gives something to go on with even then. Nobody gets to see it:
//! `Fields::done` refuses.

use crate::addresses::gets_no_mail;
use crate::refusal::{Issue, Refusal, Step, validation};
use std::ops::RangeInclusive;
use zk_core::db::Millis;
use zk_core::id::Id;
use zk_core::js;
use zk_core::json::{Value, print_number};
use zk_core::time;

/// What is wrong so far.
#[derive(Default)]
pub struct Notes {
    /// Where we are in what was sent.
    at: Vec<Step>,
    issues: Vec<Issue>,
    /// Something isn't even of the right kind. Then zod doesn't look at how
    /// the values go together.
    of_another_kind: bool,
}

impl Notes {
    /// Of the right kind, but it breaks a rule. `code` is zod's.
    pub fn wrong(&mut self, code: &'static str, message: impl Into<String>) {
        self.issues.push(Issue { path: self.at.clone(), message: message.into(), code });
    }

    /// Of another kind, or none of the choices.
    fn unfit(&mut self, code: &'static str, message: String) {
        self.of_another_kind = true;
        self.wrong(code, message);
    }

    pub fn expected(&mut self, kind: &str, instead_of: Option<&Value>) {
        let received = match instead_of {
            None => "undefined",
            Some(Value::Null) => "null",
            Some(Value::Flag(_)) => "boolean",
            Some(Value::Number(n)) if !n.is_finite() => &print_number(*n),
            Some(Value::Number(_)) => "number",
            Some(Value::Text(_)) => "string",
            Some(Value::List(_)) => "array",
            Some(Value::Object(_)) => "object",
        };
        self.unfit("invalid_type", format!("Invalid input: expected {kind}, received {received}"));
    }

    fn at<T>(&mut self, step: Step, read: impl FnOnce(&mut Notes) -> T) -> T {
        self.at.push(step);
        let read = read(self);
        self.at.pop();
        read
    }
}

/// `None` is a value that isn't there.
pub type Given = Option<Value>;

/// What nobody has sent keeps to a rule as well, or this is what is wrong with
/// it.
pub fn fitting<T>(rule: impl Fn(Given, &mut Notes) -> T, text: &str) -> Result<T, String> {
    let mut notes = Notes::default();
    let fits = rule(Some(Value::Text(text.to_owned())), &mut notes);
    notes.issues.into_iter().next().map_or(Ok(fits), |issue| Err(issue.message))
}

// ── The kinds ───────────────────────────────────────────────────────────────

/// `None` and a note if it isn't one.
pub fn string(value: Given, notes: &mut Notes) -> Option<String> {
    if let Some(Value::Text(text)) = value {
        return Some(text);
    }
    notes.expected("string", value.as_ref());
    None
}

pub fn text(length: RangeInclusive<usize>) -> impl Fn(Given, &mut Notes) -> String {
    move |value, notes| {
        let size = Size::of(&value);
        let text = string(value, notes);
        size.within(&length, None, None, notes);
        text.unwrap_or_default()
    }
}

/// One that somebody chooses. Those of before may be shorter.
pub fn new_password(value: Given, notes: &mut Notes) -> String {
    let size = Size::of(&value);
    let text = string(value, notes);
    let (short, long) = ("Password must be at least 8 characters", "Password must be at most 200 characters");
    size.within(&(8..=200), Some(short), Some(long), notes);
    text.unwrap_or_default()
}

/// Of a text or a list. zod looks at that even where it expected the other.
pub struct Size(usize, &'static str, &'static str);

impl Size {
    pub fn of(value: &Given) -> Size {
        match value {
            Some(Value::Text(text)) => Size::of_text(text),
            Some(Value::List(items)) => Size(items.len(), "array", "items"),
            _ => Size(0, "", ""),
        }
    }

    /// In characters, as Postgres counts them too.
    pub fn of_text(text: &str) -> Size {
        Size(text.chars().count(), "string", "characters")
    }

    /// Whether it is no larger. What is given for the one or the other is said
    /// instead of zod's words.
    pub fn within(self, length: &RangeInclusive<usize>, too_small: Option<&str>, too_large: Option<&str>, notes: &mut Notes) -> bool {
        let Size(size, kind, parts) = self;
        let (least, most) = (length.start(), length.end());
        if size < *least && !kind.is_empty() {
            notes.wrong("too_small", too_small.map_or_else(|| format!("Too small: expected {kind} to have >={least} {parts}"), str::to_owned));
        } else if size > *most {
            notes.wrong("too_big", too_large.map_or_else(|| format!("Too big: expected {kind} to have <={most} {parts}"), str::to_owned));
        }
        size <= *most
    }
}

/// Without what stands around it.
pub fn trimmed(length: RangeInclusive<usize>) -> impl Fn(Given, &mut Notes) -> String {
    move |value, notes| text(length.clone())(value.map(|v| if let Value::Text(text) = v { Value::Text(js::trim(&text).to_owned()) } else { v }), notes)
}

/// One that looks as `fits` wants it. `otherwise` is said about others.
pub fn pattern(length: RangeInclusive<usize>, fits: impl Fn(&str) -> bool, otherwise: &str) -> impl Fn(Given, &mut Notes) -> String {
    move |value, notes| {
        let is_text = matches!(value, Some(Value::Text(_)));
        let text = text(length.clone())(value, notes);
        if is_text && !fits(&text) {
            notes.wrong("invalid_format", otherwise);
        }
        text
    }
}

/// As a web page writes one: `#ff8800`.
pub fn colour(value: Given, notes: &mut Notes) -> String {
    let fits = |text: &str| text.strip_prefix('#').is_some_and(|digits| digits.len() == 6 && digits.bytes().all(|b| b.is_ascii_hexdigit()));
    pattern(0..=usize::MAX, fits, "Invalid string: must match pattern /^#[0-9a-fA-F]{6}$/")(value, notes)
}

/// The public half of the key with which somebody's messages are encrypted.
pub fn key(value: Given, notes: &mut Notes) -> String {
    let fits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b));
    pattern(40..=64, fits, "Invalid string: must match pattern /^[A-Za-z0-9+/=]+$/")(value, notes)
}

/// The address of something that was uploaded here: other ones would tell
/// whoever is behind them who looks.
pub fn uploaded(value: Given, notes: &mut Notes) -> String {
    pattern(0..=2048, |url| url.starts_with("/cdn/"), "Must be a /cdn/ path produced by the upload flow")(value, notes)
}

/// What `read` makes of a text. Where it makes nothing, `otherwise` is said.
pub fn text_as<T>(length: RangeInclusive<usize>, read: impl Fn(&str) -> Option<T>, otherwise: &str) -> impl Fn(Given, &mut Notes) -> Option<T> {
    move |value, notes| {
        let size = Size::of(&value);
        let text = string(value, notes);
        size.within(&length, None, None, notes);
        let read = read(&text?);
        if read.is_none() {
            notes.wrong("custom", otherwise);
        }
        read
    }
}

pub fn id(value: Given, notes: &mut Notes) -> Id {
    id_or("Invalid snowflake id")(value, notes)
}

/// With words of its own for what isn't one.
pub fn id_or(otherwise: &str) -> impl Fn(Given, &mut Notes) -> Id {
    move |value, notes| text_as(0..=usize::MAX, Id::parse, otherwise)(value, notes).unwrap_or(Id(0))
}

pub fn flag(value: Given, notes: &mut Notes) -> bool {
    if let Some(Value::Flag(flag)) = value {
        return flag;
    }
    notes.expected("boolean", value.as_ref());
    false
}

pub fn one_of(options: &[&'static str]) -> impl Fn(Given, &mut Notes) -> &'static str {
    move |value, notes| {
        let is = |option: &&&str| matches!(&value, Some(Value::Text(text)) if text == **option);
        options.iter().find(is).copied().unwrap_or_else(|| {
            notes.unfit("invalid_value", format!("Invalid option: expected one of \"{}\"", options.join("\"|\"")));
            options[0]
        })
    }
}

/// Nothing else will do.
pub fn exactly(wanted: Value) -> impl Fn(Given, &mut Notes) {
    move |value, notes| {
        if value.as_ref() != Some(&wanted) {
            let mut said = String::from("Invalid input: expected ");
            wanted.write(&mut said);
            notes.unfit("invalid_value", said);
        }
    }
}

#[derive(Clone, Copy)]
enum Bound {
    Least(i64),
    Most(i64),
    Above(i64),
}
use Bound::{Above, Least, Most};

/// A whole number. `i64::MAX` means that we have no limit.
pub fn whole(within: RangeInclusive<i64>) -> impl Fn(Given, &mut Notes) -> i64 {
    move |value, notes| number(value, notes, &[Least(*within.start()), Most(*within.end())])
}

/// The same in any way that JavaScript takes for a number: `"7"`, as it stands in
/// an address, and `true` and `[7]`, too.
pub fn as_whole(within: RangeInclusive<i64>) -> impl Fn(Given, &mut Notes) -> i64 {
    let whole = whole(within);
    move |value, notes| whole(Some(Value::Number(value.as_ref().map_or(f64::NAN, as_number))), notes)
}

/// `Number(value)`
fn as_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Flag(flag) => f64::from(u8::from(*flag)),
        Value::Number(n) => *n,
        Value::Text(text) => js::number(text),
        // It is written out first, and then `[true]` is a word.
        Value::List(items) => match &items[..] {
            [] => 0.0,
            [one] if !matches!(one, Value::Flag(_)) => as_number(one),
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}

pub fn above_0(most: i64) -> impl Fn(Given, &mut Notes) -> i64 {
    move |value, notes| number(value, notes, &[Above(0), Most(most)])
}

/// Above 0, and it fits in an `integer` of Postgres.
pub fn above_0_int(value: Given, notes: &mut Notes) -> i32 {
    let n = number(value, notes, &[Least(i32::MIN.into()), Most(i32::MAX.into()), Above(0)]);
    n.try_into().unwrap_or(0)
}

/// The same from 1 on, which is only said in other words.
pub fn from_1_int(value: Given, notes: &mut Notes) -> i32 {
    let n = number(value, notes, &[Least(i32::MIN.into()), Most(i32::MAX.into()), Least(1)]);
    n.try_into().unwrap_or(0)
}

/// As a text, or as a number while it is small enough for one: no more than
/// the column holds.
pub fn permissions(value: Given, notes: &mut Notes) -> i64 {
    match value {
        Some(Value::Text(text)) if (1..=20).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit()) => {
            text.parse().unwrap_or_else(|_| {
                notes.wrong("custom", "Invalid permissions");
                0
            })
        }
        Some(Value::Text(_)) => {
            notes.wrong("invalid_format", r"Invalid string: must match pattern /^\d{1,20}$/");
            0
        }
        Some(Value::Number(n)) if n.fract() == 0.0 => number(value, notes, &[Least(0)]),
        _ => {
            notes.unfit("invalid_union", "Invalid input".to_owned());
            0
        }
    }
}

/// As large as they like, as long as JavaScript is sure of it.
pub fn any_whole(value: Given, notes: &mut Notes) -> i64 {
    number(value, notes, &[])
}

pub fn any_number(value: Given, notes: &mut Notes) -> f64 {
    match value {
        Some(Value::Number(n)) if n.is_finite() => n,
        other => {
            notes.expected("number", other.as_ref());
            0.0
        }
    }
}

/// Half an hour is something, too.
pub fn number_within(within: RangeInclusive<i32>) -> impl Fn(Given, &mut Notes) -> f64 {
    move |value, notes| {
        let is_number = matches!(value, Some(Value::Number(n)) if n.is_finite());
        let n = any_number(value, notes);
        if is_number && n < f64::from(*within.start()) {
            notes.wrong("too_small", format!("Too small: expected number to be >={}", within.start()));
        } else if n > f64::from(*within.end()) {
            notes.wrong("too_big", format!("Too big: expected number to be <={}", within.end()));
        }
        n
    }
}

/// One of a few.
pub fn one_number_of(choices: &[i32]) -> impl Fn(Given, &mut Notes) -> i32 {
    move |value, notes| {
        let chosen = choices.iter().find(|choice| value == Some(Value::Number(f64::from(**choice))));
        *chosen.unwrap_or_else(|| {
            notes.unfit("invalid_union", "Invalid input".to_owned());
            &0
        })
    }
}

fn number(value: Given, notes: &mut Notes, bounds: &[Bound]) -> i64 {
    /// JavaScript isn't sure of any beyond that.
    const LARGEST: f64 = 9_007_199_254_740_991.0;
    let Some(Value::Number(n)) = value else {
        notes.expected("number", value.as_ref());
        return 0;
    };
    if !n.is_finite() {
        notes.unfit("invalid_type", format!("Invalid input: expected number, received {}", print_number(n)));
    } else if n.fract() != 0.0 {
        notes.unfit("invalid_type", "Invalid input: expected int, received number".into());
    } else {
        if n < -LARGEST {
            notes.wrong("too_small", format!("Too small: expected int to be >=-{LARGEST}"));
        } else if n > LARGEST {
            notes.wrong("too_big", format!("Too big: expected int to be <={LARGEST}"));
        }
        for bound in bounds {
            match *bound {
                Least(least) if n < least as f64 => notes.wrong("too_small", format!("Too small: expected number to be >={least}")),
                Above(than) if n <= than as f64 => notes.wrong("too_small", format!("Too small: expected number to be >{than}")),
                Most(most) if most != i64::MAX && n > most as f64 => notes.wrong("too_big", format!("Too big: expected number to be <={most}")),
                _ => {}
            }
        }
    }
    n as i64
}

/// A time in UTC, down to the second at least.
pub fn date(value: Given, notes: &mut Notes) -> Millis {
    a_date(value, notes, time::from_iso_utc)
}

fn a_date(value: Given, notes: &mut Notes, read: fn(&str) -> Option<i64>) -> Millis {
    let Some(text) = string(value, notes) else { return Millis(0) };
    Millis(read(&text).unwrap_or_else(|| {
        notes.wrong("invalid_format", "Invalid ISO datetime");
        0
    }))
}

/// The same, or with how far it is from UTC: `+05:30`.
pub fn zoned_date(value: Given, notes: &mut Notes) -> Millis {
    a_date(value, notes, time::from_iso_zoned)
}

/// An address for mail, the way it is kept: small letters, and nothing around it.
pub fn mail(value: Given, notes: &mut Notes) -> String {
    let Some(text) = string(value, notes) else { return String::new() };
    let text = js::trim(&text).to_lowercase();
    if !is_mail(&text) {
        notes.wrong("invalid_format", "Must be a valid email address");
    }
    Size::of_text(&text).within(&(0..=254), None, Some("Email is too long"), notes);
    text
}

/// The same, for one that somebody is to have from now on.
pub fn new_mail(value: Given, notes: &mut Notes) -> String {
    let address = mail(value, notes);
    if gets_no_mail(&address) {
        notes.wrong("custom", "That email domain can’t receive mail — use a real address");
    }
    address
}

/// As zod knows one.
pub fn is_mail(text: &str) -> bool {
    let sign = |b: u8| b.is_ascii_alphanumeric() || b"_'+-".contains(&b);
    let label = |label: &str| label.starts_with(|c: char| c.is_ascii_alphanumeric()) && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    let Some((name, (places, last))) = text.split_once('@').and_then(|(name, place)| Some((name, place.rsplit_once('.')?))) else { return false };
    let name_fits = name.split('.').all(|part| !part.is_empty() && part.bytes().all(sign)) && !name.ends_with('\'');
    name_fits && places.split('.').all(label) && last.len() >= 2 && last.bytes().all(|b| b.is_ascii_alphabetic())
}

/// Whatever `new URL()` takes, `javascript:` and `data:` too.
pub fn url(value: Given, notes: &mut Notes) -> String {
    string(value, notes).map(|text| address(&text, notes)).unwrap_or_default()
}

fn address(text: &str, notes: &mut Notes) -> String {
    as_address(text).unwrap_or_else(|| {
        notes.wrong("invalid_format", "Invalid URL");
        text.to_owned()
    })
}

/// As zod gives it back.
fn as_address(text: &str) -> Option<String> {
    let address: String = js::trim(text).chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect();
    url::Url::parse(&address).is_ok().then_some(address)
}

/// Of an address that `url` has let through: nobody on the way can read what is
/// sent there.
pub fn is_https(address: &str) -> bool {
    url::Url::parse(address).is_ok_and(|url| url.scheme() == "https")
}

/// One that was uploaded here, or one somewhere else, which people get to see
/// through our proxy.
pub fn picture(longest: usize) -> impl Fn(Given, &mut Notes) -> String {
    let as_it_is = |url: &str| (url.starts_with("/cdn/") || as_address(url).is_some()).then(|| url.to_owned());
    move |value, notes| text_as(0..=longest, as_it_is, "Invalid URL")(value, notes).unwrap_or_default()
}

/// Where a link channel leads to.
pub fn link(longest: usize) -> impl Fn(Given, &mut Notes) -> String {
    move |value, notes| {
        let Some(text) = string(value, notes) else { return String::new() };
        let text = js::trim(&text);
        Size::of_text(text).within(&(0..=longest), None, None, notes);
        let link = address(text, notes);
        let begins_with = |start: &str| link.get(..start.len()).is_some_and(|begin| begin.eq_ignore_ascii_case(start));
        if !begins_with("http://") && !begins_with("https://") {
            notes.wrong("custom", "Link URL must use http or https");
        }
        link
    }
}

/// An object with whatever in it.
pub fn record(value: Given, notes: &mut Notes) -> Value {
    if let Some(Value::Object(mut values)) = value {
        // zod leaves that one out.
        values.retain(|(name, _)| name != "__proto__");
        return Value::Object(values);
    }
    notes.expected("record", value.as_ref());
    Value::Null
}

// ── What is made of others ──────────────────────────────────────────────────

pub fn or_null<T>(rule: impl Fn(Given, &mut Notes) -> T) -> impl Fn(Given, &mut Notes) -> Option<T> {
    move |value, notes| if value == Some(Value::Null) { None } else { Some(rule(value, notes)) }
}

/// The same as zod says it of a union: about anything but a text there is
/// nothing more to say.
pub fn text_or_null<T>(rule: impl Fn(Given, &mut Notes) -> T) -> impl Fn(Given, &mut Notes) -> Option<T> {
    move |value, notes| match value {
        Some(Value::Null) => None,
        Some(Value::Text(_)) => Some(rule(value, notes)),
        _ => {
            notes.unfit("invalid_union", "Invalid input".into());
            None
        }
    }
}

pub fn list<T>(most: usize, rule: impl Fn(Given, &mut Notes) -> T) -> impl Fn(Given, &mut Notes) -> Vec<T> {
    list_or(most, None, rule)
}

/// One that can't be empty.
pub fn some<T>(length: RangeInclusive<usize>, rule: impl Fn(Given, &mut Notes) -> T) -> impl Fn(Given, &mut Notes) -> Vec<T> {
    move |value, notes| items(value, notes, &length, None, &rule)
}

/// With words of its own for one that is too long.
pub fn list_or<T>(most: usize, too_long: Option<&str>, rule: impl Fn(Given, &mut Notes) -> T) -> impl Fn(Given, &mut Notes) -> Vec<T> {
    move |value, notes| items(value, notes, &(0..=most), too_long, &rule)
}

/// As lib/boundedArray.ts has them, for lists that may be long.
pub fn bounded<T>(length: RangeInclusive<usize>, rule: impl Fn(Given, &mut Notes) -> T) -> impl Fn(Given, &mut Notes) -> Vec<T> {
    let too_long = format!("Array must contain at most {} element(s)", length.end());
    move |value, notes| {
        let is_list = matches!(value, Some(Value::List(_)));
        items(value, notes, &length, is_list.then_some(&too_long), &rule)
    }
}

fn items<T>(
    value: Given,
    notes: &mut Notes,
    length: &RangeInclusive<usize>,
    too_long: Option<&str>,
    rule: &impl Fn(Given, &mut Notes) -> T,
) -> Vec<T> {
    let size = Size::of(&value);
    let mut read = Vec::new();
    match value {
        Some(Value::List(items)) if items.len() <= *length.end() => {
            read = items.into_iter().enumerate().map(|(i, item)| notes.at(Step::At(i), |notes| rule(Some(item), notes))).collect();
        }
        // One that is too long isn't looked into.
        Some(Value::List(_)) => {}
        other => notes.expected("array", other.as_ref()),
    }
    size.within(length, None, too_long, notes);
    read
}

pub fn object<T>(read: impl Fn(&mut Fields) -> T) -> impl Fn(Given, &mut Notes) -> T {
    move |value, notes| match value {
        Some(Value::Object(values)) => {
            // Whether its values go together is up to them alone.
            let outside = std::mem::take(&mut notes.of_another_kind);
            let mut fields = Fields { values, notes: std::mem::take(notes), given: 0 };
            let object = read(&mut fields);
            *notes = fields.notes;
            notes.of_another_kind |= outside;
            object
        }
        other => {
            notes.expected("object", other.as_ref());
            read(&mut Fields::new(Vec::new()))
        }
    }
}

// ── From an address, where everything is text ───────────────────────────────

fn written_flag(value: Given, notes: &mut Notes) -> bool {
    match value {
        Some(Value::Text(text)) if text == "true" => true,
        Some(Value::Text(text)) if text == "false" => false,
        _ => {
            notes.unfit("invalid_union", "Invalid input".into());
            false
        }
    }
}

// ── Fields ──────────────────────────────────────────────────────────────────

/// The values of an object by their names. Asked for in the order of Node's
/// schema, for what is wrong is told in that order.
pub struct Fields {
    values: Vec<(String, Value)>,
    notes: Notes,
    /// How many of those asked for were there.
    given: usize,
}

impl Fields {
    pub fn new(values: Vec<(String, Value)>) -> Fields {
        Fields { values, notes: Notes::default(), given: 0 }
    }

    /// From an address. What is there more than once is a list.
    pub fn written(pairs: Vec<(String, String)>) -> Fields {
        let mut values: Vec<(String, Value)> = Vec::with_capacity(pairs.len());
        for (name, text) in pairs {
            let text = Value::Text(text);
            match values.iter_mut().find(|(n, _)| *n == name) {
                Some((_, Value::List(all))) => all.push(text),
                Some((_, first)) => *first = Value::List(vec![std::mem::replace(first, Value::Null), text]),
                None => values.push((name, text)),
            }
        }
        Fields::new(values)
    }

    /// Everything that is sent has to be an object.
    pub fn of(value: Value) -> Result<Fields, Refusal> {
        if let Value::Object(values) = value {
            return Ok(Fields::new(values));
        }
        let mut notes = Notes::default();
        notes.expected("object", Some(&value));
        Err(validation(&notes.issues))
    }

    fn take(&mut self, name: &str) -> Given {
        let at = self.values.iter().position(|(n, _)| n == name)?;
        self.given += 1;
        Some(self.values.remove(at).1)
    }

    pub fn must<T>(&mut self, name: &'static str, rule: impl Fn(Given, &mut Notes) -> T) -> T {
        let value = self.take(name);
        self.notes.at(Step::Name(name), |notes| rule(value, notes))
    }

    /// `None` if it isn't there.
    pub fn maybe<T>(&mut self, name: &'static str, rule: impl Fn(Given, &mut Notes) -> T) -> Option<T> {
        let value = self.take(name)?;
        Some(self.notes.at(Step::Name(name), |notes| rule(Some(value), notes)))
    }

    /// `None` also if it is `null`.
    pub fn unless_null<T>(&mut self, name: &'static str, rule: impl Fn(Given, &mut Notes) -> T) -> Option<T> {
        self.maybe(name, or_null(rule)).flatten()
    }

    pub fn id(&mut self, name: &'static str) -> Id {
        self.must(name, id)
    }
    pub fn maybe_id(&mut self, name: &'static str) -> Option<Id> {
        self.maybe(name, id)
    }
    pub fn text(&mut self, name: &'static str, length: RangeInclusive<usize>) -> String {
        self.must(name, text(length))
    }
    pub fn maybe_text(&mut self, name: &'static str, length: RangeInclusive<usize>) -> Option<String> {
        self.maybe(name, text(length))
    }
    pub fn maybe_one_of(&mut self, name: &'static str, options: &[&'static str]) -> Option<&'static str> {
        self.maybe(name, one_of(options))
    }
    /// `true` or `false` in an address.
    pub fn maybe_flag(&mut self, name: &'static str) -> Option<bool> {
        self.maybe(name, written_flag)
    }
    /// A whole number in an address.
    pub fn maybe_number(&mut self, name: &'static str, within: RangeInclusive<i64>) -> Option<i64> {
        self.maybe(name, as_whole(within))
    }

    /// None of those asked for was there.
    pub fn nothing_given(&self) -> bool {
        self.given == 0
    }

    /// Whatever wasn't asked for isn't to be there. Before `refuse`.
    pub fn nothing_else(&mut self) {
        let unknown: Vec<String> = self.values.iter().map(|(name, _)| format!("\"{name}\"")).collect();
        if !unknown.is_empty() {
            let keys = if unknown.len() == 1 { "key" } else { "keys" };
            self.notes.wrong("unrecognized_keys", format!("Unrecognized {keys}: {}", unknown.join(", ")));
        }
    }

    /// The values are fine one by one, but not together.
    pub fn refuse(&mut self, message: &str) {
        if !self.notes.of_another_kind {
            self.notes.wrong("custom", message);
        }
    }

    pub fn done(self) -> Result<(), Refusal> {
        if self.notes.issues.is_empty() { Ok(()) } else { Err(validation(&self.notes.issues)) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value as Json, json};

    /// tools/zod-vectors.mjs has the schemas.
    #[test]
    fn judges_as_zod_does() {
        let vectors: serde_json::Map<String, Json> = serde_json::from_str(include_str!("../tests/vectors/zod.json")).unwrap();
        let mut judged = 0;
        for (rule, samples) in &vectors {
            for sample in samples.as_array().unwrap() {
                let (sent, zod) = (sample[0].as_str().unwrap(), &sample[1]);
                let ours = Fields::of(Value::parse(sent).unwrap()).and_then(|mut fields| {
                    let read = read(rule, &mut fields);
                    fields.done().map(|()| read)
                });
                let ours = match ours {
                    Ok(read) => json!({ "data": read }),
                    Err(refused) => json!({ "issues": serde_json::from_str::<Json>(&refused.body()).unwrap()["error"]["details"]["issues"] }),
                };
                assert_eq!(&ours, zod, "{rule} {sent}");
                judged += 1;
            }
        }
        assert!(judged > 400);
    }

    fn read(rule: &str, fields: &mut Fields) -> Json {
        fn given<T: serde::Serialize>(v: Option<T>) -> Json {
            v.map_or(json!({}), |v| json!({ "v": v }))
        }
        let choice = || one_of(&["x", "y"]);
        match rule {
            "text" => given(Some(fields.must("v", text(2..=3)))),
            "trimmed" => given(Some(fields.must("v", trimmed(2..=3)))),
            "mail" => given(Some(fields.must("v", mail))),
            "new_mail" => given(Some(fields.must("v", new_mail))),
            "pattern" => given(Some(fields.must("v", pattern(0..=3, |t| t.starts_with('x'), "has to begin with x")))),
            "maybe_text" => given(fields.maybe("v", text(0..=3))),
            "null_text" => given(fields.maybe("v", or_null(text(0..=3)))),
            "text_or_null" => given(fields.maybe("v", text_or_null(text(0..=3)))),
            "colour" => given(fields.maybe("v", text_or_null(colour))),
            "key" => given(Some(fields.must("v", text_or_null(key)))),
            "flag" => given(Some(fields.must("v", flag))),
            "choice" => given(Some(fields.must("v", choice()))),
            "null_choice" => given(Some(fields.must("v", or_null(choice())))),
            "whole" => given(Some(fields.must("v", whole(1..=100)))),
            "as_whole" => given(Some(fields.must("v", as_whole(2..=100)))),
            // JS writes it without the zero behind the point.
            "hours" => given(Some(fields.must("v", number_within(1..=168))).map(|hours| if hours.fract() == 0.0 { json!(hours as i64) } else { json!(hours) })),
            "positive" => given(Some(fields.must("v", above_0(100)))),
            "int" => given(fields.maybe("v", or_null(above_0_int))),
            "place" => given(Some(fields.must("v", from_1_int))),
            "new_password" => given(Some(fields.must("v", new_password))),
            "permissions" => given(Some(fields.must("v", permissions).to_string())),
            "some" => given(Some(fields.must("v", bounded(1..=2, choice())))),
            "date" => given(Some(fields.must("v", date))),
            "zoned" => given(Some(fields.must("v", zoned_date))),
            "url" => given(Some(fields.must("v", url))),
            "link" => given(Some(fields.must("v", link(12)))),
            "picture" => given(Some(fields.must("v", or_null(picture(12))))),
            "about" => given(Some(fields.must("v", or_null(crate::names::about(3))))),
            "list" => given(Some(fields.must("v", list(2, text(2..=usize::MAX))))),
            "answers" => given(Some(fields.must("v", some(2..=3, text(2..=usize::MAX))))),
            "list_or" => given(Some(fields.must("v", list_or(2, Some("too many of them"), choice())))),
            "object" => {
                let inner = object(|f| f.must("c", choice()));
                let outer = object(|f| (f.must("a", text(0..=1)), f.maybe("b", list(3, &inner))));
                let (a, b) = fields.must("v", outer);
                let b = b.map(|b| b.iter().map(|c| json!({ "c": c })).collect::<Vec<_>>());
                json!({ "v": if let Some(b) = b { json!({ "a": a, "b": b }) } else { json!({ "a": a }) } })
            }
            "only" => {
                let inner = object(|f| {
                    let c = f.maybe("c", choice());
                    f.nothing_else();
                    c.map_or(json!({}), |c| json!({ "c": c }))
                });
                let outer = object(|f| {
                    let (a, b) = (f.must("a", choice()), f.maybe("b", &inner));
                    f.nothing_else();
                    if a == "y" {
                        f.refuse("not y");
                    }
                    b.map_or(json!({ "a": a }), |b| json!({ "a": a, "b": b }))
                });
                given(Some(fields.must("v", outer)))
            }
            "record" => {
                let small = |value: Given, notes: &mut Notes| {
                    let mut text = String::new();
                    record(value, notes).write(&mut text);
                    if text.len() > 30 {
                        notes.wrong("custom", "too large");
                    }
                    serde_json::from_str::<Json>(&text).ok()
                };
                given(Some(fields.must("v", small)))
            }
            "together" => {
                let (a, n, t) = (fields.maybe("a", choice()), fields.maybe("n", whole(i64::MIN..=i64::MAX)), fields.maybe_text("t", 0..=3));
                if fields.nothing_given() {
                    fields.refuse("At least one");
                }
                if t.as_deref() == Some("no") {
                    fields.refuse("never");
                }
                let all = [("a", a.map(|a| json!(a))), ("n", n.map(|n| json!(n))), ("t", t.map(|t| json!(t)))];
                all.into_iter().filter_map(|(name, v)| Some((name.to_owned(), v?))).collect::<serde_json::Map<_, _>>().into()
            }
            _ => panic!("{rule}"),
        }
    }

    /// The query of the message list. The right side is what zod said.
    #[test]
    fn refuses_in_the_words_of_zod() {
        let number = |message: &str, code: &str| format!(r#"{{"path":["limit"],"message":"{message}","code":"{code}"}}"#);
        let around = |message: &str, code: &str| format!(r#"{{"path":["around"],"message":"{message}","code":"{code}"}}"#);
        let too_small = number("Too small: expected number to be >=1", "too_small");
        let too_big = number("Too big: expected number to be <=100", "too_big");
        let not_an_id = around("Invalid snowflake id", "custom");
        let together = r#"{"path":[],"message":"around is mutually exclusive with before/after","code":"custom"}"#.to_owned();
        for (query, issues) in [
            ("", vec![]),
            ("limit=0x10&before=1&after=00000000000000000001", vec![]),
            ("limit=+5&around=9223372036854775807", vec![]),
            ("limit=", vec![&too_small]),
            ("limit=-0", vec![&too_small]),
            ("limit=101", vec![&too_big]),
            ("limit=abc", vec![&number("Invalid input: expected number, received NaN", "invalid_type")]),
            ("limit=1&limit=2", vec![&number("Invalid input: expected number, received NaN", "invalid_type")]),
            ("limit=-1e400", vec![&number("Invalid input: expected number, received -Infinity", "invalid_type")]),
            ("limit=5.5", vec![&number("Invalid input: expected int, received number", "invalid_type")]),
            ("limit=1e21", vec![&number("Too big: expected int to be <=9007199254740991", "too_big"), &too_big]),
            ("limit=-1e21", vec![&number("Too small: expected int to be >=-9007199254740991", "too_small"), &too_small]),
            ("around=9223372036854775808", vec![&not_an_id]),
            ("around=000000000000000000001", vec![&not_an_id]),
            ("around=", vec![&not_an_id]),
            ("around=1&before=2", vec![&together]),
            ("limit=101&around=x&before=1", vec![&not_an_id, &too_big, &together]),
            ("limit=abc&around=x&before=1", vec![&not_an_id, &number("Invalid input: expected number, received NaN", "invalid_type")]),
            ("around=1&around=2&before=1", vec![&around("Invalid input: expected string, received array", "invalid_type")]),
        ] {
            let mut fields = Fields::written(js::query(query));
            let [before, after, around] = ["before", "after", "around"].map(|name| fields.maybe_id(name));
            fields.maybe_number("limit", 1..=100);
            if around.is_some() && (before.is_some() || after.is_some()) {
                fields.refuse("around is mutually exclusive with before/after");
            }
            let issues: Vec<&str> = issues.into_iter().map(String::as_str).collect();
            assert_eq!(refused_for(fields), issues.join(","), "{query}");
        }
    }

    /// What zod's `email()` says to these.
    #[test]
    fn knows_an_address_for_mail() {
        for fits in ["a@b.cd", "a.b-c+d_e@x-.y0.org", "o'neil@example.test", "-@0.aa", "_@a.b.c.de", "1@1.aaaaaaaaaaaaaaaa"] {
            assert!(is_mail(fits), "{fits}");
        }
        for other in ["", "@", "a", "a@b", "a@b.c", "a@.cd", "a@b..cd", ".a@b.cd", "a.@b.cd", "a..b@c.de", "o'@b.cd", "a@-b.cd", "a@b.c1", "a b@c.de", "a@b.cd ", "a@b@c.de", "é@b.cd", "a@é.cd", "a@b.cd\n", "\"a\"@b.cd", "a@[1.2.3.4]"] {
            assert!(!is_mail(other), "{other}");
        }
    }

    /// What `done` finds wrong.
    fn refused_for(fields: Fields) -> String {
        let body = fields.done().err().map_or(String::new(), |r| r.body());
        let issues = body.split_once(r#""details":{"issues":["#).and_then(|(_, rest)| rest.strip_suffix("]}}}"));
        assert_eq!(issues.is_none(), body.is_empty(), "{body}");
        issues.unwrap_or_default().to_owned()
    }

    /// The right side is what zod said.
    #[test]
    fn takes_texts_and_choices_as_zod_does() {
        let long = |c: &str, n: usize| format!("q={}", c.repeat(n));
        let issue = |message: &str, code: &str| format!(r#"{{"path":["q"],"message":"{message}","code":"{code}"}}"#);
        let list = "Invalid input: expected string, received array";
        for (query, expected) in [
            ("".into(), issue("Invalid input: expected string, received undefined", "invalid_type")),
            ("q=".into(), issue("Too small: expected string to have >=1 characters", "too_small")),
            (long("x", 200), String::new()),
            (long("🌷", 200), String::new()),
            (long("x", 201), issue("Too big: expected string to have <=200 characters", "too_big")),
            ("q=a&q=b".into(), issue(list, "invalid_type")),
        ] {
            let mut fields = Fields::written(js::query(&query));
            fields.text("q", 1..=200);
            assert_eq!(refused_for(fields), expected, "{query}");
        }
        let not_one = issue(r#"Invalid option: expected one of \"open\"|\"all\""#, "invalid_value");
        for (query, one, expected) in [("", None, ""), ("q=open", Some("open"), ""), ("q=", None, &not_one), ("q=open&q=all", None, &not_one)] {
            let mut fields = Fields::written(js::query(query));
            let read = fields.maybe_one_of("q", &["open", "all"]);
            assert!(read == one || !expected.is_empty(), "{query}");
            assert_eq!(refused_for(fields), expected, "{query}");
        }
        let neither = issue("Invalid input", "invalid_union");
        for (query, flag, expected) in [("", None, ""), ("q=true", Some(true), ""), ("q=false", Some(false), ""), ("q=1", None, &neither), ("q=true&q=true", None, &neither)] {
            let mut fields = Fields::written(js::query(query));
            let read = fields.maybe_flag("q");
            assert!(read == flag || !expected.is_empty(), "{query}");
            assert_eq!(refused_for(fields), expected, "{query}");
        }
    }}
