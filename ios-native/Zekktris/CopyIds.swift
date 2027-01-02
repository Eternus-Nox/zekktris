import Foundation

/// "Copy Channel ID", "Copy Category ID" and "Copy Server ID", for those who
/// connect bots and other programs. The website's are in
/// apps/web/src/lib/channelRights.ts.
enum CopyIds {
    private static let administrator: UInt64 = 1

    /// The server's owner, its administrators, and the admins of the whole
    /// instance. An id is no secret, it is only of no use to most.
    ///
    /// `rights`: what the server says this person may do there (it comes with
    /// the channels). Never worked out from the members the app has: those are
    /// only the first page. nil from an older server, or not loaded yet.
    static func may(ownerId: String?, userId: String?, isInstanceAdmin: Bool, rights: String?) -> Bool {
        guard let userId else { return false }
        if isInstanceAdmin || ownerId == userId { return true }
        return rights.flatMap(UInt64.init).map { $0 & administrator != 0 } ?? false
    }
}
