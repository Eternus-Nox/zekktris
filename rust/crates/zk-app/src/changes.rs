//! Changing only what was sent.

use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use zk_core::db::Json;

/// New values by the names that the apps have for them. A statement takes them
/// with `jsonb_populate_record(row, changes)`: what isn't among them stays as
/// it is in the row.
#[derive(Default, Clone)]
pub struct Changes(Map<String, Value>);

impl Changes {
    /// `None` is what wasn't sent.
    pub fn set(&mut self, name: &str, value: Option<impl Serialize>) {
        if let Some(value) = value {
            self.0.insert(name.to_owned(), serde_json::json!(value));
        }
    }

    pub fn get(&self, name: &str) -> Option<&Value> {
        self.0.get(name)
    }

    pub fn has(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }

    /// By the names of the columns.
    pub fn columns(&self) -> Json {
        Json::of(&self.0.iter().map(|(name, value)| (as_column(name), value)).collect::<BTreeMap<_, _>>())
    }

    /// For the audit log.
    pub fn noted(self) -> Value {
        Value::Object(self.0)
    }
}

/// `avatarUrl` is `avatar_url`.
fn as_column(name: &str) -> String {
    let mut column = String::with_capacity(name.len() + 4);
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            column.push('_');
        }
        column.push(c.to_ascii_lowercase());
    }
    column
}

#[cfg(test)]
mod tests {
    use super::*;
    use zk_core::id::Id;

    #[test]
    fn holds_only_what_was_sent() {
        let mut changes = Changes::default();
        changes.set("name", Some("a"));
        changes.set("avatarUrl", Some(None::<String>));
        changes.set("locationChannelId", Some(Id(7)));
        changes.set("bio", None::<String>);
        assert!(changes.has("avatarUrl") && !changes.has("bio"));
        assert_eq!(changes.columns().0.get(), r#"{"avatar_url":null,"location_channel_id":"7","name":"a"}"#);
        assert_eq!(changes.noted().to_string(), r#"{"avatarUrl":null,"locationChannelId":"7","name":"a"}"#);
    }
}
