import SwiftUI

// The watch, drawn in the phone's Appearance theme. The theme id comes from
// the phone with every WatchConnectivity context (WatchSyncStore.themeId,
// kept in the App Group); ThemePalette — the iPhone's own file, compiled in —
// turns it into the same colours the phone uses.
//
// What follows the theme: the tint, the screens' background (navy, or black
// for an OLED theme), the poke takeover and the long-look notifications
// (NotificationViews.swift). What can't: the app icon and the first, short
// look of a notification — watchOS has no alternate icons — and the
// AccentColor asset, fixed at build time, which is only the colour before the
// first sync. Colours that mean something stay as they are in every theme:
// green for sent, red for failed, amber for a streak.

private struct WatchPaletteKey: EnvironmentKey {
    static let defaultValue = ThemePalette.palette(for: "default")
}

extension EnvironmentValues {
    /// The palette of the phone's theme, set at the root (ContentView) so
    /// every pushed screen draws in it.
    var watchPalette: ThemePalette {
        get { self[WatchPaletteKey.self] }
        set { self[WatchPaletteKey.self] = newValue }
    }
}

extension View {
    /// The screen's background in the theme: the theme's two darkest
    /// surfaces, top to bottom (pure black first for an OLED theme).
    func watchThemeBackground(_ palette: ThemePalette) -> some View {
        containerBackground(
            LinearGradient(colors: [palette.bg0, palette.bg1], startPoint: .top, endPoint: .bottom),
            for: .navigation)
    }
}
