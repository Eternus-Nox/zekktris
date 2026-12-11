import Foundation

/// The notification category a push is shown with, decided here rather than
/// only by the server. Foundation only, so the unit tests compile it
/// (project.yml › ZekktrisTests).
enum NotificationCategory {
    /// Registered by the app (PushManager.registerCategories) with the
    /// Poke back action; the watch draws its long look for it
    /// (ZekktrisWatch/NotificationViews.swift).
    static let poke = "poke"

    /// A poke — a push carrying `pokeEmoji` — is in the 'poke' category
    /// whatever the server said: a server from before pending pokes sends no
    /// category at all, and the category is what brings Poke back and the
    /// watch's themed view. Everything else keeps the category it came with.
    static func resolved(_ current: String, userInfo: [AnyHashable: Any]) -> String {
        if let emoji = userInfo["pokeEmoji"] as? String, !emoji.isEmpty { return poke }
        return current
    }
}
