//! The icons in the Dock and in the tray. The website draws them in the colours of its theme.

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::Bool;
use objc2::{AnyThread, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSBezierPath, NSColor, NSCompositingOperation, NSGraphicsContext, NSImage};
use objc2_foundation::{NSData, NSInsetRect, NSPoint, NSRect, NSSize};
use tao::window::Window;
use zekktris_desktop::bridge::{Icons, Png};

/// The website's icon in its first colours, for as long as it hasn't drawn one.
const BUILT_IN: &[u8] = include_bytes!("../../../pack/mac/tray.png");

/// As large as the others beside the clock.
const TRAY: f64 = 18.0;
/// Around each icon in the Dock macOS leaves a tenth free. The website's icon fills its whole square.
const DOCK: (f64, f64) = (256.0, 25.0);

fn read(png: &[u8]) -> Option<Retained<NSImage>> {
    NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(png))
}

fn square(size: f64) -> NSRect {
    NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(size, size))
}

fn drawn(size: f64, draw: impl Fn(NSRect) + 'static) -> Retained<NSImage> {
    let draw = RcBlock::new(move |all: NSRect| {
        draw(all);
        Bool::YES
    });
    NSImage::imageWithSize_flipped_drawingHandler(square(size).size, false, &draw)
}

/// A picture that can't be read never leaves an empty place: then it is the built-in one.
pub fn tray(png: Option<&Png>, dot: bool) -> Retained<NSImage> {
    let icon = png.and_then(|png| read(&png.0)).or_else(|| read(BUILT_IN)).expect("the built-in icon can be read");
    drawn(TRAY, move |all| {
        icon.drawInRect(all);
        if dot {
            draw_dot(all.size.width);
        }
    })
}

/// In the upper right corner, with a thin gap around it, so that it stands out from every theme.
fn draw_dot(size: f64) {
    let wide = size * 0.45;
    let gap = NSRect::new(NSPoint::new(size - wide, size - wide), NSSize::new(wide, wide));
    let circle = |rect| NSBezierPath::bezierPathWithOvalInRect(rect).fill();
    NSColor::blackColor().set();
    if let Some(context) = NSGraphicsContext::currentContext() {
        context.setCompositingOperation(NSCompositingOperation::DestinationOut);
        circle(gap);
        context.setCompositingOperation(NSCompositingOperation::SourceOver);
    }
    NSColor::systemRedColor().set();
    circle(NSInsetRect(gap, 1.5, 1.5));
}

/// A window has no icon of its own here.
pub fn show_icons(_: &Window, icons: &Icons) {
    let Some(icon) = icons.window.as_ref().and_then(|png| read(&png.0)) else { return };
    let (size, free) = DOCK;
    let app = NSApplication::sharedApplication(MainThreadMarker::new().expect("the main thread"));
    // SAFETY: a picture, and the program is running.
    unsafe { app.setApplicationIconImage(Some(&drawn(size, move |all| icon.drawInRect(NSInsetRect(all, free, free))))) };
    // tao draws the progress of a download over the icon as it is at that moment, and leaves both there.
    app.dockTile().setContentView(None);
}

/// For a test that wants to look at it, as many times as large.
#[cfg(feature = "stand-in")]
pub fn png(image: &NSImage, times: f64) -> Option<Vec<u8>> {
    use objc2::Message;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    let (size, original) = (image.size(), image.retain());
    let draw = RcBlock::new(move |all: NSRect| {
        original.drawInRect(all);
        Bool::YES
    });
    let large = NSImage::imageWithSize_flipped_drawingHandler(NSSize::new(size.width * times, size.height * times), false, &draw);
    let dots = NSBitmapImageRep::imageRepWithData(&*large.TIFFRepresentation()?)?;
    // SAFETY: no properties are asked for.
    let png = unsafe { dots.representationUsingType_properties(NSBitmapImageFileType::PNG, &objc2_foundation::NSDictionary::new()) };
    Some(png?.to_vec())
}
