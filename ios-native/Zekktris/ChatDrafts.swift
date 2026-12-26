import Foundation

/// What is half-written in each chat. It is saved with every keystroke and
/// there again when the chat is opened, also after the app has been closed.
///
/// In UserDefaults, so what is typed in an encrypted chat is on the device
/// readable, as in the keyboard's own autocorrect history. Whoever signs in
/// next must not find it (`forgetAll`).
enum ChatDrafts {
    private static let typed = "zk.drafts.v1", givenBack = "zk.drafts.back.v1", sent = "zk.drafts.sent.v1"

    private static subscript(key: String, channelId: String) -> String? {
        get { UserDefaults.standard.dictionary(forKey: key)?[channelId] as? String }
        set {
            var all = UserDefaults.standard.dictionary(forKey: key) ?? [:]
            all[channelId] = newValue
            UserDefaults.standard.set(all, forKey: key)
        }
    }

    static func of(_ channelId: String) -> String { self[typed, channelId] ?? "" }

    /// Nothing but spaces is no draft: no key stays behind for every chat ever
    /// visited.
    static func save(_ text: String, for channelId: String) {
        self[typed, channelId] = isBlank(text) ? nil : text
    }

    /// The words of a send that came to nothing, until the chat's text box has
    /// them (`takeBack`). Not into its draft, which that box may be saving.
    static func giveBack(_ words: String, for channelId: String) {
        guard !isBlank(words) else { return }
        self[givenBack, channelId] = above(self[givenBack, channelId] ?? "", words)
    }

    static func takeBack(_ channelId: String) -> String {
        guard let words = self[givenBack, channelId] else { return "" }
        self[givenBack, channelId] = nil
        return words
    }

    /// A text that may have got there although its send failed, for as long as
    /// that is all its chat's text box has. (Not with files: they are gone when
    /// the app is.)
    static func remember(_ resend: ComposerResend?, for channelId: String) {
        let text = resend.flatMap { $0.attachmentIds.isEmpty ? $0 : nil }
        self[sent, channelId] = text.flatMap { try? JSONEncoder().encode($0) }.map { String(decoding: $0, as: UTF8.self) }
    }

    static func resend(for channelId: String) -> ComposerResend? {
        self[sent, channelId].flatMap { try? JSONDecoder().decode(ComposerResend.self, from: Data($0.utf8)) }
    }

    /// One text: `first`, and `then` below it. The same words only once.
    static func above(_ first: String, _ then: String) -> String {
        if isBlank(first) || first == then { return then }
        return isBlank(then) ? first : first + "\n" + then
    }

    static func forgetAll() {
        for key in [typed, givenBack, sent] { UserDefaults.standard.removeObject(forKey: key) }
    }

    private static func isBlank(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
