import Foundation
import UserNotifications
import Intents
import UIKit

/// Sends a reply typed from a notification — the "Reply" action, whether typed
/// on the iPhone keyboard or dictated/scribbled from a paired Apple Watch.
///
/// Deliberately self-contained: iOS may launch the app into the background just
/// to handle the reply, before the normal UI / `Session.bootstrap()` has run.
/// So this restores the access token and refresh cookie itself (the same
/// `StoredCredentials` setup bootstrap does) and posts through `APIClient`
/// rather than relying on `AppStore` being set up. The sent
/// message arrives back via the gateway when the app is (or next becomes)
/// running, so there's no optimistic UI to manage here.
enum QuickReply {
    /// Post `text` to `channelId` (`deliver`).
    static func send(channelId: String, text: String, isE2EE: Bool, shown: ShownNotification) async {
        // The notification reply field has no success/failure channel of its
        // own, so a failure becomes a local notification, and what was typed
        // is in the chat's text box. Siri, which calls `deliver` directly,
        // speaks the reason instead.
        let nonce = UUID().uuidString
        switch await deliver(channelId: channelId, text: text, isE2EE: isE2EE, shown: shown, nonce: nonce) {
        case .sent, .empty:
            break
        case .signedOut:
            await notify(channelId: channelId, "Open Zekktris to reply.")
        case .failed(let why):
            await giveBack(text.trimmingCharacters(in: .whitespacesAndNewlines), nonce, to: channelId)
            await notify(channelId: channelId, why + " What you wrote is in the chat's text box.")
        }
    }

    /// To the chat's composer, which may be on screen.
    @MainActor
    private static func giveBack(_ text: String, _ nonce: String, to channelId: String) {
        // It may have landed even so: Send, unchanged, is a retry.
        let resend = ComposerResend(nonce: nonce, channelId: channelId, text: text, attachmentIds: [], replyToId: nil)
        if let store = AppStore.shared {
            store.giveBack(text, [], resend, to: channelId)
        } else {
            ChatDrafts.giveBack(text, for: channelId)
            ChatDrafts.remember(resend, for: channelId)
        }
    }

    enum Outcome: Equatable {
        case sent
        /// Nothing to send.
        case empty
        /// No session here to send it with.
        case signedOut
        /// Why, in words a caller can show or speak.
        case failed(String)
    }

    /// The send itself. Shared by the notification reply and by Siri, so both
    /// refuse a locked encrypted conversation the same way rather than each
    /// re-deriving that rule. Never a fall back to plaintext.
    ///
    /// Whether it is encrypted, and with which key, the server's DM list says:
    /// a notification, or what the app has written down for Siri, can be from
    /// before the other side turned encryption on. `isE2EE`, what the caller
    /// has heard (nil: nothing), counts where the chat isn't in that list: a
    /// server's channel.
    ///
    /// `shown`: what stood on the notification that is answered (nil: none was).
    ///
    /// `notARead`: Siri / Shortcuts pass true — nothing of the conversation
    /// was on screen, so the send must not start the countdown of a
    /// disappearing message the user hasn't seen. The notification reply
    /// leaves it false: the notification showed the message being answered.
    static func deliver(
        channelId: String, text: String, isE2EE: Bool?, shown: ShownNotification? = nil,
        nonce: String = UUID().uuidString, notARead: Bool = false
    ) async -> Outcome {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .empty }
        guard let api = restoredAPI() else { return .signedOut }
        let before = api.signOuts
        do {
            let dms = try await api.listDMs()
            let dm = dms.first { $0.id == channelId }
            var key: Data?
            if dm?.isE2EE ?? isE2EE ?? true {
                key = E2EE.pickKey(from: storedKeys(), channelId: channelId, verifier: dm?.e2eeVerifier)
                if key == nil { throw NotSent("Unlock this conversation in Zekktris first.") }
            } else if isE2EE == true {
                throw NotSent("This conversation isn't encrypted any more, so your message wasn't sent.")
            } else if let shown, !shown.names(dm), dms.contains(where: \.isE2EE) {
                // (Without an encrypted chat there is none to take it for.)
                throw NotSent("This chat isn't encrypted, and the notification didn't name it.")
            }
            let wire = try Sealing.seal(trimmed, with: key)
            guard api.signOuts == before else { return .signedOut }
            _ = try await api.sendMessage(channelId: channelId, content: wire, nonce: nonce, notARead: notARead)
            return .sent
        } catch {
            guard api.signOuts == before else { return .signedOut }
            return .failed((error as? NotSent)?.errorDescription ?? "Your message couldn't be sent.")
        }
    }

    /// Poke back from a notification (the poke category's background
    /// action): the variant they sent (`pokeType`, from the push), so the
    /// poke is answered on every device. Self-contained like `send` — iOS may
    /// launch the app into the background just for this — and, like the
    /// reply, says why in a local notification when it can't go (signed out
    /// here, the keychain still locked before the first unlock, or the server
    /// refused: a block, the 10-second limit per person).
    @MainActor
    static func pokeBack(channelId: String, pokeType: String) async {
        guard let api = restoredAPI() else {
            await notify(channelId: channelId, "Open Zekktris to poke back.", kind: "poke")
            return
        }
        let variant = PokeVariant(rawValue: pokeType) ?? .poke
        do {
            try await api.poke(channelId: channelId, pokeType: variant.rawValue)
            // A running app drops the answered poke now; otherwise the DM
            // list it loads next no longer has it.
            AppStore.shared?.noteAnsweredPoke(channelId)
        } catch {
            await notify(channelId: channelId, "Couldn't poke back — tap to open Zekktris.", kind: "poke")
        }
    }

    /// Decline a call from its notification.
    @MainActor
    static func decline(channelId: String, token: String?) async {
        let api = restoredAPI() ?? .shared // With the token nobody has to be signed in.
        if let store = AppStore.shared {
            await store.decline(channelId, token: token)
        } else {
            await api.declineCall(channelId: channelId, token: token)
        }
    }

    /// The API client, ready to send for the signed-in user. After a
    /// background launch APIClient wasn't bootstrapped: APIClient refreshes a
    /// stale access token via the /auth/refresh cookie on a 401, so restore
    /// that cookie first and persist whatever the refresh rotates — exactly as
    /// Session.bootstrap() does — or the next cold launch restores a
    /// superseded refresh token. nil when there's no session to use (signed
    /// out, or the keychain is unreadable before the first unlock).
    private static func restoredAPI() -> APIClient? {
        let api = APIClient.shared
        if api.token == nil {
            StoredCredentials.prepare(api)
            api.token = KeychainStore().get(StoredCredentials.accessTokenKey)
        }
        return api.token?.isEmpty == false ? api : nil
    }

    /// The per-DM keys: the shared app-group keychain's first, then those in
    /// the app's default group.
    private static func storedKeys() -> [(account: String, value: String)] {
        [KeychainStore(accessGroup: AppGroupConfig.identifier), KeychainStore()].flatMap { $0.allValues(prefix: "e2ee.") }
    }

    /// The notification reply field (and Poke back) gives no success/failure
    /// feedback on its own, so on failure we post a local notification
    /// (tapping it opens the conversation via the normal channelId routing).
    /// `kind` keeps a failed poke back from replacing a failed reply's notice.
    private static func notify(channelId: String, _ body: String, kind: String = "reply") async {
        let content = UNMutableNotificationContent()
        content.title = "Zekktris"
        content.body = body
        content.userInfo = ["channelId": channelId]
        let request = UNNotificationRequest(
            identifier: "\(kind)-failed-\(channelId)", content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }
}

private extension ShownNotification {
    /// `dm`: nil for a server's channel.
    func names(_ dm: Channel?) -> Bool {
        guard let dm else { return names(.channel) }
        return names(dm.type == "group_dm" ? .group(dm.name ?? "Group") : .with(dm.dmAvatarUser?.name ?? "Direct Message"))
    }
}

// MARK: - Share Suggestions (iOS Direct Share)

/// iOS **Share Suggestions** (a.k.a. Direct Share) — the row of *people* across
/// the top of the system share sheet in every other app. Tapping one is meant to
/// send the shared item straight to that person in this app.
///
/// iOS builds that row out of `INSendMessageIntent` interactions an app donates
/// (SiriKit). This type owns the donation side: one interaction per recent
/// Zekktris conversation, carrying
///
///   • `conversationIdentifier` — the Zekktris **channel id**. This is the hook
///     that lets a suggestion be resolved back to the exact DM: a Share
///     Extension reads `extensionContext.intent` and posts to that channel.
///   • one `INPerson` per recipient whose `personHandle` is `zekktris:<userId>`
///     (`customIdentifier` carries the bare id), so a target survives a display
///     name change and can never be confused with a phone number or an email.
///   • an `INImage` avatar so the person's face renders in the sheet.
///
/// STATUS: **DONATION IS ON** (`donationsEnabled = true`). Read that flag's
/// comment before changing anything here — it is the single switch, and the
/// guards below are written on the assumption that it can be flipped off again.
/// REVOCATION is unconditional either way, deliberately.
///
/// PRIVACY. We donate the *conversation*, never its contents: `content` is
/// always nil, so an E2EE DM would donate byte-for-byte what a plaintext one
/// does and no message text ever reaches the system index. Donations otherwise
/// live in that index until explicitly removed, so a signed-out phone would keep
/// offering the previous account's contacts inside every other app's share
/// sheet. Every removal path is therefore unconditional and stays live with
/// donation disabled — a shipped build that DID donate has already written
/// contacts into users' indexes, and turning donation off removes none of them:
/// `deleteConversation(_:)` runs when a DM is closed locally, when one is
/// deleted REMOTELY (gateway `CHANNEL_DELETE`) and when a user is blocked;
/// `deleteAll()` runs on sign-out, on the next `loadFamily()` that comes back
/// saying supervision has turned DMs off, and once per install via
/// `purgeLegacyDonationsIfNeeded()`.
///
/// Because a donation awaits a network avatar fetch before it writes, it also
/// carries an epoch (see `generation`) so a donation caught in flight by a
/// sign-out drops — or undoes — its result instead of landing afterwards.
///
/// SCOPE. Donating powers Siri and Spotlight suggestions and, through the
/// ShareExtension target (`com.apple.share-services`, with
/// `INSendMessageIntent` under `NSExtension > IntentsSupported`), the share
/// sheet's row of suggested conversations. A tapped suggestion opens the
/// extension with the intent on its context, and the extension resolves it
/// with `INSendMessageIntent.conversationIdentifier` (channel id) or, failing
/// that, the `zekktris:<userId>` recipient handle (`userId(fromHandle:)`), then
/// sends from the sheet (ShareExtension/ShareComposer.swift). The extension
/// donates nothing itself: every rule above lives here, in the app.
@MainActor
enum ShareSuggestions {
    /// MASTER SWITCH — donations are ON. Setting it false stops every new
    /// write at once (revocation stays unconditional either way).
    ///
    /// A donation publishes a contact's display name and face into the
    /// system-wide share/Siri/Spotlight index, outside anything Zekktris can
    /// gate, so it was held off until the Share Extension target existed and
    /// the three gating defects below — each a contact-leak path — were fixed.
    /// They are, in the code below and in AppStore; re-check all three before
    /// changing a gate:
    ///
    ///  • NEW-1 (HIGH) — the sign-out latch is re-armable BY A SIGNED-OUT
    ///    SESSION. `AppStore.stop()` calls `deleteAll()` and also sets
    ///    `family = nil`, and `AppStore.shareSuggestionsAllowed` returns TRUE
    ///    when `family` is nil. So a `QuickReply.send()` / donate continuation
    ///    that resumes after logout passes the gate, calls `enable()`, and
    ///    donates a contact's name and face onto a signed-out phone. The gate
    ///    must key off a positively-live session (a non-nil `currentUserId`
    ///    captured at donate time and re-checked at write time), never off the
    ///    absence of a restrictions blob.
    ///
    ///  • NEW-2 — `deleteConversation(_:)` does NOT bump `generation`, so it can
    ///    only delete what has already landed. A donation still parked on its
    ///    avatar fetch when a `CHANNEL_DELETE` / `blockUser` / `closeDM`
    ///    revocation runs writes itself *afterwards*, silently undoing the
    ///    revocation. The single global counter cannot express "this one channel
    ///    died", so this needs per-conversation epochs, or a revoked-channel set
    ///    consulted immediately before `interaction.donate()`.
    ///
    ///  • NEW-3 (REGRESSION) — the caller-side block guard in
    ///    `AppStore.donateShareSuggestion` bails on ANY blocked participant,
    ///    including in a GROUP DM, which `blockUser` deliberately does NOT revoke
    ///    (the group is still a live conversation for everyone else). Net effect
    ///    is worse than no guard: the group's donation can never be refreshed or
    ///    corrected again, so a blocked member's name and face stay frozen in the
    ///    system index permanently. That guard must match `blockUser`'s scope —
    ///    1:1 DMs only.
    ///
    /// The fixes: NEW-1, `AppStore.shareSuggestionsAllowed` requires a live
    /// session (`currentUserId`); NEW-2, the per-channel `revoked` set checked
    /// before each write; NEW-3, the block guard in `donateShareSuggestion`
    /// scoped to 1:1 DMs.
    static let donationsEnabled = true

    /// Namespace for `INPersonHandle.value`, so a consumer can tell a Zekktris
    /// id apart from a phone number or an email address.
    static let handleScheme = "zekktris"

    /// One donatable recipient of a conversation.
    struct Recipient {
        let id: String
        let name: String
        let avatarURL: URL?
    }

    /// One donatable conversation (a 1:1 or group DM).
    struct Conversation {
        /// Zekktris channel id — donated as the intent's `conversationIdentifier`.
        let channelId: String
        let title: String
        let isGroup: Bool
        let recipients: [Recipient]
    }

    /// `INPersonHandle.value` for a Zekktris user.
    static func handleValue(for userId: String) -> String { "\(handleScheme):\(userId)" }

    /// Inverse of `handleValue(for:)` — the Zekktris user id inside a donated
    /// handle, or nil when the handle isn't one of ours. The Share Extension's
    /// fallback when an intent arrives without a `conversationIdentifier`.
    static func userId(fromHandle value: String) -> String? {
        let prefix = "\(handleScheme):"
        guard value.hasPrefix(prefix) else { return nil }
        let id = String(value.dropFirst(prefix.count))
        return id.isEmpty ? nil : id
    }

    /// Re-donating on every open + every send would hammer the system index for
    /// no gain — iOS only needs a fresh donation to re-rank a conversation. One
    /// per conversation per minute is plenty.
    private static let minInterval: TimeInterval = 60
    private static var lastDonatedAt: [String: Date] = [:]

    /// Downsampled avatar JPEGs keyed by asset URL. CDN assets are
    /// content-addressed, so a changed avatar is a new key (never stale pixels).
    /// Bounded: these are a few KB each and only exist to keep repeat donations
    /// off the network.
    private static var avatarCache: [URL: Data] = [:]
    private static let avatarCacheLimit = 32

    /// PRIVACY LATCH. `deleteAll()` (sign-out, supervision lockout) turns this
    /// off and it stays off until `enable()`. Mirrors Android's
    /// `ShareShortcuts.enabled`.
    ///
    /// NOT SUFFICIENT ON ITS OWN: a late continuation could re-arm it, which
    /// is why the caller must see a live session (NEW-1 above) and every
    /// donation carries an epoch (`generation`) as well.
    private static var enabled = true

    /// Bumped by every `deleteAll()`. A donation captures the value it started
    /// under and throws its result away if the counter has moved by the time it
    /// is ready to write — that is exactly "a sign-out (or a supervision
    /// lockout) happened while I was fetching an avatar". It closes the window
    /// `enabled` alone cannot: if a *different* account signs in mid-flight and
    /// re-arms `enabled`, the epoch still doesn't match.
    private static var generation = 0

    /// Re-arm donations after a `deleteAll()`. The donate path calls this once
    /// the session and the supervision gate both say yes. Inert while
    /// `donationsEnabled` is false — a disabled feature must not be un-latchable
    /// by anything.
    static func enable() {
        guard donationsEnabled else { return }
        enabled = true
    }

    /// One-shot cleanup of donations made by EARLIER BUILDS, run from
    /// `AppStore.init()` on every launch.
    ///
    /// Setting `donationsEnabled = false` only stops NEW writes; every contact a
    /// TestFlight build already donated is still sitting in this device's
    /// system share/Siri/Spotlight index and nothing expires it. So the first
    /// launch after this change wipes the lot.
    ///
    /// Idempotent and cheap: a `UserDefaults` bool means the Intents daemon is
    /// touched exactly once per install, and every later launch is a single
    /// synchronous read. Deliberately NOT gated on `donationsEnabled` — if the
    /// flag is ever flipped back on before an install has purged, that install
    /// must still shed its stale entries (a live session simply re-donates on
    /// the next DM open). Bump the key suffix to force a fresh purge.
    static func purgeLegacyDonationsIfNeeded() {
        let key = "zk.shareSuggestions.purged.v1"
        let defaults = UserDefaults.standard
        guard !defaults.bool(forKey: key) else { return }
        defaults.set(true, forKey: key)
        deleteAll()
    }

    /// Donate a DM so iOS can offer it as a share target. Cheap + throttled;
    /// safe to call on every DM open and every send. `force` skips the throttle.
    static func donate(_ conversation: Conversation, force: Bool = false) {
        // HARD OFF, and deliberately the FIRST statement in the only function
        // that can write to the system index — so no gating bug upstream (see
        // NEW-1/2/3 on `donationsEnabled`) can reach a donation by any path.
        guard donationsEnabled else { return }
        guard enabled, !conversation.channelId.isEmpty, !conversation.recipients.isEmpty else { return }
        // A new, deliberate donation supersedes an earlier revocation for this
        // channel (unblocked, or the DM re-opened).
        revoked.remove(conversation.channelId)
        if !force, let last = lastDonatedAt[conversation.channelId],
           Date().timeIntervalSince(last) < minInterval { return }
        lastDonatedAt[conversation.channelId] = Date()
        // Capture the epoch this donation belongs to: `performDonation` awaits a
        // network avatar fetch (with retry), and sign-out can land mid-fetch.
        let epoch = generation
        Task { await performDonation(conversation, epoch: epoch) }
    }

    /// Drop every donation for ONE conversation — the DM was closed/hidden, so
    /// it must stop appearing as a share target. Every interaction we donate
    /// carries the channel id as its `groupIdentifier`, which is what this
    /// deletes by.
    ///
    /// UNCONDITIONAL, and stays that way while `donationsEnabled` is false: this
    /// is a *revocation*, and the entries it revokes may have been written by
    /// any build. The `revoked` set below closes the in-flight race (NEW-2).
    /// Channels whose donation was revoked while one may still be in flight.
    ///
    /// NEW-2 FIX. `generation` is global — it says "the whole session died",
    /// which is right for sign-out but cannot say "this ONE conversation died".
    /// Without this, a `performDonation` parked on the first (uncached) avatar
    /// fetch resumes after `deleteConversation`, passes both generation checks,
    /// and re-donates the contact the user just blocked or whose DM was just
    /// deleted — the exact window you hit by opening a DM and blocking from it.
    private static var revoked: Set<String> = []

    static func deleteConversation(_ channelId: String) {
        guard !channelId.isEmpty else { return }
        lastDonatedAt[channelId] = nil
        revoked.insert(channelId)
        INInteraction.delete(with: channelId, completion: nil)
    }

    /// Wipe every donation this app has made. Sign-out and supervision lockout
    /// both need this: a leftover donation leaks contact names into the share
    /// sheet of a device that is no longer signed in.
    ///
    /// UNCONDITIONAL — it must run with `donationsEnabled` false, because the
    /// donations it removes came from builds where the flag was true. Disabling
    /// donation removes nothing that is already in a user's index; this does.
    static func deleteAll() {
        // Latch OFF and invalidate every in-flight donation FIRST: one of them
        // may be parked on an avatar fetch, moments from writing a contact's
        // name and face into the system index of a device that is signing out.
        enabled = false
        generation &+= 1
        lastDonatedAt.removeAll()
        revoked.removeAll()
        avatarCache.removeAll()
        INInteraction.deleteAll(completion: nil)
    }

    private static func performDonation(_ conversation: Conversation, epoch: Int) async {
        var images: [String: INImage] = [:]
        for recipient in conversation.recipients {
            // Every avatar is a network fetch WITH RETRY, i.e. a long suspension
            // during which `deleteAll()` can run. Bail the moment the session
            // this donation belongs to is gone.
            guard generation == epoch, !revoked.contains(conversation.channelId) else { return }
            if let data = await avatarData(recipient.avatarURL) {
                images[recipient.id] = INImage(imageData: data)
            }
        }

        let persons = conversation.recipients.map { recipient -> INPerson in
            // When a Contacts card has been linked, donate under the name on
            // that CARD. Siri matches a spoken name against the names on our
            // donated conversations, so this — not the instant-message entry —
            // is what makes "message Sam Rivera on Zekktris" resolve when
            // Zekktris knows him as SRivera1337.
            let linkedName = ContactLinks.contactName(forUserId: recipient.id)
            return INPerson(
                personHandle: INPersonHandle(value: handleValue(for: recipient.id), type: .unknown),
                nameComponents: nil,
                displayName: linkedName ?? recipient.name,
                image: images[recipient.id],
                // What ties this conversation to the person's Contacts card, so
                // "message Sam Rivera on Zekktris" resolves. nil until the
                // user links one (Profile → Add to Contacts).
                contactIdentifier: ContactLinks.contactId(forUserId: recipient.id),
                customIdentifier: recipient.id,
            )
        }

        let intent = INSendMessageIntent(
            recipients: persons,
            outgoingMessageType: .outgoingMessageText,
            // CONTENT IS DELIBERATELY NIL. We donate who the conversation is
            // with, never a word of what was said — this is what keeps E2EE and
            // supervised DMs out of the system index.
            content: nil,
            // A group DM is presented by its group name; a 1:1 is presented by
            // its single recipient, so it gets no group name at all.
            speakableGroupName: conversation.isGroup
                ? INSpeakableString(spokenPhrase: conversation.title)
                : nil,
            conversationIdentifier: conversation.channelId,
            serviceName: "Zekktris",
            sender: nil,
            attachments: nil
        )
        // The group name needs its own thumbnail to render a face; a 1:1 already
        // carries the avatar on its INPerson.
        if conversation.isGroup,
           let first = conversation.recipients.first,
           let image = images[first.id] {
            intent.setImage(image, forParameterNamed: \INSendMessageIntent.speakableGroupName)
        }

        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .outgoing
        // ONE live interaction per conversation: a donation with an existing
        // identifier REPLACES the previous one, so reopening a DM re-ranks the
        // suggestion instead of piling duplicate rows into the index.
        interaction.identifier = "zk.dm.\(conversation.channelId)"
        // Deleted wholesale by `deleteConversation(_:)`.
        interaction.groupIdentifier = conversation.channelId
        // Last look before the write.
        guard generation == epoch, !revoked.contains(conversation.channelId) else { return }
        // Best-effort: a rejected donation only costs us a share suggestion, and
        // there is nothing useful to tell the user about it.
        try? await interaction.donate()
        // Backstop for the final sliver of the race: `donate()` itself suspends,
        // so a sign-out can land between the check above and the write landing.
        // Undo it — the asymmetry is deliberate. Losing a donation on a live
        // session is cosmetic; keeping one on a signed-out session leaks a
        // contact's name and face into every other app's share sheet, where
        // nothing removes it until some later sign-out.
        if generation != epoch || revoked.contains(conversation.channelId) {
            try? await INInteraction.delete(with: conversation.channelId)
        }
    }

    /// Avatar bytes for a donation: fetched once, downsampled hard. The share
    /// sheet draws these at thumbnail size, and the payload is copied into the
    /// system index — shipping a multi-hundred-KB original would be wasteful and
    /// can get the donation dropped.
    private static func avatarData(_ url: URL?) async -> Data? {
        guard let url else { return nil }
        if let cached = avatarCache[url] { return cached }
        guard let raw = await RetryingImage.loadData(url, attempts: 2) else { return nil }
        // Decode + re-encode off the main actor (same reasoning as the message
        // image path: a bare UIImage(data:) defers the decode to draw time).
        let small: Data? = await Task.detached(priority: .utility) {
            ImageDownsampler.decode(raw, maxPixels: 128)?.jpegData(compressionQuality: 0.8)
        }.value
        guard let small else { return nil }
        if avatarCache.count >= avatarCacheLimit { avatarCache.removeAll() }
        avatarCache[url] = small
        return small
    }
}
