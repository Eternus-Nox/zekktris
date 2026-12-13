import Foundation

/// What Siri last did on this watch, for the Siri status screen.
///
/// WHY. Every watch-Siri report so far has been "it can't find the app" with
/// nothing to show which path Siri took, which extension (if any) ran, or
/// whether the build being tested was even the one on the wrist. The two Siri
/// extensions are separate processes with no UI, so each leaves a breadcrumb
/// in the watch App Group as it goes, and the watch app shows the trail
/// (SiriStatusView) beside the build and the state Siri depends on.
///
/// PRIVACY: never a name, never message text — only which step ran, counts,
/// lengths and outcome codes. The trail is short and stays on the watch.
///
/// Foundation only: compiled into the watch app and both Siri extensions
/// (project.yml).
enum SiriBreadcrumbs {
    /// Which Siri path wrote a crumb. The prompts tell them apart on the
    /// wrist too: the App Intent asks "What do you want to say?", SiriKit
    /// "What do you want to say to <name>?".
    enum Source: String {
        case appIntent = "App Intent"
        case siriKit = "SiriKit"
    }

    struct Crumb: Codable, Hashable {
        let at: Date
        let source: String
        /// The step: "suggested", "matching", "perform", "resolve", "content",
        /// "confirm", "handle".
        let event: String
        /// Counts, lengths or an outcome code ("sent", "no-credentials", …).
        let detail: String
    }

    private static let crumbsKey = "watch.siri.breadcrumbs"
    private static let indexKey = "watch.siri.indexRefreshedAt"
    private static let limit = 24

    private static var defaults: UserDefaults? { UserDefaults(suiteName: AppGroupConfig.identifier) }

    /// Add one, newest first. Two extensions can write at once; a lost crumb
    /// is acceptable for a diagnostic trail.
    static func record(_ source: Source, _ event: String, _ detail: String = "") {
        guard let defaults else { return }
        var list = decode(defaults.data(forKey: crumbsKey))
        list.insert(Crumb(at: Date(), source: source.rawValue, event: event, detail: detail), at: 0)
        if list.count > limit { list.removeLast(list.count - limit) }
        if let data = try? JSONEncoder().encode(list) { defaults.set(data, forKey: crumbsKey) }
    }

    /// The trail, newest first.
    static func recent() -> [Crumb] { decode(defaults?.data(forKey: crumbsKey)) }

    /// The App Intents extension told Siri to rebuild its index of the names
    /// that can be said inside a phrase (updateAppShortcutParameters). Only
    /// that extension can, and it does only after a send through it went
    /// through (WatchSendMessageAppIntent.perform) — so "never" here means a
    /// name inside "Message <name> on Zekktris" can't be matched yet. "Send a
    /// Zekktris message to <name>" (SiriKit) doesn't depend on it.
    static func markIndexRefreshed() {
        defaults?.set(Date().timeIntervalSince1970, forKey: indexKey)
    }

    static func indexRefreshedAt() -> Date? {
        guard let t = defaults?.object(forKey: indexKey) as? TimeInterval, t > 0 else { return nil }
        return Date(timeIntervalSince1970: t)
    }

    private static func decode(_ data: Data?) -> [Crumb] {
        guard let data, let list = try? JSONDecoder().decode([Crumb].self, from: data) else { return [] }
        return list
    }
}
