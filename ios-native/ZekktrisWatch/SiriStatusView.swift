import Intents
import SwiftUI

/// Siri on the wrist, laid bare: which build this is, whether Siri may use
/// Zekktris here, what the phone has synced that Siri reads, and what the two
/// Siri extensions last did (SiriBreadcrumbs).
///
/// Every earlier watch-Siri conclusion was drawn from builds that never
/// reached the watch (Developer Mode off, an unchanged build number, a stale
/// checkout), and nothing on the watch could show it. This screen is the
/// first thing to check: the build and commit say what is installed, and the
/// trail says which path Siri took — before any code is changed again.
struct SiriStatusView: View {
    @EnvironmentObject private var sync: WatchSyncStore
    @Environment(\.watchPalette) private var palette
    @State private var authorization = INPreferences.siriAuthorizationStatus()
    @State private var crumbs: [SiriBreadcrumbs.Crumb] = []
    @State private var indexRefreshedAt: Date?

    var body: some View {
        List {
            Section("This build") {
                row("Version", "\(info("CFBundleShortVersionString")) (\(info("CFBundleVersion")))")
                row("Commit", info("ZKGitSHA"))
            }
            Section("Siri") {
                row("Permission", authorizationText)
                if authorization == .notDetermined {
                    Button("Allow Siri") {
                        INPreferences.requestSiriAuthorization { _ in }
                    }
                    .foregroundStyle(palette.accent)
                } else if authorization == .denied || authorization == .restricted {
                    // watchOS asks once; there's no Settings switch for it on
                    // the watch, so a reinstall is what asks again.
                    hint("Delete Zekktris from this watch and install it again to be asked again.")
                }
                row("Name index", indexRefreshedAt.map(Self.relative) ?? "never refreshed")
                if indexRefreshedAt == nil {
                    // Only the App Intents extension can refresh the names Siri
                    // matches inside a phrase, and only after it has sent.
                    hint("“Send a Zekktris message to <name>” works without this. For “…to <name> on Zekktris”: say “Send a message with Zekktris”, answer who and what, and once Siri says “Sent to <name>” the names are indexed.")
                }
            }
            Section("From your iPhone") {
                row("Friends", "\(WatchWidgetBridge.dms().count)")
                row("Siri directory", "\(WatchWidgetBridge.directory().count)")
                // How many, never which: a nickname is a name.
                row("Nicknames", "\(WatchWidgetBridge.siriDMs().filter { $0.nickname != nil }.count)")
                row("Intent token", intentTokenText)
                row("Access token", WatchWidgetBridge.token() == nil ? "none" : "present")
                row("Server", serverHost)
            }
            Section("Recent Siri activity") {
                if crumbs.isEmpty {
                    hint("Nothing yet. If Siri says “You'll need an app”, nothing here moves: Siri didn't match a phrase to Zekktris, so neither path ran. “Send a Zekktris message to <name>” is the wording that reaches Zekktris on the watch.")
                } else {
                    ForEach(Array(crumbs.prefix(12).enumerated()), id: \.offset) { _, crumb in
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(crumb.source) · \(crumb.event)")
                                .font(.footnote.weight(.semibold))
                            Text(crumb.detail)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                            Text(Self.relative(crumb.at))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .navigationTitle("Siri status")
        .onAppear(perform: reload)
    }

    private func reload() {
        authorization = INPreferences.siriAuthorizationStatus()
        crumbs = SiriBreadcrumbs.recent()
        indexRefreshedAt = SiriBreadcrumbs.indexRefreshedAt()
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).font(.footnote)
            Spacer(minLength: 6)
            Text(value)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.trailing)
                .lineLimit(2)
        }
    }

    private func hint(_ text: String) -> some View {
        Text(text).font(.caption2).foregroundStyle(.secondary)
    }

    private func info(_ key: String) -> String {
        (Bundle.main.object(forInfoDictionaryKey: key) as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "—"
    }

    private var authorizationText: String {
        switch authorization {
        case .authorized: return "allowed"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "not asked yet"
        @unknown default: return "unknown"
        }
    }

    private var intentTokenText: String {
        guard WatchWidgetBridge.intentToken() != nil else { return "none" }
        guard let stamp = WatchWidgetBridge.intentTokenExpiresAt(), let expiry = Self.isoDate(stamp) else {
            return "present"
        }
        return expiry < Date() ? "expired" : "until \(expiry.formatted(date: .abbreviated, time: .omitted))"
    }

    private var serverHost: String {
        guard let base = WatchWidgetBridge.baseURL(), let host = URL(string: base)?.host else { return "none" }
        return host
    }

    private static func relative(_ date: Date) -> String {
        RelativeDateTimeFormatter().localizedString(for: date, relativeTo: Date())
    }

    /// The server writes Date.toISOString() (with milliseconds); accept the
    /// plain form too.
    private static func isoDate(_ stamp: String) -> Date? {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = iso.date(from: stamp) { return date }
        iso.formatOptions = [.withInternetDateTime]
        return iso.date(from: stamp)
    }
}
