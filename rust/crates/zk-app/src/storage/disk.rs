//! What lies in the folder for uploads: for each file a folder that is named by its
//! id. There it has another around it, named by its key, and only one from before
//! there were keys has none.

use crate::files::is_key;
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::{self, FileType, Metadata};
use std::io::{self, ErrorKind};
use std::path::Path;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use zk_core::db::Millis;
use zk_core::id::Id;

/// So many of them are read at the same time, or the disk would have no time for
/// anybody else.
const AT_ONCE: usize = 4;

#[derive(Default)]
pub struct File {
    /// Below its own folder: `<key>/<name>`, or `<name>`. `None`: there is none, or
    /// none that is whole.
    pub name: Option<String>,
    /// Of all that is in the folder.
    pub bytes: u64,
    /// When the folder was: that is when the file came, as a rule.
    pub changed: Millis,
}

/// What the folder for uploads has in it. Before the first upload there is none.
pub fn all_in(uploads: &Path) -> io::Result<Vec<OsString>> {
    match fs::read_dir(uploads) {
        Ok(found) => found.map(|one| Ok(one?.file_name())).collect(),
        Err(why) if why.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(why) => Err(why),
    }
}

/// Another name isn't from us.
pub fn id_of(name: &OsString) -> Option<Id> {
    let name = name.to_str()?;
    Id::parse(name).filter(|id| id.to_string() == name)
}

/// Each file that is there.
pub fn read_all(uploads: &Path) -> io::Result<BTreeMap<Id, File>> {
    let ids: Vec<Id> = all_in(uploads)?.iter().filter_map(id_of).collect();
    let read_some = |ids: &[Id]| -> Vec<(Id, File)> { ids.iter().filter_map(|id| Some((*id, read(uploads, *id)?))).collect() };
    Ok(thread::scope(|all| {
        let parts = ids.chunks(ids.len().div_ceil(AT_ONCE).max(1));
        let parts: Vec<_> = parts.map(|ids| all.spawn(move || read_some(ids))).collect();
        parts.into_iter().flat_map(|part| part.join().expect("nothing in it panics")).collect()
    }))
}

/// `None`: it isn't there.
pub fn read(uploads: &Path, id: Id) -> Option<File> {
    let folder = uploads.join(id.to_string());
    let about = fs::metadata(&folder).ok().filter(Metadata::is_dir)?;
    let (mut bytes, mut name, mut with_key) = (0, None, None);
    let mut weigh = |file: &Path| bytes += fs::metadata(file).map_or(0, |file| file.len());
    for (one, kind) in list(&folder) {
        if kind.is_file() {
            weigh(&folder.join(&one));
            if is_whole(&one) {
                name.get_or_insert(one);
            }
        } else if kind.is_dir() {
            for (inner, _) in list(&folder.join(&one)).into_iter().filter(|(_, kind)| kind.is_file()) {
                weigh(&folder.join(&one).join(&inner));
                if is_key(&one) && is_whole(&inner) {
                    with_key.get_or_insert_with(|| format!("{one}/{inner}"));
                }
            }
        }
    }
    Some(File { name: name.or(with_key), bytes, changed: about.modified().map_or(Millis(0), in_ms) })
}

/// In the order of their names. What can't be read is as good as empty.
fn list(folder: &Path) -> Vec<(String, FileType)> {
    let found = fs::read_dir(folder).into_iter().flatten().flatten();
    let mut all: Vec<_> = found.filter_map(|one| Some((one.file_name().into_string().ok()?, one.file_type().ok()?))).collect();
    all.sort_by(|(a, _), (b, _)| a.cmp(b));
    all
}

/// What is half written begins with a dot, and a name that somebody gave never does.
fn is_whole(name: &str) -> bool {
    !name.starts_with('.')
}

/// Rounded, as Node does it.
fn in_ms(time: SystemTime) -> Millis {
    let since = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    Millis(((since.as_secs() * 1000) as f64 + f64::from(since.subsec_nanos()) / 1e6).round() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    const KEY: &str = "Aa0_-Aa0_-Aa0_-Aa0_-Aa";

    #[test]
    fn reads_what_lies_there() {
        let uploads = std::env::temp_dir().join(zk_core::random::hex());
        assert!(all_in(&uploads).unwrap().is_empty());
        for (file, bytes) in [
            ("1/b.png", 1), ("1/a.png", 2), (&format!("1/{KEY}/0.png"), 4),
            (&format!("2/{KEY}/.b.webp.compress.tmp"), 1), (&format!("2/{KEY}/c.PNG"), 2), ("2/other/a.png", 4), ("2/.a", 8), (&format!("2/{KEY}/deep/a"), 16),
            ("3/.a", 1), ("3/other/a.png", 2), ("04/a", 1), ("99999999999999999999/a", 1), ("-5/a", 1), ("x/a", 1),
        ] {
            let path = uploads.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, vec![0; bytes]).unwrap();
        }
        fs::create_dir(uploads.join("5")).unwrap();
        fs::write(uploads.join("6"), "no folder").unwrap();
        let time = UNIX_EPOCH + Duration::from_nanos(1_700_000_000_123_500_000);
        fs::File::open(uploads.join("5")).unwrap().set_modified(time).unwrap();

        let all = read_all(&uploads).unwrap();
        let found: Vec<_> = all.iter().map(|(id, file)| (id.0, file.name.as_deref(), file.bytes)).collect();
        assert_eq!(found, [(1, Some("a.png"), 7), (2, Some(&*format!("{KEY}/c.PNG")), 15), (3, None, 3), (5, None, 0)]);
        assert_eq!(all[&Id(5)].changed.0, 1_700_000_000_124);
        assert!(all_in(&uploads).unwrap().len() > all.len());
        assert!(all_in(&uploads.join("6")).is_err());
        fs::remove_dir_all(uploads).unwrap();
        assert_eq!(["4", "04", "-4", "x"].map(|name| id_of(&name.into())), [Some(Id(4)), None, None, None]);
    }
}
