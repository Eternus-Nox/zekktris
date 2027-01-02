//! Files that people send, on their way to where they stay
//! (apps/api/src/services/uploads.ts).
//!
//! Each has a folder of its own: `<uploads>/<id>/<key>/<name>`. An id is hardly
//! more than the time, and many names are always the same, so the key is what
//! keeps others from guessing an address: anybody may load what is there.

use crate::app::App;
use crate::files::{new_key, remove_one};
use crate::image::{Header, header};
use crate::refusal::{Refusal, bad_request, internal, larger};
use crate::storage::Storage;
use std::io;
use std::os::unix::fs::FileExt as _;
use std::path::{Path, PathBuf};
use tokio::fs::{self, File};
use tokio::io::{AsyncWriteExt as _, BufWriter};
use tokio::task::spawn_blocking;
use zk_core::id::Id;
use zk_core::js;

pub const MB: u64 = 1024 * 1024;
/// What a file is called until all is known about it.
const FOR_NOW: &str = "upload";
/// In all frames together. As much as zk-media reads.
pub const MOST_PIXELS: u64 = 100_000_000;
pub const DAMAGED: &str = "That image can’t be read. It may be damaged.";

/// A folder for one file. It goes again unless the file stays.
struct Place {
    id: Id,
    key: String,
    folder: PathBuf,
    stays: bool,
    storage: Storage,
}

impl Place {
    fn new(app: &App) -> Place {
        let id = app.ids.next();
        Place { id, key: new_key(), folder: app.uploads.folder.join(id.to_string()), stays: false, storage: app.storage.clone() }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.folder.join(&self.key).join(name)
    }

    /// For something new.
    async fn made(&self, name: &str) -> io::Result<PathBuf> {
        let path = self.file(name);
        fs::create_dir_all(path.with_file_name("")).await?;
        Ok(path)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        if !self.stays {
            let (id, folder, storage) = (self.id, std::mem::take(&mut self.folder), self.storage.clone());
            let gone = spawn_blocking(move || remove_one(&folder));
            tokio::spawn(async move {
                gone.await.ok();
                storage.changed(&[id]).await;
            });
        }
    }
}

pub struct Arriving {
    file: Sent,
    most: u64,
    to: Option<BufWriter<File>>,
}

/// A file as it came.
pub struct Sent {
    /// What it is called where it comes from.
    pub name: String,
    /// What it is said to be.
    pub kind: String,
    pub size: u64,
    /// `None`: it is too large, or nobody asked for it.
    place: Option<Place>,
}

impl Arriving {
    pub async fn start(app: &App, name: String, kind: String, most: u64) -> io::Result<Arriving> {
        let place = Place::new(app);
        let to = BufWriter::with_capacity(256 * 1024, File::create(place.made(FOR_NOW).await?).await?);
        Ok(Arriving { file: Sent { name, kind, size: 0, place: Some(place) }, most, to: Some(to) })
    }

    /// For one that nobody asked for.
    pub fn nowhere(name: String, kind: String) -> Arriving {
        Arriving { file: Sent { name, kind, size: 0, place: None }, most: 0, to: None }
    }

    pub async fn take(&mut self, data: &[u8]) -> io::Result<()> {
        self.file.size += data.len() as u64;
        if self.file.size > self.most {
            (self.to, self.file.place) = (None, None);
        }
        match &mut self.to {
            Some(to) => to.write_all(data).await,
            None => Ok(()),
        }
    }

    pub async fn ended(mut self) -> io::Result<Sent> {
        if let Some(to) = &mut self.to {
            to.flush().await?;
        }
        Ok(self.file)
    }
}

impl Sent {
    /// What lies here already, once more.
    pub async fn copy(app: &App, from: &Path) -> io::Result<Sent> {
        let place = Place::new(app);
        let size = fs::copy(from, place.made(FOR_NOW).await?).await?;
        Ok(Sent { name: String::new(), kind: String::new(), size, place: Some(place) })
    }

    fn place(&self) -> Result<&Place, Refusal> {
        self.place.as_ref().ok_or_else(|| internal("a file that wasn't kept"))
    }

    pub async fn open(&self) -> Result<std::fs::File, Refusal> {
        let file = File::open(self.place()?.file(FOR_NOW)).await.map_err(internal)?;
        Ok(file.into_std().await)
    }

    /// `None`: it isn't a picture, or not one that says how large it is.
    pub async fn header(&self) -> Result<Option<Header>, Refusal> {
        let file = self.open().await?;
        spawn_blocking(move || header(|into, at| file.read_at(into, at))).await.map_err(internal)
    }

    /// Something else takes its place.
    pub async fn replace(&mut self, data: &[u8]) -> Result<(), Refusal> {
        fs::write(self.place()?.file(FOR_NOW), data).await.map_err(internal)?;
        self.size = data.len() as u64;
        Ok(())
    }
}

/// A file where it is to stay. It goes again unless `stays` is said, which has
/// its time right before the commit: if that fails nobody knows whether it did,
/// and what nobody needs the sweep takes.
pub struct Stored {
    pub id: Id,
    /// Where everybody finds it.
    pub address: String,
    pub name: String,
    pub kind: &'static str,
    pub size: u64,
    /// Of a picture, as it is shown.
    pub width: Option<u32>,
    pub height: Option<u32>,
    place: Place,
}

impl Stored {
    fn new(place: Place, name: String, kind: &'static str, size: u64, sides: Option<[u32; 2]>) -> Stored {
        let address = format!("/cdn/{}/{}/{}", place.id, place.key, js::encode_component(&name));
        let [width, height] = [0, 1].map(|side| sides.map(|sides| sides[side]));
        Stored { id: place.id, address, name, kind, size, width, height, place }
    }

    pub fn is_a_picture(&self) -> bool {
        self.kind.starts_with("image/")
    }

    pub fn stays(mut self) {
        self.place.stays = true;
    }
}

impl App {
    /// A picture that others are to see. `by`: whose it is.
    pub async fn store(&self, file: Sent, by: Id) -> Result<Stored, Refusal> {
        self.must_fit(&file, self.uploads.most)?;
        // Whatever it is called: everyone who sees it has to hold it in memory.
        // And one that we don't know a phone may.
        let header = file.header().await?.ok_or_else(|| bad_request(DAMAGED))?;
        self.put(file, Some(header), by).await
    }

    /// Any file, of up to `most` megabytes.
    pub async fn keep(&self, file: Sent, most: u64, by: Id) -> Result<Stored, Refusal> {
        self.must_fit(&file, most)?;
        let is_a_picture = kind_of(&safe_name(&file.name), &file.kind).starts_with("image/");
        let header = if is_a_picture { file.header().await? } else { None };
        self.put(file, header, by).await
    }

    /// A smaller one of a picture, for where many of them are shown. `None`: it
    /// can't be made.
    pub async fn keep_smaller(&self, picture: &Stored, by: Id) -> Result<Option<Stored>, Refusal> {
        let file = File::open(picture.place.file(&picture.name)).await.map_err(internal)?;
        let Some(webp) = self.media.webp(file.into_std().await, 480, 70, by).await else { return Ok(None) };
        let (place, name) = (Place::new(self), "thumb.webp");
        fs::write(place.made(name).await.map_err(internal)?, &webp.data).await.map_err(internal)?;
        self.storage.changed(&[place.id]).await;
        Ok(Some(Stored::new(place, name.into(), "image/webp", webp.data.len() as u64, Some([webp.width, webp.height]))))
    }

    /// A photo becomes smaller if it can.
    async fn put(&self, mut file: Sent, header: Option<Header>, by: Id) -> Result<Stored, Refusal> {
        if let Some(Header { width, height, frames, .. }) = header
            && (u64::from(width) * u64::from(height)).saturating_mul(frames.into()) > MOST_PIXELS
        {
            let frames = if frames > 1 { format!(" × {frames} frames") } else { String::new() };
            let limit = MOST_PIXELS / 1_000_000;
            return Err(bad_request(&format!("image is too large to process ({width}×{height}{frames} exceeds the {limit} megapixel limit)")));
        }
        let mut name = safe_name(&file.name);
        let mut kind = kind_of(&name, &file.kind);
        let mut sides = header.map(|header| [header.width, header.height]);
        if matches!(kind, "image/jpeg" | "image/png")
            && let Some(webp) = self.media.webp(file.open().await?, 1920, 80, by).await
            && (webp.data.len() as u64) < file.size
        {
            file.replace(&webp.data).await?;
            name.truncate(name.rfind('.').expect("that is how its kind is known"));
            name.push_str(".webp");
            (kind, sides) = ("image/webp", Some([webp.width, webp.height]));
        }

        // It gets a new id: several are shown in the order of their ids, and
        // they needn't have come in that order.
        let mut place = file.place.ok_or_else(|| internal("a file that wasn't kept"))?;
        let id = self.ids.next();
        let folder = self.uploads.folder.join(id.to_string());
        fs::rename(&place.folder, &folder).await.map_err(internal)?;
        let arrived = place.id;
        (place.id, place.folder) = (id, folder);
        fs::rename(place.file(FOR_NOW), place.file(&name)).await.map_err(internal)?;
        self.storage.changed(&[arrived, id]).await;
        Ok(Stored::new(place, name, kind, file.size, sides))
    }

    /// Whoever runs this may have another limit for films. What is inside an
    /// encrypted file its name says, if it says the truth.
    fn must_fit(&self, file: &Sent, most: u64) -> Result<(), Refusal> {
        if file.size > most * MB {
            return Err(larger(&format!("file \"{}\" exceeds {most} MB limit", file.name)));
        }
        if file.size == 0 {
            return Err(bad_request(&format!("file \"{}\" is empty", file.name)));
        }
        let name = &*safe_name(&file.name);
        let most = self.uploads.most_of_a_film;
        let encrypted = name.to_ascii_lowercase().ends_with(".zke");
        let (kind, extra) = if encrypted {
            // A `.webm` may be a voice message, and those have to get through.
            (kind_of(&name[..name.len() - 4], "audio/webm"), 1024)
        } else {
            (kind_of(name, &file.kind), 0)
        };
        if most > 0 && kind.starts_with("video/") && file.size > most * MB + extra {
            return Err(larger(&format!("video \"{}\" exceeds the {most} MB video limit", file.name)));
        }
        Ok(())
    }
}

/// Without what could lead somewhere else, or hide it.
fn safe_name(name: &str) -> String {
    let name = if name.is_empty() { "untitled" } else { name };
    let name = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let is_bad = |c| matches!(c, '\0'..='\x1f' | '<' | '>' | ':' | '"' | '|' | '?' | '*');
    let mut out = String::new();
    for c in name.chars() {
        match is_bad(c) {
            true if out.ends_with('\0') => {}
            true => out.push('\0'),
            false => out.push(c),
        }
    }
    let out = out.replace('\0', "_");
    let out = js::trim(&out);
    let visible = out.trim_start_matches('.');
    let out = if visible.len() < out.len() { format!("_{visible}") } else { out.to_owned() };
    shortened(if out.is_empty() { "untitled".into() } else { out })
}

/// Linux takes names of up to 255 bytes, in which there is room for only 85
/// Japanese letters. One is left for a `.png` that becomes a `.webp`.
const LONGEST_NAME: usize = 254;

/// Cuts a long name before what tells its kind: `.png`, or `.mov.zke`.
fn shortened(name: String) -> String {
    if name.len() <= LONGEST_NAME {
        return name;
    }
    let mut begins = name.len();
    for _ in 0..2 {
        match name[..begins].rsplit_once('.') {
            Some((before, kind)) if (1..=10).contains(&kind.len()) && kind.bytes().all(|b| b.is_ascii_alphanumeric()) => begins = before.len(),
            _ => break,
        }
    }
    let (rest, kind) = name.split_at(begins);
    format!("{}{kind}", &rest[..rest.floor_char_boundary(LONGEST_NAME - kind.len())])
}

/// By its name, whatever it is said to be: a browser that opens it must never
/// run it. What isn't in this list can only be saved.
fn kind_of(name: &str, said: &str) -> &'static str {
    let name = name.to_lowercase();
    match name.rsplit_once('.').map_or("", |(_, kind)| kind) {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "mp3" => "audio/mpeg",
        "ogg" | "oga" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "m4a" => "audio/mp4",
        // Either of the two. A voice message names its codec as well.
        "webm" if said.to_ascii_lowercase().starts_with("audio/webm") => "audio/webm",
        "webm" => "video/webm",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "pdf" => "application/pdf",
        "txt" | "log" | "md" => "text/plain",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_a_name_safe() {
        let long = "あ".repeat(100);
        for (name, safe) in [
            ("a.png", "a.png"), ("", "untitled"), ("/", "untitled"), ("..\\..\\a b.txt", "a b.txt"), ("/etc/passwd", "passwd"), ("..", "_"), ("...a.b", "_a.b"),
            ("  .. ", "_"), (" .x", "_x"), ("a<>:\"|?*b\0\x1f", "a_b_"), ("_<_", "___"), (" \u{feff}", "untitled"), ("é😀.PNG", "é😀.PNG"),
            (&long, &"あ".repeat(84)), (&format!("{long}.mov.zke"), &format!("{}.mov.zke", "あ".repeat(82))), (&format!("{long}.a.b.c"), &format!("{}.b.c", "あ".repeat(83))),
            (&format!("a.{}", "b".repeat(300)), &format!("a.{}", "b".repeat(252))),
        ] {
            assert_eq!(safe_name(name), safe, "{name:?}");
        }
    }

    #[test]
    fn knows_what_a_file_is_by_its_name() {
        for (name, said, kind) in [
            ("a.PNG", "text/html", "image/png"), ("a.html", "text/html", "application/octet-stream"), ("png", "image/png", "application/octet-stream"),
            ("a.webm", "Audio/WebM;codecs=opus", "audio/webm"), ("a.webm", "audio/ogg", "video/webm"), (".jpeg", "", "image/jpeg"), ("a.png.", "", "application/octet-stream"),
        ] {
            assert_eq!(kind_of(name, said), kind, "{name}");
        }
    }
}
