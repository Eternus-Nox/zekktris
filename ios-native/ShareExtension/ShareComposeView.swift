import SwiftUI

/// The text colours every theme shares — Theme.ink1/2/3 in the app
/// (Theme.swift isn't compiled into this extension: it carries the app's
/// fonts and live tokens).
private enum Ink {
    static let ink1 = Color(hex: 0xF3F6FA)
    static let ink2 = Color(hex: 0xB5BECF)
    static let ink3 = Color(hex: 0x7A849A)
    static let danger = Color(hex: 0xF87171)
    static let success = Color(hex: 0x34D399)
}

/// The share sheet: "To: <name>", what's being shared, a caption, Send.
/// Drawn in the app's theme (WidgetBridge.themeId) and dark, like the app.
struct ShareComposeView: View {
    @ObservedObject var composer: ShareComposer
    @FocusState private var captionFocused: Bool

    private var palette: ThemePalette { composer.palette }

    var body: some View {
        NavigationStack {
            Group {
                if composer.picking, composer.block != .signedOut {
                    RecipientPicker(composer: composer)
                } else {
                    compose
                }
            }
            .background(palette.bg0.ignoresSafeArea())
            .navigationTitle(composer.picking ? "Send to" : "Zekktris")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(palette.bg1, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    // The app's close button: ink2 chevron, 20pt, 44pt target.
                    Button { composer.close() } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundColor(Ink.ink2)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel(closeLabel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if !composer.picking, !isFinished {
                        Button { composer.send() } label: {
                            Text("Send")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundColor(composer.canSend ? palette.accent : Ink.ink3)
                        }
                        .disabled(!composer.canSend)
                    }
                }
            }
        }
        .tint(palette.accent)
        .preferredColorScheme(.dark)
    }

    private var isFinished: Bool {
        composer.phase == .sent || composer.phase == .saved
    }

    /// Closing mid-upload doesn't stop it (see the status line), so it isn't
    /// called Cancel then.
    private var closeLabel: String {
        switch composer.phase {
        case .sent, .saved: return "Done"
        case .uploading, .sending: return "Close"
        default: return "Cancel"
        }
    }

    // MARK: Compose

    private var compose: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                toRow
                if !composer.items.isEmpty { attachmentStrip }
                if composer.droppedItems > 0 {
                    Text(composer.droppedItems == 1
                         ? "1 item couldn't be added (a message takes up to \(ShareRules.maxFiles) files)."
                         : "\(composer.droppedItems) items couldn't be added (a message takes up to \(ShareRules.maxFiles) files).")
                        .font(.system(size: 12))
                        .foregroundColor(Ink.ink3)
                }
                captionField
                status
            }
            .padding(14)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var toRow: some View {
        HStack(spacing: 10) {
            Text("To:")
                .font(.system(size: 14, weight: .medium))
                .foregroundColor(Ink.ink3)
            Avatar(path: composer.conversation?.avatarPath, name: displayName, palette: palette, size: 30)
            Text(displayName)
                .font(.system(size: 16, weight: .semibold))
                .foregroundColor(Ink.ink1)
                .lineLimit(1)
            if composer.conversation?.isE2EE == true {
                // The conversation is end-to-end encrypted: what goes is
                // sealed on this iPhone first.
                Image(systemName: "lock.fill")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(palette.accent)
                    .accessibilityLabel("End-to-end encrypted")
            }
            Spacer(minLength: 0)
            if composer.listState == .loading {
                ProgressView().controlSize(.small).tint(Ink.ink3)
            } else if canChangeRecipient {
                Button("Change") { composer.changeRecipient() }
                    .font(.system(size: 14, weight: .medium))
                    .foregroundColor(palette.accent)
            }
        }
        .padding(12)
        .background(palette.bg2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var displayName: String {
        composer.conversation?.name ?? composer.suggestedName ?? "Zekktris"
    }

    private var canChangeRecipient: Bool {
        composer.phase == .composing && !composer.pickedFromIntent
    }

    private var attachmentStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(composer.items) { item in
                    ZStack {
                        RoundedRectangle(cornerRadius: 10, style: .continuous).fill(palette.bg2)
                        if let image = composer.thumbnails[item.id] {
                            Image(uiImage: image).resizable().scaledToFill()
                        } else {
                            VStack(spacing: 4) {
                                Image(systemName: item.isVideo ? "film" : (item.isImage ? "photo" : "doc"))
                                    .font(.system(size: 20))
                                    .foregroundColor(Ink.ink2)
                                Text(item.filename)
                                    .font(.system(size: 9))
                                    .foregroundColor(Ink.ink3)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.center)
                                    .padding(.horizontal, 4)
                            }
                        }
                    }
                    .frame(width: 84, height: 84)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
        }
    }

    private var captionField: some View {
        TextField(composer.items.isEmpty ? "Message" : "Add a message", text: $composer.caption, axis: .vertical)
            .lineLimit(1...8)
            .font(.system(size: 16))
            .foregroundColor(Ink.ink1)
            .focused($captionFocused)
            .padding(12)
            .background(palette.bg2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .disabled(composer.phase != .composing)
    }

    // MARK: Status

    @ViewBuilder
    private var status: some View {
        switch composer.phase {
        case .loading:
            HStack(spacing: 8) {
                ProgressView().tint(Ink.ink3)
                Text("Preparing…").font(.system(size: 14)).foregroundColor(Ink.ink2)
            }
        case .composing:
            if let block = composer.block {
                blockPanel(block)
            }
        case .preparing(let fraction):
            progressRow(fraction.map { "Preparing \(Int(($0 * 100).rounded(.down)))%…" } ?? "Preparing…", fraction)
        case .encrypting(let i, let n):
            progressRow(n > 1 ? "Encrypting \(i)/\(n)…" : "Encrypting…", nil)
        case .uploading(let fraction):
            VStack(alignment: .leading, spacing: 6) {
                progressRow("Sending \(Int((fraction * 100).rounded(.down)))%…", fraction)
                // The upload belongs to the system now: closing the sheet
                // doesn't stop it, and the app says so if it fails.
                Text("You can close this — it keeps sending.")
                    .font(.system(size: 12))
                    .foregroundColor(Ink.ink3)
            }
        case .sending:
            progressRow("Sending…", nil)
        case .sent:
            Label("Sent", systemImage: "checkmark.circle.fill")
                .font(.system(size: 16, weight: .semibold))
                .foregroundColor(Ink.success)
        case .saved:
            VStack(alignment: .leading, spacing: 6) {
                Label("Saved for Zekktris", systemImage: "tray.and.arrow.down.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundColor(palette.accent)
                Text("Open Zekktris to finish sending — nothing is sent until you press Send there.")
                    .font(.system(size: 13))
                    .foregroundColor(Ink.ink2)
            }
        case .failed(let message):
            VStack(alignment: .leading, spacing: 10) {
                Label(message, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundColor(Ink.danger)
                HStack(spacing: 10) {
                    if composer.canRetry {
                        actionButton("Try again", filled: true) { composer.retry() }
                    }
                    actionButton("Save for Zekktris", filled: !composer.canRetry) { composer.saveForApp() }
                }
            }
        }
    }

    private func blockPanel(_ block: ShareBlock) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(block.message, systemImage: block == .locked ? "lock.fill" : "info.circle.fill")
                .font(.system(size: 14, weight: .medium))
                .foregroundColor(Ink.ink2)
            HStack(spacing: 10) {
                if block == .unreachable {
                    actionButton("Try again", filled: false) {
                        Task { await composer.fetchConversations() }
                    }
                }
                // Every block leaves this: the app does what the sheet can't.
                actionButton("Save for Zekktris", filled: true) { composer.saveForApp() }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.bg2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func progressRow(_ text: String, _ fraction: Double?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(text).font(.system(size: 14)).foregroundColor(Ink.ink2)
            if let fraction {
                ProgressView(value: max(0, min(1, fraction))).tint(palette.accent)
            } else {
                ProgressView().progressViewStyle(.linear).tint(palette.accent)
            }
        }
    }

    private func actionButton(_ title: String, filled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 14, weight: .semibold))
                .foregroundColor(filled ? palette.bg0 : palette.accent)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(
                    Capsule().fill(filled ? palette.accent : Color.clear)
                )
                .overlay(Capsule().strokeBorder(palette.accent, lineWidth: filled ? 0 : 1))
        }
        .buttonStyle(.plain)
    }
}

/// No suggestion was tapped (the plain Zekktris icon): pick who it goes to.
/// The recent DMs the app published show at once; the server's list —
/// group DMs included, and the only source for whether one is encrypted —
/// replaces them when it arrives.
private struct RecipientPicker: View {
    @ObservedObject var composer: ShareComposer

    private struct Row: Identifiable {
        let id: String
        let name: String
        let avatarPath: String?
        let isE2EE: Bool
        let isGroup: Bool
    }

    private var rows: [Row] {
        if composer.listState == .loaded {
            return composer.conversations.map {
                Row(id: $0.id, name: $0.name, avatarPath: $0.avatarPath, isE2EE: $0.isE2EE, isGroup: $0.type == "group_dm")
            }
        }
        return composer.recentDMs.map {
            Row(id: $0.id, name: $0.name, avatarPath: $0.avatarURL, isE2EE: $0.isE2EE == true, isGroup: false)
        }
    }

    var body: some View {
        let palette = composer.palette
        List {
            if composer.listState == .failed {
                Text("Couldn't load your conversations. Showing recent ones.")
                    .font(.system(size: 12))
                    .foregroundColor(Ink.ink3)
                    .listRowBackground(palette.bg0)
            }
            ForEach(rows) { row in
                Button { composer.pick(row.id) } label: {
                    HStack(spacing: 10) {
                        Avatar(path: row.avatarPath, name: row.name, palette: palette, size: 34,
                               systemImage: row.isGroup ? "person.2.fill" : nil)
                        Text(row.name)
                            .font(.system(size: 16))
                            .foregroundColor(Ink.ink1)
                            .lineLimit(1)
                        if row.isE2EE {
                            Image(systemName: "lock.fill")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundColor(palette.accent)
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .listRowBackground(palette.bg1)
            }
            if rows.isEmpty, composer.listState != .loading {
                Text("No conversations yet.")
                    .font(.system(size: 14))
                    .foregroundColor(Ink.ink3)
                    .listRowBackground(palette.bg0)
            }
        }
        .scrollContentBackground(.hidden)
        .overlay {
            if rows.isEmpty, composer.listState == .loading { ProgressView().tint(Ink.ink3) }
        }
    }
}

/// A round avatar from a server path (absolute or /cdn/…), or the name's
/// initial on the theme's raised surface.
private struct Avatar: View {
    let path: String?
    let name: String
    let palette: ThemePalette
    let size: CGFloat
    var systemImage: String? = nil

    var body: some View {
        ZStack {
            Circle().fill(palette.bg3)
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: size * 0.4))
                    .foregroundColor(Ink.ink2)
            } else if let url = assetURL(path) {
                AsyncImage(url: url) { image in
                    image.resizable().scaledToFill()
                } placeholder: {
                    initial
                }
            } else {
                initial
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }

    private var initial: some View {
        Text(name.first.map { String($0).uppercased() } ?? "?")
            .font(.system(size: size * 0.42, weight: .semibold))
            .foregroundColor(Ink.ink1)
    }
}
