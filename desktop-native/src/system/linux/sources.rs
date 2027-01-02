//! What somebody can share. On X11 the screens and the open windows, with a small picture of each: the same ones that the
//! Electron app shows, found the way Chromium finds them. It takes the picture of a window by the number that stands here.

use super::pictures;
use super::x11::{ANY, Area, X11, u32_at};
use serde_json::{Value, json};
use std::io;

/// Of the small pictures.
const MOST: (usize, usize) = (320, 200);

/// With Wayland no program sees what else is open. The desktop has a list of its own there, and shows it as soon as Chromium
/// asks for a screen or for a window. But it can't ask for both at once, so somebody says that first.
pub fn kinds() -> Vec<Value> {
    const SCREEN: &str = "<rect x='40' y='16' width='80' height='50' rx='5'/><path d='M80 66v12M62 78h36'/>";
    const WINDOW: &str = "<rect x='40' y='20' width='80' height='56' rx='5'/><path d='M40 34h80M106 27h6'/>";
    let drawn = |lines: &str| {
        format!("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 160 96' fill='none' stroke='%237f8db0' stroke-width='3'>{lines}</svg>")
    };
    vec![
        source("Screen", "screen:0:0".into(), "Entire screen".into(), Some(drawn(SCREEN))),
        source("Window", "window:0:0".into(), "One window".into(), Some(drawn(WINDOW))),
    ]
}

/// On X11. The screens come first, and the windows from the front to the back. Not for the main thread.
pub fn all() -> Vec<Value> {
    X11::open().and_then(|mut line| look(&mut line)).unwrap_or_default()
}

fn look(line: &mut X11) -> io::Result<Vec<Value>> {
    line.keep_what_is_covered();
    let (root, screens) = (line.root, line.screens());
    let alone = screens.len() == 1;
    let mut all: Vec<Value> = screens
        .into_iter()
        .enumerate()
        .map(|(n, (number, area))| {
            let name = if alone { "Entire screen".to_owned() } else { format!("Screen {}", n + 1) };
            source("Screen", format!("screen:{number}:0"), name, small(line, root, area))
        })
        .collect();
    let names = Names::ask(line)?;
    for child in line.children(root).into_iter().rev() {
        let Some(window) = window_in(line, &names, child) else { continue };
        let title = title(line, &names, window);
        if title.is_empty() || !is_for_people(line, &names, window) {
            continue;
        }
        let Ok(area) = line.area(window) else { continue };
        let picture = small(line, window, Area { x: 0, y: 0, ..area });
        all.push(source("Window", format!("window:{window}:0"), title, picture));
    }
    Ok(all)
}

fn source(kind: &str, id: String, name: String, picture: Option<String>) -> Value {
    json!({ "kind": kind, "id": id, "name": name, "picture": picture })
}

fn small(line: &mut X11, of: u32, area: Area) -> Option<String> {
    pictures::address_of(&line.picture(of, area)?, MOST)
}

/// The numbers that stand for the names of what a window says about itself.
struct Names {
    state: u32,
    kind: u32,
    usual: u32,
    title: u32,
}

/// X11 has these since its first days, with numbers that never change.
const OLD_TITLE: u32 = 39;
const CLASS: u32 = 67;

impl Names {
    fn ask(line: &mut X11) -> io::Result<Names> {
        Ok(Names {
            state: line.atom("WM_STATE")?,
            kind: line.atom("_NET_WM_WINDOW_TYPE")?,
            usual: line.atom("_NET_WM_WINDOW_TYPE_NORMAL")?,
            title: line.atom("_NET_WM_NAME")?,
        })
    }
}

/// The desktop has put a frame around most windows, and the one of the program lies somewhere in it. `None`: there is none,
/// or nobody can see it at the moment.
fn window_in(line: &mut X11, names: &Names, window: u32) -> Option<u32> {
    const TO_BE_SEEN: u32 = 1;
    const MINIMIZED: u32 = 3;
    let state = line.property(window, names.state, ANY);
    match u32_at(&state, 0) {
        TO_BE_SEEN => Some(window),
        MINIMIZED => None,
        _ => line.children(window).into_iter().find_map(|child| window_in(line, names, child)),
    }
}

/// Not a part of the desktop itself, as its bar.
fn is_for_people(line: &mut X11, names: &Names, window: u32) -> bool {
    let kinds = line.property(window, names.kind, ANY);
    if !kinds.is_empty() {
        return kinds.chunks_exact(4).any(|kind| u32_at(kind, 0) == names.usual);
    }
    let class = line.property(window, CLASS, ANY);
    let first = class.split(|byte| *byte == 0).next().unwrap_or_default();
    ![&b"gnome-panel"[..], b"desktop_window"].contains(&first)
}

fn title(line: &mut X11, names: &Names, window: u32) -> String {
    let [new, old] = [names.title, OLD_TITLE].map(|name| line.property(window, name, ANY));
    String::from_utf8_lossy(if new.is_empty() { &old } else { &new }).trim_end_matches('\0').to_owned()
}
