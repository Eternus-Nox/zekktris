//! Small things to do with lists of rows.

use std::collections::{BTreeSet, HashMap};
use std::hash::Hash;
use zk_core::db::Failed;
use zk_core::id::Id;

/// The database isn't asked what belongs to nothing.
pub async fn unless_none<R>(ids: &[Id], rows: impl Future<Output = Result<Vec<R>, Failed>>) -> Result<Vec<R>, Failed> {
    if ids.is_empty() { Ok(Vec::new()) } else { rows.await }
}

pub fn grouped<K: Hash + Eq, T>(items: Vec<T>, key: impl Fn(&T) -> K) -> HashMap<K, Vec<T>> {
    let mut groups: HashMap<K, Vec<T>> = HashMap::new();
    for item in items {
        groups.entry(key(&item)).or_default().push(item);
    }
    groups
}

/// Each once, in order.
pub fn distinct(ids: impl Iterator<Item = Option<Id>>) -> Vec<Id> {
    ids.flatten().collect::<BTreeSet<_>>().into_iter().collect()
}
