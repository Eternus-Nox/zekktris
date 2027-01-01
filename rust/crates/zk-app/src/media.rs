//! Makes pictures smaller, with a program of ours (rust/crates/zk-media,
//! apps/api/src/lib/media.ts). It runs once for each, in a process of its own:
//! a file made to attack a decoder finds nothing there, no secret and no open
//! file, and the memory that a large photo takes is given back at once.

use crate::spots::Spot;
use crate::turns::Turns;
use std::fs::File;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt as _;
use tokio::process::Command;
use tokio::sync::Semaphore;
use tokio::time::timeout;
use zk_core::id::Id;

/// Longer than the largest picture takes on a slow machine.
const PATIENCE: Duration = Duration::from_secs(60);
const MOST: usize = 256 * 1024 * 1024;

pub struct Media {
    program: Option<PathBuf>,
    /// A photo of 100 megapixels takes most of a gigabyte while it is read, and
    /// Node, behind this program, may be at another.
    still: Semaphore,
    /// One that moves takes seconds. Photos don't wait behind it.
    moving: Semaphore,
    /// Of each person one at a time. Whoever sends forty large pictures would
    /// otherwise hold up everybody else's until all of them are done.
    turns: Turns,
}

pub enum Made {
    Picture(Picture),
    /// It is better left as it is. Why, in a word.
    LeftAlone(String),
}

pub struct Picture {
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

impl Media {
    pub fn new(program: PathBuf) -> Media {
        let program = Some(program).filter(|p| p.is_file());
        if program.is_none() {
            log!(Warn, "zk-media was not found: pictures are stored as they are uploaded");
        }
        Media { program, still: Semaphore::new(1), moving: Semaphore::new(1), turns: Turns::new(1) }
    }

    pub fn is_there(&self) -> bool {
        self.program.is_some()
    }

    /// Upright, without anything the camera wrote into it, and with no side
    /// longer than `side`. `None`: it is better kept as it is. `by`: whose it is.
    pub async fn webp(&self, file: File, side: u32, quality: u32, by: Id) -> Option<Picture> {
        match self.run(&self.still, &["webp", &side.to_string(), &quality.to_string()], file, by).await? {
            Made::Picture(picture) => Some(picture),
            Made::LeftAlone(_) => None,
        }
    }

    /// The same kind and size again, with less in it. For nobody in particular.
    pub async fn same(&self, file: File, quality: u32) -> Option<Picture> {
        match self.run(&self.still, &["same", &quality.to_string()], file, Id(0)).await? {
            Made::Picture(picture) => Some(picture),
            Made::LeftAlone(_) => None,
        }
    }

    /// The middle of a picture, no larger than the spot. If it moves, it still
    /// does. `None`: something went wrong here, or the program isn't there.
    pub async fn fit(&self, file: File, spot: &Spot, moves: bool, by: Id) -> Option<Made> {
        let lane = if moves { &self.moving } else { &self.still };
        let [width, height, moving] = [spot.width, spot.height, spot.moving].map(|n| n.to_string());
        self.run(lane, &["fit", &width, &height, "90", &moving, "75"], file, by).await
    }

    async fn run(&self, lane: &Semaphore, words: &[&str], file: File, by: Id) -> Option<Made> {
        let program = self.program.as_ref()?;
        let _theirs = self.turns.next(by).await;
        let _turn = lane.acquire().await.expect("never closed");
        let failed = |why: &str| log!(Warn, "zk-media failed", err = why);
        let child = Command::new(program)
            .args(words)
            .env_clear()
            .current_dir("/")
            .stdin(Stdio::from(file))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn();
        let mut child = child.inspect_err(|e| failed(&e.to_string())).ok()?;
        let (mut out, mut said) = (Vec::new(), Vec::new());
        let work = async {
            let (stdout, stderr) = (child.stdout.take()?, child.stderr.take()?);
            // Each is closed when that is read, or the program would wait for
            // somebody to read more.
            let (out, said) = (&mut out, &mut said);
            let picture = async move { stdout.take(MOST as u64 + 1).read_to_end(out).await };
            let words = async move { stderr.take(1000).read_to_end(said).await };
            tokio::try_join!(picture, words).ok()?;
            child.wait().await.ok()
        };
        let ended = timeout(PATIENCE, work).await;
        let said: String = String::from_utf8_lossy(&said).chars().take(200).collect();
        match ended {
            Ok(Some(status)) if status.success() && out.len() <= MOST => read(out).map(Made::Picture),
            Ok(Some(status)) if status.code() == Some(3) => Some(Made::LeftAlone(said.trim().to_owned())),
            Ok(status) => {
                // Without a word: it was killed, for want of memory as a rule.
                let how = status.map_or_else(|| "no answer".into(), |s| s.to_string());
                failed(&format!("{how} {}", said.trim()));
                None
            }
            Err(_) => {
                failed("took too long");
                None
            }
        }
    }
}

/// "width height\n" and the file.
fn read(mut out: Vec<u8>) -> Option<Picture> {
    let end = out.iter().take(32).position(|b| *b == b'\n')?;
    let (width, height) = str::from_utf8(&out[..end]).ok()?.split_once(' ')?;
    let (width, height) = (width.parse().ok()?, height.parse().ok()?);
    out.drain(..=end);
    Some(Picture { data: out, width, height })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt as _;
    use std::time::Instant;

    #[test]
    fn takes_off_the_size() {
        let picture = read(b"12 3\n\nRIFF".to_vec()).unwrap();
        assert_eq!(picture.data, b"\nRIFF");
        for out in ["", "12 3", "12\n", "a 3\n", "12 3 4\n", "                                 12 3\n"] {
            assert!(read(out.into()).is_none(), "{out:?}");
        }
    }

    /// One that does what its first word says.
    #[tokio::test]
    async fn takes_what_the_program_says() {
        let folder = std::env::temp_dir().join(zk_core::random::hex());
        std::fs::create_dir(&folder).unwrap();
        let program = folder.join("program");
        let does = "#!/bin/sh\n[ -z \"$SECRET$HOME\" ] && [ \"$PWD\" = / ] || exit 1\ncase $1 in\n\
            copy) echo 1 2; cat;;\nleave) echo ' moves ' >&2; exit 3;;\nbreak) echo no >&2; exit 1;;\nlong) echo 1 2; yes >&2;;\nesac\n";
        std::fs::write(&program, does).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let (media, input) = (Media::new(program.clone()), || File::open(&program).unwrap());
        let run = async |word| media.run(&media.still, &[word], input(), Id(1)).await;
        let Some(Made::Picture(copy)) = run("copy").await else { panic!() };
        assert_eq!(copy.data, does.as_bytes());
        assert!(matches!(run("leave").await, Some(Made::LeftAlone(why)) if why == "moves"));
        assert!(run("break").await.is_none());
        let begun = Instant::now();
        assert!(run("long").await.is_none());
        assert!(begun.elapsed() < Duration::from_secs(5), "nobody reads the rest");
        assert!(Media::new(folder.join("none")).webp(input(), 1, 1, Id(1)).await.is_none());
        std::fs::remove_dir_all(folder).unwrap();
    }
}
