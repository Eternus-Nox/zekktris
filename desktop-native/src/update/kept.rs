//! The folder in which a newer version waits until it is taken: the program, and the file that offered it. Only this person
//! may write here, as in the folder of the app itself. Both are looked at again before they are used: a computer that went
//! off in the middle leaves half a file.

use super::{FILE, Offer, Source, Version};
use std::path::{Path, PathBuf};
use std::{fs, io};

pub struct Kept(PathBuf);

impl Kept {
    /// `data`: the folder with what the app stores, in which only this person may write.
    pub fn new(data: &Path) -> Kept {
        Kept(data.join("update"))
    }

    /// Fetches the program of this offer with `fetch`, which gets its address, where to put it, and its size.
    pub fn fetch(&self, offer: &Offer, fetch: impl Fn(&str, &Path, u64) -> io::Result<()>) -> io::Result<()> {
        self.clear();
        fs::create_dir_all(&self.0)?;
        fetch(&offer.address, &self.0.join(&offer.file), offer.size)?;
        self.program(offer)?;
        // Last: without this one nothing waits here.
        fs::write(self.0.join(FILE), &offer.said)
    }

    /// What waits here, if it is whole and newer than the program that runs. Anything else is thrown away.
    pub fn offer(&self, source: &Source, own: Version) -> Option<Offer> {
        let file = fs::read_to_string(self.0.join(FILE)).unwrap_or_default();
        let offer = source.newer(&file, own).ok().flatten().filter(|offer| self.program(offer).is_ok());
        if offer.is_none() {
            self.clear();
        }
        offer
    }

    /// The program of this offer, if it is here and whole.
    pub fn program(&self, offer: &Offer) -> io::Result<PathBuf> {
        let program = self.0.join(&offer.file);
        let is_whole = offer.is(fs::File::open(&program)?)?;
        if is_whole { Ok(program) } else { Err(io::Error::other("it isn't the program that was offered")) }
    }

    pub fn clear(&self) {
        // Most of the time there is none.
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{OWN, PROGRAM, offered, source};
    use super::*;
    use std::env;

    /// A folder of its own for each test.
    fn kept(name: &str) -> Kept {
        let data = env::temp_dir().join(format!("zekktris-kept-{name}-{}", std::process::id()));
        Kept::new(&data)
    }

    fn brings(bytes: &'static [u8]) -> impl Fn(&str, &Path, u64) -> io::Result<()> {
        move |address, to, size| {
            assert_eq!((address, size), ("https://example.com/Zekktris-2.0.1.zip", PROGRAM.len() as u64));
            fs::write(to, bytes)
        }
    }

    #[test]
    fn what_was_fetched_waits_for_the_next_start() {
        let kept = kept("waits");
        assert_eq!(kept.offer(&source(), OWN), None);
        let offer = offered();
        kept.fetch(&offer, brings(PROGRAM)).unwrap();
        assert_eq!(kept.offer(&source(), OWN).as_ref(), Some(&offer));
        assert_eq!(fs::read(kept.program(&offer).unwrap()).unwrap(), PROGRAM);
        // And then it runs.
        assert_eq!(kept.offer(&source(), offer.version), None);
        assert!(!kept.0.exists());
    }

    #[test]
    fn another_program_is_never_kept() {
        let kept = kept("other");
        assert!(kept.fetch(&offered(), brings(b"a program?")).is_err());
        assert_eq!(kept.offer(&source(), OWN), None);
        assert!(kept.fetch(&offered(), |_, _, _| Err(io::Error::other("no network"))).is_err());
        assert_eq!(kept.offer(&source(), OWN), None);
    }

    #[test]
    fn what_is_changed_while_it_waits_is_thrown_away() {
        for (name, changes) in [("zip", "Zekktris-2.0.1.zip"), ("json", FILE)] {
            let kept = kept(name);
            kept.fetch(&offered(), brings(PROGRAM)).unwrap();
            fs::write(kept.0.join(changes), "b program").unwrap();
            assert_eq!(kept.offer(&source(), OWN), None, "{name}");
            assert!(!kept.0.exists());
        }
    }

    #[test]
    fn nothing_of_the_one_before_is_left() {
        let kept = kept("before");
        kept.fetch(&offered(), brings(PROGRAM)).unwrap();
        fs::write(kept.0.join("Zekktris-2.0.0.zip"), "older").unwrap();
        kept.fetch(&offered(), brings(PROGRAM)).unwrap();
        assert_eq!(fs::read_dir(&kept.0).unwrap().count(), 2);
        kept.clear();
    }
}
