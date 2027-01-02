import Intents
import UserNotifications

/// Enriches notifications on-device before they're shown (and forwarded to the
/// watch). Gated on `mutable-content: 1` from the server:
///
///  1. Poke (`pokeEmoji`) — render the emoji as a big centered image, attach it,
///     and say what they did ("poked you"; the sender's name is the title).
///  2. E2EE preview (`e2ee` + `channelId`) — decrypt the ciphertext with the
///     channel key from the shared app-group keychain and show the plaintext.
///  3. Photo — `imageUrl` (an unencrypted message's picture) or `e2eeImageUrl`
///     (an encrypted DM's encrypted thumbnail, decrypted with that same key;
///     a device without the key shows the text alone): downloaded, shrunk and
///     attached, so the notification shows the photo, not just "📷 Photo".
///  4. Communication styling — rebuild the whole thing as an `INSendMessageIntent`
///     so iOS treats it as a message FROM A PERSON: the sender's face on the
///     lock screen, Siri announcing it through AirPods, and a spoken reply.
///
/// The photo and the sender's avatar (for 4) download at the same time, then
/// 4 runs LAST, on a copy of the content taken once both are in: `updating
/// (from:)` hands back a new, immutable content object, so anything written
/// after it is lost, and whatever it drops is restored from that copy.
///
/// Fail-safe everywhere: if rendering/downloading/decryption/styling fails or
/// the 30-second budget expires, the best content so far is delivered (at
/// worst the server's original). Plaintext is never logged or persisted.
final class NotificationService: UNNotificationServiceExtension {
    /// This notification's content and handler, shared with its downloads,
    /// the donation and the timeout (see NotificationDraft).
    private var draft: NotificationDraft?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        guard let best = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        let draft = NotificationDraft(content: best, handler: contentHandler)
        self.draft = draft
        let info = request.content.userInfo

        // 1. Poke — render the emoji big + centered and say what they did:
        // the sender's name is the title, the emoji the picture, the verb the
        // body (it used to be blanked, which left a name and a thumbnail on
        // the lock screen and on the watch). Deliberately NOT styled as a
        // communication: a poke has no message to announce. Its category
        // ('poke') carries the Poke back action and the watch's themed long
        // look; it is set here too, so an older server's pokes — which came
        // with no category — get both (NotificationCategory).
        if let emoji = info["pokeEmoji"] as? String, !emoji.isEmpty {
            let picture = NotificationMedia.renderEmoji(emoji).flatMap {
                try? UNNotificationAttachment(identifier: "poke", url: $0, options: nil)
            }
            let verb = PokeWords.verb(type: info["pokeType"] as? String, emoji: emoji)
            // An older server sends the emoji alone; the variant it stands
            // for is what Poke back answers with.
            let inferredType = info["pokeType"] == nil ? PokeWords.type(emoji: emoji) : nil
            draft.update { content in
                if let picture { content.attachments = [picture] }
                // A variant this build doesn't know keeps the server's words.
                if let verb { content.body = verb }
                content.categoryIdentifier = NotificationCategory.resolved(
                    content.categoryIdentifier, userInfo: content.userInfo)
                if let inferredType {
                    var userInfo = content.userInfo
                    userInfo["pokeType"] = inferredType
                    content.userInfo = userInfo
                }
            }
            draft.deliver()
            return
        }

        // The DM's key, read only when something here is encrypted.
        let wire = (info["e2ee"] as? String).flatMap { E2EE.isDecryptable($0) ? $0 : nil }
        let encryptedImage = (info["e2eeImageUrl"] as? String).flatMap(Self.webURL)
        let key = (wire != nil || encryptedImage != nil)
            ? (info["channelId"] as? String).flatMap { SharedKeychain.e2eeKey(forChannelId: $0) }
            : nil

        // 2. E2EE preview — decrypt with the channel key, if we have it.
        if let wire, let key, let plaintext = E2EE.decrypt(wire, key: key) {
            draft.update { $0.body = HiddenText.without(plaintext) }
        }

        // 3 + 4. The photo — an unencrypted one's own URL, or the encrypted
        // thumbnail with the key this device holds (none here: the DM is locked
        // on this device, so no photo) — and the sender's face, downloaded
        // together; then the styling.
        let photo: (url: URL, key: Data?)? = {
            if let plain = (info["imageUrl"] as? String).flatMap(Self.webURL) { return (plain, nil) }
            if let encryptedImage, let key { return (encryptedImage, key) }
            return nil
        }()
        let sender = CommunicationNotification.sender(of: request.content, userInfo: info)
        let group = DispatchGroup()
        if let photo {
            group.enter()
            draft.track(NotificationMedia.attachImage(from: photo.url, key: photo.key, to: draft) {
                group.leave()
            })
        }
        if let avatarURL = sender?.avatarURL {
            group.enter()
            draft.track(NotificationMedia.avatarData(from: avatarURL) { data in
                draft.setAvatar(data)
                group.leave()
            })
        }
        group.notify(queue: .global(qos: .userInitiated)) {
            // Its failure is not ours: an un-styled notification is still a
            // perfectly good notification.
            guard let sender, let content = draft.snapshot() else {
                draft.deliver()
                return
            }
            CommunicationNotification.style(content, sender: sender, avatar: draft.avatar) { styled in
                draft.deliver(styled: styled)
            }
        }
    }

    override func serviceExtensionTimeWillExpire() {
        // Out of time — cancel the downloads and hand back what we have.
        draft?.expire()
    }

    /// An http(s) URL from the payload (the server sends absolute ones built
    /// on its PUBLIC_URL); anything else is no picture.
    private static func webURL(_ string: String) -> URL? {
        guard let url = URL(string: string), let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else { return nil }
        return url
    }
}

/// The notification being built. The extension object, its downloads'
/// completions (URLSession's queue), the donation's completion and the
/// 30-second timeout all reach it, any of them on its own thread, so every
/// read and write goes through `lock`, and the content handler is called
/// exactly once: whoever takes it delivers, and a step that finishes after
/// that leaves the delivered content alone.
final class NotificationDraft: NotificationAttachmentTarget, @unchecked Sendable {
    private let lock = NSLock()
    private let content: UNMutableNotificationContent
    private var handler: ((UNNotificationContent) -> Void)?
    private var tasks: [URLSessionTask] = []
    private var avatarData: Data?

    init(content: UNMutableNotificationContent, handler: @escaping (UNNotificationContent) -> Void) {
        self.content = content
        self.handler = handler
    }

    /// Change the content, unless it has already gone out.
    func update(_ change: (UNMutableNotificationContent) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        guard handler != nil else { return }
        change(content)
    }

    /// The downloaded photo (NotificationMedia.attachImage).
    func attach(_ attachment: UNNotificationAttachment) {
        update { $0.attachments = [attachment] }
    }

    /// The content as it stands, as a copy of its own for the styling to
    /// work on; nil once it has gone out.
    func snapshot() -> UNMutableNotificationContent? {
        lock.lock()
        defer { lock.unlock() }
        guard handler != nil else { return nil }
        return content.mutableCopy() as? UNMutableNotificationContent
    }

    /// The sender's avatar, once downloaded (nil: none, or it failed).
    var avatar: Data? {
        lock.lock()
        defer { lock.unlock() }
        return avatarData
    }

    func setAvatar(_ data: Data?) {
        lock.lock()
        defer { lock.unlock() }
        avatarData = data
    }

    /// A download to cancel if time runs out (nil: nothing to wait for).
    func track(_ task: URLSessionTask?) {
        guard let task else { return }
        lock.lock()
        defer { lock.unlock() }
        tasks.append(task)
    }

    /// Deliver, once: the styled content when styling worked, else the
    /// content as built so far. Later calls do nothing.
    func deliver(styled: UNNotificationContent? = nil) {
        lock.lock()
        let handler = self.handler
        self.handler = nil
        let out = styled ?? content
        lock.unlock()
        handler?(out)
    }

    /// Out of time: stop the downloads and deliver what there is.
    func expire() {
        lock.lock()
        let pending = tasks
        tasks = []
        lock.unlock()
        pending.forEach { $0.cancel() }
        deliver()
    }
}

/// What each poke variant says, for its notification's body: the verbs of the
/// app's PokeVariant (Models.swift, which this extension doesn't compile) and
/// the server's POKE_VARIANTS — keep the three in step. Found by `pokeType`
/// (sent by servers with pending pokes) or, from an older server, by the
/// emoji, whose push carried nothing else.
private enum PokeWords {
    private static let variants: [(type: String, emoji: String, verb: String)] = [
        ("poke", "👉", "poked you"),
        ("heart", "❤️", "sent you a heart"),
        ("wave", "👋", "waved at you"),
        ("like", "👍", "liked you"),
        ("fire", "🔥", "sent you fire"),
    ]

    static func verb(type: String?, emoji: String) -> String? {
        if let type, let known = variants.first(where: { $0.type == type }) { return known.verb }
        return variants.first(where: { $0.emoji == emoji })?.verb
    }

    /// The variant an emoji stands for, for a push that carried no type.
    static func type(emoji: String) -> String? {
        variants.first(where: { $0.emoji == emoji })?.type
    }
}

// MARK: - Communication notifications

/// Turns a Zekktris push into an iOS **communication notification** — the
/// treatment Messages and WhatsApp get, which is what actually buys:
///
///   • the sender's face on the lock screen instead of the app icon,
///   • Siri **announcing the message through AirPods**, and taking a spoken
///     reply back — the thing this was built for,
///   • the conversation showing up in Focus "Allow notifications from people"
///     and in the share sheet's suggested-people row.
///
/// NO ENTITLEMENT NEEDED — VERIFIED ON DEVICE 2026-09-04: a real APNs push
/// produced the communication treatment and Siri announced it through AirPods,
/// with no `com.apple.developer.usernotifications.communication` in the
/// entitlements. Donating the intent is what authorises `updating(from:)`,
/// which is why the donation below is gated on its completion rather than
/// fired and forgotten.
///
/// Do NOT add that entitlement "to be safe". It is not a self-serve capability
/// and adding it fails signing outright — "Entitlement ... not found and could
/// not be included in profile" (hit 2026-09-04, cost a build cycle).
///
/// The simulator cannot test any of this: `simctl push` does not honour
/// mutable-content, so the extension never runs at all (confirmed by a poke
/// payload coming through with its body un-blanked). Test on a device.
///
/// Everything here is best-effort anyway: if the donation or `updating(from:)`
/// fails, `apply` returns nil and the notification is delivered in its
/// ordinary form.
///
/// PRIVACY — read before loosening the gate. A notification whose title is NOT
/// already the sender's name is one the server deliberately made anonymous:
/// that is what an E2EE DM looks like for a recipient who turned message
/// previews off. Styling it would put on the lock screen exactly the identity
/// they opted out of showing. So the test below is "does this notification
/// already name the sender", which cannot leak by construction — rather than
/// trusting a server flag, which can be sent by mistake.
enum CommunicationNotification {
    /// Must match `ShareSuggestions.handleScheme` in the app target — the Share
    /// Extension parses handles with `ShareSuggestions.userId(fromHandle:)`, so
    /// a donation made here has to be readable there. (Duplicated rather than
    /// shared because that type is `@MainActor` and pulls in the app's
    /// networking; this extension compiles neither.)
    private static let handleScheme = "zekktris"

    /// Who a message notification is from, read from its payload: the
    /// sender's name and id, the conversation, a group DM's or channel's
    /// name, and where their avatar is.
    struct Sender: Sendable {
        let name: String
        let id: String?
        let channelId: String
        let groupName: String?
        let avatarURL: URL?
    }

    /// The person to style `content` as, or nil to leave it as it is — no
    /// sender in the payload, or THE GATE (the privacy note above): the
    /// notification doesn't already name them.
    static func sender(of content: UNNotificationContent, userInfo info: [AnyHashable: Any]) -> Sender? {
        guard let senderName = info["authorName"] as? String, !senderName.isEmpty,
              let channelId = info["channelId"] as? String, !channelId.isEmpty,
              // THE GATE. See the privacy note above.
              content.title == senderName
        else { return nil }
        return Sender(name: senderName,
                      id: info["authorId"] as? String,
                      channelId: channelId,
                      groupName: info["groupName"] as? String,
                      avatarURL: (info["senderAvatar"] as? String).flatMap(URL.init(string:)))
    }

    /// Style `content` — a copy the styling owns (NotificationDraft.snapshot),
    /// so nothing else touches it meanwhile — as a message from `sender`,
    /// with their face from `avatar` (none: iOS draws their initials, and the
    /// announcement and spoken reply work exactly the same). Calls
    /// `completion` with the new content, or nil to keep the original.
    static func style(
        _ content: UNMutableNotificationContent,
        sender person: Sender,
        avatar avatarData: Data?,
        completion: @escaping @Sendable (UNNotificationContent?) -> Void
    ) {
        let senderName = person.name
        let senderId = person.id
        let channelId = person.channelId
        let groupName = person.groupName
        let avatar = avatarData.map(INImage.init(imageData:))
        // `zekktris:<userId>` so a sender survives a display-name change and can
        // never be mistaken for a phone number or an email address. Falling back
        // to the name only matters for a payload without an author id.
        let handleValue = senderId.map { "\(handleScheme):\($0)" } ?? senderName
        let sender = INPerson(
            personHandle: INPersonHandle(value: handleValue, type: .unknown),
            nameComponents: nil,
            displayName: senderName,
            image: avatar,
            contactIdentifier: nil,
            customIdentifier: senderId,
            isMe: false,
            suggestionType: .instantMessageAddress
        )

        let intent = INSendMessageIntent(
            // `recipients` is us, and iOS infers that for an incoming message.
            recipients: nil,
            outgoingMessageType: .outgoingMessageText,
            // CONTENT IS DELIBERATELY NIL, matching `ShareSuggestions`: we
            // donate who the conversation is with, never a word of what was
            // said, so an E2EE message we just decrypted on-device does not
            // leak into the system index.
            content: nil,
            // Present for a group DM or a guild channel; a 1:1 names itself
            // through its sender.
            speakableGroupName: groupName.map { INSpeakableString(spokenPhrase: $0) },
            conversationIdentifier: channelId,
            serviceName: "Zekktris",
            sender: sender,
            attachments: nil
        )
        if let avatar {
            intent.setImage(avatar, forParameterNamed: \INSendMessageIntent.sender)
            if groupName != nil {
                intent.setImage(avatar, forParameterNamed: \INSendMessageIntent.speakableGroupName)
            }
        }

        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        // One live incoming interaction per conversation — a new message
        // replaces the previous rather than piling rows into the system index.
        // Distinct from the app's outgoing `zk.dm.<id>` donations so the two
        // never clobber each other.
        interaction.identifier = "zk.in.\(channelId)"
        // Same group identifier the app's donations use, so
        // `ShareSuggestions.deleteConversation(_:)` — block, close DM, remote
        // CHANNEL_DELETE — revokes these too, and `deleteAll()` on sign-out
        // takes them with everything else. (Extensions donate on behalf of the
        // containing app, so the app's deletes reach these.)
        //
        // Note this path can't consult `ShareSuggestions`' own latch: a
        // different process, with no session and no supervision state. It
        // doesn't need to. Sign-out unregisters the APNs token, so no push
        // reaches a signed-out phone and this code never runs; and in the
        // failure case where a token does linger, a donated name is the least
        // of it — the message preview itself is already on that lock screen.
        interaction.groupIdentifier = channelId

        // The donation is what authorizes `updating(from:)`, so it has to land
        // first — hence the completion rather than a fire-and-forget donate.
        // That completion runs on another thread, so the content and the
        // intent go to it in a box (neither is Sendable, and from here on
        // nothing else touches either).
        let styling = Styling(content: content, intent: intent)
        interaction.donate { error in
            guard error == nil else {
                completion(nil)
                return
            }
            completion(restyled(styling.content, from: styling.intent, channelId: channelId))
        }
    }

    /// `style`'s content and intent, on their way into the donation's
    /// completion.
    private final class Styling: @unchecked Sendable {
        let content: UNMutableNotificationContent
        let intent: INSendMessageIntent

        init(content: UNMutableNotificationContent, intent: INSendMessageIntent) {
            self.content = content
            self.intent = intent
        }
    }

    /// `content` rebuilt from the donated `intent`, with what that drops put
    /// back; nil to keep the original.
    private static func restyled(
        _ content: UNMutableNotificationContent,
        from intent: INSendMessageIntent,
        channelId: String
    ) -> UNNotificationContent? {
        // Lets the user allow or silence this one conversation inside a
        // Focus, and lets iOS collapse the thread properly.
        content.filterCriteria = channelId
        guard let updated = try? content.updating(from: intent) else { return nil }
        // `updating(from:)` hands back a NEW content object, and anything it
        // does not carry across is gone. The category is the one that
        // matters: it is what attaches the inline Reply action, and
        // therefore what lets Siri take a spoken reply after announcing the
        // message through headphones. Without it the notification can only
        // be dismissed — announced but unanswerable.
        //
        // Restore ONLY when the value was actually lost. `updating(from:)`
        // sets its own thread identifier to group a conversation, and
        // overwriting that would break the grouping it just established.
        guard let restored = updated.mutableCopy() as? UNMutableNotificationContent else {
            return updated
        }
        if restored.categoryIdentifier.isEmpty {
            restored.categoryIdentifier = content.categoryIdentifier
        }
        if restored.threadIdentifier.isEmpty {
            restored.threadIdentifier = content.threadIdentifier
        }
        // The app-icon badge is dropped by `updating(from:)` the same way,
        // and losing it is silent: the server sends the recipient's unread
        // count on every DM push (routes/messages.ts), so a DM that came
        // through here left the home-screen badge untouched while server
        // messages — which never take this path — still updated it. That is
        // the "badge doesn't go up when someone DMs me" symptom.
        //
        // Restored only when it was actually lost, like the two above, so a
        // future iOS that does carry it across keeps its own value.
        if restored.badge == nil {
            restored.badge = content.badge
        }
        // Same treatment for the sound and the routing payload: the reply
        // action and the tap-to-open channel both read userInfo.
        if restored.sound == nil {
            restored.sound = content.sound
        }
        if restored.userInfo.isEmpty {
            restored.userInfo = content.userInfo
        }
        if let group = intent.speakableGroupName?.spokenPhrase {
            restored.userInfo[ShownNotification.groupKey] = Data(group.utf8)
        }
        // And the photo (step 3): Apple doesn't say whether `updating(from:)`
        // carries attachments across, and losing one is just as silent — the
        // notification simply shows no picture. Put back only when it's gone.
        if restored.attachments.isEmpty, !content.attachments.isEmpty {
            restored.attachments = content.attachments
        }
        return restored
    }
}
