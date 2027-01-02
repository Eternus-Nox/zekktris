//! For tests only, never in the program people get: a window as small as a stamp, and a door through which a script
//! drives it. Each line on the way in is an order in JSON, and each line on the way out an answer (`id`, `is` or
//! `bad`), or what the program was told to do (`order`).

use crate::engine::Page;
#[cfg(target_os = "macos")]
use crate::frame::dpi::LogicalPosition;
use crate::frame::dpi::LogicalSize;
use crate::frame::event_loop::{EventLoopProxy, EventLoopWindowTarget};
use crate::frame::window::Window;
use crate::program::{Program, Told};
use crate::system;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::{env, fs, io, path::PathBuf, process, thread, time::Duration};
use zekktris_desktop::app::{Computer, Do, Event, Window as Seen};
use zekktris_desktop::idle::Sample;
use zekktris_desktop::update::{Source, from_hex};

/// Under any other id it would write into what somebody's own Zekktris has stored.
pub fn only_in_tests() {
    if !system::id().starts_with("test.zekktris.") {
        eprintln!("this build is for tests only");
        process::exit(1);
    }
}

/// A test talks to nobody but this computer. `ZK_HERE` is the address it has in its network, as a server at home would.
pub fn is_here(address: &str) -> bool {
    let rest = address.trim_start_matches("https://").trim_start_matches("http://");
    let own = env::var("ZK_HERE").ok();
    let names = ["127.0.0.1", "localhost"].into_iter().chain(own.as_deref());
    names.filter_map(|name| rest.strip_prefix(name)).any(|rest| rest.starts_with(':'))
}

/// `ZK_UPDATES` names the place of the newer version and the key that has signed it. Without it there is none.
pub fn source() -> Source {
    let said = env::var("ZK_UPDATES").unwrap_or_default();
    let (place, key) = said.split_once(' ').filter(|(place, _)| is_here(place)).unwrap_or_default();
    Source { place: place.to_owned(), keys: from_hex(key).into_iter().collect(), ..Source::ours() }
}

pub fn open_door(tell: EventLoopProxy<Told>) {
    thread::spawn(move || {
        for line in io::stdin().lines().map_while(Result::ok) {
            let _ = tell.send_event(Told::Door(line));
        }
        // A newer version comes without a script. It gets a moment to open its page, by which a test knows it.
        if env::args().any(|a| a == crate::UPDATED) {
            thread::sleep(Duration::from_secs(5));
        }
        // Whoever started this is gone.
        let _ = tell.send_event(Told::App(Event::Quit));
    });
}

/// What somebody at this Mac could see of the window.
const STAMP: (f64, f64) = (120.0, 60.0);

/// A window that is shown is as small as a stamp. One that starts hidden keeps its size, and so does every one on Windows
/// and Linux: there the tests run on a computer that nobody uses.
pub fn unseen(window: &Window) {
    system::stand_in::believe_in_front(window);
    #[cfg(target_os = "macos")]
    if !env::args().any(|a| a == "--hidden") {
        shrink(window);
    }
}

#[cfg(target_os = "macos")]
fn shrink(window: &Window) {
    window.set_min_inner_size(None::<LogicalSize<f64>>);
    window.set_decorations(false);
    window.set_always_on_top(true);
    window.set_inner_size(LogicalSize::new(STAMP.0, STAMP.1));
    window.set_outer_position(LogicalPosition::new(0.0, 760.0));
}

/// As large as somebody would have it, but only its upper right corner is on the screen: the lower left one of that.
fn grow(window: &Window, width: f64, height: f64) {
    window.set_inner_size(LogicalSize::new(width, height));
    #[cfg(target_os = "macos")]
    {
        let edge = window.primary_monitor().map_or(820.0, |screen| screen.size().to_logical::<f64>(screen.scale_factor()).height);
        window.set_outer_position(LogicalPosition::new(STAMP.0 - width, edge - STAMP.1));
    }
}

pub fn saw(order: &Do) {
    note(format!("{order:?}"));
}

/// For the script, like an order.
pub fn note(what: String) {
    say(json!({ "order": what.chars().take(300).collect::<String>() }));
}

fn say(what: Value) {
    println!("{what}");
}

thread_local! {
    #[cfg(not(windows))]
    static NEXT_FILES: RefCell<Option<Option<Vec<PathBuf>>>> = const { RefCell::new(None) };
    static NEXT_PLACE: RefCell<Option<Option<PathBuf>>> = const { RefCell::new(None) };
}

/// The files somebody will have chosen when the page asks. `Some(None)`: they changed their mind. On Windows the dialog
/// belongs to the browser, so somebody has to fill it in.
#[cfg(not(windows))]
pub fn next_files() -> Option<Option<Vec<PathBuf>>> {
    NEXT_FILES.take()
}

/// The same for "Save as".
pub fn next_place() -> Option<Option<PathBuf>> {
    NEXT_PLACE.take()
}

pub fn heard(line: &str, program: &mut Program, target: &EventLoopWindowTarget<Told>) {
    let Ok(said) = serde_json::from_str::<Value>(line) else { return say(json!({ "bad": "this isn't JSON" })) };
    let id = said["id"].clone();
    let text = |name: &str| said[name].as_str();
    let answer = {
        let id = id.clone();
        move |is: Result<Value, String>| match is {
            Ok(is) => say(json!({ "id": id, "is": is })),
            Err(bad) => say(json!({ "id": id, "bad": bad })),
        }
    };
    let (main, servers) = program.parts();
    let Some(main) = main else { return say(json!({ "id": id, "bad": "there is no window yet" })) };
    // Except on the Mac one of them really is.
    let front = servers.filter(|_| cfg!(not(target_os = "macos"))).map_or(&main.window, |servers| &servers.window);
    system::stand_in::say_in_front(front);
    // Elsewhere that took the keyboard along, and a question may have it by now.
    if cfg!(target_os = "macos") {
        main.page.focus();
    }

    if let Some(script) = text("js") {
        return match servers {
            Some(servers) if said["in"] == "servers" => servers.page.ask(script, answer),
            _ if said["in"] == "servers" => answer(Err("that window isn't open".into())),
            _ => main.page.ask(script, answer),
        };
    }
    if let Some(to) = text("picture") {
        let to = PathBuf::from(to);
        #[cfg(target_os = "macos")]
        let around = match text("of") {
            Some("tray") => Some(program.the_tray().and_then(system::Tray::drawn)),
            Some("dock") => Some(system::stand_in::dock_icon(&main.window)),
            Some("bar") => Some(system::stand_in::bar(servers.filter(|_| said["in"] == "servers").map_or(&main.window, |it| &it.window))),
            _ => None,
        };
        let done = move |data: Option<Vec<u8>>| {
            answer(data.ok_or("no picture".to_owned()).and_then(|d| fs::write(to, d).map_err(|e| e.to_string())).map(|()| json!(true)));
        };
        #[cfg(target_os = "macos")]
        if let Some(around) = around {
            return done(around);
        }
        return match servers {
            Some(servers) if said["in"] == "servers" => servers.page.picture(done),
            _ => main.page.picture(done),
        };
    }
    let paths = |it: &Value| -> Option<Vec<PathBuf>> {
        it.as_array().map(|all| all.iter().filter_map(Value::as_str).map(PathBuf::from).collect())
    };
    if let Some(tray) = program.the_tray() {
        let is = match text("choose") {
            Some(title) => Some(json!(tray.choose(title))),
            _ if said["do"] == "tray" => Some(json!(tray.lines())),
            _ => None,
        };
        if let Some(is) = is {
            return say(json!({ "id": id, "is": is }));
        }
    }
    #[cfg(target_os = "linux")]
    if said["drag"].is_array() {
        main.page.drag(&paths(&said["drag"]).unwrap_or_default());
        return say(json!({ "id": id, "is": true }));
    }
    #[cfg(target_os = "macos")]
    if let Some(tray) = program.the_tray() {
        let is = match text("can choose") {
            Some(title) => Some(json!(tray.can_choose(title))),
            _ if said["do"] == "menu bar" => Some(json!(tray.bar())),
            _ if said["copied"].is_string() => Some(json!(fs::read(text("copied").unwrap_or("")).map(system::stand_in::copied).is_ok())),
            _ if said["do"] == "hide all" => Some(json!(system::stand_in::hide_all(&main.window))),
            _ if said["do"] == "let go" => Some(json!(main.page.let_go())),
            _ if said["drag"].is_array() => Some(json!(main.page.drag(&paths(&said["drag"]).unwrap_or_default()))),
            _ => None,
        };
        if let Some(is) = is {
            return say(json!({ "id": id, "is": is }));
        }
    }
    let is = if let Some(title) = text("press") {
        json!(system::stand_in::press(&main.window, title))
    } else if let Some(what) = text("write") {
        json!(system::stand_in::write(&main.window, what))
    } else if let Some([x, y]) = said["click"].as_array().map(Vec::as_slice) {
        let at = (x.as_f64().unwrap_or(0.0), y.as_f64().unwrap_or(0.0));
        let which = servers.filter(|_| said["in"] == "servers").map_or(&main.window, |servers| &servers.window);
        system::stand_in::click(which, at.0, at.1, said["right"] == true);
        json!(true)
    } else if let Some(letter) = text("key") {
        system::stand_in::key(&main.window, letter);
        json!(true)
    } else if let Some(link) = text("link") {
        system::stand_in::link(link);
        json!(true)
    } else if let Some(what) = text("computer") {
        let sample = Some(Sample { untouched: 0, locked: false });
        let what = match what {
            "locked" => Computer::Locked,
            "unlocked" => Computer::Unlocked(sample),
            "asleep" => Computer::Asleep,
            _ => Computer::Awake(sample),
        };
        program.step(Event::Computer(what), target);
        json!(true)
    } else if let Some(key) = text("clicked") {
        program.step(Event::Clicked(key.to_owned()), target);
        json!(true)
    } else if let Some([width, height]) = said["size"].as_array().map(Vec::as_slice) {
        let which = servers.filter(|_| said["in"] == "servers").map_or(&main.window, |servers| &servers.window);
        grow(which, width.as_f64().unwrap_or(STAMP.0), height.as_f64().unwrap_or(STAMP.1));
        json!(true)
    } else if let Some(files) = said.get("files") {
        #[cfg(windows)]
        system::stand_in::choose(&main.window, paths(files));
        #[cfg(not(windows))]
        NEXT_FILES.set(Some(paths(files)));
        json!(true)
    } else if let Some(place) = said.get("place") {
        NEXT_PLACE.set(Some(place.as_str().map(PathBuf::from)));
        json!(true)
    } else {
        match text("do") {
            Some("look") => look(program),
            Some("cancel") => json!(system::stand_in::cancel_panel(&main.window)),
            Some("close") => {
                program.step(Event::Window(Seen::CloseAsked), target);
                json!(true)
            }
            Some("close servers") => {
                let which = servers.map(|servers| servers.window.id());
                if let Some(which) = which {
                    program.close_asked(which, target);
                }
                json!(which.is_some())
            }
            Some("reopen") => {
                program.step(Event::Called(None), target);
                json!(true)
            }
            _ => json!({ "bad": "nobody knows this order" }),
        }
    };
    say(json!({ "id": id, "is": is }));
}

fn look(program: &Program) -> Value {
    let (main, servers) = program.parts();
    let Some(main) = main else { return json!(null) };
    let window = &main.window;
    let (at, size) = (system::place_of(window), system::inner_size(window));
    #[cfg(target_os = "linux")]
    let small = system::stand_in::small(window);
    // On the others it is a window of its own.
    #[cfg(not(target_os = "linux"))]
    let small = None::<[i32; 4]>;
    json!({
        "visible": window.is_visible(),
        "minimized": window.is_minimized(),
        "maximized": window.is_maximized(),
        "fills the screen": window.fullscreen().is_some(),
        "in front": window.is_focused(),
        "title": window.title(),
        "at": at.map(|at| [at.x, at.y]),
        "size": [size.width, size.height],
        // None while the screens are asleep.
        "screens": window.available_monitors().count(),
        "question": system::stand_in::question(window),
        "small": small,
        "servers": servers.is_some(),
        "process": main.page.process(),
    })
}
