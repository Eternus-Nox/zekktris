import Foundation

/// The part of a profile that is the same for everybody, ourselves included.
protocol Profile: Equatable {
    var username: String? { get set }
    var displayName: String? { get set }
    var avatarUrl: String? { get set }
    var bannerUrl: String? { get set }
    var bio: String? { get set }
}

/// Somebody as others see them.
protocol PublicProfile: Profile {
    var status: String? { get set }
    var customStatus: String? { get set }
    var customStatusEmoji: String? { get set }
    var customStatusExpiresAt: String? { get set }
}

/// A changed profile, as USER_UPDATE carries it: snake_case, under `user`. What
/// the server doesn't send (an older one leaves the banner out) stays as it is;
/// a null clears.
struct ProfileChange {
    let userId: String
    private let fields: [String: Any]

    init?(_ event: [String: Any]?) {
        guard let user = event?["user"] as? [String: Any], let id = user["id"] as? String else { return nil }
        userId = id
        fields = user
    }

    /// Returns whether anything is different now.
    func apply<P: PublicProfile>(to user: inout P) -> Bool {
        let before = user
        _ = applyToOurselves(&user)
        user.status = fields["status"] as? String ?? user.status
        set(&user.customStatus, "custom_status")
        set(&user.customStatusEmoji, "custom_status_emoji")
        set(&user.customStatusExpiresAt, "custom_status_expires_at")
        return user != before
    }

    /// Ourselves, changed on another device. The event is written for others:
    /// an invisible person's status isn't in it, so ours is left alone.
    func applyToOurselves<P: Profile>(_ me: inout P) -> Bool {
        let before = me
        me.username = fields["username"] as? String ?? me.username
        me.displayName = fields["display_name"] as? String ?? me.displayName
        set(&me.avatarUrl, "avatar_url")
        set(&me.bannerUrl, "banner_url")
        set(&me.bio, "bio")
        return me != before
    }

    private func set(_ value: inout String?, _ key: String) {
        if let sent = fields[key] { value = sent as? String }
    }
}

/// What a field for editing a profile shows once what is saved has changed under
/// it: that, unless something else has been typed over what was there before.
func followSaved(typed: String, before: String?, saved: String?) -> String {
    typed.trimmingCharacters(in: .whitespacesAndNewlines) == (before ?? "") ? saved ?? "" : typed
}
