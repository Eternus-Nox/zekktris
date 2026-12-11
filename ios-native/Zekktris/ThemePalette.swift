import SwiftUI

// The theme as data: the hex colours, the twelve themes and how a theme id
// turns into a palette. SwiftUI only — no UIKit, no fonts — so the watch app,
// the share extension and the unit tests compile this file on its own
// (project.yml). Theme.swift keeps the app's live tokens (Theme.current),
// the pet palette and the typography. The hexes are the web's, byte for byte;
// change them only together with apps/web/src/index.css.

extension Color {
    /// Build a Color from a 0xRRGGBB hex literal.
    init(hex: UInt32, alpha: Double = 1) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }

    /// Parse a "#rrggbb" (or "rrggbb") hex string, e.g. a server-stored
    /// name-tag color. Returns nil for malformed input so callers can fall
    /// back to the theme accent.
    init?(hexString: String) {
        var s = hexString.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(hex: v)
    }
}

/// A full set of themeable colors. Mirrors the web app's per-theme CSS
/// variables: every theme picks one of two background ladders (navy or
/// OLED black) and one of six accent trios. Ink/danger/status colors are
/// shared across all themes, so they live on `Theme` directly rather than
/// here.
///
/// Source of truth: apps/web/tailwind.config.js (`--c-*` channel values in
/// apps/web/src/index.css). Values here are byte-exact to the web hexes.
struct ThemePalette {
    let bg0, bg1, bg2, bg3: Color
    let line, lineSoft: Color
    let accent, accentSoft, accent2, accent3: Color

    struct Accents { let a1, a2, a3, soft: UInt32 }

    /// Web `--zk-line-soft` — oklch(0.50 0.05 265 / 0.18). Fixed across
    /// themes (the OLED blocks don't override it), so both ladders below
    /// share it. Header strips etc. (Theme.lineSoft).
    static let zkLineSoft = Color(hex: 0x556380, alpha: 0.18)

    /// Accent trios, keyed by the base scheme name (matching the web).
    /// Web source: the [data-theme] blocks in index.css. `soft` is
    /// `--c-accent-soft`.
    static let accentSchemes: [String: Accents] = [
        "default":  Accents(a1: 0x3DD7EC, a2: 0x9D7BFF, a3: 0xEC5FB5, soft: 0x2DB6C8),
        "sunset":   Accents(a1: 0xFF8A3D, a2: 0xFFD13D, a3: 0xFF7A7A, soft: 0xE0702A),
        "forest":   Accents(a1: 0x3D9BFF, a2: 0x4FDD8F, a3: 0x3DD8C0, soft: 0x2D7FE0),
        "crimson":  Accents(a1: 0xFF4D4D, a2: 0x9AA3B8, a3: 0xFF8080, soft: 0xE03A3A),
        "blossom":  Accents(a1: 0xFF5FA2, a2: 0xFFB088, a3: 0xFF9ECF, soft: 0xE0468A),
        "amethyst": Accents(a1: 0xA855F7, a2: 0xF5B942, a3: 0xD8A7FF, soft: 0x8B3FD6),
    ]

    /// The accent trio of a theme id like "sunset-oled" (an OLED theme has
    /// the same accents as its navy twin).
    static func accents(for id: String) -> Accents {
        let schemeKey: String = {
            if id == "oled" || id == "default" { return "default" }
            return id.replacingOccurrences(of: "-oled", with: "")
        }()
        return accentSchemes[schemeKey] ?? accentSchemes["default"]!
    }

    /// Resolve a theme id like "sunset-oled" into a concrete palette.
    static func palette(for id: String) -> ThemePalette {
        let oled = (id == "oled") || id.hasSuffix("-oled")
        let acc = accents(for: id)
        if oled {
            // Web OLED ladder: --c-bg-0..3 + --c-line (opaque, like
            // Tailwind's `border-line`).
            return ThemePalette(
                bg0: Color(hex: 0x000000), bg1: Color(hex: 0x06080C),
                bg2: Color(hex: 0x0D1017), bg3: Color(hex: 0x161B26),
                line: Color(hex: 0x242B3C), lineSoft: zkLineSoft,
                accent: Color(hex: acc.a1), accentSoft: Color(hex: acc.soft),
                accent2: Color(hex: acc.a2), accent3: Color(hex: acc.a3))
        }
        // Web navy ladder. `line` is Tailwind `--c-line: 42 52 80` = #2A3450,
        // used OPAQUE by `border-line` (the dominant divider everywhere).
        // The translucent oklch `--zk-line` used by glass panels is the
        // separate fixed token `Theme.glassLine`.
        return ThemePalette(
            bg0: Color(hex: 0x0A0F1C), bg1: Color(hex: 0x0E1422),
            bg2: Color(hex: 0x131A2A), bg3: Color(hex: 0x1C2438),
            line: Color(hex: 0x2A3450), lineSoft: zkLineSoft,
            accent: Color(hex: acc.a1), accentSoft: Color(hex: acc.soft),
            accent2: Color(hex: acc.a2), accent3: Color(hex: acc.a3))
    }
}

/// A selectable theme, mirroring the web `THEMES` list.
struct ThemeOption: Identifiable, Hashable {
    let id: String
    let label: String
    let group: String
    let oled: Bool
}

/// The 12 themes offered in Settings (6 accent schemes × navy/OLED).
let ZKThemes: [ThemeOption] = [
    ThemeOption(id: "default",       label: "Abyssal Navy", group: "Default",          oled: false),
    ThemeOption(id: "oled",          label: "Abyssal OLED", group: "Default",          oled: true),
    ThemeOption(id: "sunset",        label: "Sunset",       group: "Orange & Yellow",  oled: false),
    ThemeOption(id: "sunset-oled",   label: "Sunset OLED",  group: "Orange & Yellow",  oled: true),
    ThemeOption(id: "forest",        label: "Forest",       group: "Green & Blue",     oled: false),
    ThemeOption(id: "forest-oled",   label: "Forest OLED",  group: "Green & Blue",     oled: true),
    ThemeOption(id: "crimson",       label: "Crimson",      group: "Red & Grey",       oled: false),
    ThemeOption(id: "crimson-oled",  label: "Crimson OLED", group: "Red & Grey",       oled: true),
    ThemeOption(id: "blossom",       label: "Blossom",      group: "Pink & Peach",     oled: false),
    ThemeOption(id: "blossom-oled",  label: "Blossom OLED", group: "Pink & Peach",     oled: true),
    ThemeOption(id: "amethyst",      label: "Amethyst",     group: "Purple & Gold",    oled: false),
    ThemeOption(id: "amethyst-oled", label: "Amethyst OLED",group: "Purple & Gold",    oled: true),
]

/// How the phone's theme reaches the watch: the theme id rides in the
/// WatchConnectivity context (WatchSync) under `contextKey`, and the watch
/// keeps the last one it was given. The theme belongs to the DEVICE, not the
/// account (it lives in the phone's UserDefaults), so a context without the
/// key — a sign-out, or a phone build from before the watch was themed —
/// leaves the watch's theme alone rather than resetting it.
enum ThemeSync {
    static let contextKey = "themeId"

    /// The theme id a context carries; nil when it has none (absent, empty or
    /// not a string), which means "keep the current one".
    static func themeId(inContext ctx: [String: Any]) -> String? {
        guard let id = ctx[contextKey] as? String else { return nil }
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
