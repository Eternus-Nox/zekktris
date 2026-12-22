import Foundation

/// Whether this device's APNs (alert) token still has to be sent to the
/// server. PushManager keeps one.
///
/// The token is sent once per launch, not on every foreground: the server
/// keeps the registration, so repeating it would only add load. Two answers
/// stop a send: the server accepted the token, or it said it can't push at
/// all (503: no APNs keys there, which only a restart of the server changes).
/// A forced send (a fresh token from APNs, the Retry button in Settings) goes
/// regardless.
///
/// Foundation only, so the unit tests compile it in (project.yml).
struct PushRegistrationLatch: Equatable {
    enum Outcome { case accepted, serverUnconfigured, failed }

    /// The server accepted this device's token.
    private(set) var registered = false
    /// The server answered 503: it has no APNs keys, so it can't push.
    private(set) var serverUnconfigured = false

    func shouldSend(force: Bool) -> Bool {
        force || (!serverUnconfigured && !registered)
    }

    /// What the server said to the last send.
    mutating func record(_ outcome: Outcome) {
        registered = outcome == .accepted
        serverUnconfigured = outcome == .serverUnconfigured
    }

    /// The server deleted this device's registration although the app is
    /// still signed in: a password change drops every push registration of
    /// the account. The token has to go again. A 503 still stands: that server
    /// can't push anyway.
    mutating func serverDroppedRegistration() {
        registered = false
    }

    /// Whether a password change that failed with this HTTP status (nil: no
    /// answer came) has changed nothing for certain. Only the server's own "no"
    /// says so; anything else may be a yes that got lost on the way.
    static func isRefusal(status: Int?) -> Bool {
        (400..<500).contains(status ?? 0)
    }
}
