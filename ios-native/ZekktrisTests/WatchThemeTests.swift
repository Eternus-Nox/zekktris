import XCTest
import SwiftUI

// Host-less logic test: `Zekktris/ThemePalette.swift`, `Zekktris/WatchSync.swift`
// and `NotificationService/NotificationCategory.swift` are compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// The theme as the watch gets it: the palettes (one file, shared by the
/// iPhone and the watch), the theme id in the WatchConnectivity context, and
/// the 'poke' category the watch's themed long look keys off.
final class WatchThemeTests: XCTestCase {

    private func rgb(_ color: Color) -> UInt32 {
        let r = color.resolve(in: EnvironmentValues())
        func byte(_ v: Float) -> UInt32 { UInt32((max(0, min(1, v)) * 255).rounded()) }
        return byte(r.red) << 16 | byte(r.green) << 8 | byte(r.blue)
    }

    // MARK: Palettes

    func testEveryThemeResolves() {
        XCTAssertEqual(ZKThemes.count, 12)
        for theme in ZKThemes {
            let palette = ThemePalette.palette(for: theme.id)
            let accents = ThemePalette.accents(for: theme.id)
            XCTAssertEqual(rgb(palette.accent), accents.a1, theme.id)
            XCTAssertEqual(rgb(palette.accent2), accents.a2, theme.id)
            // OLED themes are black at the bottom; the rest navy.
            XCTAssertEqual(rgb(palette.bg0), theme.oled ? 0x000000 : 0x0A0F1C, theme.id)
            XCTAssertEqual(rgb(palette.bg1), theme.oled ? 0x06080C : 0x0E1422, theme.id)
        }
    }

    func testAccentFamilies() {
        XCTAssertEqual(ThemePalette.accents(for: "default").a1, 0x3DD7EC)
        XCTAssertEqual(ThemePalette.accents(for: "oled").a1, 0x3DD7EC)
        XCTAssertEqual(ThemePalette.accents(for: "forest").a1, 0x3D9BFF)
        XCTAssertEqual(ThemePalette.accents(for: "forest-oled").a1, 0x3D9BFF)
        XCTAssertEqual(ThemePalette.accents(for: "amethyst-oled").a2, 0xF5B942)
    }

    /// A theme a newer phone knows and this watch doesn't: the default theme,
    /// navy unless the id says OLED.
    func testUnknownThemeFallsBackToDefault() {
        let palette = ThemePalette.palette(for: "aurora")
        XCTAssertEqual(rgb(palette.accent), 0x3DD7EC)
        XCTAssertEqual(rgb(palette.bg0), 0x0A0F1C)
        XCTAssertEqual(rgb(ThemePalette.palette(for: "aurora-oled").bg0), 0x000000)
    }

    // MARK: The context

    func testWatchReadsTheThemeOnlyWhenThereIsOne() {
        XCTAssertEqual(ThemeSync.themeId(inContext: ["themeId": "sunset-oled"]), "sunset-oled")
        XCTAssertNil(ThemeSync.themeId(inContext: [:]))
        XCTAssertNil(ThemeSync.themeId(inContext: ["themeId": ""]))
        XCTAssertNil(ThemeSync.themeId(inContext: ["themeId": "  "]))
        XCTAssertNil(ThemeSync.themeId(inContext: ["themeId": 3]))
    }

    func testPhoneSendsTheThemeWithItsContext() {
        var snapshot = WatchSnapshot(token: "t", intentToken: nil, intentTokenExpiresAt: nil,
                                     targets: [], directory: [])
        snapshot.themeId = "forest"
        let ctx = WatchSync.context(for: snapshot, apiBaseURL: "https://example.test/api/v1")
        XCTAssertEqual(ThemeSync.themeId(inContext: ctx), "forest")
        XCTAssertEqual(ctx["apiBaseURL"] as? String, "https://example.test/api/v1")
        XCTAssertEqual(ctx["token"] as? String, "t")
        // Credentials are always present, "" when there is none, so a
        // sign-out clears the watch's copies.
        XCTAssertEqual(ctx["intentToken"] as? String, "")
    }

    /// The theme is the device's: signing out empties every credential and
    /// list but sends no theme, so the watch keeps its own.
    func testSignedOutContextCarriesNoTheme() {
        let ctx = WatchSync.context(for: .signedOut, apiBaseURL: "https://example.test/api/v1")
        XCTAssertNil(ctx[ThemeSync.contextKey])
        XCTAssertEqual(ctx["token"] as? String, "")
        XCTAssertEqual(ctx["intentTokenExpiresAt"] as? String, "")
    }

    // MARK: The poke category

    func testPokesAreInThePokeCategory() {
        // An older server's poke: no category at all.
        XCTAssertEqual(NotificationCategory.resolved("", userInfo: ["pokeEmoji": "👋"]), "poke")
        XCTAssertEqual(NotificationCategory.resolved("poke", userInfo: ["pokeEmoji": "👉", "pokeType": "poke"]), "poke")
        // Everything else keeps what it came with.
        XCTAssertEqual(NotificationCategory.resolved("message", userInfo: ["channelId": "1"]), "message")
        XCTAssertEqual(NotificationCategory.resolved("", userInfo: ["pokeEmoji": ""]), "")
        XCTAssertEqual(NotificationCategory.resolved("call", userInfo: [:]), "call")
    }
}
