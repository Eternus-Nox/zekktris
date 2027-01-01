import SwiftUI

// ═══════════════════════════════════════════════════════════════════════════
// Pending pokes on screen — the rows of Mentions' Pokes section, the bar
// under a DM's header, the Poke back chip and the badges. In the DM list a
// poke is only its emoji on the person's picture, and nothing stands above
// the list (the owner's wish). All read AppStore.pendingPokes (PendingPokes.swift):
// a poke stays until it's answered (poked back, or a message sent in that
// DM) or dismissed (×), on any device, or 72 hours pass.
//
// Web and Android mirror these (iOS is the design reference): one row per DM,
// newest first; muted DMs stay off Mentions and the rail badge; the bar shows
// inside the DM.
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

/// One waiting poke as a row of Mentions' Pokes section: the emoji, "Alice
/// poked you · 2h" (with an accent dot while it hasn't been looked at), then
/// Poke back and ×. Tapping the row opens the DM (which marks it seen; on an
/// older server, clears it).
struct PokeRow: View {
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

/// A waiting poke on a corner, of the rail's DM tile and of the picture in the
/// DM list: its emoji on a disc with an accent ring, ringed again in the
/// colour it stands on so it reads as a badge (like the app icon's). `quiet`
/// (looked at already, or a muted DM): without the accent.
struct PokeBadge: View {
    let emoji: String
    var quiet = false
    var ground: Color = Theme.bg0
    /// The Appearance theme (store.themeId), so a theme switch redraws it (see
    /// PokeBackChip).
    let themeId: String

    var body: some View {
        ZStack {
            Circle().fill(Theme.bg2)
            Circle().fill(quiet ? Theme.bg3 : Theme.accent.opacity(0.22))
            Circle().strokeBorder(quiet ? Theme.ink4 : Theme.accent, lineWidth: 1.5)
            Text(emoji)
                .font(.system(size: 10))
                .multilineTextAlignment(.center)
        }
        .frame(width: 20, height: 20)
        .overlay(Circle().inset(by: -1).stroke(ground, lineWidth: 2))
    }
}
