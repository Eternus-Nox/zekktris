//! CBOR (RFC 8949), as much of it as passkeys use (apps/api/src/lib/cbor.ts).
//! A new one arrives in it, and its key is kept in it.
//!
//! Devices may write only a small part of CBOR (CTAP 2.1, section 8): each
//! length comes first and in its shortest form, there are no tags, no key is
//! twice in a map, and no more than four lists and maps are in each other.
//! Anybody can send us these bytes, so the rest is refused, and so is what
//! could be there but never is, like fractions. That the keys of a map are in
//! order isn't checked: a device that sorts them wrongly does no harm.

/// What is wrong. Nothing of what was sent is in it, so it may be logged.
pub type Wrong = &'static str;

const DEEPEST: usize = 4;
/// In one list or map. Far more than any in a passkey has.
const MOST: i64 = 100;
/// JavaScript isn't sure of any beyond that.
const LARGEST: u64 = (1 << 53) - 1;

#[derive(Debug, PartialEq)]
pub enum Item<'a> {
    Number(i64),
    Bytes(&'a [u8]),
    Text(&'a str),
    Map(Map<'a>),
    /// A list, or yes or no. We look for none of them.
    Other,
}

#[derive(Debug, PartialEq)]
pub struct Map<'a>(Vec<(Key<'a>, Item<'a>)>);

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Key<'a> {
    Number(i64),
    Text(&'a str),
}

impl From<i64> for Key<'_> {
    fn from(number: i64) -> Self {
        Key::Number(number)
    }
}

impl<'a> From<&'a str> for Key<'a> {
    fn from(text: &'a str) -> Self {
        Key::Text(text)
    }
}

impl<'a> Map<'a> {
    pub fn get<'k>(&self, key: impl Into<Key<'k>>) -> Option<&Item<'a>> {
        let key = key.into();
        self.0.iter().find(|(k, _)| *k == key).map(|(_, item)| item)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// The item that `bytes` begin with, and what is behind it.
pub fn first(bytes: &[u8]) -> Result<(Item<'_>, &[u8]), Wrong> {
    let mut reader = Reader(bytes);
    let item = reader.item(0)?;
    Ok((item, reader.0))
}

/// The one item that `bytes` are.
pub fn only(bytes: &[u8]) -> Result<Item<'_>, Wrong> {
    match first(bytes)? {
        (item, []) => Ok(item),
        _ => Err("CBOR: bytes after the end"),
    }
}

/// What is left to read.
struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, length: i64) -> Result<&'a [u8], Wrong> {
        let split = usize::try_from(length).ok().and_then(|length| self.0.split_at_checked(length));
        let (taken, rest) = split.ok_or("CBOR: cut short")?;
        self.0 = rest;
        Ok(taken)
    }

    /// What the first byte leads to: a number, a length or a count.
    fn argument(&mut self, info: u8) -> Result<i64, Wrong> {
        let (size, least) = match info {
            0..24 => return Ok(info.into()),
            24 => (1, 24),
            25 => (2, 1 << 8),
            26 => (4, 1 << 16),
            27 => (8, 1 << 32),
            // They mean nothing, or a length that is found out on the way.
            _ => return Err("CBOR: no length"),
        };
        let value = self.take(size)?.iter().fold(0, |value, byte| value << 8 | u64::from(*byte));
        match value {
            _ if value < least => Err("CBOR: longer than needed"),
            0..=LARGEST => Ok(value.cast_signed()),
            _ => Err("CBOR: number too large"),
        }
    }

    /// How many items are in a list or a map that is in so many others.
    fn count(&mut self, info: u8, depth: usize) -> Result<i64, Wrong> {
        if depth == DEEPEST {
            return Err("CBOR: too deep");
        }
        let items = self.argument(info)?;
        if items <= MOST { Ok(items) } else { Err("CBOR: too many items") }
    }

    fn item(&mut self, depth: usize) -> Result<Item<'a>, Wrong> {
        let first = self.take(1)?[0];
        let (kind, info) = (first >> 5, first & 0x1f);
        Ok(match kind {
            0 => Item::Number(self.argument(info)?),
            1 => Item::Number(-1 - self.argument(info)?),
            2 => {
                let length = self.argument(info)?;
                Item::Bytes(self.take(length)?)
            }
            3 => {
                let length = self.argument(info)?;
                Item::Text(str::from_utf8(self.take(length)?).map_err(|_| "CBOR: not UTF-8")?)
            }
            4 => {
                for _ in 0..self.count(info, depth)? {
                    self.item(depth + 1)?;
                }
                Item::Other
            }
            5 => {
                let mut map = Map(Vec::new());
                for _ in 0..self.count(info, depth)? {
                    let key = match self.item(depth + 1)? {
                        Item::Number(number) => Key::Number(number),
                        Item::Text(text) => Key::Text(text),
                        _ => return Err("CBOR: odd key"),
                    };
                    if map.get(key).is_some() {
                        return Err("CBOR: key twice");
                    }
                    map.0.push((key, self.item(depth + 1)?));
                }
                Item::Map(map)
            }
            _ if matches!(first, 0xf4 | 0xf5) => Item::Other,
            _ => return Err("CBOR: kind of item no passkey has"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::vectors::vectors;
    use super::*;
    use serde_json::{Value, json};
    use zk_core::hex;

    fn shown(item: &Item) -> Value {
        let key = |key: &Key| match key {
            Key::Number(number) => json!(number),
            Key::Text(text) => json!({ "text": text }),
        };
        match item {
            Item::Number(number) => json!(number),
            Item::Bytes(bytes) => json!({ "bytes": hex::of(bytes) }),
            Item::Text(text) => json!({ "text": text }),
            Item::Map(Map(items)) => json!({ "map": items.iter().map(|(k, item)| json!([key(k), shown(item)])).collect::<Vec<_>>() }),
            Item::Other => Value::Null,
        }
    }

    #[test]
    fn reads_what_node_reads() {
        for (text, nodes) in vectors().cbor {
            let bytes = hex::read(&text).unwrap();
            let ours = match first(&bytes) {
                Ok((item, rest)) => json!({ "item": shown(&item), "end": bytes.len() - rest.len() }),
                Err(why) => json!(why),
            };
            assert_eq!(ours, nodes, "{text}");
        }
    }
}
