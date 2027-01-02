import Foundation

/// What stood on a notification that somebody answers.
///
/// The name comes from the server, and so does the number of the chat. One that
/// lies could put "Anna" over the number of an open channel, and what was meant
/// for an encrypted chat would go there for all to read. So an answer goes out
/// readable only to a chat that was named (QuickReply.deliver).
///
/// Shared by the app and the Notification Service Extension.
struct ShownNotification {
    /// Who wrote.
    let title: String
    /// The channel or the group it came from, if it said so.
    let place: String?

    enum Chat {
        /// A direct chat, with the name of the other one.
        case with(String)
        case group(String)
        /// A server's channel.
        case channel
    }

    init(title: String, body: String, userInfo: [AnyHashable: Any]) {
        self.title = title
        if let group = userInfo[Self.groupKey] as? Data {
            place = String(data: group, encoding: .utf8)
        } else {
            // The server puts a channel behind the text: "hello  ·  #general".
            place = body.components(separatedBy: "  ·  ").dropFirst().last
        }
    }

    /// The group that iOS writes beside the sender. Nothing else of the
    /// notification says that it's there, so the extension, which brings it
    /// there, notes it. As `Data`: a push is JSON, which has none, so no server
    /// can claim it.
    static let groupKey = "zk.shownGroup"

    func names(_ chat: Chat) -> Bool {
        switch chat {
        case .with(let person): title == person
        case .group(let name): place == name
        case .channel: place?.hasPrefix("#") == true
        }
    }
}
