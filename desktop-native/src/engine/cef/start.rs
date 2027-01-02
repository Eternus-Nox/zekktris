//! How Chromium starts. It works with several processes, and each of them is this same program once more.

use super::inside::{Inside, Pages};
use super::spelling;
use crate::frame::event_loop;
use crate::system;
use cef::args::Args;
use cef::rc::*;
use cef::*;
use serde_json::{Value, json};
use std::cell::Cell;
use std::io::{self, Write};
use std::os::raw::c_int;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::ptr::null_mut;
use std::time::Duration;
use std::{env, fs, process};
use zekktris_desktop::log;

/// Chromium's own folder in the app's.
const FOLDER: &str = "Chromium";
/// In there: a second start of it would speak to the first one here.
const DOOR: &str = "SingletonSocket";

/// The first thing in the program. In one of Chromium's other processes it never comes back.
pub fn other_processes() {
    // Before anything else is asked of Chromium's library, it has to hear for which version of it this was written.
    api_hash(sys::CEF_API_VERSION_LAST, 0);
    let args = Args::new();
    let code = execute_process(Some(args.as_main_args()), Some(&mut Program::new(vec![], String::new(), Pages::default())), null_mut());
    if code >= 0 {
        process::exit(code);
    }
}

/// Starts Chromium for this server. `data`: the folder in which the app keeps everything.
pub fn begin(data: &Path, server: &str) {
    let root = data.join(FOLDER);
    let profile = root.join("Default");
    let language = language(|name| env::var(name).ok());
    clear(&root);
    let words = spelling::bring_words(&root, &language).unwrap_or_else(|error| {
        log::add(&format!("there are no words for the spelling: {error}"));
        None
    });
    if let Err(error) = give_preferences(&profile, &spelling::preferences(words)) {
        log::add(&format!("the browser's settings couldn't be written: {error}"));
    }
    let path = |it: &Path| CefString::from(it.to_string_lossy().as_ref());
    let settings = Settings {
        root_cache_path: path(&root),
        cache_path: path(&profile),
        // What stands behind the program's name is for the program alone. So nobody takes the lock off Chromium's processes.
        command_line_args_disabled: 1,
        // What goes wrong in there could name what somebody wrote.
        log_severity: LogSeverity::DISABLE,
        user_agent_product: user_agent().as_str().into(),
        locale: language.as_str().into(),
        accept_language_list: language.as_str().into(),
        // The program ends by its own rules when the computer shuts down (system/linux.rs).
        disable_signal_handlers: 1,
        ..Default::default()
    };
    let mut program = Program::new(switches(server, system::is_wayland()), server.to_owned(), Pages::default());
    let args = Args::new();
    if initialize(Some(args.as_main_args()), Some(&settings), Some(&mut program), null_mut()) != 1 {
        system::no_web_view::<()>(format!("It says {}.", get_exit_code()));
    }
}

/// Chromium notes here which computer and which process has the folder, and asks when it was another one. But that is for
/// us to say: only one program runs at a time (once.rs), so whoever left the note is gone.
fn clear(root: &Path) {
    for name in ["SingletonLock", "SingletonCookie", DOOR] {
        // Most of the time there is none.
        let _ = fs::remove_file(root.join(name));
    }
}

/// Before every start, because the computer may speak another language today. After the very first one the rest in this file
/// is Chromium's own.
fn give_preferences(profile: &Path, spelling: &[(&str, &str, Value)]) -> io::Result<()> {
    let file = profile.join("Preferences");
    let so_far = fs::read(&file).ok().and_then(|text| serde_json::from_slice(&text).ok()).filter(Value::is_object);
    let all = with(so_far.clone().unwrap_or_else(|| preferences(&system::folder_for_files())), spelling);
    if so_far.as_ref() == Some(&all) {
        return Ok(());
    }
    fs::create_dir_all(profile)?;
    let new = profile.join("Preferences.new");
    fs::write(&new, all.to_string())?;
    fs::rename(new, file)
}

/// The same preferences with these in them: group, name and value. The others in such a group stay.
fn with(mut all: Value, these: &[(&str, &str, Value)]) -> Value {
    for (group, name, value) in these {
        if !all[*group].is_object() {
            all[*group] = json!({});
        }
        all[*group][*name] = value.clone();
    }
    all
}

/// What a browser offers its people and an app doesn't: it keeps no passwords, and looks for none and for no address in
/// anybody's lists. `files`: where "Save as" begins. Afterwards it begins where somebody was last.
fn preferences(files: &Path) -> Value {
    json!({
        "credentials_enable_service": false,
        "profile": { "password_manager_leak_detection": false },
        "safebrowsing": { "enabled": false },
        "selectfile": { "last_directory": files },
    })
}

type Switch = (&'static str, String);

fn switches(server: &str, is_wayland: bool) -> Vec<Switch> {
    let mut all: Vec<Switch> = [
        // A call goes on and messages arrive while nobody can see the window. It may ring without a click.
        ("disable-background-timer-throttling", ""),
        ("disable-renderer-backgrounding", ""),
        ("disable-backgrounding-occluded-windows", ""),
        ("autoplay-policy", "no-user-gesture-required"),
        // Or the desktop would ask for the password of its own store of passwords.
        ("password-store", "basic"),
        // The app talks to its server and to nobody else. This turns off what Google offers in Chrome: updates of its parts,
        // its account, help with forms, its search and its clock.
        ("disable-background-networking", ""),
        ("disable-component-update", ""),
        ("disable-sync", ""),
        ("allow-browser-signin", "false"),
        // And the last one keeps no process ready for a page of some other server, as in Electron: there is only one.
        (
            "disable-features",
            "AutofillServerCommunication,PreconnectToSearch,AimEnabled,NetworkTimeServiceQuerying,SpareRendererForSitePerProcess",
        ),
        // Nothing turns off that it asks once a day who is signed in at Google. So it asks at a door that it never opens.
        ("gaia-url", "http://localhost:1"),
        ("ozone-platform", if is_wayland { "wayland" } else { "x11" }),
    ]
    .map(|(name, value)| (name, value.to_owned()))
    .into();
    // A server at home without https: calls and encryption need this.
    if server.starts_with("http:") {
        all.push(("unsafely-treat-insecure-origin-as-secure", server.to_owned()));
    }
    #[cfg(feature = "stand-in")]
    all.extend(super::stand_in::switches());
    all
}

/// Runs `then` as soon as Chromium knows the desktop's word, by which a window may come to the front (system/linux/word.rs).
/// There is no call for that. But Chromium takes such a word from a second start of itself, so this says what that one would
/// say (`process_singleton_posix.cc` in Chromium).
pub fn hear_the_word(word: &str, then: impl FnOnce() + 'static) {
    COMES.set(Some(Box::new(then)));
    let door = fs::read_link(system::data_folder().join(FOLDER).join(DOOR)).and_then(UnixStream::connect);
    let said = door.and_then(|mut door| door.write_all(format!("START\0/\0zekktris\0--xdg-activation-token={word}").as_bytes()));
    // If it doesn't hear, the window comes as well as it can.
    event_loop::later(if said.is_ok() { Duration::from_millis(500) } else { Duration::ZERO }, comes);
}

thread_local! {
    /// The window that waits for it.
    static COMES: Cell<Option<Box<dyn FnOnce()>>> = const { Cell::new(None) };
}

fn comes() {
    if let Some(comes) = COMES.take() {
        comes();
    }
}

/// That of the library beside the program, for the log: build.rs has read it there.
pub fn version() -> &'static str {
    env!("ZK_CHROMIUM")
}

/// The server knows the app by `zekktris-desktop`, in small letters. Like every browser it names only the first part of its
/// version.
fn user_agent() -> String {
    format!("Chrome/{}.0.0.0 zekktris-desktop/{}", sys::CHROME_VERSION_MAJOR, env!("CARGO_PKG_VERSION"))
}

/// The language of this computer as the web writes it: "de-DE". `of` reads one of the system's settings, and the first
/// that says anything counts, as for every program here.
fn language(of: impl Fn(&str) -> Option<String>) -> String {
    let said = ["LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"].iter().filter_map(|name| of(name)).find(|it| !it.is_empty());
    let name = said.unwrap_or_default().split([':', '.', '@']).next().unwrap_or_default().replace('_', "-");
    let names_one = name != "POSIX" && name.len() > 1 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if names_one { name } else { "en-US".into() }
}

wrap_app! {
    struct Program {
        switches: Vec<Switch>,
        server: String,
        pages: Pages,
    }

    impl App {
        /// Chromium asks here in each of its processes. Only the first one has no kind, and the others get theirs from it.
        fn on_before_command_line_processing(&self, process_type: Option<&CefString>, command_line: Option<&mut CommandLine>) {
            let is_first = process_type.is_none_or(|kind| kind.to_string().is_empty());
            let Some(line) = command_line.filter(|_| is_first) else { return };
            for (name, value) in &self.switches {
                let name = CefString::from(*name);
                let so_far = CefString::from(&line.switch_value(Some(&name))).to_string();
                // The library has turned off something itself. A second list would take the place of the first.
                let value = if so_far.is_empty() { value.clone() } else { format!("{so_far},{value}") };
                if value.is_empty() {
                    line.append_switch(Some(&name));
                } else {
                    line.append_switch_with_value(Some(&name), Some(&value.as_str().into()));
                }
            }
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(First::new(self.server.clone()))
        }

        /// Chromium asks for it again whenever something happens to a page, so what is known of the pages stays here.
        fn render_process_handler(&self) -> Option<RenderProcessHandler> {
            Some(Inside::new(self.pages.clone()))
        }
    }
}

wrap_browser_process_handler! {
    struct First {
        server: String,
    }

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            may_use_devices(&self.server);
            event_loop::is_ready();
        }

        /// It has heard the word. 1: nothing more happens. It would open a browser's window.
        fn on_already_running_app_relaunch(&self, _command_line: Option<&mut CommandLine>, _current_directory: Option<&CefString>) -> c_int {
            comes();
            1
        }
    }
}

/// The server's website may use microphone and camera (trust.rs). Without this word it wouldn't get their names before the
/// first call, and could offer none to choose from.
fn may_use_devices(server: &str) {
    let Some(context) = request_context_get_global_context() else { return };
    let server = CefString::from(server);
    for device in [ContentSettingTypes::MEDIASTREAM_MIC, ContentSettingTypes::MEDIASTREAM_CAMERA] {
        context.set_content_setting(Some(&server), Some(&server), device, ContentSettingValues::ALLOW);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn only_a_server_at_home_without_https_gets_a_switch_of_its_own() {
        let of = |server| switches(server, false).into_iter().find(|(name, _)| name.contains("insecure")).map(|(_, value)| value);
        assert_eq!(of("https://chat.example.com"), None);
        assert_eq!(of("http://192.168.1.20:5550").as_deref(), Some("http://192.168.1.20:5550"));
    }

    #[test]
    fn the_lock_stays_on() {
        for server in ["https://chat.example.com", "http://localhost:5173"] {
            let all = switches(server, true);
            assert!(!all.iter().any(|(name, _)| name.contains("sandbox") || name.contains("web-security")));
            assert!(all.contains(&("ozone-platform", "wayland".to_owned())));
        }
    }

    #[test]
    fn the_user_agent_names_the_app_as_the_server_knows_it() {
        let named = user_agent();
        assert!(named.starts_with("Chrome/1") && named.contains(" zekktris-desktop/2."));
        // "Electron/" would make the website take it for the other app, and a big Z the server for a phone.
        assert!(!named.contains("Electron/") && !named.contains("Zekktris"));
    }

    #[test]
    fn what_chromium_has_written_down_stays() {
        let its = json!({ "browser": { "window_placement": { "left": 7 } }, "spellcheck": "broken", "zoom": 1.25 });
        let all = with(its, &spelling::preferences(Some("en-GB")));
        assert_eq!(all["browser"], json!({ "window_placement": { "left": 7 }, "enable_spellchecking": true }));
        assert_eq!(all["spellcheck"], json!({ "dictionaries": ["en-GB"], "dictionary": "" }));
        assert_eq!(all["zoom"], 1.25);
    }

    #[test]
    fn the_language_is_the_one_of_the_computer() {
        for (said, is) in [
            (&[("LANG", "de_DE.UTF-8")][..], "de-DE"),
            (&[("LANG", "en_US.UTF-8"), ("LC_MESSAGES", "fr_CA.UTF-8")], "fr-CA"),
            (&[("LANG", "en_US.UTF-8"), ("LANGUAGE", "pt_BR:pt:en")], "pt-BR"),
            (&[("LANG", "sr_RS@latin"), ("LC_ALL", "")], "sr-RS"),
            (&[("LANG", "C.UTF-8")], "en-US"),
            (&[("LANG", "POSIX")], "en-US"),
            (&[("LANG", "x\" y")], "en-US"),
            (&[], "en-US"),
        ] {
            let said: HashMap<_, _> = said.iter().copied().collect();
            assert_eq!(language(|name| said.get(name).map(|it| it.to_string())), is, "{said:?}");
        }
    }
}
