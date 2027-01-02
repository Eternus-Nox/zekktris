//! What a page may do. The window shows whichever server somebody chose, so its page is a stranger's: it stays on
//! that server's address, it may hand web and mail links to the computer and nothing else, and it gets only the
//! rights the website needs.

use url::Url;

/// The address to hand to the browser or the mail program, or `None` when it must not be opened. Other schemes
/// (file:, smb:, other programs' own) could start something.
pub fn outside(address: &str) -> Option<String> {
    let url = Url::parse(address).ok()?;
    matches!(url.scheme(), "http" | "https" | "mailto").then(|| url.into())
}

/// Whether an address, or an origin, is on `origin`.
pub fn same_origin(address: &str, origin: &str) -> bool {
    match (Url::parse(address), Url::parse(origin)) {
        (Ok(a), Ok(b)) => a.origin() == b.origin(),
        _ => false,
    }
}

/// What a page can ask for. An engine puts everything it knows and this list doesn't under `Other`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Right {
    Notifications,
    MicrophoneOrCamera,
    ShareScreen,
    FullScreen,
    KeepScreenOn,
    WriteClipboard,
    /// One after another. Where each of them goes is asked all the same.
    SaveFiles,
    /// The other computers in the house. A call goes straight to the call server, and that may be one of them.
    LocalNetwork,
    ReadClipboard,
    Location,
    Other,
}

/// Whether the page at `asking` gets it. Never reading the clipboard: the website doesn't need it, and the page could
/// read whatever was copied, passwords included.
pub fn allowed(right: Right, asking: &str, server: &str) -> bool {
    use Right::*;
    let needed = match right {
        Notifications | MicrophoneOrCamera | ShareScreen | FullScreen | KeepScreenOn => true,
        WriteClipboard | SaveFiles | LocalNetwork => true,
        ReadClipboard | Location | Other => false,
    };
    needed && same_origin(asking, server)
}

/// Where something wants to open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// The whole window.
    Window,
    /// A part of the page: a frame in it.
    Frame,
    /// A window of its own.
    NewWindow,
}

/// What becomes of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Way {
    Open,
    /// Saved as a file.
    Save,
    /// Another address: for the browser.
    Leave,
    /// The server itself sends the app to another address.
    Moved,
    /// To the window in which somebody chooses a server.
    Servers,
    Nowhere,
}

/// The app's own page leads there when the server can't be reached. Nothing more can come of it than that window, and
/// that one the website may open too. On Windows the browser makes `about:blank` of every other `about:` in a link.
pub const SERVERS: &str = if cfg!(any(windows, target_os = "linux")) { "zekktris-app:servers" } else { "about:servers" };

/// Decides about everything that wants to open. `save`: the page asks for it as a file. `at_home`: the window shows a
/// page of the server. Without one nobody can have clicked, so an address elsewhere comes from the server itself.
pub fn way(address: &str, place: Place, save: bool, server: &str, at_home: bool) -> Way {
    let Ok(url) = Url::parse(address) else { return Way::Nowhere };
    let web = matches!(url.scheme(), "http" | "https");
    let home = same_origin(address, server);
    if save && (home || url.scheme() == "data") {
        return Way::Save;
    }
    match place {
        Place::Window if web && home => Way::Open,
        Place::Window if !at_home && address == SERVERS => Way::Servers,
        Place::Window if !at_home && web => Way::Moved,
        Place::Window if !at_home => Way::Nowhere,
        // The page's own rules say which frames it may have. Here only what could reach the computer is stopped.
        Place::Frame if web || matches!(url.scheme(), "about" | "blob" | "data") => Way::Open,
        Place::Frame => Way::Nowhere,
        _ if outside(address).is_some() => Way::Leave,
        _ => Way::Nowhere,
    }
}

// The first five hold the cases of desktop/test/trust.test.ts.
#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: &str = "https://chat.example.com";

    #[test]
    fn web_and_mail_links_may_leave() {
        for (link, opened) in [
            ("https://example.org/a?b=1", "https://example.org/a?b=1"),
            ("http://example.org", "http://example.org/"),
            ("mailto:someone@example.org", "mailto:someone@example.org"),
            ("HTTPS://Example.org/", "https://example.org/"),
        ] {
            assert_eq!(outside(link).as_deref(), Some(opened));
        }
    }

    const STRANGE: [&str; 14] = [
        "file:///C:/Windows/System32/calc.exe",
        "file://attacker.example/share/payload.exe",
        "smb://attacker.example/share",
        "search-ms:query=x&crumb=location:\\\\attacker.example\\share",
        "ms-msdt:/id PCWDiagnostic",
        "ms-settings:",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "zekktris://channel/1",
        "steam://run/1",
        "vbscript:msgbox",
        "  ",
        "not a url",
        "",
    ];

    #[test]
    fn nothing_else_may_leave() {
        for link in STRANGE {
            assert_eq!(outside(link), None, "{link}");
        }
    }

    #[test]
    fn origins_are_compared_and_not_how_an_address_begins() {
        for same in ["https://chat.example.com/channels/1", "https://chat.example.com/", "https://chat.example.com:443"] {
            assert!(same_origin(same, SERVER), "{same}");
        }
        for other in [
            "https://chat.example.com.evil.test/",
            "https://evil.test/?https://chat.example.com",
            "https://chat.example.com@evil.test/",
            "http://chat.example.com/",
            "https://chat.example.com:8443/",
            "file:///app/static/picker.html",
            "about:blank",
            "null",
            "",
        ] {
            assert!(!same_origin(other, SERVER), "{other}");
        }
        assert!(same_origin("http://192.168.1.20:5550/app", "http://192.168.1.20:5550"));
    }

    #[test]
    fn the_server_gets_what_the_website_needs_and_nobody_else_does() {
        use Right::*;
        for right in [
            Notifications,
            MicrophoneOrCamera,
            ShareScreen,
            FullScreen,
            KeepScreenOn,
            WriteClipboard,
            SaveFiles,
            LocalNetwork,
        ] {
            assert!(allowed(right, &format!("{SERVER}/channels/1"), SERVER), "{right:?}");
            for stranger in ["https://evil.test/", "file:///app/static/picker.html", ""] {
                assert!(!allowed(right, stranger, SERVER), "{right:?} {stranger}");
            }
        }
    }

    #[test]
    fn the_clipboard_is_never_read_and_nothing_else_is_granted() {
        for right in [Right::ReadClipboard, Right::Location, Right::Other] {
            assert!(!allowed(right, &format!("{SERVER}/"), SERVER), "{right:?}");
        }
    }

    fn in_window(address: &str) -> Way {
        way(address, Place::Window, false, SERVER, true)
    }

    #[test]
    fn the_window_stays_on_the_server() {
        assert_eq!(in_window("https://chat.example.com/channels/1"), Way::Open);
        assert_eq!(in_window("https://evil.test/"), Way::Leave);
        assert_eq!(in_window("http://chat.example.com/"), Way::Leave);
        assert_eq!(in_window("mailto:someone@example.org"), Way::Leave);
        // A file dropped on the window, or a page the website itself made: neither takes its place.
        for strange in STRANGE.into_iter().chain(["about:blank", "blob:https://chat.example.com/1-2-3"]) {
            assert_eq!(in_window(strange), Way::Nowhere, "{strange}");
        }
    }

    #[test]
    fn without_a_page_of_the_server_another_address_means_the_server_moved() {
        let first = |address| way(address, Place::Window, false, SERVER, false);
        assert_eq!(first("https://chat.example.com/"), Way::Open);
        assert_eq!(first("https://new.example.com/"), Way::Moved);
        assert_eq!(first("http://chat.example.com/"), Way::Moved);
        for strange in STRANGE.into_iter().chain(["about:blank", "mailto:someone@example.org"]) {
            assert_eq!(first(strange), Way::Nowhere, "{strange}");
        }
    }

    #[test]
    fn a_new_window_is_the_browsers() {
        for at_home in [true, false] {
            let new = |address| way(address, Place::NewWindow, false, SERVER, at_home);
            assert_eq!(new("https://example.org/"), Way::Leave);
            assert_eq!(new("https://chat.example.com/uploads/1/a.pdf"), Way::Leave);
            for strange in STRANGE.into_iter().chain(["about:blank", "blob:https://chat.example.com/1-2-3"]) {
                assert_eq!(new(strange), Way::Nowhere, "{strange}");
            }
        }
    }

    #[test]
    fn a_frame_may_show_the_web_but_not_reach_the_computer() {
        let frame = |address| way(address, Place::Frame, false, SERVER, true);
        for fine in ["https://video.example/1", "https://chat.example.com/x", "about:srcdoc", "about:blank"] {
            assert_eq!(frame(fine), Way::Open, "{fine}");
        }
        for strange in ["file:///etc/passwd", "smb://attacker.example/share", "zekktris://channel/1", "mailto:a@b.example", ""] {
            assert_eq!(frame(strange), Way::Nowhere, "{strange}");
        }
    }

    #[test]
    fn only_from_the_apps_own_page_a_link_leads_to_another_server() {
        assert_eq!(way(SERVERS, Place::Window, false, SERVER, false), Way::Servers);
        assert_eq!(way(SERVERS, Place::Window, false, SERVER, true), Way::Nowhere);
        assert_eq!(way(SERVERS, Place::NewWindow, false, SERVER, false), Way::Nowhere);
        assert_eq!(way("about:blank", Place::Window, false, SERVER, false), Way::Nowhere);
    }

    #[test]
    fn only_the_servers_own_files_are_saved() {
        for place in [Place::Window, Place::Frame, Place::NewWindow] {
            let save = |address| way(address, place, true, SERVER, true);
            for own in ["https://chat.example.com/uploads/1/a.pdf", "blob:https://chat.example.com/1-2-3", "data:text/plain,hello"] {
                assert_eq!(save(own), Way::Save, "{own}");
            }
            assert_ne!(save("https://evil.test/a.exe"), Way::Save);
            assert_ne!(save("blob:https://evil.test/1-2-3"), Way::Save);
            assert_eq!(save("file:///etc/passwd"), Way::Nowhere);
        }
    }
}
