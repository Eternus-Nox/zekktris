//! For tests only, never in the program people get: a window as small as a stamp, and a door through which a script
//! drives it. Each line on the way in is an order in JSON, and each line on the way out an answer (`id`, `is` or
//! `bad`), or what the program was told to do (`order`).

use crate::engine::Page;
use crate::program::{Program, Told};
use crate::system;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::{env, fs, io, path::PathBuf, process, thread};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event_loop::{EventLoopProxy, EventLoopWindowTarget};
use tao::window::Window;
use zekktris_desktop::app::{Do, Event, Window as Seen};

/// Under any other id it would write into what somebody's own Zekktris has stored.
pub fn only_in_tests() {
    if system::id() != "test.zekktris.desktop" {
        eprintln!("this build is for tests only");
        process::exit(1);
    }
}

/// A test talks to nobody but this computer.
pub fn is_here(address: &str) -> bool {
    ["http://127.0.0.1:", "http://localhost:"].iter().any(|here| address.starts_with(here))
}

pub fn open_door(tell: EventLoopProxy<Told>) {
    thread::spawn(move || {
        for line in io::stdin().lines().map_while(Result::ok) {
            let _ = tell.send_event(Told::Door(line));
        }
        // Whoever started this is gone.
        let _ = tell.send_event(Told::App(Event::Quit));
    });
}

/// A window that is shown is as small as a stamp. One that starts hidden keeps its size.
pub fn unseen(window: &Window) {
    system::stand_in::believe_in_front(window);
    if env::args().any(|a| a == "--hidden") {
        return;
    }
    window.set_min_inner_size(None::<LogicalSize<f64>>);
    window.set_decorations(false);
    window.set_always_on_top(true);
    window.set_inner_size(LogicalSize::new(120.0, 60.0));
    window.set_outer_position(LogicalPosition::new(0.0, 760.0));
}

pub fn saw(order: &Do) {
    let order: String = format!("{order:?}").chars().take(300).collect();
    say(json!({ "order": order }));
}

fn say(what: Value) {
    println!("{what}");
}

thread_local! {
    static NEXT_FILES: RefCell<Option<Option<Vec<PathBuf>>>> = const { RefCell::new(None) };
    static NEXT_PLACE: RefCell<Option<Option<PathBuf>>> = const { RefCell::new(None) };
}

/// The files somebody will have chosen when the page asks. `Some(None)`: they changed their mind.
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
    system::stand_in::say_in_front(&main.window);
    main.page.focus();

    if let Some(script) = text("js") {
        return match servers {
            Some(servers) if said["in"] == "servers" => servers.page.ask(script, answer),
            _ if said["in"] == "servers" => answer(Err("that window isn't open".into())),
            _ => main.page.ask(script, answer),
        };
    }
    if let Some(to) = text("picture") {
        let to = PathBuf::from(to);
        let done = move |data: Option<Vec<u8>>| {
            answer(data.ok_or("no picture".to_owned()).and_then(|d| fs::write(to, d).map_err(|e| e.to_string())).map(|()| json!(true)));
        };
        return match servers {
            Some(servers) if said["in"] == "servers" => servers.page.picture(done),
            _ => main.page.picture(done),
        };
    }
    let paths = |it: &Value| it.as_array().map(|all| all.iter().filter_map(Value::as_str).map(PathBuf::from).collect());
    let is = if let Some(title) = text("press") {
        json!(system::stand_in::press(&main.window, title))
    } else if let Some(what) = text("write") {
        json!(system::stand_in::write(&main.window, what))
    } else if let Some([x, y]) = said["click"].as_array().map(Vec::as_slice) {
        system::stand_in::click(&main.window, x.as_f64().unwrap_or(0.0), y.as_f64().unwrap_or(0.0));
        json!(true)
    } else if let Some(letter) = text("key") {
        system::stand_in::key(&main.window, letter);
        json!(true)
    } else if let Some(link) = text("link") {
        system::stand_in::link(link);
        json!(true)
    } else if let Some(files) = said.get("files") {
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
    let at = window.outer_position().map(|at| at.to_logical::<f64>(window.scale_factor()));
    let size = system::inner_size(window);
    json!({
        "visible": window.is_visible(),
        "minimized": window.is_minimized(),
        "maximized": window.is_maximized(),
        "at": at.ok().map(|at| [at.x, at.y]),
        "size": [size.width, size.height],
        // None while the screens are asleep.
        "screens": window.available_monitors().count(),
        "question": system::stand_in::question(window),
        "servers": servers.is_some(),
        "process": main.page.process(),
    })
}
