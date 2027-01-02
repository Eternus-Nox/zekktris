//! A window that belongs to another one: a question, or the one in which somebody chooses a server. Here it is a part of the
//! big one, in front of everything else in there. Chromium could make a real one of it only with X11, and only where GTK is
//! built in: everywhere else it ends the program. And this way nothing gets lost behind the big one, whatever a desktop does
//! with its windows, and neither the mouse nor the keyboard comes past it.

use cef::*;

/// What lies under it is a little darker, and waits.
const SHADE: u32 = 0x6600_0000;

wrap_panel_delegate! {
    struct Shade {}

    impl ViewDelegate {
        fn on_theme_changed(&self, view: Option<&mut View>) {
            // Chromium takes the colour away whenever those of the system change, and once before it is seen at all.
            if let Some(view) = view {
                view.set_background_color(SHADE);
            }
        }
    }

    impl PanelDelegate {}
}

#[derive(Clone)]
pub struct Small {
    /// Lies over all of the big window and takes every click.
    shade: OverlayController,
    page: OverlayController,
}

impl Small {
    /// Nobody sees it yet. `None`: the big window is about to go.
    pub fn new(big: &cef::Window, page: &BrowserView) -> Option<Small> {
        let shade = panel_create(Some(&mut Shade::new()))?;
        let lies = |view: &mut View, takes_keys: bool| big.add_overlay_view(Some(view), DockingMode::CUSTOM, takes_keys.into());
        Some(Small { shade: lies(&mut View::from(&shade), false)?, page: lies(&mut View::from(page), true)? })
    }

    /// In the middle, and never larger than the big window.
    pub fn put(&self, wants: &Size, big: &Size) {
        let (width, height) = (wants.width.min(big.width), wants.height.min(big.height));
        self.shade.set_bounds(Some(&Rect { x: 0, y: 0, width: big.width, height: big.height }));
        self.page.set_bounds(Some(&Rect { x: (big.width - width) / 2, y: (big.height - height) / 2, width, height }));
    }

    /// Where it is in the big window.
    pub fn place(&self) -> Rect {
        self.page.bounds()
    }

    pub fn take_the_keyboard(&self) {
        if let Some(page) = self.page.contents_view() {
            page.request_focus();
        }
    }

    pub fn has_the_keyboard(&self) -> bool {
        self.page.contents_view().is_some_and(|page| page.has_focus() != 0)
    }

    pub fn show(&self, is: bool) {
        self.shade.set_visible(is.into());
        self.page.set_visible(is.into());
    }

    /// The page goes with whoever still holds it.
    pub fn take_out(&self) {
        self.page.destroy();
        self.shade.destroy();
    }
}
