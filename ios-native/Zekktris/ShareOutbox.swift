import Foundation
import UserNotifications

// The share sheet and the app, talking through the App Group. Foundation
// (and UserNotifications, for the one "Couldn't send" notice either side may
// post): compiled into the app, the share extension and the unit tests
// (project.yml), so the two sides read and write one format.
//
// Two hand-offs live here:
//   • STAGING — "Save for Zekktris": the share (text + files copied into
//     SharedInbox) waits under `zk.share.staged.v1` until the app next
//     becomes active, which puts it in a composer (AppStore
//     .consumeStagedShare). Never sent without the user pressing Send.
//   • THE OUTBOX — a send the extension handed to a background URLSession.
//     Its multipart body and a record of what it was (ShareOutboxRecord) sit
//     in ShareOutbox/ until the upload ends; if the extension is gone by
//     then, the app finishes it (ShareUploads.swift): deletes everything on
//     success, re-stages the files and says so on failure.

enum ShareHandoff {
    /// UserDefaults key of the staged share (see consumeStagedShare).
    static let stagedKey = "zk.share.staged.v1"
    /// The App Group folder staged files are copied into.
    static let inboxName = "SharedInbox"
    /// The App Group folder of in-flight background uploads.
    static let outboxName = "ShareOutbox"
    /// Every background upload session the extension starts is named this
    /// plus a UUID; the app answers events for those (AppDelegate).
    static let sessionPrefix = "com.zekktris.native.share."

    /// How long a staged share is still the thing the user is doing. A day,
    /// the age at which the SharedInbox sweep deletes files anyway. It was
    /// 5 minutes, and a share was deleted, silently, when the app was opened
    /// six minutes after sharing.
    static let stagedLifetime: TimeInterval = 86_400

    /// True when a share staged at `stagedAt` (seconds since 1970) is too old
    /// to put in a composer now. A share without a time is never stale.
    static func isStale(stagedAt: TimeInterval?, now: Date = Date()) -> Bool {
        guard let stagedAt else { return false }
        return now.timeIntervalSince1970 - stagedAt > stagedLifetime
    }

    static var containerURL: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: AppGroupConfig.identifier)
    }

    static var inboxURL: URL? {
        containerURL?.appendingPathComponent(inboxName, isDirectory: true)
    }

    static var outboxURL: URL? {
        containerURL?.appendingPathComponent(outboxName, isDirectory: true)
    }

    private static var defaults: UserDefaults? { UserDefaults(suiteName: AppGroupConfig.identifier) }

    /// Create `dir` (and its parents) and keep it out of device and iCloud
    /// backups. Everything in SharedInbox and ShareOutbox is a passing copy —
    /// shared originals, prepared photos (plaintext, even for an encrypted
    /// conversation), upload bodies — that is sent, handed to the app, or
    /// swept within a day; none of it belongs in a backup. Excluding a folder
    /// excludes what is in it.
    static func makeFolder(_ dir: URL) throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var url = dir
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }

    // MARK: Staging

    /// Stage a share for the app. False when the App Group isn't available
    /// (not provisioned) — the app could never see the payload — or there was
    /// nothing to stage. A share staged before and not yet picked up is
    /// replaced, and its files go.
    ///
    /// `nonce` is the one the share sheet sent this share with, when it did
    /// and the send may have reached the server (see `stagedPayload`).
    @discardableResult
    static func stage(channelId: String?, text: String?, files: [String], nonce: String? = nil) -> Bool {
        stage(stagedPayload(channelId: channelId, text: text, files: files, nonce: nonce))
    }

    /// What `stage` writes under `stagedKey`; nil when there is nothing to
    /// stage. Only property-list values may go into UserDefaults, so absent
    /// fields are left out rather than stored as nil.
    ///
    /// "nonce": the share sheet's send of this share that may have reached
    /// the server even though it failed (a 5xx, a connection that dropped
    /// after the body went out). The app sends the share with it while the
    /// composer holds it unchanged (ComposerResend), and the server answers a
    /// repeat of a nonce with the message it stored (migration 0139): a share
    /// that did land arrives once, not twice.
    static func stagedPayload(
        channelId: String?, text: String?, files: [String], nonce: String?, at date: Date = Date()
    ) -> [String: Any]? {
        guard text?.isEmpty == false || !files.isEmpty else { return nil }
        var payload: [String: Any] = ["files": files, "at": date.timeIntervalSince1970]
        if let channelId, !channelId.isEmpty { payload["channelId"] = channelId }
        if let text, !text.isEmpty { payload["text"] = text }
        if let nonce = validNonce(nonce) { payload["nonce"] = nonce }
        return payload
    }

    /// A nonce as the server keeps one (messages.client_nonce, and the
    /// route's /^[\x20-\x7e]+$/ with its 64-character cap): 1–64 printable
    /// ASCII characters. Anything else is left out, and the app sends with a
    /// fresh one.
    static func validNonce(_ nonce: String?) -> String? {
        guard let nonce, (1...64).contains(nonce.utf8.count),
              nonce.utf8.allSatisfy({ (0x20...0x7E).contains($0) }) else { return nil }
        return nonce
    }

    /// Stage a payload built by `stagedPayload` (nil: nothing to stage).
    @discardableResult
    static func stage(_ payload: [String: Any]?) -> Bool {
        guard inboxURL != nil, let d = defaults, let payload else { return false }
        let files = (payload["files"] as? [String]) ?? []
        let previous = stagedFiles().filter { !files.contains($0) }
        d.set(payload, forKey: stagedKey)
        // Only once this share is in place: those files belonged to the one
        // it replaced. Never the whole inbox — a share the app already took
        // and that is still waiting for its conversation lives there too.
        removeFromInbox(previous)
        return true
    }

    /// Files of the share currently staged and not yet picked up.
    static func stagedFiles() -> [String] {
        let raw = defaults?.dictionary(forKey: stagedKey)
        return (raw?["files"] as? [String]) ?? []
    }

    static func removeFromInbox(_ names: [String]) {
        guard let dir = inboxURL else { return }
        for name in names where isPlainName(name) {
            try? FileManager.default.removeItem(at: dir.appendingPathComponent(name))
        }
    }

    /// Where a new inbox file goes. The UUID prefix keeps two shared files
    /// with the same name apart; the app strips it again for the attachment
    /// name (AppStore.takeSharedFiles: "<36-char UUID>-<original name>").
    static func newInboxURL(for filename: String) -> URL? {
        guard let dir = inboxURL else { return nil }
        try? makeFolder(dir)
        let safe = filename.replacingOccurrences(of: "/", with: "_")
        return dir.appendingPathComponent(UUID().uuidString + "-" + (safe.isEmpty ? "file" : safe))
    }

    /// The name a file was shared under, without the inbox's UUID prefix.
    static func originalName(_ inboxName: String) -> String {
        inboxName.count > 37 ? String(inboxName.dropFirst(37)) : inboxName
    }

    /// A bare file name — never a path that could reach outside the folder.
    static func isPlainName(_ name: String) -> Bool {
        !name.isEmpty && !name.contains("/") && name != "." && name != ".."
    }
}

/// One send the share extension handed to a background URLSession, written
/// next to its body before the upload starts, so whichever process gets the
/// upload's end — the extension, or the app if the extension is gone — knows
/// what it was. No credential in it: the request's header is fixed when it is
/// handed over.
struct ShareOutboxRecord: Codable, Equatable {
    /// The background session's identifier (ShareHandoff.sessionPrefix + UUID).
    let sessionId: String
    let channelId: String
    /// Who it was for, as the sheet showed it ("Couldn't send to Sam").
    let channelName: String
    /// SharedInbox names of the shared originals, kept until the server has
    /// the message so a failure can be staged for the app again.
    let keptFiles: [String]
    /// The caption as typed (before any encryption), for that same re-stage.
    let text: String?
    /// The multipart body's file name in ShareOutbox/.
    let bodyFile: String
    /// The share's working folder in ShareOutbox/ (prepared copies).
    let workDir: String
    let createdAt: Date
    /// The nonce in the body. A failed upload may still have stored the
    /// message, so the re-stage carries it to the app, whose Send repeats it
    /// (ShareHandoff.stagedPayload). nil in a record an older share sheet
    /// wrote: Codable reads a missing optional as nil.
    let nonce: String?

    static func url(forSession sessionId: String) -> URL? {
        guard ShareHandoff.isPlainName(sessionId) else { return nil }
        return ShareHandoff.outboxURL?.appendingPathComponent(sessionId + ".json")
    }

    func save() throws {
        guard let url = Self.url(forSession: sessionId) else { throw CocoaError(.fileNoSuchFile) }
        try ShareHandoff.makeFolder(url.deletingLastPathComponent())
        try JSONEncoder().encode(self).write(to: url, options: .atomic)
    }

    static func load(sessionId: String) -> ShareOutboxRecord? {
        guard let url = url(forSession: sessionId), let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(ShareOutboxRecord.self, from: data)
    }

    /// The upload is over, either way: the body, the working folder and the
    /// record go. On success the kept originals go too; on failure they stay,
    /// for the re-stage (`restage`).
    func clear(keepingOriginals: Bool) {
        let fm = FileManager.default
        if let outbox = ShareHandoff.outboxURL {
            if ShareHandoff.isPlainName(bodyFile) { try? fm.removeItem(at: outbox.appendingPathComponent(bodyFile)) }
            if ShareHandoff.isPlainName(workDir) { try? fm.removeItem(at: outbox.appendingPathComponent(workDir)) }
        }
        if let url = Self.url(forSession: sessionId) { try? fm.removeItem(at: url) }
        if !keepingOriginals { ShareHandoff.removeFromInbox(keptFiles) }
    }

    /// Put the share back where the app picks it up, aimed at the same
    /// conversation, for the user to send from there — with the upload's
    /// nonce, so that if the upload did land, that send is answered with it.
    @discardableResult
    func restage() -> Bool {
        ShareHandoff.stage(stagedPayload())
    }

    /// What `restage` stages.
    func stagedPayload(at date: Date = Date()) -> [String: Any]? {
        ShareHandoff.stagedPayload(channelId: channelId, text: text, files: keptFiles, nonce: nonce, at: date)
    }

    /// The upload failed with the sheet already closed: put the share back
    /// for the app (`restage`), clear the rest, and say so. Whichever process
    /// hears the end does this — the app (ShareUploads) when the extension is
    /// gone, or the extension itself when it is still running then, in which
    /// case iOS hands the app nothing and this is the only notice. Returns
    /// whether the share was staged.
    @discardableResult
    func handOverFailure() -> Bool {
        let staged = restage()
        clear(keepingOriginals: staged)
        notifyFailure(staged: staged)
        return staged
    }

    /// "Couldn't send to Sam" — tapping it opens Zekktris, which puts the
    /// re-staged share in that conversation's composer (NotificationDelegate
    /// routes kind "share-failed" to consumeStagedShare). Carries `channelId`
    /// like a message push.
    func notifyFailure(staged: Bool) {
        let content = UNMutableNotificationContent()
        content.title = "Couldn't send to \(channelName)"
        content.body = staged
            ? "Tap to try again — your share is waiting in Zekktris."
            : "Share it again from the app you shared it from."
        content.sound = .default
        content.userInfo = ["channelId": channelId, "kind": "share-failed"]
        let request = UNNotificationRequest(
            identifier: "share-failed-\(sessionId)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
    }
}

// MARK: - Deciding what the sheet can do

/// A conversation the sheet can send to, as GET /users/@me/channels lists it.
/// Only DMs and group DMs: that endpoint has nothing else, and an intent token
/// may send nowhere else.
struct ShareConversation: Identifiable, Equatable, Sendable {
    let id: String
    /// "dm" or "group_dm".
    let type: String
    let name: String
    /// As the server sent it — absolute, or a relative /cdn/ path.
    let avatarPath: String?
    let isE2EE: Bool
    let e2eeVerifier: String?
    /// The other person, in a 1:1 DM.
    let peerUserId: String?
}

/// Why a share can't go straight from the sheet. Every one of them leaves
/// "Save for Zekktris", which stages it for the app.
enum ShareBlock: Equatable, Sendable {
    /// No credential in the App Group: signed out, or never signed in.
    case signedOut
    /// The conversation list couldn't be fetched, so whether the conversation
    /// is encrypted is unknown — and unknown is never sent as plaintext.
    case unreachable
    /// Not a DM this account has: a server channel (the NSE donates those as
    /// suggestions too), or a conversation that's gone.
    case notADirectMessage
    /// Encrypted, and this iPhone has no key for it that matches the
    /// conversation's current verifier.
    case locked
    /// Files, and no credential that may upload them: an intent token without
    /// 'dm-upload' (older server, or minted before it) and an access-token
    /// copy that has expired.
    case uploadNeedsApp
    case tooManyFiles
    /// Over the message's size budget, or an encrypted file over the
    /// per-file cap.
    case tooLarge

    /// What the sheet says about it.
    var message: String {
        switch self {
        case .signedOut: return "Sign in to Zekktris to send from here."
        case .unreachable: return "Couldn't reach Zekktris to check this conversation."
        case .notADirectMessage: return "This conversation can only be sent to from Zekktris itself."
        case .locked: return "Locked on this iPhone — unlock it in Zekktris."
        case .uploadNeedsApp: return "Open Zekktris once so the share sheet can send files."
        case .tooManyFiles: return "That's more than \(ShareRules.maxFiles) files for one message."
        case .tooLarge: return "Too large to send from the share sheet."
        }
    }
}

/// Which credential a file upload goes out with.
enum ShareUploadAuth: Equatable, Sendable {
    /// The 30-day intent token, minted with 'dm-upload'.
    case intent
    /// The app's access-token copy, while it has a couple of minutes left.
    case bearer
    case none
}

enum ShareRules {
    /// The composer's cap (the server's MAX_FILES_PER_MESSAGE).
    static let maxFiles = 10
    /// The whole message, after preparation. Cloudflare's tunnel refuses a
    /// request body over 100 MB before it reaches the server, and the body is
    /// a little more than its files.
    static let maxTotalBytes = 95 * 1024 * 1024
    /// One encrypted file. AES-GCM in CryptoKit is one-shot, so the whole
    /// ciphertext is in memory at once (the plaintext is only mapped, which
    /// doesn't count), and a share extension's memory limit — undocumented,
    /// around 120 MB — is a fraction of the app's. ShareBodyPlan holds ONE
    /// copy of it (E2EE.encryptData returns the sealed box's own storage):
    /// about 40 MB at the peak, on top of the sheet itself. Anything bigger
    /// goes through the app.
    static let maxEncryptedFileBytes = 40 * 1024 * 1024
    /// An access-token copy closer than this to expiring isn't used: an
    /// upload can outlast it, and then it is refused with the bytes sent.
    static let bearerMinimumLife: TimeInterval = 120

    static func uploadAuth(intentCanUpload: Bool, bearerExpiry: Date?, now: Date = Date()) -> ShareUploadAuth {
        if intentCanUpload { return .intent }
        if let bearerExpiry, bearerExpiry.timeIntervalSince(now) > bearerMinimumLife { return .bearer }
        return .none
    }

    /// Whether a send the server answered with `status` (not 2xx, not 401)
    /// may go again as it is. Only a 4xx: the server turned it away before
    /// storing anything (403, 404, 413, 429…), or, for a 409, stored it
    /// already, so going again only gets the same answer or the stored
    /// message. ("Sent, then deleted" is settled before this is asked:
    /// wasSentThenDeleted.) Not 408, which a proxy can send
    /// after the request reached the server. A 5xx (an error after the
    /// insert, an API restart, Cloudflare's 524 for an upload the origin took
    /// over 100 s to answer) may have stored the message, and a server before
    /// migration 0139 would store the retry as a second one. (A current one
    /// answers a retry with the same nonce with the stored message, or, if it
    /// failed after storing but before sending, has withdrawn that message, so
    /// the retry is the only copy.) Such a send isn't repeated from the
    /// sheet: it goes to the app with its nonce (ShareOutboxRecord.restage,
    /// "Save for Zekktris"), and Send there repeats that nonce while the
    /// share is unchanged — the user can check the conversation first.
    static func isSafeToRetry(httpStatus status: Int) -> Bool {
        (400..<500).contains(status) && status != 408
    }

    /// The server's answer that the message under this send's nonce was
    /// stored, and then deleted or disappeared: 409, `details.reason`
    /// "deleted". It was delivered, so the share is done — not a failure to
    /// hand to the app or to retry: the same nonce only hears this again,
    /// and a new one would post it a second time. (The Watch counts it as
    /// sent too.)
    static func wasSentThenDeleted(httpStatus status: Int, body: Data) -> Bool {
        guard status == 409,
              let root = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              let error = root["error"] as? [String: Any],
              let details = error["details"] as? [String: Any] else { return false }
        return details["reason"] as? String == "deleted"
    }

    /// Whether the sheet can send this share itself, checked before Send.
    /// `conversation` is the server's entry for the target (nil: not in the
    /// list); `listFetched` is whether that list came back at all;
    /// `keyMatches` is whether this iPhone holds the conversation's current
    /// key (only read when it is encrypted).
    static func block(
        hasCredential: Bool, listFetched: Bool, conversation: ShareConversation?,
        keyMatches: Bool, fileCount: Int, uploadAuth: ShareUploadAuth
    ) -> ShareBlock? {
        guard hasCredential else { return .signedOut }
        guard listFetched else { return .unreachable }
        guard let conversation else { return .notADirectMessage }
        if conversation.isE2EE, !keyMatches { return .locked }
        if fileCount > maxFiles { return .tooManyFiles }
        if fileCount > 0, uploadAuth == .none { return .uploadNeedsApp }
        return nil
    }

    /// The size check, on the PREPARED files (a 4K video is often a fraction
    /// of itself at 720p).
    static func sizeBlock(isE2EE: Bool, preparedBytes: [Int]) -> ShareBlock? {
        if preparedBytes.count > maxFiles { return .tooManyFiles }
        if isE2EE, preparedBytes.contains(where: { $0 > maxEncryptedFileBytes }) { return .tooLarge }
        if preparedBytes.reduce(0, +) > maxTotalBytes { return .tooLarge }
        return nil
    }

    /// The key for an encrypted conversation, from the App Group keychain's
    /// `e2ee.<userId>.<channelId>` entries. The signed-in user's own entry
    /// first (its id from a token's `sub`), then any entry for the channel —
    /// the same suffix match Siri's send uses — but only a key whose verifier
    /// is the conversation's current one: an old key from before a re-key
    /// would encrypt a message nobody can read. nil means locked here.
    static func pickKey(
        entries: [(account: String, value: String)], channelId: String,
        userId: String?, verifier: String?, verifierOf: (Data) -> String
    ) -> Data? {
        let exact = userId.map { "e2ee.\($0).\(channelId)" }
        let suffix = ".\(channelId)"
        let ordered = entries.filter { $0.account == exact }
            + entries.filter { $0.account != exact && $0.account.hasPrefix("e2ee.") && $0.account.hasSuffix(suffix) }
        for entry in ordered {
            guard let key = Data(base64Encoded: entry.value), key.count == 32 else { continue }
            if let verifier, verifierOf(key) != verifier { continue }
            return key
        }
        return nil
    }

    /// GET /users/@me/channels → the DMs and group DMs in it, in the server's
    /// order (newest first). An entry without an id is skipped, never the
    /// whole list.
    static func conversations(fromDMList data: Data) -> [ShareConversation] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let channels = root["channels"] as? [[String: Any]] else { return [] }
        return channels.compactMap { channel in
            guard let id = channel["id"] as? String, !id.isEmpty,
                  let type = channel["type"] as? String, type == "dm" || type == "group_dm" else { return nil }
            let recipients = (channel["recipients"] as? [[String: Any]]) ?? []
            func displayName(_ user: [String: Any]) -> String? {
                for key in ["displayName", "username"] {
                    if let s = user[key] as? String, !s.isEmpty { return s }
                }
                return nil
            }
            // The app's dmTitle: the conversation's own name, else its people.
            let name: String = {
                if let own = channel["name"] as? String, !own.isEmpty { return own }
                let names = recipients.compactMap(displayName)
                return names.isEmpty ? "Direct Message" : names.joined(separator: ", ")
            }()
            let peer = type == "dm" ? recipients.first : nil
            let avatar = (peer?["avatarUrl"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            return ShareConversation(
                id: id, type: type, name: name, avatarPath: avatar,
                isE2EE: (channel["e2eeEnabled"] as? Bool) ?? false,
                e2eeVerifier: (channel["e2eeVerifier"] as? String).flatMap { $0.isEmpty ? nil : $0 },
                peerUserId: peer?["id"] as? String)
        }
    }

    /// The conversation a suggestion in the share sheet points at.
    ///
    /// Its conversation id, when it has one, is the whole answer: that entry
    /// of `conversations`, or nil when the DM list doesn't have it — a server
    /// channel (the notification extension donates one for every channel
    /// that notifies), a group DM the user left, a DM that's gone — which the
    /// sheet stages for the app (ShareBlock.notADirectMessage). NEVER re-aimed
    /// at a person: a '#general' suggestion carries its last author's
    /// `zekktris:<userId>` handle as the sender, and that handle's 1:1 DM
    /// would put the share in a private conversation with them.
    ///
    /// Only a suggestion without an id falls back to a person handle, and
    /// only one that names a single person: no group name (`isGroup`) and
    /// exactly one `zekktris:` handle that isn't the user's own
    /// (`selfUserId`) — matched to that person's 1:1 DM.
    static func target(
        conversationId: String?, personHandles: [String], isGroup: Bool = false,
        selfUserId: String? = nil, in conversations: [ShareConversation]
    ) -> ShareConversation? {
        if let conversationId, !conversationId.isEmpty {
            return conversations.first { $0.id == conversationId }
        }
        guard !isGroup else { return nil }
        let prefix = "zekktris:"
        let people = Set(personHandles.compactMap { handle -> String? in
            guard handle.hasPrefix(prefix) else { return nil }
            let userId = String(handle.dropFirst(prefix.count))
            return userId.isEmpty || userId == selfUserId ? nil : userId
        })
        guard people.count == 1, let userId = people.first else { return nil }
        return conversations.first { $0.type == "dm" && $0.peerUserId == userId }
    }
}
