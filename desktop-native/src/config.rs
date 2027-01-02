//! What the app remembers between two starts: a small JSON file, with the names the Electron app gave its settings.
//!
//! Somebody may have edited the file, and a newer version may have written more into it. So every setting is read by
//! itself: one that makes no sense is the built-in one, and names nobody knows here are kept.

use crate::app::Start;
use crate::server;
use crate::update::when::Memory;
use serde_json::{Map, Value, json};
use std::{fs, io, io::Write, path::Path};

const FILE: &str = "zekktris-desktop.json";

/// Zoom goes in steps of 0.5 between these; each whole step is a fifth more or less.
pub const ZOOM: std::ops::RangeInclusive<f64> = -3.0..=5.0;

pub const SMALLEST: Size = Size { width: 480.0, height: 560.0 };

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// Where the window is when it isn't maximized.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    /// `None`: in the middle of the screen.
    pub at: Option<Point>,
    pub size: Size,
}

/// The part of a screen that a window can fill.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Screen {
    pub at: Point,
    pub size: Size,
    /// How many units of a place one unit of a size takes. Windows counts places in dots, over all screens, and a size
    /// means another number of dots on each of them. On the Mac both are the same.
    pub scale: f64,
}

/// Red, green, blue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Colour(pub u8, pub u8, pub u8);

impl Colour {
    /// "#0a0f1c", as the web writes it.
    pub fn read(text: &str) -> Option<Colour> {
        let digits = text.strip_prefix('#').filter(|it| it.len() == 6 && it.bytes().all(|b| b.is_ascii_hexdigit()))?;
        let [_, red, green, blue] = u32::from_str_radix(digits, 16).ok()?.to_be_bytes();
        Some(Colour(red, green, blue))
    }

    pub fn write(self) -> String {
        format!("#{:02x}{:02x}{:02x}", self.0, self.1, self.2)
    }
}

/// The colours the website's theme lends to the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Theme {
    /// Of the bar at the top.
    pub bar: Colour,
    /// The name in it goes from the first to the second one.
    pub accents: [Colour; 2],
}

impl Theme {
    /// The website's first one.
    pub const BUILT_IN: Theme =
        Theme { bar: Colour(0x0a, 0x0f, 0x1c), accents: [Colour(0x3d, 0xd7, 0xec), Colour(0x9d, 0x7b, 0xff)] };

    /// By the names the website has for them.
    pub fn css(&self) -> String {
        let Theme { bar: Colour(red, green, blue), accents } = self;
        let [from, to] = accents.map(Colour::write);
        format!("--c-bg-0: {red} {green} {blue}; --accent: {from}; --accent-2: {to}")
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    pub bounds: Bounds,
    pub maximized: bool,
    /// Closing the window only hides it.
    pub close_to_tray: bool,
    pub open_at_login: bool,
    /// 0 is the normal size.
    pub zoom: f64,
    /// The last one the website named, so that the window is right from the start.
    pub theme: Theme,
    pub update: Memory,
    /// How the program starts when it comes back as a new version. Windows' installer can't tell it.
    pub after_update: Start,
    /// `None`: zekktris.com.
    server: Option<String>,
    /// Everything the file says and this version doesn't know.
    rest: Map<String, Value>,
}

impl Default for Settings {
    fn default() -> Settings {
        Settings {
            bounds: Bounds { at: None, size: Size { width: 1280.0, height: 800.0 } },
            maximized: false,
            close_to_tray: true,
            open_at_login: false,
            zoom: 0.0,
            theme: Theme::BUILT_IN,
            update: Memory::default(),
            after_update: Start::default(),
            server: None,
            rest: Map::new(),
        }
    }
}

impl Settings {
    /// Without a file, or with a broken one, everything is as built in.
    pub fn load(folder: &Path) -> Settings {
        fs::read_to_string(folder.join(FILE)).map(|text| Settings::read(&text)).unwrap_or_default()
    }

    /// Writes a new file first and then lets it take the place of the old one: whatever happens in between, one of
    /// the two is whole.
    pub fn save(&self, folder: &Path) -> io::Result<()> {
        let new = folder.join(format!("{FILE}.new"));
        let mut file = fs::File::create(&new)?;
        file.write_all(self.write().as_bytes())?;
        file.sync_all()?;
        fs::rename(new, folder.join(FILE))
    }

    fn read(text: &str) -> Settings {
        let built_in = Settings::default();
        let Ok(Value::Object(mut all)) = serde_json::from_str(text) else { return built_in };
        let mut take = |name: &str| all.remove(name).unwrap_or_default();
        Settings {
            bounds: read_bounds(&take("windowBounds")).unwrap_or(built_in.bounds),
            maximized: take("windowMaximized").as_bool().unwrap_or(built_in.maximized),
            close_to_tray: take("closeToTray").as_bool().unwrap_or(built_in.close_to_tray),
            open_at_login: take("openAtLogin").as_bool().unwrap_or(built_in.open_at_login),
            zoom: take("zoomLevel").as_f64().map_or(built_in.zoom, |z| z.clamp(*ZOOM.start(), *ZOOM.end())),
            theme: Theme {
                bar: read_colour(&take("barColour")).unwrap_or(built_in.theme.bar),
                accents: read_colours(&take("accentColours")).unwrap_or(built_in.theme.accents),
            },
            update: Memory::read(&take("update")),
            after_update: read_start(&take("afterUpdate")),
            server: take("serverUrl").as_str().and_then(|s| server::origin(s).ok()).filter(|s| s != server::DEFAULT),
            rest: all,
        }
    }

    fn write(&self) -> String {
        let mut all = self.rest.clone();
        let Bounds { at, size } = self.bounds;
        all.insert("windowBounds".into(), match at {
            Some(at) => json!({ "x": at.x, "y": at.y, "width": size.width, "height": size.height }),
            None => json!({ "width": size.width, "height": size.height }),
        });
        all.insert("windowMaximized".into(), self.maximized.into());
        all.insert("closeToTray".into(), self.close_to_tray.into());
        all.insert("openAtLogin".into(), self.open_at_login.into());
        all.insert("zoomLevel".into(), self.zoom.into());
        all.insert("barColour".into(), self.theme.bar.write().into());
        all.insert("accentColours".into(), json!(self.theme.accents.map(Colour::write)));
        all.insert("update".into(), self.update.write());
        let Start { hidden, link } = &self.after_update;
        all.insert("afterUpdate".into(), json!({ "hidden": hidden, "link": link }));
        if let Some(server) = &self.server {
            all.insert("serverUrl".into(), server.as_str().into());
        }
        serde_json::to_string_pretty(&all).expect("only text and numbers")
    }

    /// The origin of the server the app shows.
    pub fn server(&self) -> &str {
        self.server.as_deref().unwrap_or(server::DEFAULT)
    }

    pub fn choose_server(&mut self, origin: &str) {
        self.server = (origin != server::DEFAULT).then(|| origin.to_owned());
    }

    /// How much larger than normal the page is.
    pub fn zoom_factor(&self) -> f64 {
        1.2_f64.powf(self.zoom)
    }
}

fn read_bounds(value: &Value) -> Option<Bounds> {
    let number = |name: &str| value[name].as_f64().filter(|n| n.abs() < 1e6);
    let (width, height) = (number("width")?, number("height")?);
    Some(Bounds {
        at: number("x").zip(number("y")).map(|(x, y)| Point { x, y }),
        size: Size { width: width.max(SMALLEST.width), height: height.max(SMALLEST.height) },
    })
}

pub fn read_colour(value: &Value) -> Option<Colour> {
    value.as_str().and_then(Colour::read)
}

pub fn read_colours(value: &Value) -> Option<[Colour; 2]> {
    Some([read_colour(&value[0])?, read_colour(&value[1])?])
}

fn read_start(value: &Value) -> Start {
    Start { hidden: value["hidden"] == true, link: value["link"].as_str().map(str::to_owned) }
}

/// How much of the window's upper edge has to be on a screen: enough to take it with the mouse.
const REACHABLE: Size = Size { width: 120.0, height: 20.0 };

/// Where the window opens: at its old place, unless that is on a screen that is gone. Then it is in the middle. It is
/// never larger than the largest screen. While the screens are asleep the system may name none at all. That says
/// nothing about where they are.
pub fn place(bounds: Bounds, screens: &[Screen]) -> Bounds {
    let most = |of: fn(&Screen) -> f64| screens.iter().map(of).fold(0.0, f64::max);
    let (width, height) = (most(|s| s.size.width), most(|s| s.size.height));
    if width == 0.0 {
        return bounds;
    }
    let size = Size { width: bounds.size.width.min(width), height: bounds.size.height.min(height) };
    let at = bounds.at.filter(|at| screens.iter().any(|screen| reachable(*at, size.width, screen)));
    Bounds { at, size }
}

fn reachable(at: Point, width: f64, screen: &Screen) -> bool {
    let long = |size: f64| size * screen.scale;
    let (right, below) = (screen.at.x + long(screen.size.width), screen.at.y + long(screen.size.height));
    let wide = (at.x + long(width)).min(right) - at.x.max(screen.at.x);
    wide >= long(REACHABLE.width) && at.y >= screen.at.y && at.y + long(REACHABLE.height) <= below
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds(x: f64, y: f64, width: f64, height: f64) -> Bounds {
        Bounds { at: Some(Point { x, y }), size: Size { width, height } }
    }

    #[test]
    fn what_the_electron_app_wrote_is_understood() {
        let settings = Settings::read(
            r#"{
              "windowBounds": { "x": 100, "y": 50, "width": 1400, "height": 900 },
              "closeToTray": false,
              "openAtLogin": true,
              "zoomLevel": 1.5,
              "serverUrl": "https://chat.example.com"
            }"#,
        );
        assert_eq!(settings.bounds, bounds(100.0, 50.0, 1400.0, 900.0));
        assert!(!settings.close_to_tray && settings.open_at_login && !settings.maximized);
        assert_eq!(settings.zoom, 1.5);
        assert_eq!(settings.server(), "https://chat.example.com");
    }

    #[test]
    fn what_is_written_is_read_again() {
        let theme = Theme { bar: Colour(0, 16, 255), accents: [Colour(1, 2, 3), Colour(4, 5, 6)] };
        let mut settings = Settings { maximized: true, zoom: -0.5, open_at_login: true, theme, ..Settings::default() };
        settings.choose_server("http://192.168.1.20:5550");
        assert_eq!(Settings::read(&settings.write()), settings);
        settings.bounds = bounds(-1200.0, 30.5, 800.0, 700.0);
        settings.update.times = 2;
        settings.after_update = Start { hidden: true, link: Some("zekktris://invite/aB3".into()) };
        settings.choose_server(server::DEFAULT);
        assert_eq!(Settings::read(&settings.write()), settings);
    }

    #[test]
    fn a_broken_file_means_the_built_in_settings() {
        for text in ["", "{", r#"{"zoomLevel": 2"#, "[1]", "null", "\0\0\0"] {
            assert_eq!(Settings::read(text), Settings::default(), "{text}");
        }
    }

    #[test]
    fn a_single_setting_that_makes_no_sense_leaves_the_others_alone() {
        let settings = Settings::read(
            r#"{ "windowBounds": { "x": 1, "y": 2, "width": "wide" }, "closeToTray": "no", "zoomLevel": 99, "openAtLogin": true }"#,
        );
        assert_eq!(settings, Settings { zoom: 5.0, open_at_login: true, ..Settings::default() });
        for server in ["http://chat.example.com", "file:///etc/passwd", "", "zekktris.com"] {
            let settings = Settings::read(&json!({ "serverUrl": server }).to_string());
            assert_eq!(settings.server(), server::DEFAULT, "{server}");
        }
    }

    #[test]
    fn a_colour_is_read_as_the_web_writes_it() {
        assert_eq!(Colour::read("#0a0F1c"), Some(Colour(10, 15, 28)));
        for text in ["", "#", "#000", "0a0f1c", "#0a0f1c00", "#+a0f1c", "#0a0f1é", "red"] {
            assert_eq!(Colour::read(text), None, "{text}");
        }
    }

    #[test]
    fn a_theme_has_all_its_colours_or_the_built_in_ones() {
        let accents = |written| Settings::read(&json!({ "barColour": "#000000", "accentColours": written }).to_string()).theme;
        assert_eq!(accents(json!(["#ff8a3d", "#ffd13d"])).css(), "--c-bg-0: 0 0 0; --accent: #ff8a3d; --accent-2: #ffd13d");
        for written in [json!(["#ff8a3d"]), json!(["#ff8a3d", "red; }"]), json!("#ff8a3d"), json!(null)] {
            assert_eq!(accents(written), Theme { bar: Colour(0, 0, 0), ..Theme::BUILT_IN });
        }
    }

    #[test]
    fn names_nobody_knows_are_kept() {
        let mut settings = Settings::read(r#"{ "fromLater": { "a": [1] }, "zoomLevel": 1 }"#);
        settings.zoom = 2.0;
        let written: Value = serde_json::from_str(&settings.write()).unwrap();
        assert_eq!(written["fromLater"], json!({ "a": [1] }));
        assert_eq!(written["zoomLevel"], 2.0);
        assert!(written.get("serverUrl").is_none());
    }

    #[test]
    fn saving_replaces_the_file_as_a_whole() {
        let folder = std::env::temp_dir().join(format!("zekktris-config-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        assert_eq!(Settings::load(&folder), Settings::default());
        // What a crash in the middle of an earlier save left.
        fs::write(folder.join(format!("{FILE}.new")), "{ \"zoom").unwrap();
        let settings = Settings { zoom: 1.0, ..Settings::default() };
        settings.save(&folder).unwrap();
        assert_eq!(Settings::load(&folder), settings);
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
        fs::remove_dir_all(&folder).unwrap();
    }

    const LAPTOP: Screen = Screen { at: Point { x: 0.0, y: 0.0 }, size: Size { width: 1440.0, height: 900.0 }, scale: 1.0 };
    const LEFT: Screen = Screen { at: Point { x: -1920.0, y: -100.0 }, size: Size { width: 1920.0, height: 1080.0 }, scale: 1.0 };

    #[test]
    fn the_window_opens_where_it_was() {
        for (at, screens) in [
            (bounds(100.0, 50.0, 1280.0, 800.0), &[LAPTOP][..]),
            (bounds(-1800.0, -80.0, 1280.0, 800.0), &[LAPTOP, LEFT]),
            // Half of it beyond the edge, as somebody left it.
            (bounds(1000.0, 500.0, 1280.0, 800.0), &[LAPTOP]),
        ] {
            assert_eq!(place(at, screens), at);
        }
    }

    #[test]
    fn a_window_from_a_screen_that_is_gone_opens_in_the_middle() {
        for at in [
            bounds(-1800.0, -80.0, 1280.0, 800.0),
            bounds(1400.0, 50.0, 1280.0, 800.0),
            bounds(100.0, 890.0, 1280.0, 800.0),
            bounds(100.0, -30.0, 1280.0, 800.0),
            bounds(9e5, 9e5, 1280.0, 800.0),
        ] {
            assert_eq!(place(at, &[LAPTOP]), Bounds { at: None, size: at.size }, "{at:?}");
        }
    }

    #[test]
    fn the_window_is_never_larger_than_the_screen() {
        let placed = place(bounds(0.0, 0.0, 3000.0, 2000.0), &[LAPTOP]);
        assert_eq!(placed, bounds(0.0, 0.0, 1440.0, 900.0));
    }

    #[test]
    fn where_places_are_counted_in_dots_a_screen_reaches_as_far_as_its_dots() {
        // 2880 x 1800 dots, shown twice as large, and beside it a plain one.
        let fine = Screen { scale: 2.0, ..LAPTOP };
        let plain = Screen { at: Point { x: 2880.0, y: 0.0 }, ..LAPTOP };
        for at in [bounds(2000.0, 1700.0, 1280.0, 800.0), bounds(4000.0, 800.0, 1280.0, 800.0)] {
            assert_eq!(place(at, &[fine, plain]), at);
        }
        // 20 dots of it are too few to take it with the mouse, and so are 200.
        for x in [2860.0, 2680.0] {
            assert_eq!(place(bounds(x, 0.0, 1280.0, 800.0), &[fine]).at, None);
        }
        assert_eq!(place(bounds(0.0, 0.0, 3000.0, 2000.0), &[fine]).size, LAPTOP.size);
    }

    #[test]
    fn a_start_while_the_screens_are_asleep_keeps_the_place() {
        let old = bounds(5.0, 5.0, 3000.0, 700.0);
        assert_eq!(place(old, &[]), old);
    }

    #[test]
    fn zoom_grows_by_a_fifth_with_each_step() {
        for (zoom, factor) in [(0.0, 1.0), (1.0, 1.2), (2.0, 1.44), (-1.0, 1.0 / 1.2)] {
            let settings = Settings { zoom, ..Settings::default() };
            assert!((settings.zoom_factor() - factor).abs() < 1e-9);
        }
    }
}
