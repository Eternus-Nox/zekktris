import Foundation

/// What is half-written in each chat. It is saved with every keystroke and
/// there again when the chat is opened, also after the app has been closed.
///
/// In a file that no backup takes along: what is typed in an encrypted chat is
/// readable in it, as in the keyboard's own autocorrect history. Whoever signs
/// in next must not find it (`forgetAll`).
enum ChatDrafts {
    private static let typed = "zk.drafts.v1", givenBack = "zk.drafts.back.v1", sent = "zk.drafts.sent.v1"

    private static subscript(key: String, channelId: String) -> String? {
        get { load()?[key]?[channelId] }
        set {
            guard load() != nil else { return }
            kept?[key, default: [:]][channelId] = newValue
            write()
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
        kept = nil
        try? FileManager.default.removeItem(at: file)
        for key in [typed, givenBack, sent] { UserDefaults.standard.removeObject(forKey: key) }
    }

    // MARK: The file

    /// Another one only in tests.
    static var folder = URL.applicationSupportDirectory.appendingPathComponent("Drafts", isDirectory: true) {
        didSet { kept = nil }
    }
    static var file: URL { folder.appendingPathComponent("drafts.json") }
    private static var kept: [String: [String: String]]?

    /// nil from switching the phone on until it is unlocked once: the file
    /// can't be read then, and must not be written over.
    private static func load() -> [String: [String: String]]? {
        if let kept { return kept }
        let data = try? Data(contentsOf: file)
        guard data != nil || !FileManager.default.fileExists(atPath: file.path) else { return nil }
        kept = data.flatMap { try? JSONDecoder().decode([String: [String: String]].self, from: $0) } ?? [:]
        // Up to version 5 they lay in UserDefaults, which go into backups.
        for key in [typed, givenBack, sent] {
            guard let old = UserDefaults.standard.dictionary(forKey: key) as? [String: String] else { continue }
            kept?[key, default: [:]].merge(old) { new, _ in new }
            if write() { UserDefaults.standard.removeObject(forKey: key) }
        }
        return kept
    }

    @discardableResult
    private static func write() -> Bool {
        do {
            try ShareHandoff.makeFolder(folder) // stays out of backups, with all that is in it
            try JSONEncoder().encode(kept ?? [:]).write(to: file, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    private static func isBlank(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
