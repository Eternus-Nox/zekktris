import Foundation
import Intents
import Network
import UIKit
import UniformTypeIdentifiers
import os.log

/// Console.app: subsystem `com.zekktris.native.share`. Outcomes and HTTP
/// statuses only — never a name, a caption or a file name.
private let shareLog = Logger(subsystem: "com.zekktris.native.share", category: "share")

/// One shared file, copied into the App Group's SharedInbox as soon as the
/// sheet opens: the extension's access to the original ends when it does,
/// and the copy is what is sent, staged for the app, or re-staged by the app
/// if a background upload fails.
struct ShareItem: Identifiable, Equatable, Sendable {
    /// Its name in SharedInbox ("<UUID>-<original name>").
    let id: String
    let url: URL
    let filename: String
    let contentType: String

    var isImage: Bool { contentType.hasPrefix("image/") }
    var isVideo: Bool { contentType.hasPrefix("video/") }
}

/// The share sheet: who it goes to, what goes, and sending it.
///
/// WHAT CHANGED. The extension used to stage every share and tell the user to
/// open Zekktris and press send there — for a plain photo to a plain DM too.
/// It now sends itself whenever it safely can, and stages only when it can't:
///
///  • The conversation is the tapped suggestion's (its conversation id; only
///    a suggestion without one falls back to its one person's
///    `zekktris:<userId>` handle — ShareRules.target), or one picked from the
///    list when the plain Zekktris icon was tapped. Whether it is encrypted,
///    and with which key, comes from the SERVER's DM list — read when the
///    sheet opens and again right before anything is sealed or sent
///    (recheckTarget), never an old snapshot, because the server does not
///    stop plaintext going into an encrypted DM. Not in that list (a server
///    channel, which the notification extension donates too, a group DM the
///    user left, or one that's gone): staged.
///  • Encrypted: only with this iPhone's key for the conversation's CURRENT
///    verifier (ShareRules.pickKey). No key: "Locked on this iPhone", staged
///    on request. Never plaintext.
///  • Text or a link alone: a JSON POST, like Siri's send (any intent token,
///    or the access-token copy).
///  • Files: prepared exactly as the app prepares them (MediaPrep), encrypted
///    if the conversation is, written into a multipart body in the App Group
///    and uploaded by a background URLSession that outlives the sheet. With
///    the intent token when the server granted it uploads ('dm-upload'), else
///    the access-token copy while it is fresh, else staged.
///
/// Nothing leaves the device until Send is tapped, and Send works once: a
/// body that may have arrived is never sent again by itself, because a
/// server before migration 0139 doesn't recognise a repeat of a send and
/// would post it twice. Handed to the app instead (a failed upload is
/// re-staged; "Save for Zekktris" after a failure), the share keeps its
/// nonce (`sendNonce`), and the app's Send repeats it while the share is
/// unchanged: a current server answers that with the message it stored, if
/// the first send landed. Cancel (or swiping the sheet away) before the
/// upload is handed over stops the send at its next step and deletes what it
/// made — nothing cancelled is ever uploaded. Nothing is donated from here
/// either (the app owns the sign-out and supervision rules for donations).
@MainActor
final class ShareComposer: ObservableObject {
    enum Phase: Equatable {
        /// Reading what was shared.
        case loading
        case composing
        /// MediaPrep; a video export's fraction when there is one.
        case preparing(Double?)
        /// Sealing file i of n (1-based).
        case encrypting(Int, Int)
        /// Body bytes going up, 0…1.
        case uploading(Double)
        /// The request is out (text), or every byte is up and the server is
        /// storing it.
        case sending
        case sent
        /// Staged for the app ("Save for Zekktris").
        case saved
        case failed(String)

        /// A send being prepared or encrypted (see ShareComposer.holdsSheet).
        var holdsSheet: Bool {
            switch self {
            case .preparing, .encrypting: return true
            default: return false
            }
        }
    }

    /// Which DM list the picker and the resolution have.
    enum ListState: Equatable { case loading, loaded, failed }

    @Published private(set) var phase: Phase = .loading {
        didSet { if holdsSheet != oldValue.holdsSheet { onHoldChange?(holdsSheet) } }
    }
    @Published var caption = ""
    @Published private(set) var items: [ShareItem] = []
    @Published private(set) var thumbnails: [String: UIImage] = [:]
    /// Shared items left out: past the 10-file cap, or unreadable.
    @Published private(set) var droppedItems = 0
    @Published private(set) var listState: ListState = .loading
    @Published private(set) var conversations: [ShareConversation] = []
    /// The resolved target (an entry of `conversations`).
    @Published private(set) var conversation: ShareConversation?
    /// Who the suggestion was for, as the intent names it — shown until the
    /// server's list arrives.
    @Published private(set) var suggestedName: String?
    /// No suggestion was tapped: the user picks the conversation.
    @Published var picking = false
    @Published private(set) var block: ShareBlock?
    /// After a failure: whether sending the same body again is safe (nothing
    /// went out, or the server refused it).
    @Published private(set) var canRetry = false
    /// This share's nonce, one for every attempt: the text POST, the upload's
    /// body and "Try again" all carry it, and so does a hand-over to the app
    /// (a re-staged failure, "Save for Zekktris"), where Send repeats it
    /// while the share is unchanged. The server answers a repeat of a nonce
    /// with the message it stored (migration 0139), so a send that failed
    /// after it landed arrives once. The caption and the recipient can change
    /// after Send only when the send came back to composing before anything
    /// carrying the nonce reached the server (the conversation re-check, a
    /// file the sheet can't send), or after the server refused it: nothing is
    /// stored under the nonce then, so the next Send reusing it posts afresh.
    /// A share is text or files, never both by turns.
    let sendNonce = UUID().uuidString

    let palette: ThemePalette
    /// Recent 1:1 DMs from the App Group, for the picker until the server's
    /// list arrives.
    let recentDMs: [WidgetDM]

    /// Called when the sheet should close: true when the request completed
    /// (sent, staged, or handed to the background), false for a cancel.
    var onClose: ((Bool) -> Void)?
    /// Called when `holdsSheet` changes.
    var onHoldChange: ((Bool) -> Void)?

    private let context: NSExtensionContext?
    private var intentConversationId: String?
    private var intentHandles: [String] = []
    /// The suggestion is a group's (a group DM or a server channel: it has a
    /// group name), so no one person's handle stands for it.
    private var intentIsGroup = false
    /// The sheet opened from a suggested conversation (it can't be changed).
    let pickedFromIntent: Bool
    private var userId: String?
    private var key: Data?
    private var sendStarted = false
    private var online = true
    private let pathMonitor = NWPathMonitor()
    /// The upload in flight, its record, and how it is authorized.
    private var upload: ShareBackgroundUpload?
    private var record: ShareOutboxRecord?
    private var uploadAuth: ShareUploadAuth = .none
    private var bytesOut: Int64 = 0

    /// Closed (Cancel, or the sheet swiped away) before an upload was handed
    /// over. close() sets it; the reading and the send check it after every
    /// wait and stop there, deleting what they made — so nothing cancelled
    /// is ever uploaded. (Main actor: close() can only land at an await.)
    private var cancelled = false
    /// The file being prepared and the body being written, so a cancel stops
    /// them too (a video export, ShareBodyPlan between files).
    private var prepTask: Task<MediaPrep.PreparedFile, Never>?
    private var writeTask: Task<Int64?, Never>?
    /// The send's working folder and body in ShareOutbox until the upload is
    /// handed over (from then on its record owns them), for close() to delete.
    private var pendingWork: (workDir: URL, body: URL)?
    /// Strip previews waiting to be decoded (makeThumbnail).
    private var thumbnailQueue: [ShareItem] = []
    private var thumbnailing = false

    init(context: NSExtensionContext?) {
        self.context = context
        palette = ThemePalette.palette(for: WidgetBridge.themeId())
        recentDMs = WidgetBridge.recentDMs()
        let intent = context?.intent as? INSendMessageIntent
        intentConversationId = intent?.conversationIdentifier
        let people = (intent?.recipients ?? []) + [intent?.sender].compactMap { $0 }
        intentHandles = people.compactMap { $0.personHandle?.value }
        intentIsGroup = intent?.speakableGroupName != nil
        pickedFromIntent = intent != nil
        // The app's own donations name the recipients; the notification
        // extension's (an incoming message) name the sender.
        suggestedName = intent?.speakableGroupName?.spokenPhrase
            ?? intent?.recipients?.first?.displayName
            ?? intent?.sender?.displayName
            ?? intentConversationId.flatMap { id in WidgetBridge.siriDMs().first { $0.id == id }?.name }
        picking = intent == nil
        // Whose keychain entries are ours: the account a published token is for.
        userId = WidgetBridge.intentToken().flatMap(JWTClaims.subject)
            ?? WidgetBridge.token().flatMap(JWTClaims.subject)
    }

    // MARK: Loading

    func load() async {
        startPathMonitor()
        await readInputs()
        guard !cancelled else { return }
        phase = .composing
        await fetchConversations()
    }

    /// Everything shared: text and web links into the caption, files copied
    /// into SharedInbox (at most ShareRules.maxFiles).
    private func readInputs() async {
        var texts: [String] = []
        let providers = ((context?.inputItems as? [NSExtensionItem]) ?? []).flatMap { $0.attachments ?? [] }
        for provider in providers {
            guard !cancelled else { return }
            if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
               !provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
               let link = await Self.loadWebLink(provider) {
                texts.append(link)
            } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                      !provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
                      let text = await Self.loadText(provider) {
                texts.append(text)
            } else if items.count < ShareRules.maxFiles {
                if let item = await Self.copyFile(provider) {
                    // Closed while this one was copying: close() deleted the
                    // copies it knew about, and this isn't one of them.
                    guard !cancelled else {
                        ShareHandoff.removeFromInbox([item.id])
                        return
                    }
                    items.append(item)
                    makeThumbnail(item)
                } else {
                    droppedItems += 1
                }
            } else {
                droppedItems += 1
            }
        }
        caption = texts.joined(separator: "\n")
    }

    /// The strip's preview of a photo, decoded ONE at a time in the order
    /// shared. Each is an ImageIO thumbnail of a full-size original (a 48 MP
    /// HEIC), and one decode per item all at once — as this was — could need
    /// more memory together than a share extension may use.
    private func makeThumbnail(_ item: ShareItem) {
        guard item.isImage else { return }
        thumbnailQueue.append(item)
        guard !thumbnailing else { return }
        thumbnailing = true
        Task {
            while !thumbnailQueue.isEmpty, !cancelled {
                let next = thumbnailQueue.removeFirst()
                let url = next.url
                let image = await Task.detached(priority: .userInitiated) {
                    ImageDownsampler.decode(contentsOf: url, maxPixels: 240)
                }.value
                if let image { thumbnails[next.id] = image }
            }
            thumbnailing = false
        }
    }

    /// The server's DM list — the only source this trusts for whether a
    /// conversation is encrypted.
    func fetchConversations() async {
        listState = .loading
        recomputeBlock()
        guard let url = URL(string: "\(Config.apiBaseURL)/users/@me/channels") else {
            listState = .failed
            recomputeBlock()
            return
        }
        var req = URLRequest(url: url)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.timeoutInterval = 20
        if let answer = await WidgetBridge.perform(req), (200..<300).contains(answer.response.statusCode) {
            conversations = ShareRules.conversations(fromDMList: answer.data)
            listState = .loaded
        } else {
            listState = .failed
        }
        if !picking || conversation != nil {
            resolveTarget()
        }
        recomputeBlock()
    }

    private func resolveTarget() {
        // No list: keep what we have (the block says the server couldn't be
        // reached; "Try again" resolves it then).
        guard listState == .loaded else { return }
        if let current = conversation {
            conversation = conversations.first { $0.id == current.id }
        } else if pickedFromIntent {
            conversation = ShareRules.target(
                conversationId: intentConversationId, personHandles: intentHandles,
                isGroup: intentIsGroup, selfUserId: userId, in: conversations)
        }
        key = conversation.flatMap(currentKey(for:))
    }

    /// The picker: a conversation from the server's list (or a recent DM,
    /// matched to the server's entry once it is in).
    func pick(_ id: String) {
        conversation = conversations.first { $0.id == id }
            ?? recentDMs.first { $0.id == id }.map {
                // Placeholder until the list arrives; never sent to (the
                // block below stands while listState isn't .loaded).
                ShareConversation(id: $0.id, type: "dm", name: $0.name, avatarPath: $0.avatarURL,
                                  isE2EE: $0.isE2EE ?? true, e2eeVerifier: nil, peerUserId: $0.peerUserId)
            }
        key = conversation.flatMap(currentKey(for:))
        picking = false
        recomputeBlock()
    }

    func changeRecipient() {
        guard !sendStarted, !pickedFromIntent else { return }
        picking = true
    }

    /// This iPhone's key for `c`, if it matches the conversation's current
    /// verifier; nil for a plain conversation.
    private func currentKey(for c: ShareConversation) -> Data? {
        guard c.isE2EE else { return nil }
        let entries = KeychainStore(accessGroup: AppGroupConfig.identifier).allValues(prefix: "e2ee.")
        return ShareRules.pickKey(
            entries: entries, channelId: c.id, userId: userId,
            verifier: c.e2eeVerifier, verifierOf: E2EE.verifier(forKey:))
    }

    private func currentUploadAuth() -> ShareUploadAuth {
        ShareRules.uploadAuth(
            intentCanUpload: WidgetBridge.intentTokenCanUpload(),
            bearerExpiry: WidgetBridge.token().flatMap(JWTClaims.expiry))
    }

    private func recomputeBlock() {
        // Still asking the server: nothing to say yet (and Send waits).
        guard listState != .loading else {
            block = nil
            return
        }
        block = ShareRules.block(
            hasCredential: !WidgetBridge.authorizations().isEmpty,
            listFetched: listState == .loaded,
            conversation: conversation.flatMap { c in conversations.first { $0.id == c.id } },
            keyMatches: key != nil,
            fileCount: items.count,
            uploadAuth: currentUploadAuth())
    }

    var hasContent: Bool {
        !items.isEmpty || !caption.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var canSend: Bool {
        phase == .composing && !sendStarted && listState == .loaded
            && conversation != nil && block == nil && hasContent
    }

    // MARK: Sending

    func send() {
        guard canSend, conversation != nil else { return }
        // Once, whatever happens next: see the type's note.
        sendStarted = true
        Task {
            if items.isEmpty {
                await sendText()
            } else {
                await sendFiles()
            }
        }
    }

    /// The conversation as the server has it NOW: the DM list read again
    /// right before anything is sealed or sent. The one read when the sheet
    /// opened can be minutes old by then (a long caption, a 720p export) —
    /// long enough for the other side to turn encryption on, or re-key — and
    /// the server takes plaintext into an encrypted DM, or a message sealed
    /// with a retired key nobody can read, without a word. The app does the
    /// same (AppStore.performAttachmentSend: encrypted or not by the
    /// conversation's state NOW). nil when it can't go: cancelled, or back to
    /// composing with the block that says why (the list couldn't be read, the
    /// conversation is gone, it is locked on this iPhone now), which offers
    /// Save for Zekktris.
    private func recheckTarget() async -> ShareConversation? {
        await fetchConversations()
        guard !cancelled else { return nil }
        guard listState == .loaded, block == nil, let fresh = conversation else {
            sendStarted = false
            phase = .composing
            return nil
        }
        // Fail closed: an encrypted conversation without its key here is
        // never sent to at all (the block above says so already; this is the
        // backstop).
        if fresh.isE2EE, key == nil {
            block = .locked
            sendStarted = false
            phase = .composing
            return nil
        }
        return fresh
    }

    /// Text or a link alone: one JSON POST, authorized like Siri's send.
    private func sendText() async {
        guard !cancelled else { return }
        // Checking the conversation again is part of getting ready: Cancel
        // still stops it here (at .sending, closing only closes).
        phase = .preparing(nil)
        guard let target = await recheckTarget() else { return }
        let text = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        var wire = text
        if target.isE2EE {
            guard let key, let sealed = E2EE.encrypt(text, key: key) else {
                fail("Couldn't encrypt the message.", retry: false)
                return
            }
            wire = sealed
        }
        guard let url = URL(string: "\(Config.apiBaseURL)/channels/\(target.id)/messages") else {
            fail("Couldn't send.", retry: false)
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.timeoutInterval = 30
        let body: [String: Any] = [
            "content": wire,
            "nonce": sendNonce,
            // Sent with the conversation never on screen, so not a read: it
            // must not start the countdown of a disappearing message nobody
            // has seen.
            "notARead": true,
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        phase = .sending
        guard let answer = await WidgetBridge.perform(req) else {
            // No answer at all. It may or may not have arrived, so it isn't
            // sent again by itself.
            fail("Couldn't reach Zekktris. Check your connection — and the conversation, before sending it again.", retry: false)
            return
        }
        let status = answer.response.statusCode
        if (200..<300).contains(status) {
            shareLog.info("text share sent")
            succeed()
        } else if ShareRules.wasSentThenDeleted(httpStatus: status, body: answer.data) {
            // Delivered, then deleted before the answer came: it was sent.
            shareLog.notice("text share answered: sent, then deleted")
            succeed()
        } else if status == 401 {
            fail(ShareBlock.signedOut.message, retry: false)
        } else if ShareRules.isSafeToRetry(httpStatus: status) {
            shareLog.error("text share refused, HTTP \(status, privacy: .public)")
            fail(Self.serverMessage(answer.data) ?? "Couldn't send (\(status)).", retry: true)
        } else {
            shareLog.error("text share failed on the server, HTTP \(status, privacy: .public)")
            fail(Self.mayHaveArrived(status), retry: false)
        }
    }

    /// Files: prepare, encrypt if needed, write the body into the outbox, hand
    /// it to a background upload.
    private func sendFiles() async {
        guard !cancelled else { return }
        guard online else {
            fail("You're offline. Try again when you're connected, or save it for Zekktris.", retry: true)
            return
        }
        uploadAuth = currentUploadAuth()
        guard uploadAuth != .none else {
            block = .uploadNeedsApp
            sendStarted = false
            phase = .composing
            return
        }
        guard let outbox = ShareHandoff.outboxURL else {
            fail("Couldn't prepare the upload.", retry: false)
            return
        }
        let shareId = UUID().uuidString
        let sessionId = ShareHandoff.sessionPrefix + shareId
        let workName = "work-\(shareId)"
        let workDir = outbox.appendingPathComponent(workName, isDirectory: true)
        let bodyName = "\(shareId).body"
        let bodyURL = outbox.appendingPathComponent(bodyName)
        do {
            try ShareHandoff.makeFolder(outbox)
            try FileManager.default.createDirectory(at: workDir, withIntermediateDirectories: true)
        } catch {
            fail("Couldn't prepare the upload.", retry: false)
            return
        }
        pendingWork = (workDir, bodyURL)
        func discardWork() {
            try? FileManager.default.removeItem(at: workDir)
            try? FileManager.default.removeItem(at: bodyURL)
            self.pendingWork = nil
        }

        // 1. The same preparation the app's send runs (MediaPrep), from the
        // files — one at a time, so a batch of photos is never in memory.
        var prepared: [MediaPrep.PreparedFile] = []
        for (i, item) in items.enumerated() {
            phase = .preparing(items.count > 1 ? Double(i) / Double(items.count) : nil)
            let input = MediaPrep.FileInput(url: item.url, filename: item.filename, contentType: item.contentType)
            let count = items.count
            let report: @Sendable (Double) -> Void = { [weak self] fraction in
                Task { @MainActor in
                    // A late report must not pull a later phase back.
                    guard case .preparing = self?.phase else { return }
                    self?.phase = .preparing((Double(i) + fraction) / Double(count))
                }
            }
            let task = Task.detached(priority: .userInitiated) {
                await MediaPrep.prepareFile(input, in: workDir, onProgress: report)
            }
            prepTask = task
            let file = await task.value
            prepTask = nil
            guard !cancelled else {
                discardWork()
                return
            }
            prepared.append(file)
        }

        // 2. Who it goes to, as the server has it now: encrypted or not, and
        // with which key, decide everything below.
        guard let target = await recheckTarget() else {
            discardWork()
            return
        }

        // 3. What the sheet can't carry goes to the app instead.
        if let tooBig = ShareRules.sizeBlock(isE2EE: target.isE2EE, preparedBytes: prepared.map(\.bytes)) {
            discardWork()
            block = tooBig
            sendStarted = false
            phase = .composing
            return
        }
        if target.isE2EE, let missing = prepared.first(where: { $0.isImage && $0.thumbnail == nil }) {
            // A thumbnail is mandatory for an encrypted image (see the app's
            // sendAttachments): the server can never make one.
            discardWork()
            fail("Couldn't build a preview for \(missing.filename), so it wasn't sent.", retry: false)
            return
        }

        // 4. The body, written to the outbox (encrypting each file in turn).
        let text = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        var wireCaption = text
        if target.isE2EE, !text.isEmpty {
            guard let key, let sealed = E2EE.encrypt(text, key: key) else {
                discardWork()
                fail("Couldn't encrypt the message.", retry: false)
                return
            }
            wireCaption = sealed
        }
        // Never a body of plaintext files for an encrypted conversation
        // (recheckTarget already refused one without its key).
        guard !target.isE2EE || key != nil else {
            discardWork()
            fail("Couldn't encrypt the message.", retry: false)
            return
        }
        let boundary = "ZkBoundary-\(UUID().uuidString)"
        let plan = ShareBodyPlan(
            files: prepared, key: target.isE2EE ? key : nil, caption: wireCaption,
            nonce: sendNonce, boundary: boundary, bodyURL: bodyURL)
        if target.isE2EE { phase = .encrypting(1, prepared.count) }
        let report: @Sendable (Int, Int) -> Void = { [weak self] i, n in
            Task { @MainActor in
                if case .encrypting = self?.phase { self?.phase = .encrypting(i, n) }
            }
        }
        let task = Task.detached(priority: .userInitiated) {
            try? ShareBodyPlan.write(plan, onFile: report)
        }
        writeTask = task
        let written = await task.value
        writeTask = nil
        guard !cancelled else {
            discardWork()
            return
        }
        guard written != nil else {
            discardWork()
            fail("Couldn't prepare the upload.", retry: false)
            return
        }
        // The prepared copies are in the body now, and none of them outlives
        // it: in an encrypted conversation they are the plaintext of what the
        // body carries sealed. (The originals stay, for a re-stage.)
        try? FileManager.default.removeItem(at: workDir)

        // 5. The record the app finishes it from if the sheet is gone by then.
        // No await from here to the hand-over, so a cancel can't land between.
        let record = ShareOutboxRecord(
            sessionId: sessionId, channelId: target.id, channelName: target.name,
            keptFiles: items.map(\.id), text: text.isEmpty ? nil : text,
            bodyFile: bodyName, workDir: workName, createdAt: Date(), nonce: sendNonce)
        do {
            try record.save()
        } catch {
            discardWork()
            fail("Couldn't prepare the upload.", retry: false)
            return
        }
        self.record = record
        // The record owns the body from here (clear(keepingOriginals:)).
        pendingWork = nil

        // 6. Up it goes, on a session that keeps going when the sheet closes.
        let upload = ShareBackgroundUpload(sessionId: sessionId)
        upload.onProgress = { [weak self] sent, total in
            Task { @MainActor in self?.uploadProgressed(sent: sent, total: total) }
        }
        upload.onComplete = { [weak self] status, data, failed in
            Task { @MainActor in self?.uploadEnded(status: status, data: data, networkFailed: failed) }
        }
        self.upload = upload
        startUpload(boundary: boundary)
    }

    private var uploadBoundary = ""
    /// The Authorization header the upload in flight went out with.
    private var uploadAuthorization = ""

    private func startUpload(boundary: String) {
        guard let upload, let record, let outbox = ShareHandoff.outboxURL,
              let url = URL(string: "\(Config.apiBaseURL)/channels/\(record.channelId)/messages"),
              let authorization = authorizationHeader(uploadAuth) else {
            fail(ShareBlock.uploadNeedsApp.message, retry: false)
            return
        }
        uploadBoundary = boundary
        uploadAuthorization = authorization
        bytesOut = 0
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        req.setValue(authorization, forHTTPHeaderField: "Authorization")
        phase = .uploading(0)
        upload.start(req, bodyFile: outbox.appendingPathComponent(record.bodyFile))
    }

    private func authorizationHeader(_ auth: ShareUploadAuth) -> String? {
        switch auth {
        case .intent: return WidgetBridge.intentToken().map { "Intent \($0)" }
        case .bearer: return WidgetBridge.token().map { "Bearer \($0)" }
        case .none: return nil
        }
    }

    private func uploadProgressed(sent: Int64, total: Int64) {
        bytesOut = max(bytesOut, sent)
        guard case .uploading = phase else { return }
        if total > 0, sent >= total {
            phase = .sending
        } else {
            phase = .uploading(total > 0 ? Double(sent) / Double(total) : 0)
        }
    }

    private func uploadEnded(status: Int?, data: Data, networkFailed: Bool) {
        if networkFailed || status == nil {
            if bytesOut == 0 {
                fail("Couldn't reach Zekktris. Check your connection and try again.", retry: true)
            } else {
                // Bytes went out: the message may be there. Not sent again
                // by itself — a server before migration 0139 would post it
                // twice. "Save for Zekktris" hands it to the app with its
                // nonce, and a current server answers Send there with the
                // stored message if this one did land.
                fail("The connection dropped while sending, so it may not have arrived. Check the conversation in Zekktris before sending it again.", retry: false)
            }
            return
        }
        let code = status ?? 0
        // Sent — or delivered, then deleted before the answer came, which
        // is no failure to retry or to hand to the app.
        let sentThenDeleted = ShareRules.wasSentThenDeleted(httpStatus: code, body: data)
        if (200..<300).contains(code) || sentThenDeleted {
            if sentThenDeleted {
                shareLog.notice("file share answered: sent, then deleted")
            } else {
                shareLog.info("file share sent")
            }
            record?.clear(keepingOriginals: false)
            record = nil
            succeed()
            return
        }
        let message = Self.serverMessage(data)
        // The intent token was refused before the server did anything — a
        // revoked token (401), or a server that no longer takes uploads with
        // one (a downgrade: 403 "An intent token can only …"). The same body
        // with the access-token copy, once, while that is fresh.
        let intentRefused = uploadAuth == .intent
            && (code == 401 || (code == 403 && (message?.localizedCaseInsensitiveContains("intent token") ?? false)))
        // A refused (401) intent token goes, as WidgetBridge.perform does
        // with one, so the app mints a fresh one on its next foreground —
        // only the token that was refused: the app may have stored a new one
        // while this upload was out.
        if uploadAuth == .intent, code == 401,
           let stored = WidgetBridge.intentToken(), uploadAuthorization == "Intent \(stored)" {
            WidgetBridge.publishIntentToken(nil, expiresAt: nil)
        }
        if intentRefused,
           ShareRules.uploadAuth(intentCanUpload: false, bearerExpiry: WidgetBridge.token().flatMap(JWTClaims.expiry)) == .bearer {
            shareLog.notice("intent token refused for an upload (HTTP \(code, privacy: .public)), retrying with the access token")
            uploadAuth = .bearer
            startUpload(boundary: uploadBoundary)
            return
        }
        shareLog.error("file share refused, HTTP \(code, privacy: .public)")
        if code == 401 || intentRefused {
            fail(ShareBlock.uploadNeedsApp.message, retry: false)
        } else if ShareRules.isSafeToRetry(httpStatus: code) {
            // A 4xx (ShareRules.isSafeToRetry): turned away before anything
            // was stored (403, 404, 413, 429…), or a 409 for a copy stored
            // already under this nonce — going again with it only gets the
            // same answer or that copy, so trying again is safe.
            fail(message ?? "Couldn't send (\(code)).", retry: true)
        } else {
            // A 5xx may have stored it (ShareRules.isSafeToRetry): never sent
            // twice by a tap here.
            fail(Self.mayHaveArrived(code), retry: false)
        }
    }

    /// What a send the server failed on (a 5xx) says: it may be there.
    private static func mayHaveArrived(_ status: Int) -> String {
        "Zekktris had a problem (\(status)), so it may or may not have arrived. Check the conversation in Zekktris before sending it again."
    }

    /// Send the same body again, after a failure that left it unsent.
    func retry() {
        guard canRetry else { return }
        canRetry = false
        if record != nil, upload != nil {
            uploadAuth = currentUploadAuth()
            guard uploadAuth != .none else {
                fail(ShareBlock.uploadNeedsApp.message, retry: false)
                return
            }
            startUpload(boundary: uploadBoundary)
        } else {
            sendStarted = false
            phase = .composing
            send()
        }
    }

    // MARK: Endings

    private func succeed() {
        phase = .sent
        Task {
            try? await Task.sleep(nanoseconds: 900_000_000)
            finish(true)
        }
    }

    /// Close the sheet, once: an upload can end after the user already
    /// closed it mid-way, and the request mustn't be completed twice.
    private var finished = false
    private func finish(_ completed: Bool) {
        guard !finished else { return }
        finished = true
        onClose?(completed)
    }

    private func fail(_ message: String, retry: Bool) {
        // The sheet was closed mid-upload and this process lived to hear the
        // upload fail. Nobody sees this sheet any more, and iOS gives the app
        // nothing (the events were this process's), so the share would just
        // be gone: hand it back to the app as ShareUploads does there — staged
        // for that conversation's composer, with a "Couldn't send" notice.
        if finished, let record {
            self.record = nil
            record.handOverFailure()
            return
        }
        canRetry = retry
        phase = .failed(message)
    }

    /// "Save for Zekktris": stage it for the app, aimed at the conversation
    /// when there is one (a server channel's id too — the app can open it).
    /// With `sendNonce`: after a send that may have arrived, Send in the app
    /// is a repeat of it (unsent, the nonce is simply unused).
    func saveForApp() {
        let target = conversation?.id ?? intentConversationId
        let text = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        guard ShareHandoff.stage(
            channelId: target, text: text.isEmpty ? nil : text, files: items.map(\.id), nonce: sendNonce
        ) else {
            fail("Couldn't hand this to Zekktris. Open Zekktris and share from there.", retry: false)
            return
        }
        // The upload (if any) is abandoned; its originals are now the staged
        // share's.
        record?.clear(keepingOriginals: true)
        record = nil
        phase = .saved
    }

    /// The sheet's close button. Before anything was sent the copies go;
    /// mid-upload the upload keeps going (the app finishes it); after a
    /// failure that wasn't saved, everything goes.
    func close() {
        switch phase {
        case .uploading, .sending:
            finish(true)
        case .sent, .saved:
            finish(true)
        case .failed:
            if let record {
                record.clear(keepingOriginals: false)
            } else {
                ShareHandoff.removeFromInbox(items.map(\.id))
            }
            record = nil
            finish(false)
        default:
            // Loading, composing, preparing, encrypting: nothing has gone out,
            // and it's Cancel. A send under way stops at its next step and
            // keeps nothing (`cancelled`) — it used to carry on regardless,
            // and could still upload the photos the user had just cancelled.
            // A video export or a body being written stops now.
            cancelled = true
            prepTask?.cancel()
            writeTask?.cancel()
            if let work = pendingWork {
                try? FileManager.default.removeItem(at: work.workDir)
                try? FileManager.default.removeItem(at: work.body)
                pendingWork = nil
            }
            ShareHandoff.removeFromInbox(items.map(\.id))
            finish(false)
        }
    }

    /// The sheet went away without the close button — swiped down (the host
    /// presents it as a sheet). Exactly what the button does then, or the
    /// copies stayed behind, a send being prepared went on, and the context
    /// was never told.
    func sheetWentAway() {
        guard !finished else { return }
        close()
    }

    /// While a send is being prepared or encrypted the sheet can't be swiped
    /// away by accident (ShareViewController's isModalInPresentation): Cancel
    /// is the way out then, so stopping it is a choice.
    var holdsSheet: Bool { phase.holdsSheet }

    // MARK: Helpers

    /// Whether there is a network at all — checked before a file send, so
    /// airplane mode is an error here rather than an upload that waits.
    private func startPathMonitor() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let up = path.status == .satisfied
            Task { @MainActor in self?.online = up }
        }
        pathMonitor.start(queue: DispatchQueue(label: "com.zekktris.native.share.path"))
    }

    deinit { pathMonitor.cancel() }

    /// The server's `{error:{message}}` / `{message}`.
    private static func serverMessage(_ data: Data) -> String? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        if let error = root["error"] as? [String: Any], let m = error["message"] as? String, !m.isEmpty { return m }
        if let m = root["message"] as? String, !m.isEmpty { return m }
        return nil
    }

    // MARK: Reading the share

    /// A web link (not a file URL), as text.
    private static func loadWebLink(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { (cont: CheckedContinuation<String?, Never>) in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
                var link: String?
                if let url = item as? URL, !url.isFileURL { link = url.absoluteString }
                if let data = item as? Data, let url = URL(dataRepresentation: data, relativeTo: nil), !url.isFileURL {
                    link = url.absoluteString
                }
                cont.resume(returning: link)
            }
        }
    }

    private static func loadText(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { (cont: CheckedContinuation<String?, Never>) in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
                var text: String?
                if let s = item as? String { text = s }
                if let a = item as? NSAttributedString { text = a.string }
                if let d = item as? Data { text = String(data: d, encoding: .utf8) }
                let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines)
                cont.resume(returning: trimmed?.isEmpty == false ? trimmed : nil)
            }
        }
    }

    /// Copy one shared file into SharedInbox, inside the provider's callback
    /// (its file is only valid there). Photos and screenshots sometimes come
    /// as an image object or raw bytes rather than a file; those are written
    /// out. Never read whole into memory when there is a file.
    private static func copyFile(_ provider: NSItemProvider) async -> ShareItem? {
        let type = preferredType(of: provider)
        let suggested = provider.suggestedName
        let fromFile: ShareItem? = await withCheckedContinuation { (cont: CheckedContinuation<ShareItem?, Never>) in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                cont.resume(returning: url.flatMap { copyIntoInbox($0, suggestedName: suggested, type: type) })
            }
        }
        if let fromFile { return fromFile }
        return await withCheckedContinuation { (cont: CheckedContinuation<ShareItem?, Never>) in
            provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, _ in
                if let url = item as? URL, url.isFileURL {
                    cont.resume(returning: copyIntoInbox(url, suggestedName: suggested, type: type))
                } else if let image = item as? UIImage, let data = image.jpegData(compressionQuality: 0.85) {
                    cont.resume(returning: writeIntoInbox(data, filename: (suggested ?? "image") + ".jpg"))
                } else if let data = item as? Data {
                    let ext = type.preferredFilenameExtension ?? "bin"
                    cont.resume(returning: writeIntoInbox(data, filename: (suggested ?? "file") + "." + ext))
                } else {
                    cont.resume(returning: nil)
                }
            }
        }
    }

    /// The most specific registered type that is a photo, a video or a file.
    private static func preferredType(of provider: NSItemProvider) -> UTType {
        let registered = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        for wanted in [UTType.image, .movie, .data] {
            if let hit = registered.first(where: { $0.conforms(to: wanted) }) { return hit }
        }
        return .data
    }

    nonisolated private static func copyIntoInbox(_ src: URL, suggestedName: String?, type: UTType) -> ShareItem? {
        var name = src.lastPathComponent
        if (name as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension {
            name = (suggestedName ?? (name.isEmpty ? "file" : name)) + "." + ext
        }
        guard let dest = ShareHandoff.newInboxURL(for: name) else { return nil }
        do {
            try FileManager.default.copyItem(at: src, to: dest)
            // The copy keeps the original's dates; stamp it now so the app's
            // day-old sweep (AppStore.sweepSharedInbox) can't take it for a
            // leftover.
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: dest.path)
            return item(at: dest)
        } catch {
            return nil
        }
    }

    nonisolated private static func writeIntoInbox(_ data: Data, filename: String) -> ShareItem? {
        guard let dest = ShareHandoff.newInboxURL(for: filename), (try? data.write(to: dest)) != nil else { return nil }
        return item(at: dest)
    }

    nonisolated private static func item(at url: URL) -> ShareItem {
        let name = url.lastPathComponent
        let original = ShareHandoff.originalName(name)
        let mime = UTType(filenameExtension: (original as NSString).pathExtension)?.preferredMIMEType
            ?? "application/octet-stream"
        return ShareItem(id: name, url: url, filename: original, contentType: mime)
    }
}

/// The multipart body of one file share, written off the main actor. Exactly
/// the app's layout (MultipartFileWriter → MultipartMessageBody): in an
/// encrypted conversation each file is sealed to `<name>.zke` as
/// application/octet-stream with its plaintext size and an encrypted
/// thumbnail for an image; otherwise the prepared file goes as it is, and the
/// server measures it and makes the thumbnail.
struct ShareBodyPlan: Sendable {
    let files: [MediaPrep.PreparedFile]
    let key: Data?
    let caption: String
    let nonce: String
    let boundary: String
    let bodyURL: URL

    struct EncryptionFailed: Error {}

    /// Returns the body's size. `onFile` gets (i, n), 1-based, as each file
    /// is sealed.
    static func write(_ plan: ShareBodyPlan, onFile: @Sendable (Int, Int) -> Void) throws -> Int64 {
        let meta: [AttachmentMeta] = plan.files.map { f in
            guard plan.key != nil else { return AttachmentMeta(width: nil, height: nil, hasThumbnail: false) }
            return AttachmentMeta(width: f.width, height: f.height, hasThumbnail: f.isImage && f.thumbnail != nil)
        }
        let payload = try MultipartMessageBody.payloadJSON(
            content: plan.caption, nonce: plan.nonce, replyToId: nil,
            attachments: meta, notARead: true)
        let writer = try MultipartFileWriter(url: plan.bodyURL, boundary: plan.boundary)
        try writer.writePayload(payload)
        for (i, file) in plan.files.enumerated() {
            // The sheet's Cancel cancels the task this runs in: stop between
            // files (the caller deletes what was written).
            if Task.isCancelled { throw CancellationError() }
            if let key = plan.key {
                onFile(i + 1, plan.files.count)
                // Mapped, not read: the plaintext's pages stay the file's, so
                // only the ciphertext counts against the extension's memory —
                // one copy of it (E2EE.encryptData returns the sealed box's
                // own storage), freed before the next file is sealed.
                try autoreleasepool {
                    let plain = try Data(contentsOf: file.url, options: .alwaysMapped)
                    guard let sealed = E2EE.encryptData(plain, key: key) else { throw EncryptionFailed() }
                    try writer.writeFile(index: i, filename: file.filename + ".zke",
                                         contentType: "application/octet-stream", data: sealed)
                }
                if file.isImage, let thumb = file.thumbnail {
                    guard let sealedThumb = E2EE.encryptData(thumb, key: key) else { throw EncryptionFailed() }
                    try writer.writeThumb(index: i, data: sealedThumb)
                }
            } else {
                try writer.writeFile(index: i, filename: file.filename,
                                     contentType: file.contentType, contentsOf: file.url)
            }
        }
        return try writer.finish()
    }
}

/// One share's upload on its own background URLSession (identifier
/// ShareHandoff.sessionPrefix + UUID, in the App Group's shared container),
/// so it carries on after the sheet closes. While the extension is alive the
/// events come here; once it's gone, iOS hands them to the app
/// (ShareUploads). Callbacks arrive on the session's own queue.
final class ShareBackgroundUpload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let sessionId: String
    /// (bytes sent, body size).
    var onProgress: (@Sendable (Int64, Int64) -> Void)? {
        get { lock.withLock { progressHandler } }
        set { lock.withLock { progressHandler = newValue } }
    }
    /// (HTTP status or nil, response body, whether it failed at the network).
    var onComplete: (@Sendable (Int?, Data, Bool) -> Void)? {
        get { lock.withLock { completeHandler } }
        set { lock.withLock { completeHandler = newValue } }
    }

    private let lock = NSLock()
    private var progressHandler: (@Sendable (Int64, Int64) -> Void)?
    private var completeHandler: (@Sendable (Int?, Data, Bool) -> Void)?
    private var response = Data()
    private var session: URLSession?

    init(sessionId: String) {
        self.sessionId = sessionId
        super.init()
        let config = URLSessionConfiguration.background(withIdentifier: sessionId)
        // REQUIRED for a background session made in an extension: the body
        // file and the session's state live in the App Group, where the app
        // can pick the session up.
        config.sharedContainerIdentifier = AppGroupConfig.identifier
        config.isDiscretionary = false
        config.sessionSendsLaunchEvents = true
        // An upload that can't get out within the hour fails (and the app
        // re-stages it, with a notification) instead of waiting for days.
        config.timeoutIntervalForResource = 60 * 60
        session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    func start(_ request: URLRequest, bodyFile: URL) {
        lock.withLock { response = Data() }
        session?.uploadTask(with: request, fromFile: bodyFile).resume()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        onProgress?(totalBytesSent, totalBytesExpectedToSend)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.withLock { response.append(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let status = (task.response as? HTTPURLResponse)?.statusCode
        let body = lock.withLock { response }
        onComplete?(status, body, error != nil)
    }
}
