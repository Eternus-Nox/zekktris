//! Between the program and its pages: what the website may ask for, what it is told, and the scripts that carry both.
//! A page can't give the program a path, a command or an address to open: there is no message for it.

use crate::config::{Colour, Theme, read_colour, read_colours};
use crate::{downloads, server, trust};
use serde_json::{Value, json};
use std::fmt;

/// What the website asks for.
#[derive(Debug, Clone, PartialEq)]
pub enum Ask {
    Look(Look),
    Notify(Note),
    /// The notification with this key has done its work.
    TakeBack(String),
    /// A call begins or ends.
    Call(bool),
    /// Somebody begins to choose what to share, or has done so.
    Picks(bool),
    /// The window in which somebody chooses a server.
    Servers,
    /// Whether the window can be seen right now.
    OnScreen,
    /// Whether the computer is left alone right now.
    Idle,
    TitleBar(TitleBar),
}

/// What somebody does with the bar at the top of the window, where the page draws it (bar.js).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TitleBar {
    /// Nothing yet: it has just been drawn.
    IsThere,
    Minimize,
    /// Or, if it is maximized, back to the size from before.
    Maximize,
    Close,
    /// Takes the window by this edge.
    Pull(Edge),
}

/// The others lie outside of the page, and there the system itself sees what somebody does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Edge {
    Top,
    TopLeft,
    TopRight,
}

/// How the app looks in the colours of the website's theme.
#[derive(Debug, Clone, PartialEq)]
pub struct Look {
    pub icons: Icons,
    /// As in `Theme`. Another version of the website may not have them.
    pub bar: Option<Colour>,
    pub accents: Option<[Colour; 2]>,
}

/// The same icon twice: 256 dots wide, and 32.
#[derive(Debug, Clone, PartialEq)]
pub struct Icons {
    pub window: Option<Png>,
    pub tray: Option<Png>,
}

#[derive(Clone, PartialEq)]
pub struct Png(pub Vec<u8>);

impl fmt::Debug for Png {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "Png of {} bytes", self.0.len())
    }
}

/// A notification. One with the same key takes its place.
#[derive(Debug, Clone, PartialEq)]
pub struct Note {
    pub key: String,
    pub title: String,
    pub body: String,
    /// Until somebody does something about it, as for a call. macOS leaves that to each person.
    pub stays: bool,
}

/// Who sent a message, by the word of the engine. A page can't fake that.
pub struct Sender<'a> {
    pub origin: &'a str,
    pub main_frame: bool,
}

/// Two icons need a few kilobytes. Nobody needs more than this.
const LONGEST: usize = 1_000_000;

/// Who it is when the app's own page is in the window. That one has nothing but the bar.
pub const OWN_PAGE: &str = "about:blank";

/// Reads a message of the website. Anything from elsewhere, too long or unknown is dropped.
pub fn asked(text: &str, from: &Sender, server: &str) -> Option<Ask> {
    let ask = read(text).filter(|_| from.main_frame).and_then(|message| ask(&message))?;
    let is_own = from.origin == OWN_PAGE && matches!(ask, Ask::TitleBar(_));
    (is_own || trust::same_origin(from.origin, server)).then_some(ask)
}

fn ask(message: &Value) -> Option<Ask> {
    Some(match message["ask"].as_str()? {
        "look" => Ask::Look(Look {
            icons: Icons { window: png(&message["window"]), tray: png(&message["tray"]) },
            bar: read_colour(&message["bar"]),
            accents: read_colours(&message["accents"]),
        }),
        "notify" => Ask::Notify(Note {
            key: key(&message["key"])?,
            title: cut(message["title"].as_str()?, 200),
            body: cut(message["body"].as_str()?, 1_000),
            stays: message["stays"] == true,
        }),
        "takeBack" => Ask::TakeBack(key(&message["key"])?),
        "call" => Ask::Call(message["on"].as_bool()?),
        "picks" => Ask::Picks(message["on"].as_bool()?),
        "servers" => Ask::Servers,
        "onScreen" => Ask::OnScreen,
        "idle" => Ask::Idle,
        "maximized" => Ask::TitleBar(TitleBar::IsThere),
        "minimize" => Ask::TitleBar(TitleBar::Minimize),
        "maximize" => Ask::TitleBar(TitleBar::Maximize),
        "close" => Ask::TitleBar(TitleBar::Close),
        "pull" => Ask::TitleBar(TitleBar::Pull(match message["edge"].as_str()? {
            "top" => Edge::Top,
            "top-left" => Edge::TopLeft,
            "top-right" => Edge::TopRight,
            _ => return None,
        })),
        _ => return None,
    })
}

fn read(text: &str) -> Option<Value> {
    if text.len() > LONGEST { None } else { serde_json::from_str(text).ok() }
}

fn key(value: &Value) -> Option<String> {
    value.as_str().filter(|key| (1..=200).contains(&key.len())).map(str::to_owned)
}

/// The system shows no more of a text, and a server could send a whole book.
fn cut(text: &str, letters: usize) -> String {
    text.chars().take(letters).collect()
}

/// More dots than this in a row no icon needs. A small file can unfold to gigabytes.
const WIDEST: u32 = 1_024;

/// A PNG in a `data:` address. The system that draws it looks at the rest.
fn png(value: &Value) -> Option<Png> {
    let bytes = base64(value.as_str()?.strip_prefix("data:image/png;base64,")?)?;
    let number = |at: usize| Some(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?));
    let fits = |side: u32| (1..=WIDEST).contains(&side);
    (bytes.starts_with(b"\x89PNG\r\n\x1a\n") && fits(number(16)?) && fits(number(20)?)).then_some(Png(bytes))
}

pub fn base64(text: &str) -> Option<Vec<u8>> {
    let mut bytes = Vec::with_capacity(text.len() / 4 * 3);
    let (mut rest, mut bits) = (0_u32, 0);
    for letter in text.trim_end_matches('=').bytes() {
        let value = match letter {
            b'A'..=b'Z' => letter - b'A',
            b'a'..=b'z' => letter - b'a' + 26,
            b'0'..=b'9' => letter - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        rest = rest << 6 | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((rest >> bits) as u8);
            rest &= (1 << bits) - 1;
        }
    }
    Some(bytes)
}

/// What the page is told.
#[derive(Debug, Clone, PartialEq)]
pub enum Word {
    /// It changed, or (`now`) the page asked.
    OnScreen { is: bool, now: bool },
    Idle { is: bool, now: bool },
    Download { id: u64, file: downloads::File, state: downloads::State },
    /// A link leads to this place in the website.
    Go(String),
    /// Somebody has clicked the notification with this key.
    Clicked(String),
    /// For the bar: the button in its middle leads back then.
    Maximized(bool),
}

impl Word {
    /// What `page.js` hears of it.
    pub fn news(&self) -> Value {
        let (word, value) = match self {
            Word::OnScreen { is, now } => (if *now { "onScreen now" } else { "onScreen" }, json!(is)),
            Word::Idle { is, now } => (if *now { "idle now" } else { "idle" }, json!(is)),
            Word::Download { id, file, state } => {
                let downloads::File { name, received, total } = file;
                let id = format!("dl-{id}");
                let state = state.name();
                ("download", json!({ "id": id, "filename": name, "received": received, "total": total, "state": state }))
            }
            Word::Go(route) => ("go", json!(route)),
            Word::Clicked(key) => ("clicked", json!(key)),
            Word::Maximized(is) => ("maximized", json!(is)),
        };
        json!({ "word": word, "value": value })
    }

    /// The script that tells it.
    pub fn script(&self) -> String {
        event(self.news())
    }
}

/// The event both scripts listen to. JSON is JavaScript as it stands, so nothing in it can end the script.
fn event(detail: Value) -> String {
    format!("window.dispatchEvent(new CustomEvent('zekktris-desktop', {{ detail: {detail} }}))")
}

/// What is different about an engine, for the page.
pub struct Engine {
    /// JavaScript: a function that hands one text to the program.
    pub send: &'static str,
    /// Names it offers although they can't work in an app.
    pub missing: &'static [&'static str],
    /// Without https it allows no calls and no encryption.
    pub plain_http_for_text_only: bool,
    /// With a screen or a window it can share what that one plays. In its own picker somebody chooses both.
    pub shares_sound: bool,
    /// The page lies over the upper edge of the window, by which people make it larger. So its bar has grips for that.
    pub grips: bool,
}

/// For an engine whose own menu for the right mouse button can't be changed from outside the page.
pub const RIGHT_CLICK: &str = include_str!("right_click.js");

/// The script that runs before the website's own.
pub fn start_script(server: &str, engine: &Engine) -> String {
    let app = json!({
        "origin": server,
        "server": { "url": server, "host": server::host(server), "isDefault": server == server::DEFAULT },
        "missing": engine.missing,
        "sharesSound": engine.shares_sound,
    });
    format!("({})({app}, {});", include_str!("page.js"), engine.send)
}

/// The buttons in the bar of a window.
pub const ALL: &[&str] = &["minimize", "maximize", "close"];
pub const ONLY_CLOSE: &[&str] = &["close"];

/// Draws the bar at the top of a page. For a system whose own bar can't look like the app.
pub fn bar_script(buttons: &[&str], theme: &Theme, engine: &Engine) -> String {
    let look = json!({ "buttons": buttons, "grips": engine.grips, "theme": theme.css() });
    format!("({})({look}, {});", include_str!("bar.js"), engine.send)
}

/// For a page that has its bar already, and no colours of its own yet.
pub fn theme_script(theme: &Theme) -> String {
    format!("if (window.top === window) {}", event(json!({ "word": "theme", "value": theme.css() })))
}

/// What the small window asks for, in which somebody chooses a server. It is the app's own page, and the only one that
/// can change the server: otherwise a server's page could move people to another that looks like it.
#[derive(Debug, Clone, PartialEq)]
pub enum ServerAsk {
    Connect(String),
    Reset,
    Close,
    /// Somebody wants to read the log.
    Log,
}

pub fn server_asked(text: &str) -> Option<ServerAsk> {
    let message = read(text)?;
    Some(match message["ask"].as_str()? {
        "connect" => ServerAsk::Connect(message["address"].as_str()?.to_owned()),
        "reset" => ServerAsk::Reset,
        "close" => ServerAsk::Close,
        "log" => ServerAsk::Log,
        _ => return None,
    })
}

/// The server sends the app to another address, and the person has to say what now.
#[derive(Debug, Clone, PartialEq)]
pub struct Moved {
    pub from: String,
    /// `None`: it is no address the app can use.
    pub to: Option<String>,
}

pub const SERVER_PAGE: &str = include_str!("../pages/server.html");

/// Gives the page of that window `window.zekktrisServer`.
pub fn server_script(server: &str, moved: Option<&Moved>, engine: &Engine) -> String {
    let about = json!({
        "host": server::host(server),
        "isDefault": server == server::DEFAULT,
        "moved": moved.map(|m| json!({ "from": server::host(&m.from), "to": m.to })),
        "plainHttpForTextOnly": engine.plain_http_for_text_only,
    });
    format!("window.zekktrisServer = Object.freeze({{ ...{about}, send: {} }});", engine.send)
}

/// Tells that page why it can't connect.
pub fn failed_to_connect(why: &str) -> String {
    event(json!({ "word": "failed", "value": why }))
}

// What page.js does with all this: tests/page.test.mjs.
#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: &str = "https://chat.example.com";
    /// One red dot.
    const PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
    const ENGINE: Engine = Engine {
        send: "(text) => window.send(text)",
        missing: &["PublicKeyCredential"],
        plain_http_for_text_only: true,
        shares_sound: false,
        grips: false,
    };

    fn from_server(text: &str) -> Option<Ask> {
        asked(text, &Sender { origin: SERVER, main_frame: true }, SERVER)
    }

    #[test]
    fn the_website_can_ask_for_nine_things() {
        assert_eq!(from_server(r#"{"ask":"call","on":true}"#), Some(Ask::Call(true)));
        assert_eq!(from_server(r#"{"ask":"call","on":false}"#), Some(Ask::Call(false)));
        assert_eq!(from_server(r#"{"ask":"picks","on":true}"#), Some(Ask::Picks(true)));
        assert_eq!(from_server(r#"{"ask":"servers"}"#), Some(Ask::Servers));
        assert_eq!(from_server(r#"{"ask":"onScreen"}"#), Some(Ask::OnScreen));
        assert_eq!(from_server(r#"{"ask":"idle"}"#), Some(Ask::Idle));
        assert_eq!(from_server(r#"{"ask":"maximize"}"#), Some(Ask::TitleBar(TitleBar::Maximize)));
        let look = json!({ "ask": "look", "window": PNG, "bar": "#0a0f1c", "accents": ["#000001", "#000002"] }).to_string();
        let Some(Ask::Look(Look { icons: Icons { window: Some(window), tray: None }, bar, accents })) = from_server(&look) else {
            panic!("{look}")
        };
        assert_eq!((bar, accents), (Some(Colour(0x0a, 0x0f, 0x1c)), Some([Colour(0, 0, 1), Colour(0, 0, 2)])));
        assert_eq!((window.0.len(), &window.0[..4], &window.0[65..]), (70, &b"\x89PNG"[..], &b"D\xaeB`\x82"[..]));
    }

    #[test]
    fn a_notification_has_a_key_and_no_more_text_than_anybody_reads() {
        let note = |key: &str, text: &str| {
            let message = json!({ "ask": "notify", "key": key, "title": text, "body": text, "stays": true });
            from_server(&message.to_string())
        };
        let Some(Ask::Notify(it)) = note("tag 1", "Sam: hä\u{1F600}") else { panic!() };
        assert_eq!(it, Note { key: "tag 1".into(), title: "Sam: hä\u{1F600}".into(), body: "Sam: hä\u{1F600}".into(), stays: true });
        let Some(Ask::Notify(it)) = note("tag 1", &"ä".repeat(5_000)) else { panic!() };
        assert_eq!((it.title.chars().count(), it.body.chars().count()), (200, 1_000));
        assert_eq!(note("", "text"), None);
        assert_eq!(note(&"x".repeat(201), "text"), None);
        assert_eq!(from_server(r#"{"ask":"notify","key":"x"}"#), None);
        assert_eq!(from_server(r#"{"ask":"takeBack","key":"tag 1"}"#), Some(Ask::TakeBack("tag 1".into())));
        assert_eq!(from_server(r#"{"ask":"takeBack"}"#), None);
    }

    #[test]
    fn only_a_small_picture_is_an_icon() {
        let icon = |address: &str| {
            let look = json!({ "ask": "look", "window": address, "tray": 3, "bar": "red", "accents": ["#000000"] }).to_string();
            let Some(Ask::Look(Look { icons, bar: None, accents: None })) = from_server(&look) else { panic!("{address}") };
            assert_eq!(icons.tray, None);
            icons.window.is_some()
        };
        assert!(icon(PNG));
        // In the same place as the 1 x 1 of the red dot: 1024 and 1025 dots wide, and none at all.
        assert!(icon(&PNG.replace("SUhEUgAAAAEAAAAB", "SUhEUgAABAAAAAAB")));
        assert!(!icon(&PNG.replace("SUhEUgAAAAEAAAAB", "SUhEUgAABAEAAAAB")));
        assert!(!icon(&PNG.replace("SUhEUgAAAAEAAAAB", "SUhEUgAAAAAAAAAB")));
        for other in ["file:///etc/passwd", "data:image/png;base64,", "data:image/png;base64,iVBORw0KGgo=", "data:image/png;base64,$", "data:image/svg+xml,<svg/>", ""] {
            assert!(!icon(other), "{other}");
        }
    }

    #[test]
    fn base64_is_read_to_the_last_byte() {
        for (text, is) in [("", &b""[..]), ("TQ==", b"M"), ("TWE=", b"Ma"), ("TWFu", b"Man"), ("+/+/", &[0xfb, 0xff, 0xbf])] {
            assert_eq!(base64(text).as_deref(), Some(is), "{text}");
        }
        for wrong in ["T W", "TQ=Q", "TQ\n", "é"] {
            assert_eq!(base64(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn everything_else_is_dropped() {
        for text in [
            r#"{"ask":"open","address":"file:///etc/passwd"}"#,
            r#"{"ask":"connect","address":"evil.test"}"#,
            r#"{"ask":"call"}"#,
            r#"{"ask":"call","on":"yes"}"#,
            r#"{"ask":"picks"}"#,
            r#"{"ask":"pull"}"#,
            r#"{"ask":"pull","edge":"left"}"#,
            r#"{"ask":1}"#,
            r#"["call"]"#,
            r#"{"ask":"servers""#,
            "null",
            "",
        ] {
            assert_eq!(from_server(text), None, "{text}");
        }
    }

    #[test]
    fn nobody_but_the_servers_own_page_can_ask() {
        let servers = r#"{"ask":"servers"}"#;
        for (origin, main_frame) in [
            ("https://evil.test", true),
            ("http://chat.example.com", true),
            ("https://chat.example.com:8443", true),
            ("null", true),
            ("", true),
            (SERVER, false),
        ] {
            assert_eq!(asked(servers, &Sender { origin, main_frame }, SERVER), None, "{origin} {main_frame}");
        }
    }

    #[test]
    fn the_apps_own_page_can_use_the_bar_and_nothing_else() {
        let own = |text, main_frame| asked(text, &Sender { origin: OWN_PAGE, main_frame }, SERVER);
        for (text, is) in [
            (r#"{"ask":"maximized"}"#, TitleBar::IsThere),
            (r#"{"ask":"minimize"}"#, TitleBar::Minimize),
            (r#"{"ask":"close"}"#, TitleBar::Close),
            (r#"{"ask":"pull","edge":"top"}"#, TitleBar::Pull(Edge::Top)),
            (r#"{"ask":"pull","edge":"top-left"}"#, TitleBar::Pull(Edge::TopLeft)),
            (r#"{"ask":"pull","edge":"top-right"}"#, TitleBar::Pull(Edge::TopRight)),
        ] {
            assert_eq!([own(text, true), from_server(text), own(text, false)], [Some(Ask::TitleBar(is)), Some(Ask::TitleBar(is)), None], "{text}");
        }
        for text in [r#"{"ask":"servers"}"#, r#"{"ask":"call","on":true}"#, r#"{"ask":"notify","key":"1","title":"","body":""}"#] {
            assert_eq!(own(text, true), None, "{text}");
        }
    }

    #[test]
    fn the_bar_has_its_buttons_and_the_last_colours() {
        let script = bar_script(ONLY_CLOSE, &Theme::BUILT_IN, &ENGINE);
        let given = r##"({"buttons":["close"],"grips":false,"theme":"--c-bg-0: 10 15 28; --accent: #3dd7ec; --accent-2: #9d7bff"}, (text) => window.send(text));"##;
        assert!(script.ends_with(given), "{script}");
        assert!(theme_script(&Theme::BUILT_IN).contains(r#"{"value":"--c-bg-0: 10 15 28; "#));
    }

    #[test]
    fn a_message_has_an_end() {
        let of_length = |n| format!(r#"{{"ask":"servers","x":"{}"}}"#, "x".repeat(n));
        assert_eq!(from_server(&of_length(1_000)), Some(Ask::Servers));
        assert_eq!(from_server(&of_length(LONGEST)), None);
    }

    #[test]
    fn a_word_can_hold_anything_and_stays_a_word() {
        let file = downloads::File { name: "a\"'); alert(1) //\u{2028}</script>.pdf".into(), received: 1, total: 2 };
        let script = Word::Download { id: 7, file, state: downloads::State::Progressing }.script();
        let detail = script.strip_prefix("window.dispatchEvent(new CustomEvent('zekktris-desktop', { detail: ").unwrap();
        let read: Value = serde_json::from_str(detail.strip_suffix(" }))").unwrap()).unwrap();
        assert_eq!(read["word"], "download");
        assert_eq!(read["value"]["id"], "dl-7");
        assert_eq!(read["value"]["filename"], "a\"'); alert(1) //\u{2028}</script>.pdf");
        assert_eq!(read["value"]["state"], "progressing");
    }

    #[test]
    fn the_start_script_knows_its_server() {
        let script = start_script("http://192.168.1.20:5550", &ENGINE);
        assert!(script.contains(r#""origin":"http://192.168.1.20:5550""#));
        assert!(script.contains(r#""host":"192.168.1.20:5550""#) && script.contains(r#""isDefault":false"#));
        assert!(start_script(server::DEFAULT, &ENGINE).contains(r#""isDefault":true"#));
    }

    #[test]
    fn the_server_window_can_ask_for_four_things() {
        let connect = server_asked(r#"{"ask":"connect","address":"chat.example.com"}"#);
        assert_eq!(connect, Some(ServerAsk::Connect("chat.example.com".into())));
        assert_eq!(server_asked(r#"{"ask":"reset"}"#), Some(ServerAsk::Reset));
        assert_eq!(server_asked(r#"{"ask":"close"}"#), Some(ServerAsk::Close));
        assert_eq!(server_asked(r#"{"ask":"log"}"#), Some(ServerAsk::Log));
        for text in [r#"{"ask":"connect"}"#, r#"{"ask":"servers"}"#, "x"] {
            assert_eq!(server_asked(text), None, "{text}");
        }
    }

    #[test]
    fn the_server_window_is_told_where_the_server_moved() {
        let moved = Moved { from: SERVER.into(), to: Some("https://new.example.com".into()) };
        let script = server_script(SERVER, Some(&moved), &ENGINE);
        assert!(script.contains(r#""moved":{"from":"chat.example.com","to":"https://new.example.com"}"#), "{script}");
        assert!(server_script(SERVER, None, &ENGINE).contains(r#""moved":null"#));
    }
}
