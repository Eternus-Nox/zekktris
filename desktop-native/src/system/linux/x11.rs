//! As much of X11 as this program asks for itself: which windows and screens there are, pictures of them, how long nobody
//! has touched anything, and that a window wants to be looked at. Everything else Chromium does.
//!
//! One question, one answer, over the same socket that every X11 program uses. Numbers go in the order of this computer.

use std::env;
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::os::linux::net::SocketAddrExt;
use std::os::unix::net::{SocketAddr, UnixStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Nobody waits longer for an answer from this same computer.
const PATIENCE: Duration = Duration::from_secs(3);
/// No answer is longer: a picture of a very large screen has 130 million bytes.
const LONGEST: usize = 200_000_000;

pub struct X11 {
    line: Box<dyn Line>,
    /// How many questions there were. Each answer says which one it belongs to, in 16 bits.
    asked: u16,
    /// The window behind all others.
    pub root: u32,
    /// How many bits a dot has.
    depth: u8,
}

trait Line: Read + Write + Send {}
impl<T: Read + Write + Send> Line for T {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Area {
    pub x: i16,
    pub y: i16,
    pub width: u16,
    pub height: u16,
}

/// Of each dot blue, green, red and one more byte, row by row from the top.
pub struct Dots {
    pub width: usize,
    pub height: usize,
    pub bytes: Vec<u8>,
}

/// A property whose kind doesn't matter.
pub const ANY: u32 = 0;

impl X11 {
    /// As `DISPLAY` says.
    pub fn open() -> io::Result<X11> {
        let (host, number) = place(&env::var("DISPLAY").unwrap_or_default()).ok_or_else(|| odd("there is no DISPLAY"))?;
        let mut line = connect(&host, number)?;
        let (name, secret) = allowed(number).unwrap_or_default();
        let order = if cfg!(target_endian = "little") { b'l' } else { b'B' };
        let mut hello = vec![order, 0];
        for number in [11, 0, name.len() as u16, secret.len() as u16, 0] {
            hello.extend(number.to_ne_bytes());
        }
        for text in [name, secret] {
            hello.extend(text);
            fill(&mut hello);
        }
        line.write_all(&hello)?;
        let mut head = [0; 8];
        line.read_exact(&mut head)?;
        let mut about = vec![0; usize::from(u16_at(&head, 6)) * 4];
        line.read_exact(&mut about)?;
        if head[0] != 1 {
            return Err(odd("X11 doesn't let this program in"));
        }
        let (root, depth) = first_screen(&about).ok_or_else(|| odd("X11 has no screen"))?;
        Ok(X11 { line, asked: 0, root, depth })
    }

    /// `number` and `detail` say what is asked, `rest` is what belongs to it.
    fn tell(&mut self, number: u8, detail: u8, rest: &[u8]) -> io::Result<()> {
        let mut words = vec![number, detail, 0, 0];
        words.extend(rest);
        fill(&mut words);
        let long = (words.len() / 4) as u16;
        words[2..4].copy_from_slice(&long.to_ne_bytes());
        self.asked = self.asked.wrapping_add(1);
        self.line.write_all(&words)
    }

    /// The whole answer. What the server tells about other things in the meantime doesn't matter to anybody here.
    fn ask(&mut self, number: u8, detail: u8, rest: &[u8]) -> io::Result<Vec<u8>> {
        self.tell(number, detail, rest)?;
        loop {
            let mut answer = vec![0; 32];
            self.line.read_exact(&mut answer)?;
            match answer[0] {
                // To something that was only told. Nobody waits for that.
                0 if u16_at(&answer, 2) != self.asked => {}
                0 => return Err(odd(&format!("X11 says no: {}", answer[1]))),
                1 => {
                    let more = u32_at(&answer, 4) as usize * 4;
                    if more > LONGEST {
                        return Err(odd("X11 says too much"));
                    }
                    answer.resize(32 + more, 0);
                    self.line.read_exact(&mut answer[32..])?;
                    return Ok(answer);
                }
                _ => {}
            }
        }
    }

    /// The number that stands for a name.
    pub fn atom(&mut self, name: &str) -> io::Result<u32> {
        let mut rest = (name.len() as u16).to_ne_bytes().to_vec();
        rest.extend([0, 0]);
        rest.extend(name.as_bytes());
        Ok(u32_at(&self.ask(16, 0, &rest)?, 8))
    }

    /// Empty: the window has no such property, or there is no such window.
    pub fn property(&mut self, window: u32, name: u32, kind: u32) -> Vec<u8> {
        let rest = numbers(&[window, name, kind, 0, (LONGEST / 4) as u32]);
        let Ok(answer) = self.ask(20, 0, &rest) else { return vec![] };
        let long = u32_at(&answer, 16) as usize * usize::from(answer[1] / 8);
        answer.get(32..32 + long).unwrap_or_default().to_vec()
    }

    /// Puts another value in the place of a property. Each of its numbers has 32 bits.
    pub fn set_property(&mut self, window: u32, name: u32, kind: u32, value: &[u32]) -> io::Result<()> {
        let mut rest = numbers(&[window, name, kind, 32, value.len() as u32]);
        rest.extend(numbers(value));
        self.tell(18, 0, &rest)
    }

    /// The lowest one first.
    pub fn children(&mut self, window: u32) -> Vec<u32> {
        let Ok(answer) = self.ask(15, 0, &numbers(&[window])) else { return vec![] };
        answer[32..].chunks_exact(4).take(u16_at(&answer, 16).into()).map(|it| u32_at(it, 0)).collect()
    }

    /// Where it is in the window around it, and how large.
    pub fn area(&mut self, window: u32) -> io::Result<Area> {
        Ok(area_at(&self.ask(14, 0, &numbers(&[window]))?, 12))
    }

    /// Nothing, where the dots of this screen look otherwise than on any computer of these days.
    pub fn picture(&mut self, of: u32, Area { x, y, width, height }: Area) -> Option<Dots> {
        let mut rest = numbers(&[of]);
        rest.extend([x.to_ne_bytes(), y.to_ne_bytes(), width.to_ne_bytes(), height.to_ne_bytes()].concat());
        rest.extend(numbers(&[u32::MAX]));
        let answer = self.ask(73, 2, &rest).ok()?;
        let (width, height) = (usize::from(width), usize::from(height));
        let bytes = answer.get(32..32 + width * height * 4)?.to_vec();
        ([24, 32].contains(&answer[1]) && self.depth >= 24).then_some(Dots { width, height, bytes })
    }

    /// The number by which an extension of X11 is asked. `None`: this one doesn't have it.
    fn extension(&mut self, name: &str) -> Option<u8> {
        let mut rest = (name.len() as u16).to_ne_bytes().to_vec();
        rest.extend([0, 0]);
        rest.extend(name.as_bytes());
        let answer = self.ask(98, 0, &rest).ok()?;
        (answer[8] == 1).then(|| answer[9])
    }

    /// Each screen with the number that stands for its name, and where it is.
    pub fn screens(&mut self) -> Vec<(u32, Area)> {
        let Some(screens) = self.extension("RANDR") else { return vec![] };
        // An extension wants to hear first which version somebody knows.
        let knows = self.ask(screens, 0, &numbers(&[1, 5])).is_ok();
        let mut rest = numbers(&[self.root]);
        rest.extend([1, 0, 0, 0]);
        let Some(answer) = self.ask(screens, 42, &rest).ok().filter(|_| knows) else { return vec![] };
        let (mut all, mut at) = (vec![], 32);
        for _ in 0..u32_at(&answer, 12) {
            if answer.len() < at + 24 {
                break;
            }
            all.push((u32_at(&answer, at), area_at(&answer, at + 8)));
            at += 24 + usize::from(u16_at(&answer, at + 6)) * 4;
        }
        all
    }

    /// Keeps what is in the windows even where another one lies over them. It ends with this line. Where the desktop does
    /// that already it says no, and nothing is needed.
    pub fn keep_what_is_covered(&mut self) {
        if let Some(keeps) = self.extension("Composite") {
            let _ = self.ask(keeps, 0, &numbers(&[0, 4]));
            let mut rest = numbers(&[self.root]);
            rest.extend([0, 0, 0, 0]);
            let _ = self.tell(keeps, 2, &rest);
        }
    }

    /// How long nobody has touched a key or the mouse.
    pub fn untouched(&mut self) -> Option<Duration> {
        let keeps_time = self.extension("MIT-SCREEN-SAVER")?;
        let answer = self.ask(keeps_time, 1, &numbers(&[self.root])).ok()?;
        Some(Duration::from_millis(u32_at(&answer, 16).into()))
    }
}

fn odd(why: &str) -> io::Error {
    io::Error::other(why)
}

/// `[host]:number[.screen]`
fn place(display: &str) -> Option<(String, u16)> {
    let (host, number) = display.rsplit_once(':')?;
    let number = number.split('.').next()?.parse().ok()?;
    Some((host.trim_end_matches('/').to_owned(), number))
}

fn connect(host: &str, number: u16) -> io::Result<Box<dyn Line>> {
    if !["", "unix"].contains(&host) {
        let line = TcpStream::connect((host, 6000 + number))?;
        line.set_read_timeout(Some(PATIENCE))?;
        return Ok(Box::new(line));
    }
    let path = format!("/tmp/.X11-unix/X{number}");
    // Some desktops have only the one that isn't a file.
    let without_file = || UnixStream::connect_addr(&SocketAddr::from_abstract_name(path.as_bytes())?);
    let line = UnixStream::connect(&path).or_else(|_| without_file())?;
    line.set_read_timeout(Some(PATIENCE))?;
    Ok(Box::new(line))
}

/// The word by which the server knows this person, and its kind. Without one it may still let them in.
fn allowed(number: u16) -> Option<(Vec<u8>, Vec<u8>)> {
    let file = env::var_os("XAUTHORITY").map(PathBuf::from).or_else(|| Some(env::home_dir()?.join(".Xauthority")))?;
    let host = std::fs::read(Path::new("/proc/sys/kernel/hostname")).unwrap_or_default();
    word_for(&std::fs::read(file).ok()?, host.trim_ascii(), number)
}

/// Each entry: for which kind of computer, which one, which display, what kind of word, and the word. Each but the first
/// has its length before it.
fn word_for(all: &[u8], host: &[u8], number: u16) -> Option<(Vec<u8>, Vec<u8>)> {
    const THIS_COMPUTER: u16 = 256;
    const EVERY_COMPUTER: u16 = 65_535;
    let (mut rest, number, mut another) = (all, number.to_string(), None);
    while rest.len() > 2 {
        let kind = u16::from_be_bytes([rest[0], rest[1]]);
        rest = &rest[2..];
        let mut next = || -> Option<&[u8]> {
            let (long, more) = rest.split_at_checked(2)?;
            let (text, more) = more.split_at_checked(u16::from_be_bytes([long[0], long[1]]).into())?;
            rest = more;
            Some(text)
        };
        let (computer, display, name, word) = (next()?, next()?, next()?, next()?);
        if name != b"MIT-MAGIC-COOKIE-1" || !(display.is_empty() || display == number.as_bytes()) {
            continue;
        }
        let found = (name.to_vec(), word.to_vec());
        if kind == EVERY_COMPUTER || kind == THIS_COMPUTER && computer == host {
            return Some(found);
        }
        // The computer may have had another name when somebody signed in.
        another = another.or(Some(found));
    }
    another
}

/// The window behind all others on the first screen, and how many bits a dot has there.
fn first_screen(about: &[u8]) -> Option<(u32, u8)> {
    let (maker, kinds) = (usize::from(u16_at(about.get(..32)?, 16)), usize::from(about[21]));
    let screen = about.get(32 + maker.next_multiple_of(4) + kinds * 8..)?.get(..40)?;
    Some((u32_at(screen, 0), screen[38]))
}

/// Everything in X11 begins at a multiple of four.
fn fill(words: &mut Vec<u8>) {
    words.resize(words.len().next_multiple_of(4), 0);
}

fn numbers(all: &[u32]) -> Vec<u8> {
    all.iter().flat_map(|number| number.to_ne_bytes()).collect()
}

pub fn u32_at(bytes: &[u8], at: usize) -> u32 {
    bytes.get(at..at + 4).map_or(0, |it| u32::from_ne_bytes([it[0], it[1], it[2], it[3]]))
}

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    bytes.get(at..at + 2).map_or(0, |it| u16::from_ne_bytes([it[0], it[1]]))
}

fn area_at(bytes: &[u8], at: usize) -> Area {
    let number = |n: usize| u16_at(bytes, at + n * 2);
    Area { x: number(0) as i16, y: number(1) as i16, width: number(2), height: number(3) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_display_is_read() {
        assert_eq!(place(":0"), Some((String::new(), 0)));
        assert_eq!(place("unix:12.3"), Some(("unix".into(), 12)));
        assert_eq!(place("far.example:10.0"), Some(("far.example".into(), 10)));
        assert_eq!([place(""), place("wayland-0"), place(":x")], [const { None }; 3]);
    }

    fn entry(kind: u16, of: [&[u8]; 4]) -> Vec<u8> {
        let mut all = kind.to_be_bytes().to_vec();
        for text in of {
            all.extend((text.len() as u16).to_be_bytes());
            all.extend(text);
        }
        all
    }

    #[test]
    fn the_word_for_this_display_is_found() {
        let cookie: &[u8] = b"MIT-MAGIC-COOKIE-1";
        let file = [
            entry(0, [&[192, 168, 1, 2], b"0", cookie, b"far"]),
            entry(256, [b"here", b"1", cookie, b"another display"]),
            entry(256, [b"here", b"0", b"XDM-AUTHORIZATION-1", b"another kind"]),
            entry(256, [b"here", b"0", cookie, b"this one"]),
        ]
        .concat();
        let word = |host: &[u8], number| word_for(&file, host, number).map(|(_, word)| String::from_utf8(word).unwrap());
        assert_eq!(word(b"here", 0).as_deref(), Some("this one"));
        assert_eq!(word(b"renamed", 1).as_deref(), Some("another display"));
        assert_eq!(word(b"here", 7), None);
        let every = entry(65_535, [b"", b"", cookie, b"every"]);
        assert_eq!(word_for(&every, b"x", 5).unwrap().1, b"every");
        // A file that breaks off.
        assert_eq!(word_for(&file[..40], b"here", 0).map(|(_, word)| word), None);
    }
}
