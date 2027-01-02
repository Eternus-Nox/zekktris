//! How the menu of the icon beside the clock is drawn: with the room, the colours and the tick it has in the Electron app,
//! whose browser draws it. It stays a menu of Windows, so its keys work, and it can be read aloud.

use super::registry::{self, HKEY_CURRENT_USER};
use std::cell::RefCell;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::Controls::{DRAWITEMSTRUCT, MEASUREITEMSTRUCT, ODS_SELECTED};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetSystemMetricsForDpi, MDT_EFFECTIVE_DPI, SystemParametersInfoForDpi};
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::Result;
use zekktris_desktop::menu::Entry;

/// In points, as all of these. Windows puts its own frame of three around what is drawn here.
const ENTRY: i32 = 28;
/// Between two groups, and how far down in it the line is.
const GAP: i32 = 17;
const LINE: i32 = 7;
/// Above the first entry and below the last one.
const EDGE: i32 = 9;
const TICK: i32 = 18;
const WORDS: i32 = 45;
const AFTER: i32 = 17;

struct Look {
    back: u32,
    under_the_mouse: u32,
    words: u32,
    tick: u32,
    line: u32,
}
const LIGHT: Look = Look { back: 0xffffff, under_the_mouse: 0xf2f2f2, words: 0x1f1f1f, tick: 0x5f5f5f, line: 0xd3e3fd };
const DARK: Look = Look { back: 0x1f1f1f, under_the_mouse: 0x353535, words: 0xe3e3e3, tick: 0xababab, line: 0x5e5e5e };

/// A font or a brush, for as long as it is needed.
struct Made(HGDIOBJ);

impl Drop for Made {
    fn drop(&mut self) {
        // SAFETY: it was made here, and nothing draws with it any more.
        let _ = unsafe { DeleteObject(self.0) };
    }
}

/// The menu that is open.
struct Open {
    entries: Vec<Entry>,
    look: &'static Look,
    /// 96 where nothing is shown larger.
    dpi: i32,
    words: Made,
    ticks: Made,
    back: Made,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
}

/// From now on this menu is drawn here, as large as its screen wants it. If that can't be, Windows draws it as it draws all
/// menus. Call `done` when it is closed.
pub fn dress(menu: HMENU, at: POINT, entries: &[Entry]) -> Result<()> {
    let open = Open::new(at, entries)?;
    // SAFETY: each value says itself how large it is, and the brush lives until `done`.
    unsafe {
        let brush = HBRUSH(open.back.0.0);
        SetMenuInfo(menu, &MENUINFO { cbSize: size_of::<MENUINFO>() as u32, fMask: MIM_BACKGROUND, hbrBack: brush, ..Default::default() })?;
        for (n, entry) in entries.iter().enumerate() {
            let kind = if *entry == Entry::Line { MFT_OWNERDRAW | MFT_SEPARATOR } else { MFT_OWNERDRAW };
            // Its words stay in it, for whoever reads them aloud.
            let is = MENUITEMINFOW {
                cbSize: size_of::<MENUITEMINFOW>() as u32,
                fMask: MIIM_FTYPE | MIIM_DATA,
                fType: kind,
                dwItemData: n,
                ..Default::default()
            };
            SetMenuItemInfoW(menu, n as u32, true, &is)?;
        }
    }
    OPEN.set(Some(open));
    Ok(())
}

pub fn done() {
    OPEN.set(None);
}

/// What Windows asks the window about its menu. `None`: this was something else.
pub fn answer(message: u32, about: LPARAM) -> Option<LRESULT> {
    OPEN.with_borrow(|open| {
        let open = open.as_ref()?;
        // SAFETY: with these messages comes a pointer to such a value, and it is good until the answer.
        unsafe {
            match message {
                WM_MEASUREITEM => open.measure(&mut *(about.0 as *mut MEASUREITEMSTRUCT)),
                WM_DRAWITEM => open.draw(&*(about.0 as *const DRAWITEMSTRUCT)),
                _ => return None,
            }
        }
        Some(LRESULT(1))
    })
}

impl Open {
    fn new(at: POINT, entries: &[Entry]) -> Result<Open> {
        const THEME: &str = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
        let look = if registry::number(HKEY_CURRENT_USER, THEME, "AppsUseLightTheme") == Some(0) { &DARK } else { &LIGHT };
        // SAFETY: fills in what says how large it is, and makes things that belong to what is given back.
        unsafe {
            // The window to which the menu belongs isn't always told: nobody sees it.
            let (mut dpi, mut same) = (96, 96);
            GetDpiForMonitor(MonitorFromPoint(at, MONITOR_DEFAULTTOPRIMARY), MDT_EFFECTIVE_DPI, &mut dpi, &mut same)?;
            let mut fonts = NONCLIENTMETRICSW { cbSize: size_of::<NONCLIENTMETRICSW>() as u32, ..Default::default() };
            SystemParametersInfoForDpi(SPI_GETNONCLIENTMETRICS.0, fonts.cbSize, Some((&raw mut fonts).cast()), 0, dpi)?;
            let mut ticks = LOGFONTW { lfHeight: -dots(14, dpi as i32), lfCharSet: DEFAULT_CHARSET, lfQuality: ANTIALIASED_QUALITY, ..Default::default() };
            // The last place stays free: the name ends with a zero.
            for (place, letter) in ticks.lfFaceName[..31].iter_mut().zip("Segoe MDL2 Assets".encode_utf16()) {
                *place = letter;
            }
            Ok(Open {
                entries: entries.to_vec(),
                look,
                dpi: dpi as i32,
                words: Made(CreateFontIndirectW(&fonts.lfMenuFont).into()),
                ticks: Made(CreateFontIndirectW(&ticks).into()),
                back: Made(CreateSolidBrush(colour(look.back)).into()),
            })
        }
    }

    fn dots(&self, points: i32) -> i32 {
        dots(points, self.dpi)
    }

    /// The room above and below this entry.
    fn edges(&self, n: usize) -> (i32, i32) {
        let edge = |is: bool| if is { self.dots(EDGE) } else { 0 };
        (edge(n == 0), edge(n + 1 == self.entries.len()))
    }

    fn measure(&self, it: &mut MEASUREITEMSTRUCT) {
        let Some(entry) = self.entries.get(it.itemData) else { return };
        let (above, below) = self.edges(it.itemData);
        let (wide, high) = match entry {
            Entry::Line => (0, GAP),
            Entry::Item { label, .. } => (self.long(label) + self.dots(WORDS + AFTER), ENTRY),
        };
        // SAFETY: asks for a number.
        let tick = unsafe { GetSystemMetricsForDpi(SM_CXMENUCHECK, self.dpi as u32) };
        // Windows adds the room for its own tick.
        it.itemWidth = (wide - tick + 1).max(0) as u32;
        it.itemHeight = (above + self.dots(high) + below) as u32;
    }

    fn long(&self, label: &str) -> i32 {
        let text: Vec<u16> = label.encode_utf16().collect();
        let mut size = SIZE::default();
        // SAFETY: the screen is given back, with the font that it had.
        unsafe {
            let screen = GetDC(None);
            let before = SelectObject(screen, self.words.0);
            let _ = GetTextExtentPoint32W(screen, &text, &mut size);
            SelectObject(screen, before);
            ReleaseDC(None, screen);
        }
        size.cx
    }

    fn draw(&self, it: &DRAWITEMSTRUCT) {
        let Some(entry) = self.entries.get(it.itemData) else { return };
        let (on, mut place) = (it.hDC, it.rcItem);
        fill(on, place, self.look.back);
        let (above, below) = self.edges(it.itemData);
        (place.top, place.bottom) = (place.top + above, place.bottom - below);
        let Entry::Item { label, ticked, .. } = entry else {
            let top = place.top + self.dots(LINE);
            return fill(on, RECT { top, bottom: top + self.dots(1).max(1), ..place }, self.look.line);
        };
        if it.itemState.0 & ODS_SELECTED.0 != 0 {
            fill(on, place, self.look.under_the_mouse);
        }
        if *ticked == Some(true) {
            write(on, "\u{e73e}", RECT { left: place.left + self.dots(TICK), ..place }, &self.ticks, self.look.tick);
        }
        write(on, label, RECT { left: place.left + self.dots(WORDS), ..place }, &self.words, self.look.words);
    }
}

fn dots(points: i32, dpi: i32) -> i32 {
    (points * dpi + 48) / 96
}

/// Windows wants blue first.
fn colour(is: u32) -> COLORREF {
    COLORREF((is & 0xff) << 16 | is & 0xff00 | is >> 16)
}

fn fill(on: HDC, place: RECT, with: u32) {
    // SAFETY: the brush is made and taken away here.
    unsafe {
        let brush = CreateSolidBrush(colour(with));
        FillRect(on, &place, brush);
        let _ = DeleteObject(brush.into());
    }
}

/// From the left edge of `place`, in the middle of its height.
fn write(on: HDC, text: &str, mut place: RECT, font: &Made, in_colour: u32) {
    let mut text: Vec<u16> = text.encode_utf16().collect();
    // SAFETY: what is drawn on gets back the font that it had, and both values live until the call is over.
    unsafe {
        let before = SelectObject(on, font.0);
        SetBkMode(on, TRANSPARENT);
        SetTextColor(on, colour(in_colour));
        DrawTextW(on, &mut text, &mut place, DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX);
        SelectObject(on, before);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn everything_grows_with_the_screen() {
        assert_eq!([96, 120, 144, 192].map(|dpi| dots(ENTRY, dpi)), [28, 35, 42, 56]);
        assert_eq!(colour(0xd3e3fd), COLORREF(0xfde3d3));
    }
}
