import SwiftUI

/// The Zekk Pet's colours in a theme, as 0xRRGGBB (ZekkPet.swift draws with
/// them): body = the theme accent, belly = the accent mixed 55% toward white,
/// outline = 60% toward black, accent (antenna balls, stars) = the theme's
/// second colour. A per-channel sRGB lerp rounded half up, in integers —
/// what the web's color-mix computes. Each person sees the pet in THEIR
/// theme, and it recolours when they switch: the owner's call (2026-12-08),
/// which reversed the shared per-pet egg colour of Nov 13. So it's built from
/// a theme id (store.themeId, or a row's data.themeId), never from the
/// static Theme.current, which goes stale inside Equatable rows. Servers
/// still store and send a pet colour (PetDTO `color`, a notice's `petColor`)
/// for the builds that drew it; this one ignores both.
struct ZekkPetPalette: Equatable {
    let body: UInt32
    let belly: UInt32
    let outline: UInt32
    let accent: UInt32

    static func forTheme(_ themeId: String) -> ZekkPetPalette {
        let acc = ThemePalette.accents(for: themeId)
        return ZekkPetPalette(body: acc.a1,
                              belly: mix(acc.a1, toward: 0xFF, percent: 55),
                              outline: mix(acc.a1, toward: 0x00, percent: 60),
                              accent: acc.a2)
    }

    /// `percent`% of the way from `rgb` toward `target` (0 or 255), per
    /// channel: (x·(100−p) + target·p + 50) / 100.
    static func mix(_ rgb: UInt32, toward target: UInt32, percent: UInt32) -> UInt32 {
        var out: UInt32 = 0
        for shift in [UInt32(16), 8, 0] {
            let x = (rgb >> shift) & 0xFF
            out |= ((x * (100 - percent) + target * percent + 50) / 100) << shift
        }
        return out
    }
}

/// Design tokens. Surfaces, accents, and lines are driven by the active
/// `ThemePalette` (`Theme.current`); ink, danger, and status colors are
/// shared across every theme. Call sites keep using `Theme.bg0`,
/// `Theme.accent`, etc. unchanged — only the source of those values became
/// dynamic.
enum Theme {
    /// The active palette. Set via `AppStore.setTheme(_:)`; views re-render
    /// because that also publishes a change on the observed store.
    static var current: ThemePalette = ThemePalette.palette(for: "default")

    // ── Surfaces (palette-driven) ────────────────────────────────────────
    static var bg0: Color { current.bg0 }
    static var bg1: Color { current.bg1 }
    static var bg2: Color { current.bg2 }
    static var bg3: Color { current.bg3 }

    // ── Ink (text) — shared across themes ───────────────────────────────
    // Web Tailwind: ink.1 #f3f6fa, ink.2 #b5becf, ink.3 #7a849a. ink4 is
    // the web's CSS-var-only `--zk-ink-4` (oklch 0.42 0.030 265 → #454D5E),
    // used for disabled/ghost text.
    static let ink1 = Color(hex: 0xF3F6FA)
    static let ink2 = Color(hex: 0xB5BECF)
    static let ink3 = Color(hex: 0x7A849A)
    static let ink4 = Color(hex: 0x454D5E)

    // ── Accents (palette-driven) ─────────────────────────────────────────
    static var accent: Color { current.accent }
    static var accentSoft: Color { current.accentSoft }
    static var accent2: Color { current.accent2 }
    static var accent3: Color { current.accent3 }
    /// Web `--accent-glow`: the active accent at 45% alpha. Used for
    /// active-row outer glows, focus rings, selection tints.
    static var accentGlow: Color { current.accent.opacity(0.45) }

    // ── Borders ──────────────────────────────────────────────────────────
    /// Tailwind `border-line` — the dominant opaque divider (per-palette).
    static var line: Color { current.line }
    /// Web `--zk-line-soft` — oklch(0.50 0.05 265 / 0.18). Fixed across
    /// themes (the OLED blocks don't override it). Header strips etc.
    static var lineSoft: Color { current.lineSoft }
    /// Web `--zk-line` — oklch(0.36 0.045 265 / 0.45). Glass-panel border.
    static let glassLine = Color(hex: 0x313D55, alpha: 0.45)
    /// Web `--zk-line-glow` — oklch(0.60 0.08 265 / 0.35). Hover edge glow.
    static let lineGlow = Color(hex: 0x697FB1, alpha: 0.35)

    // ── Status / semantic (web Tailwind defaults) ────────────────────────
    /// Destructive accents: web uses red-500 for solid/danger surfaces and
    /// red-400 for danger text on dark backgrounds.
    static let danger = Color(hex: 0xEF4444)      // red-500
    static let dangerSoft = Color(hex: 0xF87171)  // red-400
    /// Warning accent (amber-500) — used for reversible-but-serious actions
    /// like channel purge, distinct from the red destructive/delete accent.
    static let warning = Color(hex: 0xF59E0B)     // amber-500
    /// Presence dots: emerald-500 / amber-500 / red-500 / ink-3 on web.
    static let online = Color(hex: 0x10B981)      // emerald-500
    static let idle = Color(hex: 0xF59E0B)        // amber-500
    static let dnd = Color(hex: 0xEF4444)         // red-500
    static let offline = ink3
    /// Success text/badges (emerald-400 on web for "saved" toasts etc.).
    static let success = Color(hex: 0x34D399)     // emerald-400

    // ── Fixed plasma palette (web --zk-cyan/violet/… as rendered sRGB) ──
    // These are the raw oklch accents the web uses for glow/pulse effects
    // regardless of the active theme (zk-alien-pulse, gradient strokes).
    static let plasmaCyan = Color(hex: 0x00DDFF)     // oklch(0.82 0.16 215)
    static let plasmaViolet = Color(hex: 0xA688FF)   // oklch(0.72 0.20 290)
    static let plasmaMagenta = Color(hex: 0xF363DA)  // oklch(0.72 0.22 335)
    static let plasmaLime = Color(hex: 0x89F670)     // oklch(0.88 0.20 140)
    static let plasmaAmber = Color(hex: 0xFFB000)    // oklch(0.82 0.18 75)
    static let plasmaRose = Color(hex: 0xFF5B59)     // oklch(0.72 0.22 25)

    // ── Glass panel (web .glass / .glass-edge; fixed across themes) ─────
    /// Top/bottom stops of the .glass background gradient (55% alpha).
    static let glassTop = Color(hex: 0x232D45, alpha: 0.55)    // oklch(0.30 0.045 265 / .55)
    static let glassBottom = Color(hex: 0x0A1121, alpha: 0.55) // oklch(0.18 0.035 265 / .55)
    /// Top sheen highlight (oklch 0.95 0.02 265 at 6% → transparent 30%).
    static let glassSheen = Color(hex: 0xE8EFFC, alpha: 0.06)

    // ── Abyss ambient background (web .abyss; fixed across themes) ──────
    /// Corner aurora tints (already include the web's alpha).
    static let auroraViolet = Color(hex: 0x764BE5, alpha: 0.18)  // 12% 8%
    static let auroraCyan = Color(hex: 0x00B7E3, alpha: 0.16)    // 92% 14%
    static let auroraMagenta = Color(hex: 0xDA4BC3, alpha: 0.12) // 78% 92%
    static let auroraTeal = Color(hex: 0x00BEC1, alpha: 0.10)    // 18% 86%
    /// Starfield dot color (alpha applied per-dot: .6/.5/.4/.5/.4/.3).
    static let starlight = Color(hex: 0xEBEEF5)

    // ── Radii ladder (web --r-*) ─────────────────────────────────────────
    static let rXS: CGFloat = 4
    static let rSM: CGFloat = 6
    static let rMD: CGFloat = 10
    static let rLG: CGFloat = 14
    static let rXL: CGFloat = 20
    /// Web .zk-modal — fixed 14px radius for modals/large panels.
    static let rModal: CGFloat = 14
    /// Web .zk-squircle — 30% of the tile's size.
    static let squircleFraction: CGFloat = 0.30

    // ── Jump/flash highlight (web .jump-highlight / .message-flash) ─────
    /// Amber flash when jumping to a pinned/search-result message
    /// (rgba(245,158,11,0.25) at peak).
    static let jumpFlash = Color(hex: 0xF59E0B, alpha: 0.25)
}

extension View {
    /// Web `.row-active`: accent-tinted background, 2px leading accent
    /// rail-pin, and a soft outer glow. Apply to selected list rows
    /// (channels, DMs) on top of their base shape.
    func rowActive(_ active: Bool, cornerRadius: CGFloat = Theme.rSM) -> some View {
        self
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(active ? Theme.accent.opacity(0.10) : Color.clear)
            )
            .overlay(alignment: .leading) {
                if active {
                    RoundedRectangle(cornerRadius: 1)
                        .fill(Theme.accent)
                        .frame(width: 2)
                }
            }
            .shadow(color: active ? Theme.accentGlow : .clear, radius: 6)
    }

    /// The themed count badge: the mention pill on channel, DM and thread
    /// rows. A capsule filled with the accent → accent2 gradient (top-leading
    /// to bottom-trailing, as on the active rail tile), the count drawn in
    /// bg0. Not white: white on these accents is as low as 1.5:1 (Sunset's
    /// yellow); bg0 is at least 4.8:1 on every accent and accent2. Apply it
    /// after the pill's own padding and frame, so each row keeps its size.
    ///
    /// It reads Theme.current when the caller's body runs, so the caller must
    /// re-render on a theme switch: observe the store, or take the theme id
    /// as an input (ChannelRowLabel).
    func zkCountPill() -> some View {
        self
            .foregroundColor(Theme.bg0)
            .background(LinearGradient(colors: [Theme.accent, Theme.accent2],
                                       startPoint: .topLeading, endPoint: .bottomTrailing))
            .clipShape(Capsule())
    }
}

// ── Typography (web: Space Grotesk UI / JetBrains Mono chrome) ──────────────
// The web rebases rem to 15px, so Tailwind's text-sm (0.875rem) = 13.1px,
// text-xs = 11.25px, text-base = 15px. The helpers below mirror those
// rendered sizes, mapping SwiftUI weights onto the four bundled static
// faces (400/500/600/700 — exactly the weights the web loads from Google
// Fonts). If the bundle is missing the fonts for any reason, everything
// falls back to the system face so the app never renders blank text.
private enum ZKFontBook {
    static let sansAvailable: Bool = UIFont(name: "SpaceGrotesk-Regular", size: 12) != nil
    static let monoAvailable: Bool = UIFont(name: "JetBrainsMono-Regular", size: 12) != nil

    static func sansName(for weight: Font.Weight) -> String {
        switch weight {
        case .black, .heavy, .bold: return "SpaceGrotesk-Bold"
        case .semibold: return "SpaceGrotesk-SemiBold"
        case .medium: return "SpaceGrotesk-Medium"
        default: return "SpaceGrotesk-Regular"
        }
    }

    static func monoName(for weight: Font.Weight) -> String {
        switch weight {
        case .black, .heavy, .bold, .semibold: return "JetBrainsMono-SemiBold"
        case .medium: return "JetBrainsMono-Medium"
        default: return "JetBrainsMono-Regular"
        }
    }

    /// Space Grotesk with the web's OpenType features enabled
    /// (font-feature-settings: 'ss01', 'cv11' — single-story 'a' and the
    /// disambiguated lowercase 'l'). Built via CTFont feature attributes;
    /// falls back to the plain face if descriptor creation fails.
    static func sansUIFont(size: CGFloat, weight: Font.Weight) -> UIFont? {
        guard let base = UIFont(name: sansName(for: weight), size: size) else { return nil }
        let features: [[UIFontDescriptor.FeatureKey: Any]] = [
            [.type: kStylisticAlternativesType, .selector: kStylisticAltOneOnSelector], // ss01
        ]
        let descriptor = base.fontDescriptor.addingAttributes([.featureSettings: features])
        return UIFont(descriptor: descriptor, size: size)
    }
}

extension Font {
    /// Space Grotesk — the web's UI face (with ss01 enabled, matching the
    /// web's font-feature-settings).
    static func zkSans(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        guard ZKFontBook.sansAvailable, let ui = ZKFontBook.sansUIFont(size: size, weight: weight) else {
            return .system(size: size, weight: weight)
        }
        return Font(ui)
    }

    /// JetBrains Mono — timestamps, code, channel-id chips ("machine voice").
    /// Web pairs it with +0.01em letter-spacing (apply `.tracking` at the
    /// call site via `Theme.monoTracking(size)` when it matters).
    static func zkMono(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        guard ZKFontBook.monoAvailable else {
            return .system(size: size, weight: weight, design: .monospaced)
        }
        return .custom(ZKFontBook.monoName(for: weight), fixedSize: size)
    }
}

extension Theme {
    /// Web `.zk-mono` letter-spacing: 0.01em at the given font size.
    static func monoTracking(_ size: CGFloat) -> CGFloat { size * 0.01 }
    /// Web `.zk-cap` letter-spacing: 0.14em (uppercase mono labels).
    static func capTracking(_ size: CGFloat) -> CGFloat { size * 0.14 }
}

/// The two smiley glyphs by name. Since iOS 26 the system symbols ship a
/// dark-appearance version of "face.smiling" and of "face.smiling.inverse"
/// that swaps them: in dark appearance "face.smiling" draws the solid disc and
/// "face.smiling.inverse" the line drawing ("face.smiling.fill" is an alias
/// of ".inverse"). In light appearance, and on every iOS before 26, it is the
/// other way round. A plain "face.smiling" therefore turned into a heavy blob
/// beside the outline icons around it (the attach menu's Sticker row, the
/// composer's emoji button), and a ".fill" badge into a thin outline.
///
/// These names are right only because the app is dark-only (ZekktrisApp's
/// `.preferredColorScheme(.dark)`). A view that can render in light
/// appearance on iOS 26+ must pick by its color scheme as well.
enum SmileySymbol {
    /// The line-drawn smiley, for rows of outline icons.
    static var outline: String {
        if #available(iOS 26.0, *) { return "face.smiling.inverse" }
        return "face.smiling"
    }

    /// The solid smiley, for filled glyphs such as badges.
    static var filled: String {
        if #available(iOS 26.0, *) { return "face.smiling" }
        return "face.smiling.inverse"
    }
}
