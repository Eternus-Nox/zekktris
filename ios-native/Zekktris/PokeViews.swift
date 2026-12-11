import SwiftUI

// ═══════════════════════════════════════════════════════════════════════════
// Pending pokes on screen — the pokes strip atop the DM list, its rows (also
// Mentions' Pokes section), the bar under a DM's header, the Poke back chip
// and the rail badge. All read AppStore.pendingPokes (PendingPokes.swift):
// a poke stays until it's answered (poked back, or a message sent in that
// DM) or dismissed (×), on any device, or 72 hours pass.
//
// Web and Android mirror these (iOS is the design reference): one row per DM,
// newest first; more than two collapse behind "+N more"; muted DMs stay off
// the strip, Mentions and the rail badge; the bar shows inside the DM.
// ═══════════════════════════════════════════════════════════════════════════

/// "Alice poked you ×3 · 2h" — the sender (their DM nickname when set) in
/// ink1, what they did, how many are waiting when it's more than one, and
/// how long ago.
private func pokeLine(name: String, poke: PendingPoke, size: CGFloat) -> Text {
    let verb = PokeVariant(rawValue: poke.pokeType)?.verb ?? "poked you"
    var line = Text(name).font(.zkSans(size, weight: .semibold)).foregroundColor(Theme.ink1)
        + Text(" \(verb)").font(.zkSans(size)).foregroundColor(Theme.ink2)
    if poke.count > 1 {
        line = line + Text(" ×\(poke.count)").font(.zkSans(size)).foregroundColor(Theme.ink2)
    }
    let ago = PendingPokes.ago(poke.createdAt, now: Date())
    if !ago.isEmpty {
        line = line + Text(" · \(ago)").font(.zkSans(size - 2)).foregroundColor(Theme.ink3)
    }
    return line
}

/// Poke back with the emoji they sent: the in-app banner's chip, a size
/// down. The emoji in an accent-tinted circle (18% fill, 45% border), on a
/// 44 pt target. ZStack centres the glyph (a Text with a frame and a
/// background doesn't reliably centre an emoji: its line box pushes it off).
struct PokeBackChip: View {
    let emoji: String
    /// The Appearance theme (store.themeId). Not read in body: it's what makes
    /// SwiftUI re-run body on a theme switch (Theme.* is a plain static), as
    /// UnreadDividerView's does.
    let themeId: String
    /// A poke back to this DM is already on its way.
    var busy = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle().fill(Theme.accent.opacity(0.18))
                Circle().strokeBorder(Theme.accent.opacity(0.45), lineWidth: 1)
                Text(emoji)
                    .font(.system(size: 16))
                    .multilineTextAlignment(.center)
            }
            .frame(width: 32, height: 32)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .opacity(busy ? 0.5 : 1)
        .accessibilityLabel("Poke back")
    }
}

/// One waiting poke as a row of the pokes strip and of Mentions' Pokes
/// section: the emoji, "Alice poked you · 2h" (with an accent dot while it
/// hasn't been looked at), then Poke back and ×. Tapping the row opens the
/// DM (which marks it seen; on an older server, clears it).
struct PokeStripRow: View {
    @EnvironmentObject private var store: AppStore
    let dm: Channel
    let poke: PendingPoke

    var body: some View {
        HStack(spacing: 4) {
            Button { store.jumpToDM(dm) } label: {
                HStack(spacing: 8) {
                    Text(poke.emoji)
                        .font(.system(size: 20))
                        .frame(width: 26)
                    pokeLine(name: store.dmDisplayTitle(dm), poke: poke, size: 13)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if !poke.seen {
                        Circle().fill(Theme.accent).frame(width: 6, height: 6)
                            .accessibilityLabel("New")
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the conversation")
            PokeBackChip(emoji: poke.emoji, themeId: store.themeId,
                         busy: store.pokeBackInFlight.contains(dm.id)) {
                store.pokeBack(channelId: dm.id, pokeType: poke.pokeType)
            }
            Button { store.dismissPoke(dm.id) } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(Theme.ink3)
                    .frame(width: 32, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss poke")
        }
    }
}

/// Pinned atop the DM list (the shared-item banner's slot) while any poke
/// waits for an answer: one row per DM, newest first. More than two collapse
/// behind "+N more", so a busy day can't push the conversations off screen.
/// Muted DMs are left out (their row keeps a quiet pill).
struct PokesStrip: View {
    @EnvironmentObject private var store: AppStore
    @State private var expanded = false

    /// Rows shown before "+N more".
    private static let collapsedRows = 2

    var body: some View {
        let pokes = store.visiblePendingPokes
        if !pokes.isEmpty {
            let shown = expanded ? pokes : Array(pokes.prefix(Self.collapsedRows))
            VStack(alignment: .leading, spacing: 0) {
                ForEach(shown, id: \.dm.id) { item in
                    PokeStripRow(dm: item.dm, poke: item.poke)
                }
                if pokes.count > Self.collapsedRows {
                    Button { expanded.toggle() } label: {
                        Text(expanded ? "Show fewer" : "+\(pokes.count - Self.collapsedRows) more")
                            .font(.zkSans(12, weight: .medium))
                            .foregroundColor(Theme.ink3)
                            .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                            .padding(.leading, 34)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .padding(.vertical, 2)
            .background(Theme.accent.opacity(0.10))
            .overlay(Rectangle().fill(Theme.lineSoft).frame(height: 1), alignment: .bottom)
            .animation(.easeOut(duration: 0.2), value: pokes.map(\.dm.id))
        }
    }
}

/// The bar under a 1:1 DM's header while their poke waits for an answer, in
/// the Zekk Pet bar's slot and look: "👉 Alice poked you · 2h", then Poke
/// back (with their variant) and ×. Poking back — or any message sent here —
/// answers it, × dismisses it (on every device); either takes the bar away.
/// Opening the DM only marked it seen, so it's here for as long as it waits.
struct PokePendingBar: View {
    @EnvironmentObject private var store: AppStore
    let channel: Channel
    let poke: PendingPoke

    var body: some View {
        let busy = store.pokeBackInFlight.contains(channel.id)
        HStack(spacing: 8) {
            Text(poke.emoji)
                .font(.system(size: 17))
                .accessibilityHidden(true)
            pokeLine(name: store.dmDisplayTitle(channel), poke: poke, size: 13)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            // Keeps its full width ("Poking…" included); the line wraps into
            // what's left, as the pet bar's buttons do.
            Button { store.pokeBack(channelId: channel.id, pokeType: poke.pokeType) } label: {
                Text(busy ? "Poking…" : "Poke back")
                    .font(.zkSans(13, weight: .semibold))
                    .foregroundColor(.white)
                    .lineLimit(1)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Theme.accent)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .opacity(busy ? 0.6 : 1)
            .fixedSize()
            Button { store.dismissPoke(channel.id) } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(Theme.ink3)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss poke")
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .padding(.vertical, 6)
        .background(Theme.bg2.opacity(0.6))
        .overlay(Rectangle().fill(Theme.lineSoft).frame(height: 1), alignment: .bottom)
    }
}

/// The rail DM tile's badge while a poke waits unseen: its emoji on a disc
/// with an accent ring, ringed again in the rail's background so it reads as
/// a badge on the tile's corner (like the app icon's).
struct RailPokeBadge: View {
    let emoji: String
    /// The Appearance theme (store.themeId), so a theme switch redraws it (see
    /// PokeBackChip).
    let themeId: String

    var body: some View {
        ZStack {
            Circle().fill(Theme.bg2)
            Circle().fill(Theme.accent.opacity(0.22))
            Circle().strokeBorder(Theme.accent, lineWidth: 1.5)
            Text(emoji)
                .font(.system(size: 10))
                .multilineTextAlignment(.center)
        }
        .frame(width: 20, height: 20)
        .overlay(Circle().stroke(Theme.bg0, lineWidth: 2))
        .accessibilityHidden(true)
    }
}
