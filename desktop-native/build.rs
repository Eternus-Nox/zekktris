//! Puts into the exe for Windows what the system reads there before it starts: the icon, the name and the version, and
//! the manifest. The linker takes them as a compiled resource file (.res), which is simple enough to be written here.
//!
//! On Linux it says where Chromium's library will lie, and which version of it that is.

use std::{env, fs, path::Path};

/// The same one that the Electron app has.
const ICON: &str = "pack/windows/icon.ico";
const MANIFEST: &str = "pack/windows/app.manifest";
/// `{controls}` in the manifest. It isn't written there, because in four parts a version looks like a computer's address
/// to everybody who searches for one.
const CONTROLS: u16 = 6;

/// Windows' numbers for these kinds of things.
const PICTURE: u16 = 3;
const PICTURES: u16 = 14;
const VERSION: u16 = 16;
const SETTINGS: u16 = 24;

/// English, and text in UTF-16.
const LANGUAGE: u16 = 0x0409;
const LETTERS: u16 = 1200;

fn main() {
    println!("cargo:rerun-if-changed={ICON}");
    println!("cargo:rerun-if-changed={MANIFEST}");
    if env::var("CARGO_CFG_TARGET_OS").is_ok_and(|system| system == "linux") {
        return for_linux();
    }
    if env::var_os("CARGO_CFG_WINDOWS").is_none() {
        return;
    }
    let read = |path: &str| fs::read(path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let manifest = String::from_utf8(read(MANIFEST)).expect("the manifest is text");
    let manifest = manifest.replace("{controls}", &format!("{CONTROLS}.0.0.0"));
    let all = [
        // A file of this kind begins with an entry that holds nothing.
        [&[0, 0, 0, 0, 32, 0, 0, 0, 0xff, 0xff, 0, 0, 0xff, 0xff, 0, 0][..], &[0; 16]].concat(),
        icon(&read(ICON)),
        entry(VERSION, 1, &version(env!("CARGO_PKG_VERSION"))),
        entry(SETTINGS, 1, manifest.as_bytes()),
    ];
    let file = Path::new(&env::var_os("OUT_DIR").expect("cargo sets it")).join("zekktris.res");
    fs::write(&file, all.concat()).expect("cargo's folder can be written");
    println!("cargo:rustc-link-arg-bins={}", file.display());
}

/// `CEF_PATH` is the folder with Chromium's library (pack/linux/get-cef.sh), and a file there tells where that is from:
/// `cef_binary_…+chromium-150.0.7871.287_linux64…`.
fn for_linux() {
    println!("cargo:rerun-if-env-changed=CEF_PATH");
    let about = fs::read_to_string(Path::new(&env::var_os("CEF_PATH").unwrap_or_default()).join("archive.json")).unwrap_or_default();
    let version = about.split("chromium-").nth(1).and_then(|rest| rest.split(['_', '"']).next()).unwrap_or("?");
    println!("cargo:rustc-env=ZK_CHROMIUM={version}");
    // The library lies beside the program, wherever both are.
    println!("cargo:rustc-link-arg-bins=-Wl,-rpath,$ORIGIN");
}

fn entry(kind: u16, number: u16, data: &[u8]) -> Vec<u8> {
    let mut all = [(data.len() as u32).to_le_bytes(), 32_u32.to_le_bytes()].concat();
    // 0xffff: a number follows, and not a name. 0x1030: it can be moved and thrown out of memory.
    for word in [0xffff, kind, 0xffff, number, 0, 0, 0x1030, LANGUAGE, 0, 0, 0, 0] {
        all.extend(word.to_le_bytes());
    }
    all.extend(data);
    fill(&mut all);
    all
}

/// Everything here begins at a multiple of four.
fn fill(all: &mut Vec<u8>) {
    all.resize(all.len().next_multiple_of(4), 0);
}

/// Each picture of an .ico becomes an entry of its own, and the list of them another one. In an .ico the list says where
/// each picture stands, here it says its number.
fn icon(ico: &[u8]) -> Vec<u8> {
    let number = |at: usize| u32::from_le_bytes(ico[at..at + 4].try_into().expect("four bytes")) as usize;
    let count = ico[4] as usize;
    let (mut all, mut list) = (vec![], ico[..6].to_vec());
    for n in 0..count {
        let about = 6 + 16 * n;
        let (size, place) = (number(about + 8), number(about + 12));
        let id = n as u16 + 1;
        all.extend(entry(PICTURE, id, &ico[place..place + size]));
        list.extend(&ico[about..about + 12]);
        list.extend(id.to_le_bytes());
    }
    all.extend(entry(PICTURES, 1, &list));
    all
}

/// What the properties of the file show, and the name in the list of running programs.
fn version(version: &str) -> Vec<u8> {
    let mut parts = version.split('.').map(|part| part.parse().expect("a number"));
    let mut next = || parts.next().unwrap_or(0_u16);
    let (first, second, third) = (next(), next(), next());
    // Windows writes the numbers in pairs, the second of a pair first.
    let numbers = [second, first, 0, third];
    let about = [0x04bd, 0xfeef, 0, 1].into_iter().chain(numbers).chain(numbers);
    // Nothing is special about this build. It is for Windows NT (4, 4), and a program (1).
    let about = about.chain([0x3f, 0, 0, 0, 4, 4, 1, 0, 0, 0, 0, 0, 0, 0]);
    let text = |name: &str, text: &str| block(name, 1, &words(text), &[]);
    let texts = [
        text("CompanyName", "Zekktris"),
        text("FileDescription", "Zekktris"),
        text("FileVersion", version),
        text("InternalName", "Zekktris"),
        text("OriginalFilename", "Zekktris.exe"),
        text("ProductName", "Zekktris"),
        text("ProductVersion", version),
    ];
    let of_language = block(&format!("{LANGUAGE:04X}{LETTERS:04X}"), 1, &[], &texts);
    let which = block("Translation", 0, &[LANGUAGE, LETTERS], &[]);
    let all = [block("StringFileInfo", 1, &[], &[of_language]), block("VarFileInfo", 1, &[], &[which])];
    block("VS_VERSION_INFO", 0, &about.collect::<Vec<_>>(), &all)
}

fn words(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// Its length, that of its value, whether the value is a text, the name, the value, and the blocks in it.
fn block(name: &str, is_text: u16, value: &[u16], inside: &[Vec<u8>]) -> Vec<u8> {
    let bytes = |words: &[u16]| words.iter().flat_map(|word| word.to_le_bytes()).collect::<Vec<_>>();
    // The length of a text is counted in letters.
    let long = if is_text == 1 { value.len() } else { 2 * value.len() };
    let mut all = bytes(&[0, long as u16, is_text]);
    all.extend(bytes(&words(name)));
    fill(&mut all);
    all.extend(bytes(value));
    for block in inside {
        fill(&mut all);
        all.extend(block);
    }
    let length = all.len() as u16;
    all[..2].copy_from_slice(&length.to_le_bytes());
    all
}
