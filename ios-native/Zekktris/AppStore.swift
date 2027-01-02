import Foundation
import SwiftUI
import UIKit
import UserNotifications
import Photos
import WidgetKit
import os

/// Diagnostic log for the 1:1 call ring path. Visible in Console.app
/// (filter subsystem com.zekktris.native, category "calls") even when the
/// app runs outside Xcode — used to pin where an incoming ring is dropped.
private let callLog = Logger(subsystem: "com.zekktris.native", category: "calls")

/// Upload-preparation log — before/after byte counts for every picked photo or
/// video, plus any video export that fell back to the original. Visible in
/// Console.app (subsystem com.zekktris.native, category "media") so the storage
/// win can be confirmed on a real device without instrumenting the server.
/// Sizes only; no filenames, no pixels, nothing derived from message content.
private let mediaLog = Logger(subsystem: "com.zekktris.native", category: "media")

/// Small haptic helpers. Centralized so message/poke feedback is consistent.
enum Haptics {
    /// 2–3 quick taps for an incoming message from someone else.
    @MainActor static func incomingMessage() {
        let gen = UIImpactFeedbackGenerator(style: .medium)
        gen.prepare()
        for i in 0..<3 {
            DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * 0.16) {
                gen.impactOccurred()
            }
        }
    }

    /// A single firm tap when a poke arrives.
    @MainActor static func poke() {
        let gen = UIImpactFeedbackGenerator(style: .heavy)
        gen.prepare()
        gen.impactOccurred()
    }

    /// A light tap — used for push-to-talk press/release feedback.
    @MainActor static func light() {
        let gen = UIImpactFeedbackGenerator(style: .light)
        gen.prepare()
        gen.impactOccurred()
    }
}

/// Saves images to the Photos library via PhotoKit with an explicit add-only
/// authorization request. The old `UIImageWriteToSavedPhotosAlbum` silently
/// no-ops when add-only access hasn't been granted yet (and offers no error
/// callback) — that's why received photos sometimes never appeared in the
/// gallery. This mirrors the working video-save path.
enum PhotoSaver {
    /// Save raw image bytes verbatim — preserves the original format/quality
    /// (incl. animated GIFs). Preferred whenever we already hold the Data.
    @discardableResult
    static func save(data: Data) async -> Bool {
        guard await ensureAddAccess() else { return false }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.forAsset().addResource(with: .photo, data: data, options: nil)
            }
            return true
        } catch {
            // addResource(.photo) only accepts JPEG/PNG/GIF/HEIC. Non-E2EE
            // images are server-compressed to WEBP, which it rejects — that's
            // why those saves silently failed. Fall back to a decoded UIImage
            // (iOS decodes WebP), which re-encodes to a Photos-native format.
            if let img = UIImage(data: data) { return await save(img) }
            return false
        }
    }

    /// Save a decoded UIImage (used when only an in-memory image is available,
    /// e.g. an already-decrypted E2EE page).
    @discardableResult
    static func save(_ image: UIImage) async -> Bool {
        guard await ensureAddAccess() else { return false }
        do {
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.creationRequestForAsset(from: image)
            }
            return true
        } catch {
            return false
        }
    }

    private static func ensureAddAccess() async -> Bool {
        if PHPhotoLibrary.authorizationStatus(for: .addOnly) == .notDetermined {
            _ = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        }
        let auth = PHPhotoLibrary.authorizationStatus(for: .addOnly)
        return auth == .authorized || auth == .limited
    }
}

/// A drill-down destination beyond the root channel/DM list.
enum Route: Hashable {
    case messages(Channel)
    case threadList(Channel)
    case voice(Channel)
}

/// What the content column shows at its root: the normal channel/DM list,
/// or the Mentions / Saved views (which keep the server rail visible).
enum RailContent: Equatable {
    case normal
    case mentions
    case saved
}

/// An in-app ringing 1:1 DM call, surfaced from a VOICE_STATE_UPDATE.
struct IncomingCall: Identifiable {
    let id = UUID()
    let channelId: String
    let callerId: String
    let callerName: String
    let channel: Channel
}

/// A poke that just arrived — the transient top banner shown on the phone
/// (the watch gets the big-emoji flash instead). Purely a nudge: what
/// outlives it is the DM's pending poke (AppStore.pendingPokes).
struct PokeBanner: Identifiable, Equatable {
    let id = UUID()
    let emoji: String
    let name: String
    /// The DM channel the poke arrived on — tap the banner to open the sender.
    let channelId: String
    /// poke|heart|wave|like|fire — tap the emoji to send the SAME one back.
    let pokeType: String
}

/// An achievement that just unlocked — the transient top celebration banner
/// shown on the phone (mirrors the poke banner). Purely a nudge; the badge
/// itself lives in the achievements gallery.
struct AchievementBanner: Identifiable, Equatable {
    let id = UUID()
    let achievementId: String
    let name: String
    let detail: String
}

/// A device-login user code that arrived by deep link and is waiting on the
/// approval screen. Carries ONLY the (public) short code — the deviceCode that
/// actually collects a session never leaves the device that started the
/// request, and nothing here approves anything on its own.
struct PendingDeviceLogin: Identifiable, Equatable {
    let id = UUID()
    let userCode: String
}

/// Holds the live application data — the user's guilds, the selected guild's
/// channels, and the selected channel's messages — and wires the gateway so
/// incoming `MESSAGE_CREATE` events append in real time.
@MainActor
final class AppStore: ObservableObject {
    @Published var guilds: [Guild] = []
    /// Locally-collapsed folder ids (per-device, like the web).
    @Published var collapsedFolders: Set<String> = Set(UserDefaults.standard.stringArray(forKey: "zk.collapsedFolders") ?? [])
    func toggleFolderCollapsed(_ id: String) {
        if collapsedFolders.contains(id) { collapsedFolders.remove(id) } else { collapsedFolders.insert(id) }
        UserDefaults.standard.set(Array(collapsedFolders), forKey: "zk.collapsedFolders")
    }

    /// Active full-page rail destination (Discover / Admin / Settings…).
    /// Hosted inline on iPad/Mac (rail stays visible), full-screen on iPhone.
    @Published var railPage: RailPage? {
        // It covered the open chat, which can be read again. (Not at once:
        // whoever closes it may be on their way to another chat.)
        didSet { if railPage == nil, oldValue != nil { Task { resumeReading() } } }
    }

    /// Open a rail page; tapping its icon again closes it (the wide
    /// layout's exit affordance — the back chevron is phone-only).
    func toggleRailPage(_ page: RailPage) {
        // Close the members drawer too (this rail path bypasses resetStack),
        // so every rail action consistently dismisses it.
        showMembers = false
        railPage = (railPage == page) ? nil : page
    }

    /// Locally-collapsed channel-list categories (per-device, like the web).
    @Published var collapsedCategories: Set<String> = Set(UserDefaults.standard.stringArray(forKey: "zk.collapsedCategories") ?? [])
    func toggleCategoryCollapsed(_ id: String) {
        if collapsedCategories.contains(id) { collapsedCategories.remove(id) } else { collapsedCategories.insert(id) }
        UserDefaults.standard.set(Array(collapsedCategories), forKey: "zk.collapsedCategories")
    }
    /// True only while bumpChannelLastMessage updates a channel's lastMessageId.
    /// That's not a sort key and doesn't affect <#channel> mention labels, so the
    /// didSet skips the O(n log n) re-sort AND the mentionContextVersion bump —
    /// the bump would otherwise re-render every open message row on EVERY inbound
    /// message in ANY channel (it's part of MessageRowData's Equatable key).
    private var bumpingLastMessage = false
    @Published var channels: [Channel] = [] {
        // Memoize the position-sorted order so the channel list doesn't re-sort
        // on every SwiftUI render. The list derives categories + per-category
        // rows from `sortedChannels`, each of which used to re-run this O(n log n)
        // sort — so a content-heavy server re-sorted ~once per category on every
        // state change (presence churn included), the Mac slowdown. Recomputed
        // only when `channels` actually changes.
        didSet {
            if bumpingLastMessage { return } // lastMessageId-only bump (see below)
            sortedChannels = channels.sorted { ChannelMoves.standsBefore(.init($0), .init($1)) }
            // Group the sorted channels once (single order-preserving pass) so
            // the sidebar indexes per-category instead of re-filtering
            // sortedChannels for every category on every render. Same predicates
            // as ChannelListView's sortedCategories / uncategorizedChannels /
            // channels(in:).
            var cats: [Channel] = []
            var uncat: [Channel] = []
            var byParent: [String: [Channel]] = [:]
            for c in sortedChannels {
                if c.isCategory { cats.append(c); continue }
                if c.isThread { continue }
                if let pid = c.parentId { byParent[pid, default: []].append(c) }
                else { uncat.append(c) }
            }
            categoryChannels = cats
            uncategorizedChannels = uncat
            channelsByCategory = byParent
            // id → Channel for O(1) <#channel> mention-label resolution (was a
            // linear store.channels.first(where:) per mention token per render).
            // All channels incl. categories/threads so any id resolves.
            var byId: [String: Channel] = [:]
            byId.reserveCapacity(channels.count)
            for c in channels { byId[c.id] = c }
            channelById = byId
            // Channel renames feed <#channel> mention labels in message rows.
            mentionContextVersion &+= 1
        }
    }
    /// id → Channel for O(1) mention-label lookup — see the `channels` didSet.
    @Published private(set) var channelById: [String: Channel] = [:]
    /// `channels` pre-sorted by (position, id) — see the didSet on `channels`.
    @Published private(set) var sortedChannels: [Channel] = []
    /// Sidebar groupings derived once in the `channels` didSet (single pass) so
    /// ChannelListView indexes into them instead of re-filtering sortedChannels
    /// per category on every render.
    @Published private(set) var categoryChannels: [Channel] = []
    @Published private(set) var uncategorizedChannels: [Channel] = []
    @Published private(set) var channelsByCategory: [String: [Channel]] = [:]
    @Published var messages: [Message] = [] {
        didSet {
            messagesVersion &+= 1
            if !suppressIndexRebuild { rebuildMessageIndex() }
        }
    }
    /// Bumped on EVERY change to `messages`, in-place row edits included. The
    /// message list memoizes its per-row passes (header and divider flags,
    /// read-receipt anchors) on it: the list re-renders on any change to any
    /// of this store's published properties, and rebuilding those for every
    /// row on a typing burst or a presence flush is wasted work at 120Hz.
    /// Not @Published — it only ever changes together with `messages`.
    private(set) var messagesVersion = 0
    /// id → Message lookup kept in lockstep with `messages`. Whole-array
    /// assignments/insert/remove rebuild it (didSet); in-place single-element
    /// subscript writes go through `mutateMessage(at:)`, which patches only the
    /// touched id — avoiding an O(N) rebuild per reaction/receipt/poll/pin.
    private var messagesById: [String: Message] = [:]
    private var suppressIndexRebuild = false

    private func rebuildMessageIndex() {
        var idx = [String: Message](minimumCapacity: messages.count)
        // first(where:) returns the FIRST match; preserve that by not
        // overwriting an id already inserted from an earlier element.
        for m in messages where idx[m.id] == nil { idx[m.id] = m }
        messagesById = idx
    }

    /// Mutate one already-present message in place WITHOUT a full index rebuild.
    /// The element's id is unchanged, so it maps to the same slot — the
    /// first-occurrence invariant holds. The @Published republish still fires
    /// (SwiftUI sees the array write) exactly as before.
    private func mutateMessage(at idx: Int, _ body: (inout Message) -> Void) {
        suppressIndexRebuild = true
        body(&messages[idx])
        suppressIndexRebuild = false
        messagesById[messages[idx].id] = messages[idx]
    }
    /// Per-channel snapshot of the last-viewed message list, keyed by channel id.
    /// Seeds `messages` synchronously on reopen so a revisited conversation paints
    /// instantly while loadMessages refreshes in the background. Not @Published
    /// (views read `messages`, never this); per-session, cleared on stop().
    private var messageCache: [String: [Message]] = [:]
    /// Channel-id recency for messageCache, most-recent last. Bounds the cache
    /// to MESSAGE_CACHE_MAX channels so a long session that visits hundreds of
    /// conversations doesn't grow the cache without limit (each entry is up to
    /// 100 Message structs). The selected channel is never evicted.
    private var messageCacheLRU: [String] = []
    private let messageCacheMax = 48
    /// Conversations whose loaded rows (the open one's `messages`, a closed
    /// one's messageCache entry) may stop short of the server's newest: a
    /// fresh READY replays nothing missed while the socket was down, so it
    /// marks every conversation loaded before it, and a jump open (a
    /// mention, an older notification) marks the window it loads around
    /// that message, until a latest-window fetch sent after it
    /// (loadMessages, refreshOpenChannelLatest) tops that one up. A removed
    /// row never moves a marked conversation's lastMessageId back
    /// (rollBackLastMessage). Mirrors Android's tailGapped.
    private var tailGappedChannelIds: Set<String> = []
    /// Counts the READYs that marked tailGappedChannelIds, so a fetch sent
    /// before the latest one can't clear a mark it doesn't cover.
    private var tailGapEpoch = 0
    /// True for the single render in which we open a channel we already have
    /// cached — lets MainView skip the route cross-fade so a cached open POPS
    /// instead of fading. Set in selectChannel before the push, reset in openChannel.
    @Published var openingCachedChannel = false

    @Published var selectedGuild: Guild?
    @Published var selectedChannel: Channel?

    /// A poke just arrived — drives the transient top banner (foreground only).
    /// The watch gets the big-emoji flash; the phone shows this small banner.
    @Published var pokeBanner: PokeBanner?

    /// The poke waiting for an answer in each 1:1 DM, by channel id: what the
    /// DM row's badge, the pokes strip atop the DM list, the bar under the DM
    /// header, the poke button's dot, the rail's DM-tile badge and Mentions'
    /// Pokes section show.
    ///
    /// The banner above lasts eight seconds, so a poke sent while the phone
    /// was in a pocket needs a trace that outlives it. On a server with READY
    /// features.poke_state (pokeStateEnabled) this is the server's own
    /// pending state: seeded from the DM list (`pendingPoke`), a new poke
    /// from POKE, kept in step with our other devices by POKE_STATE. Opening
    /// the DM only marks it seen; poking back, sending a message there or
    /// dismissing it (×) answers it. An older server keeps nothing: entries
    /// come from the live POKE and clear when the DM is opened, as the pill
    /// always did. Never persisted: the DM list brings back whatever is still
    /// pending. The rules are in PendingPokes.swift.
    @Published private(set) var pendingPokes: [String: PendingPoke] = [:]
    /// The server keeps pending pokes (READY features.poke_state).
    @Published private(set) var pokeStateEnabled = false
    /// READY features.send_attempts: a repeated nonce is answered with the
    /// message the first try stored, and each try's attemptId comes back on
    /// the echo of a message it stored. Only then does the composer repeat a
    /// failed attachment send's nonce (ComposerResend): a cancelled try is
    /// then known by its attemptId. An older server stores every try anew
    /// and echoes no attemptId — there a cancel matches its echo by nonce,
    /// so each try needs one of its own. Seeded at start from what this
    /// server's last READY said (sendAttemptsKey), so a send before this
    /// connection's READY — a share finished from the app on a cold launch —
    /// still repeats its nonce; each READY corrects it.
    private(set) var sendAttemptsEnabled = false
    /// Where READY's send_attempts is kept between launches: per server, as
    /// features are the server's (Config.serverOrigin).
    private static var sendAttemptsKey: String { "zk.sendAttempts." + Config.serverOrigin }
    /// Bumped by every change to pendingPokes that isn't a DM-list fetch,
    /// with the DM it touched in pokeChangedAt, so a list fetched before
    /// that change can't undo it (PendingPokes.hydrated).
    private var pokeChangeSeq = 0
    private var pokeChangedAt: [String: Int] = [:]
    /// DMs whose Poke back is in flight, so a second tap on the strip, the
    /// bar or the banner can't send a second poke.
    @Published private(set) var pokeBackInFlight: Set<String> = []
    /// DMs whose poke is being marked seen (notePokeDMOpened).
    private var pokeSeenInFlight: Set<String> = []
    /// The poke whose emoji rises through the open chat (PokeBalloons.swift).
    @Published private(set) var risingPoke: RisingPoke?
    /// The pokes whose emoji has risen: once for each.
    private var risenPokes: Set<String> = []
    /// When somebody last poked in a DM, they or we: its pet shakes.
    @Published private(set) var petShakes: [String: Date] = [:]
    /// A finger drags the chat's pet or wipes over hidden words: that isn't
    /// the swipe back. Read by that gesture, so nothing has to be drawn anew
    /// for it.
    var fingerIsTaken = false
    /// Poke ids the open DM's history listed as unseen since it was opened:
    /// what the poke popover marks "New" (pokeHistory). Every GET …/pokes
    /// marks them all seen on the server, and opening the DM already sends one
    /// (notePokeDMOpened), so the popover's own fetch only ever saw them seen
    /// and the dot never showed for the poke that was waiting. Emptied when
    /// another conversation opens or the open one is left.
    private var pokesUnseenAtOpen: [String: Set<String>] = [:]

    /// An achievement just unlocked — drives the transient top celebration
    /// banner (foreground only). Set by the ACHIEVEMENT_UNLOCK gateway event.
    @Published var achievementBanner: AchievementBanner?

    /// A `zekktris://device-login?code=…` link arrived — RootView presents the
    /// approval screen for it. Set ONLY by handleDeepLink; it carries a code to
    /// look up, never a decision. Cleared when the sheet closes.
    @Published var pendingDeviceLogin: PendingDeviceLogin?

    /// Direct-message channels for the current user.
    @Published var dms: [Channel] = []
    /// When the DM lists may go to the watch (WatchListGate): not before
    /// `dms` has loaded in this session, when an empty `dms` means "not loaded
    /// yet" rather than "no DMs" and an empty list would wipe the watch's
    /// copies and keys; and as EMPTY from a sign-out until the next account's
    /// DMs load. Its sign-out flag is saved, so a relaunch in between still
    /// says "empty".
    private var watchLists = WatchListGate(cleared: UserDefaults.standard.bool(forKey: AppStore.watchListsClearedKey)) {
        didSet {
            guard watchLists.cleared != oldValue.cleared else { return }
            UserDefaults.standard.set(watchLists.cleared, forKey: Self.watchListsClearedKey)
        }
    }
    private static let watchListsClearedKey = "zk.watchListsCleared"
    /// Whether `dms` has been fetched since this session began.
    var dmsLoadedOnce: Bool { watchLists.loaded }
    /// Bumped by every sign-out (stop). A fetch that started before it ends
    /// with a different value, and its answer belongs to the session that
    /// ended: it must not be shown, or reach the watch.
    private var sessionEpoch: Int { watchLists.epoch }
    @Published var relationships: [Relationship] = []
    /// Personal DM nicknames: [targetUserId: nickname]. Viewer-private labels
    /// shown in place of a user's name in direct messages only. Hydrated at
    /// login (like relationships) and applied wherever a DM peer renders.
    @Published var dmNicknames: [String: String] = [:]
    @Published var loadingRelationships = false
    @Published var mentions: [Mention] = []
    @Published var loadingMentions = false
    @Published var discoverable: [DiscoverableGuild] = []
    @Published var loadingDiscoverable = false
    @Published var adminStats: AdminStats?
    @Published var loadingAdminStats = false
    @Published var adminUsers: [AdminUser] = []
    @Published var loadingAdminUsers = false
    @Published var adminGuilds: [AdminGuild] = []
    @Published var loadingAdminGuilds = false
    @Published var guildStickers: [Sticker] = []
    @Published var guildEmojis: [GuildEmoji] = [] {
        // Keep the name→emoji lookup in sync here (cheap, only when the emoji
        // list actually changes) instead of rebuilding the dictionary on every
        // read — emojiByName is hit per message + per reaction during render.
        didSet {
            emojiByName = Dictionary(
                guildEmojis.map { ($0.name, $0) }, uniquingKeysWith: { _, latest in latest }
            )
            emojiCatalogVersion &+= 1
        }
    }
    @Published var emojiImages: [String: UIImage] = [:] {
        // Custom-emoji renders fill this dict ASYNCHRONOUSLY after first use.
        // Bump the catalog version so value-type message rows (which read
        // emojiImage(for:) through a non-observing plain store ref) re-render
        // when an image finally arrives — otherwise a row that doesn't
        // otherwise change would keep showing the literal `:name:` text.
        didSet { emojiCatalogVersion &+= 1 }
    }
    private var emojiInFlight: Set<String> = []
    @Published var channelWebhooks: [Webhook] = []
    @Published var loadingWebhooks = false
    @Published var scheduledMessages: [ScheduledMessage] = []
    @Published var loadingScheduled = false
    @Published var channelOverrides: [PermissionOverride] = []
    @Published var loadingOverrides = false
    @Published var selfAssignableRoles: [Role] = []
    @Published var loadingSelfRoles = false
    @Published var reactionRoles: [ReactionRoleMapping] = []
    @Published var loadingReactionRoles = false
    @Published var events: [ScheduledEvent] = []
    @Published var loadingEvents = false
    @Published var eventAttendees: [EventRsvp] = []
    @Published var loadingAttendees = false
    @Published var myEvents: [MyEvent] = []
    @Published var loadingMyEvents = false
    @Published var switcherChannels: [Channel] = []
    @Published var loadingSwitcher = false

    /// Resolve a `:name:` token to a guild emoji. Cached from `guildEmojis`
    /// (kept current by its didSet) rather than rebuilt on each access.
    @Published private(set) var emojiByName: [String: GuildEmoji] = [:]

    /// What of it counts in the open chat: nothing in a direct one. The server
    /// somebody came from stays `selectedGuild` there, and its list loaded.
    var chatEmojis: [GuildEmoji] { isDirectChatOpen ? [] : guildEmojis }
    var chatEmojiByName: [String: GuildEmoji] { isDirectChatOpen ? [:] : emojiByName }
    private var isDirectChatOpen: Bool { selectedChannel.map { $0.guildId == nil } ?? false }

    /// Monotonic change signals for state that value-type message rows resolve
    /// at RENDER time (through a non-observing plain store ref) rather than
    /// snapshotting field-by-field. MessageRow reads the emoji catalog
    /// (emojiByName/emojiImage) and the mention name maps (channels/roles/
    /// members) lazily; bumping these in the relevant didSet lets a row's
    /// Equatable data differ so it re-renders when those maps change, without
    /// the row having to observe the whole store. See MessageRowData.
    @Published private(set) var emojiCatalogVersion = 0
    @Published private(set) var mentionContextVersion = 0

    /// Active theme id (matches the web `THEMES` ids). Persisted in
    /// UserDefaults; setting it via `setTheme` re-renders the UI.
    @Published var themeId: String = UserDefaults.standard.string(forKey: "zk.theme") ?? "default"

    /// Process-wide reference so the PushKit VoIP handler can connect the
    /// gateway from a background launch (no SwiftUI scene exists then). Weak so
    /// it never keeps the store alive on its own.
    static weak var shared: AppStore?

    init() {
        // Apply the saved theme before the first render so there's no flash
        // of the default palette on launch.
        Theme.current = ThemePalette.palette(for: themeId)
        // The share sheet draws itself in the app's theme (WidgetBridge
        // .themeKey); a theme picked before it read one is published here.
        WidgetBridge.publishTheme(themeId)
        // Share Suggestions are switched off (see `ShareSuggestions
        // .donationsEnabled`), but a build that shipped with them ON may have
        // written contacts into this device's system share/Siri index — turning
        // donation off removes none of them. One-shot per install, then a single
        // UserDefaults read on every launch after.
        ShareSuggestions.purgeLegacyDonationsIfNeeded()
        wireCallKit()
        wirePushRouting()
        api.onEncryptionNews = { [weak self] in
            Task { @MainActor in self?.encryptionIsNews() }
        }
        api.onUpdateNeeded = { [weak self] update in
            Task { @MainActor in
                // Said once: everything that is refused for it says it again.
                guard let self, !self.updateSaid else { return }
                self.updateSaid = true
                self.updateNeeded = update
            }
        }
        Self.shared = self
    }

    /// CallKit → store: the system call screen's Answer/End/Mute drive the
    /// same paths as the in-app buttons. Also the call-level events VoiceManager
    /// raises itself (LiveKit dropping the call, a forced mic mute).
    private func wireCallKit() {
        CallManager.shared.onAnswer = { [weak self] channelId in
            guard let self else { return }
            // Do NOT report the CallKit call ended here. Reporting ended on
            // answer (it used reason .declinedElsewhere) tore down the
            // AVAudioSession CallKit had just activated, leaving the answered
            // call with no audio. The CallKit call now stays active for the
            // call's lifetime; CallManager gates the LiveKit audio engine off
            // until CallKit's didActivate fires (see CallManager). Hangup
            // still flows through onEnd → leaveCurrentVoice → callEnded.
            // Go straight through openVoice — the SAME path the in-app Answer
            // button uses — so a CallKit answer behaves identically to an
            // in-app answer (which works for E2EE calls). A previous guard
            // ended the CallKit call when the E2EE key wasn't immediately
            // available; that made E2EE calls UN-answerable from the lock
            // screen (the app opened but nothing connected). openVoice reads
            // the key (keychain, AfterFirstUnlock — readable here) at connect
            // time, exactly like the in-app path.
            if let call = self.incomingCall, call.channelId == channelId {
                self.answer(call.channel)
            } else if let dm = self.dms.first(where: { $0.id == channelId }) {
                // Answered from a notification before the gateway ring
                // arrived — join directly.
                self.answer(dm)
            } else {
                // Cold start: a VoIP push relaunched the app and the user
                // answered from the lock screen before the gateway ring
                // (incomingCall) or the DM list (dms) were ready. Without
                // this the CallKit UI dismissed and nothing joined — the
                // caller kept ringing into a dead end. Load DMs once and
                // join. Mirrors handleIncomingCall's loadDMs-and-retry.
                self.rings.answering = channelId
                Task { [weak self] in
                    guard let self else { return }
                    await self.loadDMs()
                    guard self.rings.answering == channelId else { return }
                    if let dm = self.dms.first(where: { $0.id == channelId }) {
                        self.answer(dm)
                    } else {
                        // We answered system-side but cannot resolve the DM (the
                        // loadDMs failed on a waking radio, or the channel is
                        // gone). Silently returning left the CallKit call
                        // "connected" with NOTHING behind it — the system call
                        // screen stays up forever, tapping through reaches no
                        // call, and the caller rings into a dead end. End it
                        // instead so both sides get a clean result.
                        CallManager.shared.endFromApp(channelId: channelId)
                    }
                }
            }
        }
        CallManager.shared.onEnd = { [weak self] channelId in
            guard let self else { return }
            // Also one the store knows nothing of yet: declined on the lock
            // screen before the app was connected.
            let token = CallManager.shared.declineToken(for: channelId)
            Task { await self.decline(channelId, token: token) }
        }
        CallManager.shared.onRingTimeout = { [weak self] channelId in
            guard let self, self.voiceChannelId != channelId else { return }
            // The ring expired unanswered. CallKit has already dismissed its own
            // call; clear OUR ringing UI (which otherwise kept the overlay and
            // ringtone going indefinitely) and decline server-side so the caller
            // stops ringing into a dead end.
            let token = CallManager.shared.declineToken(for: channelId)
            Task { await self.decline(channelId, token: token) }
        }
        CallManager.shared.onSetMuted = { [weak self] muted in
            guard let self else { return }
            callLog.info("CallKit set muted=\(muted)")
            // SET the state CallKit asked for. This used to compare isMuted
            // and then TOGGLE, but isMuted only changed after the await, so
            // two actions in a row (CallKit's echo, an iOS 17+ burst) both saw
            // the old value and the mic ended up wherever the race left it.
            // The server only hears about a real change.
            Task {
                if await self.voice.setMuted(muted) {
                    guard let id = self.voiceChannelId else { return }
                    await self.api.updateVoiceState(channelId: id, selfMute: self.serverSelfMute, selfDeaf: nil)
                } else if self.voice.isMuted != muted, VoiceManager.callAudioActive,
                          let id = self.voiceChannelId {
                    // Refused (an unmute while deafened) or LiveKit failed it.
                    // CallManager has already recorded CallKit's new state, so
                    // without this the lock screen / AirPods and the app would
                    // disagree until the next real change: push the app's
                    // actual state back to CallKit (its echo is filtered;
                    // push-to-talk is left alone, as in reportMuteToCallKit).
                    // Only with a live session (connecting, connected or
                    // reconnecting): before the Room exists the refusal is not
                    // a "no", and performConnect starts the call muted from
                    // CallKit's state instead.
                    self.reportMuteToCallKit(channelId: id)
                }
            }
        }
        CallManager.shared.onAudioActivated = { [weak self] in
            guard let self else { return }
            // CallKit just activated the session — make sure the mic is
            // actually capturing on it (the room connected with the engine
            // gated, so the initial publish may not have started capture).
            Task { await self.voice.ensureMicEnabled() }
        }
        voice.onConnectionLost = { [weak self] takenOver, lostChannelId in
            // Only the channel whose Room died. During a switch joinVoice has
            // already pointed voiceChannelId at the new channel while the old
            // Room is still VoiceManager's, and hanging up "whatever is current"
            // ended the call being joined (e.g. one just answered from the lock
            // screen while guild voice was reconnecting). Stage Rooms carry no
            // tag.
            guard let self else { return }
            guard let lostChannelId else {
                Task { if takenOver { await self.leaveStage(notifyServer: false) } else { await self.refreshStage() } }
                return
            }
            guard self.voiceChannelId == lostChannelId else { return }
            callLog.info("LiveKit ended the call itself (takenOver=\(takenOver)); hanging up")
            // LiveKit gave up (reconnects exhausted, signalling ping timed
            // out), or the server removed us and no gateway update followed
            // (see VoiceManager.room(_:didDisconnectWithError:); a move or a
            // kick is otherwise left to VOICE_STATE_UPDATE). Hang up properly
            // instead of leaving a dead call on screen: this ends the CallKit
            // call and tells the server, so the peer's 1:1 auto-end fires too.
            // When another of our devices took the call over, only tear down
            // locally: the server's voice state is that device's now, and a
            // leave would drop it.
            Task {
                // A join replacing the dead Room may have claimed the slot since.
                guard self.voiceChannelId == lostChannelId else { return }
                // An own "left" for this channel means the server already dropped our row
                // there (kick, decline, channel delete). The leave is per user, so sending
                // one now could only remove a state another of our devices has created
                // since. A move we couldn't follow sends no such "left" and still needs the
                // leave for its new row.
                let notify = !takenOver && self.ownLeftChannelId != lostChannelId
                await self.leaveCurrentVoice(notifyServer: notify, hangupCue: false)
            }
        }
        voice.onRemovedByServer = { [weak self] removedChannelId in
            // The server removed us from the channel we're in. If our state
            // already names another channel, that move's broadcast landed
            // first and, lacking `moved` (a server older than the flag), was
            // skipped: follow it now. A `moved` one was followed on arrival,
            // and its removal can still land before that rejoin disconnects.
            guard let self else { return }
            guard let removedChannelId else { Task { await self.refreshStage() }; return }
            guard self.voiceChannelId == removedChannelId,
                  let me = self.currentUserId, let vs = self.voiceStatesByUser[me],
                  vs.moved != true else { return }
            self.handleVoiceSelfMove(vs)
        }
        voice.onMuteChangedInternally = { [weak self] muted in
            // A failed mic publish muted us, a retry recovered it, or the call
            // started muted for a CallKit mute pressed while it was joining.
            // Mirror it into the server's selfMute so the peer's mute icon
            // tells the truth (the join always records us unmuted).
            guard let self, let id = self.voiceChannelId else { return }
            Task { await self.api.updateVoiceState(channelId: id, selfMute: muted, selfDeaf: nil) }
        }
        // The caller's ringback follows the Room (rings only once it is up,
        // stops on a failure) and deafen.
        voice.onStateChange = { [weak self] in
            self?.updateRingback()
            self?.callChanged()
        }
        // LiveKit's word that the callee is in the Room: the backup stop for a
        // ringback whose "answered" VOICE_STATE_UPDATE was lost.
        voice.onRemoteParticipantSeen = { [weak self] userId in
            guard let self, userId != self.currentUserId, let cid = self.voiceChannelId else { return }
            if self.ringOutPeerSeenChannelId != cid { self.ringOutPeerSeenChannelId = cid }
            self.updateRingback()
        }
        NotificationDelegate.shared.visibleChannelId = { [weak self] in
            self?.selectedChannel?.id
        }
    }

    /// Notification taps / call actions → store navigation.
    private func wirePushRouting() {
        NotificationCenter.default.addObserver(
            forName: .zkOpenChannel, object: nil, queue: .main
        ) { [weak self] note in
            guard let dict = note.object as? [String: Any],
                  let channelId = dict["channelId"] as? String else { return }
            let autojoin = (dict["autojoin"] as? Bool) ?? false
            let messageId = dict["messageId"] as? String
            let consumeShare = (dict["consumeShare"] as? Bool) ?? false
            Task { @MainActor in
                guard let self else { return }
                // A share upload's "Couldn't send": the share it says is
                // waiting goes into that composer — consumeStagedShare opens
                // the conversation itself. Nothing waiting any more (already
                // picked up), or not signed in yet (sign-in picks it up):
                // just open the conversation.
                if consumeShare, self.currentUserId != nil, self.consumeStagedShare() { return }
                self.openFromPush(channelId: channelId, messageId: messageId, autojoin: autojoin)
            }
        }
        NotificationCenter.default.addObserver(
            forName: .zkShareRestaged, object: nil, queue: .main
        ) { [weak self] note in
            guard let channelId = note.object as? String else { return }
            Task { @MainActor in
                // The failed share's conversation is the one on screen: put
                // it back in this composer now, and say why it's there (also
                // without notification permission). Its "Couldn't send"
                // banner then stays away (NotificationDelegate: nothing
                // staged). Anywhere else, or locked, the banner shows, and
                // its tap brings the share.
                guard let self, self.currentUserId != nil, self.readsCountAsSeen,
                      self.isShowingMessages(ofChannelId: channelId) else { return }
                if self.consumeStagedShare() {
                    self.errorText = "Your share couldn't be sent, so it's back in the composer. Send it again from here."
                }
            }
        }
        NotificationCenter.default.addObserver(
            forName: .zkAnswerCall, object: nil, queue: .main
        ) { note in
            guard let channelId = note.object as? String else { return }
            Task { @MainActor in CallManager.shared.answerFromApp(channelId: channelId) }
        }
    }

    /// Debounce so a notification tap and the scenePhase .active handler —
    /// which fire within the same wake — don't tear the socket down twice.
    private var lastForegroundReconnectAt: Date = .distantPast

    /// foregroundReconnect(), debounced (1.5s). Safe to call from every wake
    /// signal; only the first caller in the window does the work.
    func foregroundReconnectDebounced() {
        guard Date().timeIntervalSince(lastForegroundReconnectAt) > 1.5 else { return }
        lastForegroundReconnectAt = Date()
        foregroundReconnect()
    }

    /// Navigate to a channel from a notification tap; loads DMs first when
    /// the target isn't in memory yet (cold launch). Also opens the
    /// conversation a share was sent to (consumeStagedShare), which can be a
    /// DM, a group DM or a guild channel. `onUnresolved` runs (on the main
    /// actor) when the channel can't be found at all — deleted, no longer
    /// visible to us, or the fetch failed. A share passes `reviveSocket:
    /// false`: it is consumed from the .active transition or right after
    /// store.start, which already (re)connect.
    func openFromPush(
        channelId: String, messageId: String?, autojoin: Bool,
        reviveSocket: Bool = true,
        onUnresolved: (() -> Void)? = nil
    ) {
        // A notification tap IS a foreground wake — but it can race the
        // scenePhase .active transition (navigation runs first on some paths),
        // and the tapped conversation must not depend on that ordering. Revive
        // the socket + run the full REST resync NOW so the chat we're about to
        // open loads fresh and the next send has a live session behind it.
        if reviveSocket { foregroundReconnectDebounced() }
        func open(_ ch: Channel) {
            // MUST be read BEFORE showDMs(): that call nils `selectedChannel`, so
            // reading this after it made `alreadyOpen` unconditionally FALSE for
            // every DM. The whole alreadyOpen branch below was therefore dead code
            // on the exact path it was written for — which is why this bug
            // survived several rounds of fixes aimed squarely at it.
            var alreadyOpen = selectedChannel?.id == ch.id
            if ch.isDM { showDMs(preservingSelection: alreadyOpen) }
            if autojoin { openVoice(ch); return }
            // Selected is not the same as on screen: Mentions resets the stack
            // but keeps selectedChannel, and a rail page can cover the list.
            // Treating that as open set an anchor nothing consumed and never
            // navigated (the same bug as openMention's). Uncover a list that is
            // merely covered; otherwise close it and take the full open below.
            if alreadyOpen, !isShowingMessages(of: ch) {
                if case .messages(let c)? = stack.last, c.id == ch.id {
                    railPage = nil
                    railContent = .normal
                } else {
                    leaveOpenConversation()
                    alreadyOpen = false
                }
            }
            if !alreadyOpen {
                // A compact rail page (Discover, Admin…) is a full-screen cover:
                // a channel pushed under it is not on screen — the tap seems to
                // do nothing, and its composer never takes a waiting share
                // (isShowingMessages). showDMs (a DM) and selectGuild (another
                // guild's channel) clear this already; a channel of the guild
                // that is already loaded did not.
                railPage = nil
                railContent = .normal
            }
            if alreadyOpen {
                // Nor does anything mark its poke seen (openChannel does, on a
                // remount): the tapped push is often that very poke.
                markOnScreenPokeSeenIfNeeded()
                // We're already sitting in this conversation, so the view will NOT
                // remount and nothing reloads on its own — this Task is the only
                // thing that fetches. Do exactly ONE latest-window merge.
                //
                // Deliberately NOT also calling loadMessages(): it REPLACES the
                // array while this merges into it, so the two race, and a replace
                // whose fetch fails on a waking radio (the norm right after a push
                // tap) can drop the very rows the merge just brought in. The merge
                // is also non-disruptive — it keeps scroll position and in-flight
                // optimistic sends, which a replace does not.
                //
                // Drop any stale deep-link jump first: refreshOpenChannelLatest
                // bails outright while a jump is pending, and a
                // notification tap means "show me the new message", not "hold my
                // place at an old one".
                pendingJump = nil
                // In a guild, the answer goes back as a reply to it.
                func beginReply(to id: String) {
                    if !ch.isDM, let m = messages.first(where: { $0.id == id }) { replyingTo = m }
                }
                if let id = messageId, messages.contains(where: { $0.id == id }) {
                    // Loaded: shown at once, not after the server's answer.
                    showLoaded(id)
                    beginReply(to: id)
                    Task { await refreshOpenChannelLatest() }
                } else if let id = messageId {
                    replyJumpTo = id
                    Task {
                        // (Nothing to merge into a window that stops short.)
                        await refreshOpenChannelLatest()
                        guard replyJumpTo == id, selectedChannel?.id == ch.id else { return }
                        if messages.contains(where: { $0.id == id }) {
                            showLoaded(id)
                        } else {
                            // Older than what is loaded, or newer: the merge
                            // leaves a reader who is up in the history there
                            // when they missed more than a page. The window
                            // around it, then.
                            pendingJump = (ch.id, id)
                            await loadMessages(ch)
                        }
                        beginReply(to: id)
                    }
                } else {
                    // Sitting in a window around an older message, the merge
                    // is a no-op (it would leave a hole between that window
                    // and the latest page): the present takes its place.
                    Task { openWindowIsGapped ? await loadLatestWindow() : await refreshOpenChannelLatest() }
                }
            } else if let messageId {
                // Not open: loadMessages fetches a window AROUND this id, scrolls
                // to it, and (guild) sets replyingTo once it's loaded. The route
                // genuinely changes here, so the view remounts and .onAppear →
                // openChannel → loadMessages runs.
                pendingJump = (ch.id, messageId)
                if !ch.isDM { pendingReplyMessageId = messageId }
                selectChannel(ch)
            } else {
                selectChannel(ch)
            }
        }
        if let ch = channelInMemory(channelId) { open(ch); return }
        Task {
            if let ch = await reachChannel(channelId) { open(ch) } else { onUnresolved?() }
        }
    }

    private func channelInMemory(_ id: String) -> Channel? {
        dms.first { $0.id == id } ?? channels.first { $0.id == id }
    }

    /// A channel that isn't in memory (`channels` only holds the current
    /// guild's, none on a cold launch): fetched to learn its owning guild,
    /// which is selected. nil if there is none for us, or no answer.
    private func reachChannel(_ id: String) async -> Channel? {
        await loadDMs()
        if let ch = channelInMemory(id) { return ch }
        guard let ch = try? await api.channel(id: id) else { return nil }
        if let gid = ch.guildId, !gid.isEmpty {
            if guilds.isEmpty { await loadGuilds() }
            if let guild = guilds.first(where: { $0.id == gid }) { selectGuild(guild) }
        }
        return ch
    }

    func setTheme(_ id: String) {
        Theme.current = ThemePalette.palette(for: id)
        themeId = id
        UserDefaults.standard.set(id, forKey: "zk.theme")
        WidgetBridge.publishTheme(id)
        applyAppIcon(for: id)
        // The watch draws itself in this theme too (WatchSnapshot.themeId).
        // The context alone: syncWatch() would also reload every widget
        // timeline and re-index Siri, for a change that touches neither.
        WatchSync.shared.sync(watchSnapshot())
    }

    /// Switch the home-screen icon to match the theme's accent scheme. iOS
    /// shows a system alert whenever the icon actually changes; the guard
    /// avoids redundant calls. iOS persists the chosen icon across launches
    /// on its own; reconcileAppIcon re-checks it each time the app comes to
    /// the front.
    private func applyAppIcon(for id: String) {
        guard UIApplication.shared.supportsAlternateIcons else { return }
        let scheme = (id == "default" || id == "oled")
            ? "default" : id.replacingOccurrences(of: "-oled", with: "")
        let iconName: String?
        switch scheme {
        case "sunset": iconName = "IconSunset"
        case "forest": iconName = "IconForest"
        case "crimson": iconName = "IconCrimson"
        case "blossom": iconName = "IconBlossom"
        case "amethyst": iconName = "IconAmethyst"
        default: iconName = nil  // primary AppIcon
        }
        if UIApplication.shared.alternateIconName == iconName { return }
        UIApplication.shared.setAlternateIconName(iconName)
    }

    /// The pending icon check from the app's last trip to the front.
    private var appIconCheck: Task<Void, Never>?

    /// Put the home-screen icon back in step with the theme. The icon is the
    /// only themed pixel in a push (banners, lock screen, Notification
    /// Center), and setTheme sets it only at the moment of a switch, ignoring
    /// failure: a change that didn't land then would leave pushes on the old
    /// family's icon for good. So this runs each time the app comes to the
    /// front, and changes the icon only on a mismatch (applyAppIcon's guard),
    /// so iOS's "You have changed the icon" alert doesn't repeat. A second
    /// after activation, and only if the app is still active then, so the
    /// change and its alert land on a settled app rather than mid-transition.
    private func reconcileAppIcon() {
        appIconCheck?.cancel()
        appIconCheck = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard let self, !Task.isCancelled,
                  UIApplication.shared.applicationState == .active else { return }
            self.applyAppIcon(for: self.themeId)
        }
    }

    @Published var family: FamilySummary?
    /// Whoever has a guardian can't take a block back; the server refuses it too.
    var mayUnblock: Bool { family?.supervisedBy.isEmpty ?? true }
    @Published var loadingFamily = false
    /// Per-child restriction settings (childId → restrictions), loaded when a
    /// parent opens a child's controls.
    @Published var childRestrictions: [String: ChildRestrictions] = [:]
    @Published var members: [String: GuildMember] = [:] {
        // Member names feed <@user> mention labels in message rows. (Presence
        // does NOT live here — it's in `presence` — so this didSet does not
        // fire on per-second status churn, only on real member changes.)
        didSet { mentionContextVersion &+= 1 }
    }
    /// Roles for the selected guild (drives name colors + hoisted sections).
    @Published var roles: [Role] = [] {
        // Role renames feed <@&role> mention labels, and role colors feed name
        // colors, in message rows.
        didSet {
            // id → Role for O(1) <@&role> mention-label resolution (was a linear
            // store.roles.first(where:) per mention token per render).
            var rb: [String: Role] = [:]
            rb.reserveCapacity(roles.count)
            for r in roles { rb[r.id] = r }
            roleById = rb
            mentionContextVersion &+= 1
        }
    }
    /// id → Role for O(1) mention-label lookup — see the `roles` didSet.
    @Published private(set) var roleById: [String: Role] = [:]
    /// When non-nil, a ProfileCard sheet is shown for this user.
    @Published var profileUser: PublicUser?
    /// Drives the guild member-list sheet.
    @Published var showMembers = false
    /// Drives the self-profile / Settings pop-up sheet. Settings presents as a
    /// sheet (like Friends / Saved) instead of a rail page so it reads as a
    /// pop-up over the app rather than a full-screen takeover. Opened from the
    /// rail avatar; closed via the "<" back button (interactive drag-dismiss is
    /// disabled — see the presenter in MainView for the hit-test rationale).
    @Published var showSettingsSheet = false
    /// The message the composer is currently replying to (nil = not replying).
    @Published var replyingTo: Message?
    /// Pinned messages for the open channel + its loading flag.
    @Published var pins: [Message] = []
    @Published var loadingPins = false
    /// When non-nil, a full-screen image viewer is shown.
    @Published var lightbox: LightboxImage?
    /// Saved messages (bookmarks) + which loaded message ids are saved.
    @Published var saved: [SavedMessageItem] = []
    @Published var loadingSaved = false
    @Published var savedIds: Set<String> = []
    /// Live presence map: userId → status ("online"/"idle"/"dnd"/"offline").
    @Published var presence: [String: String] = [:] {
        // A cheap monotonic stamp so views can memoize presence-derived work
        // (e.g. MemberListView.sections) and recompute only when presence
        // actually flushed, not on every unrelated AppStore publish. Plain var
        // (not @Published) — it rides the presence change that already
        // re-evaluates observing views.
        didSet { presenceVersion &+= 1 }
    }
    /// Bumped whenever `presence` flushes. See presence.didSet.
    private(set) var presenceVersion = 0
    /// Coalescing buffer for live PRESENCE_UPDATE events. On a cold-launch READY
    /// burst (and on busy instances) presence is by far the most frequent event;
    /// writing `presence` per-event re-ran the whole MainView body (incl. the
    /// swipe-gesture container) on nearly every frame, dropping the first taps
    /// ("tap 3x to navigate"). We buffer here and flush into `presence` in ONE
    /// mutation on a short debounce — collapsing dozens of rebuilds into a few.
    /// Safe vs the loadDMs presence-merge: the flush applies live state LAST, so
    /// a live event still wins over the REST baseline (see performLoadDMs).
    private var pendingPresence: [String: String] = [:]
    private var presenceFlushScheduled = false
    /// Per-user typing expiry for the *selected* channel (userId → when it lapses).
    @Published var typing: [String: Date] = [:]
    /// True when the DMs surface (rather than a guild) is selected.
    // Default TRUE: DMs is the home screen, so the very first render after
    // launch is already "root-dms". Otherwise the initial inDMs=false →
    // showDMs() flip changed routeKey once at launch, re-identifying the
    // content column (.id(routeKey)) and dropping a tap that landed during the
    // swap. start()/openFromPush/selectGuild still set it as needed.
    @Published var inDMs = true
    @Published var railContent: RailContent = .normal

    /// Navigation drill-down beyond the root list (message views, thread lists).
    @Published var stack: [Route] = []
    /// Threads / posts for the current thread-list route.
    @Published var threadList: [Channel] = []

    /// Voice: connected channel id, the roster of voice states, and flags.
    /// (Each of the didSets below re-decides the caller's ringback: see
    /// updateRingback.)
    @Published var voiceChannelId: String? {
        didSet {
            // A different call (or none): the "peer was here" latch belonged
            // to the one before.
            if voiceChannelId != oldValue { ringOutPeerSeenChannelId = nil }
            updateRingback()
            callChanged()
        }
    }
    @Published var voiceStates: [VoiceState] = []
    /// Global per-user voice presence (every channel, not just the active
    /// call) — powers the participant lists under voice rows in the channel
    /// sidebar, mirroring the web's voiceStatesByUser map.
    @Published var voiceStatesByUser: [String: VoiceState] = [:] {
        didSet { updateRingback() }
    }
    /// True while joinVoice runs — the REST join, then the Room's connect and
    /// mic publish. The ringback waits for it to end: only then has the
    /// server accepted the join (the callee's ring push goes out from inside
    /// it) and the Room is this call's, not the one it replaces.
    @Published var voiceConnecting = false {
        didSet { if voiceConnecting != oldValue { updateRingback() } }
    }
    @Published var voiceTokenMissing = false
    /// Re-entrancy guard: leaveCurrentVoice has many overlapping callers and
    /// must run exactly once per teardown (concurrent Room teardowns crashed
    /// the LiveKit audio worker). Not @Published — internal serialization only.
    private var isLeavingVoice = false
    /// The connected channel an own "left" (channelId nil) arrived for, until an own
    /// state naming that channel again. Non-move removals and another device joining
    /// elsewhere send one; an old server's move never does. The late "left" for the
    /// channel we just switched from is followed by our own state for the new one.
    /// An own "left" for the call ringing out (a decline, a kick) stops the
    /// ringback at once — the eviction re-check in applyVoiceState takes a
    /// round trip before it hangs up.
    private var ownLeftChannelId: String? {
        didSet { if ownLeftChannelId != oldValue { updateRingback() } }
    }
    @Published var stageParticipants: [StageParticipant] = []
    @Published var stageChannelId: String? {
        didSet { callChanged() }
    }
    @Published var stageConnecting = false
    @Published var stageTokenMissing = false
    @Published var myStageSpeaker = false
    @Published var incomingCall: IncomingCall?
    private var rings = CallRings()
    /// Tells the server that a join came to nothing.
    private var takingBack: Task<Void, Never>?
    let voice = VoiceManager()

    @Published var loadingGuilds = false
    @Published var loadingDMs = false
    @Published var loadingChannels = false
    @Published var loadingMessages = false
    /// True while fetching an older page; gates the load-older trigger.
    @Published var loadingOlder = false
    /// False once a page returns fewer than the limit (no more history).
    @Published var hasMoreMessages = true
    /// After prepending an older page, set to the previously-oldest message id
    /// so the message list can restore the scroll position (avoid a jump).
    @Published var pendingScrollAnchorId: String?
    /// The next `pendingScrollAnchorId` lands CENTRED on screen (a reply
    /// jump: the original is shown in context, with the highlight) rather
    /// than at the top, where mentions, notifications and the prepend restore
    /// put their row. Set just before the anchor; the list reads it when it
    /// consumes the anchor, and clears it.
    var pendingScrollAnchorCentered = false
    /// The open conversation's rows are a window around an older message — a
    /// mention, a notification, a reply jump — that stops short of the newest
    /// messages: past its last row is a GAP nothing has loaded. While set:
    ///  • a live message from someone else isn't appended below it (it would
    ///    sit under a hole that nothing fills, and its ack would start a
    ///    disappearing countdown for a row the reader can't see); it is
    ///    counted in `openWindowNewerCount` instead;
    ///  • the 3s poll stops chasing the gap in 50-row chunks (each of which
    ///    the list followed while the reader sat at the bottom — the "forever
    ///    scrolling" after opening an old notification);
    ///  • the list's jump button reads "Jump to present" (loadLatestWindow),
    ///    and reaching the window's bottom pages newer rows in
    ///    (loadNewerMessages) until it meets the present.
    /// Narrower than tailGappedChannelIds, which also marks windows that
    /// merely MAY stop short (a reconnect) and only guards read-state
    /// rollbacks: every window this marks is tail-gapped too.
    @Published private(set) var openWindowIsGapped = false {
        didSet {
            if !openWindowIsGapped, openWindowNewerCount != 0 { openWindowNewerCount = 0 }
        }
    }
    /// Live messages from others that arrived below a gapped window's gap
    /// (see openWindowIsGapped): the count on the list's "Jump to present".
    @Published private(set) var openWindowNewerCount = 0
    /// The newest SERVER row of a gapped window as fetched — where its gap
    /// starts, and the cursor its newer pages continue from. Kept apart from
    /// the rows: our own send can still land at their end (if bringing the
    /// present in failed), and paging on from THAT would skip the gap under it.
    private var gappedWindowEndId: String?
    /// True while a page of NEWER history is being fetched into a gapped
    /// window (loadNewerMessages).
    @Published private(set) var loadingNewer = false
    /// Bumped each time the open conversation's rows are REPLACED by its
    /// latest window from a state the list can't hold its place in: a gapped
    /// window (Jump to present, a send, a reconnect reload) or a catch-up whose
    /// newest page doesn't reach the loaded rows. The list lands at the bottom
    /// on each bump.
    @Published private(set) var presentWindowToken = 0
    /// The row a reply jump landed on, washed for a moment so the eye finds it
    /// (MessageRowData.isHighlighted). Cleared by flashMessage's timer.
    @Published private(set) var highlightedMessageId: String?
    private var highlightClearTask: Task<Void, Never>?
    /// When set, the next load of that channel fetches messages AROUND this id
    /// (instead of the most recent page) and then scrolls to it — used by "jump
    /// to mention" and by a notification tap deep-linking to a specific message.
    /// Consumed by loadMessages.
    private var pendingJump: (channelId: String, messageId: String)?
    /// That window is on its way (the number of its load). What a new
    /// connection or a catch-up asks for meanwhile is the newest page, which
    /// must not go in its place: a tap on a notification wakes the connection,
    /// too, so they always came together, and whichever answered last won.
    private var jumpLoad: Int?
    /// The same for the newest page they asked for ("Jump to present").
    private var presentLoad: Int?
    /// Whatever loads rows of the open chat is numbered. An open and a jump
    /// make the loads before them void.
    private var loadsBegun = 0
    private var firstLoadThatCounts = 0
    private var loadsUnderWay: Set<Int> = []
    private func voidLoads() {
        firstLoadThatCounts = loadsBegun + 1
        jumpLoad = nil
        presentLoad = nil
        if loadingMessages { loadingMessages = false }
    }
    /// By chat, for the open one and the remembered ones: the last row up to
    /// which it is known to be whole, while it may lack some after it. (What
    /// comes in live on a new connection can lie past messages that were
    /// missed.) The catch-ups go on from this row, not from the newest one,
    /// until they meet the present. No entry: nothing is missing.
    private var wholeUpTo: [String: String] = [:]
    private var openWholeUpTo: String? {
        get { selectedChannel.flatMap { wholeUpTo[$0.id] } }
        set { if let id = selectedChannel?.id { wholeUpTo[id] = newValue } }
    }
    /// Which pages were asked for before that connection, or before a live
    /// message was held back at a gap, and so prove nothing about what came
    /// since: the ones up to this number.
    private var doubtedLoads = 0
    /// The chat whose load failed and is being tried again: what fails then
    /// doesn't start another round.
    private var retryingLoadOf: String?
    /// The row in front of which older history couldn't be fetched, last time
    /// it was asked for.
    private var olderFailedAt: String?
    /// Set from a notification tap in a GUILD channel: once the target message
    /// loads, the composer prefills a reply to it (so a response goes back as a
    /// reply to that user). DMs skip this — there's only one other person.
    /// Consumed by loadMessages; cleared on leaving a channel.
    var pendingReplyMessageId: String?
    /// Per-channel read markers (channelId → ReadState), driving unread dots
    /// and mention badges on channels and DMs.
    @Published var readStates: [String: ReadState] = [:]
    /// Notification mute levels keyed by target id (guild or channel id) →
    /// "all" | "mentions" | "nothing". "nothing" == muted. Absence = default.
    /// The server already gates push fan-out on these; the client holds them so
    /// the rail menu can show Mute vs Unmute. Hydrated by loadNotificationOverrides().
    @Published var notificationOverrides: [String: String] = [:]
    /// One-shot guard so the token-refresh→watch-resync observer is added once.
    private var watchTokenObserverInstalled = false
    /// The intent-token mint in flight (cancelled by stop(), so a late answer
    /// can't write a signed-out account's token back), and when one was last
    /// tried, so foreground and refresh bursts don't hammer an older server
    /// that answers 404, or a rate limit. See ensureIntentToken.
    private var intentTokenTask: Task<Void, Never>?
    private var intentTokenAttemptAt: Date?
    /// Frozen last-read message id for the open channel, captured before acking,
    /// so the "New messages" divider stays put where the user left off.
    @Published var unreadBoundaryId: String?
    @Published var loadingThreads = false
    /// Sends of ours without a placeholder row (a sticker, voice note or
    /// poll) still on their way. The list takes a row of ours appended
    /// meanwhile for one of them: fetched by the open-channel poll before
    /// the send's own answer, it carries no nonce from a server of before
    /// 2026-12-26, and that answer then lands on it in place — it would never
    /// be taken for the sender's own send. Not published: read when rows
    /// change.
    private(set) var sendsWithoutPlaceholder = 0
    /// The nonces of the sends made on this device since the chat was opened.
    /// The list takes the reader to what they just sent, but not down to what
    /// they sent from another device, which comes under their name and with a
    /// nonce, too, nor to one that was still on its way when they left.
    private(set) var sentHere: Set<String> = []
    /// Forwarded into the chat that opens next.
    private var sentAhead: String?
    /// A send came to nothing, as far as this device knows. Should its message
    /// turn up after all, it comes in like anyone's: nobody is taken to it who
    /// reads elsewhere by then.
    private func cameToNothing(_ nonce: String, _ error: Error) {
        sentHere.remove(nonce)
        if let refusal = error as? APIError, refusal.status == 409, refusal.reason == "deleted" {
            unresendableNonces.insert(nonce)
        }
    }
    private func newNonce() -> String {
        let nonce = UUID().uuidString
        sentHere.insert(nonce)
        return nonce
    }
    /// The open chat's rows are the server's, no longer (only) the ones this
    /// device remembered. The list chooses where an open begins again when
    /// they come, and pages no older history in before.
    @Published private(set) var openFromServer = false {
        didSet { if openFromServer { openHasPage = true } }
    }
    /// A page of the open chat is there, the server's or one this device
    /// remembered. What was only sent or came in since is none: the rest of
    /// the chat is still to be loaded then.
    private var openHasPage = false
    /// Where the reader is in the open chat, for a list that takes the place
    /// of the one they had: Face ID took the whole screen away, on an iPad a
    /// page covered it. Opening the chat (selectChannel) begins anew. Not
    /// published: only a new list reads it.
    private(set) var openSpot: ChatListSpot?
    /// The same for a list that is made anew. If the message is gone, the
    /// next one has taken its place.
    var spotToShow: ChatListSpot? {
        guard case .row(let id, _)? = openSpot, id.allSatisfy(\.isNumber), messagesById[id] == nil,
              let next = messages.first(where: { $0.id.allSatisfy(\.isNumber) && snowflakeGreater($0.id, than: id) })
        else { return openSpot }
        return .row(next.id, 0)
    }
    func noteSpot(_ spot: ChatListSpot, in channelId: String) {
        if selectedChannel?.id == channelId { openSpot = spot }
    }
    /// Up in the history, and not to be taken away from there.
    private var readerIsInHistory: Bool {
        if case .row? = openSpot { return !oldMessageList }
        return false
    }
    /// Further up than `page` goes.
    private func readerIsAbove(_ page: [Message]) -> Bool {
        guard readerIsInHistory, case .row(let id, _)? = openSpot,
              let first = page.map(\.id).min(by: { snowflakeGreater($1, than: $0) }) else { return false }
        return snowflakeGreater(first, than: id)
    }
    /// The way back to the list as it was before ChatList (Admin → Overview).
    private var oldMessageList: Bool { UserDefaults.standard.bool(forKey: "zk.chatOldList") }
    @Published var searching = false
    @Published var searchResults: [Message] = []
    // Cross-DM search (spans every DM conversation) — separate from the
    // per-channel search state above so the two never bleed into each other.
    @Published var dmSearching = false
    @Published var dmSearchResults: [Message] = []
    // Active auth sessions (Settings → Active Sessions).
    @Published var sessions: [UserSession] = []
    @Published var sessionsLoading = false
    @Published var errorText: String?
    /// The server is too new for this app. Asked once in a run of the app.
    @Published var updateNeeded: UpdateNeeded?
    private var updateSaid = false
    /// Why a picture that somebody picked wasn't saved, or a message with
    /// attachments not sent. Uploading takes a while, and people leave the app
    /// meanwhile: errorText is wiped when they come back (loadGuilds), this
    /// waits until there was time to read it.
    @Published var pictureProblem: String? {
        // It takes the place of an older notice, which would come up again
        // from under it.
        didSet { if pictureProblem != nil { errorText = nil } }
    }

    /// Something small that went well and that the screen doesn't show by
    /// itself: "Channel ID copied". Gone again after two seconds.
    @Published var notice: String?

    // ── E2EE (DMs) ──────────────────────────────────────────────────────────
    /// Decrypted plaintext by message id (only populated for encrypted ones).
    @Published var decrypted: [String: String] = [:]
    /// The messages that loaded rows reply to, kept when a trim dropped them
    /// from `messages` (trimOpenHistory), so a kept reply's quote still shows
    /// who and what it answers — a reply sent from far up in history would
    /// otherwise lose its quote as it lands. Only for repliedMessage, never
    /// rows. Their plaintext stays in `decrypted`, and goes with it: a switch
    /// of conversation or sign-out empties both, a relock (relockE2EE)
    /// clears it, a delete or expiry takes the message out, and a window
    /// fetched from the server (installWindow) replaces them all.
    @Published private(set) var replyOriginals: [String: Message] = [:]
    /// Bumped whenever a channel key is added/removed so views re-render.
    @Published private(set) var e2eeUnlockVersion = 0
    /// Last unlock/enable error, surfaced by the unlock UI.
    @Published var e2eeError: String?

    /// In-memory key cache (channelId → raw 32-byte key); backed by Keychain.
    private var e2eeKeyCache: [String: Data] = [:]
    /// In-memory cache of DECRYPTED E2EE attachment bytes, keyed by attachment
    /// id, so a photo that scrolls out and back (or is reopened in the media
    /// gallery / lightbox) doesn't re-fetch + re-decrypt every time. In-memory
    /// ONLY — never written to disk; cleared on relock / sign-out so plaintext
    /// never outlives the key.
    ///
    /// This is a manual LRU rather than NSCache on purpose: NSCache auto-evicts
    /// under system memory pressure, which made decrypted media silently
    /// vanish and re-decrypt mid-session. Decrypted media should STAY viewable
    /// for the whole logged-in session (as long as the key is held), so we only
    /// evict the least-recently-used entries when we exceed an explicit budget.
    private var decryptedMedia: [String: Data] = [:]
    /// Recency queue for `decryptedMedia` (oldest first), kept in sync with it.
    private var decryptedMediaLRU: [String] = []
    private var decryptedMediaBytes = 0
    private let decryptedMediaMaxBytes = 256 * 1024 * 1024 // 256 MB
    private let decryptedMediaMaxCount = 256
    /// Legacy default-group keychain — kept as the read/migrate fallback for
    /// E2EE keys stored by builds before the app-group move (see below).
    private let keychain = KeychainStore()
    /// App-group keychain: where E2EE keys now live so the Notification Service
    /// Extension can read them to decrypt message previews on-device. Falls
    /// back to `keychain` transparently when the App Group isn't provisioned.
    private let e2eeKeychain = KeychainStore(accessGroup: AppGroupConfig.identifier)

    let api = APIClient.shared
    let gateway = Gateway()

    /// Current user's id — set at start; used to attribute reaction events.
    var currentUserId: String?
    /// The signed-in user, used to author optimistic message placeholders.
    @Published var currentUser: SelfUser?

    // MARK: Perk gates (admin-configurable)

    /// Admin-configured perk matrix, fetched fire-and-forget on start() and
    /// every foreground reconnect. nil (old server / fetch failed / not yet
    /// loaded) → the built-in defaults below, which match the server's.
    @Published var monetizationConfig: MonetizationConfig?

    /// Tier ladder: none=0 scout=1 guardian=2 legend=3 (unknown → 0).
    static func tierRank(_ tier: String?) -> Int {
        switch tier {
        case "scout": return 1
        case "guardian": return 2
        case "legend": return 3
        default: return 0
        }
    }

    /// Minimum perk tier required to publish the camera at `q`, per the
    /// admin-configured matrix — or the built-in defaults (1080p for
    /// everyone, 2K Guardian, 4K Legend) when no config is loaded. nil = free.
    /// 720p and below are ALWAYS free (never configurable).
    func requiredCameraTier(for q: CameraQuality) -> String? {
        let required: String
        switch q {
        case .high: required = monetizationConfig?.camera.p1080 ?? "none"
        case .k2: required = monetizationConfig?.camera.k2 ?? "guardian"
        case .k4: required = monetizationConfig?.camera.k4 ?? "legend"
        default: return nil
        }
        return required == "none" ? nil : required
    }

    /// True when the signed-in user's tier meets the configured minimum for
    /// camera quality `q`.
    func cameraQualityAllowed(_ q: CameraQuality) -> Bool {
        cameraQualityAllowed(q, rank: Self.tierRank(currentUser?.subscriptionTier))
    }

    func cameraQualityAllowed(_ q: CameraQuality, rank: Int) -> Bool {
        guard let required = requiredCameraTier(for: q) else { return true }
        return rank >= Self.tierRank(required)
    }

    /// What a session at `rank` gets, for the Settings perk list. Screen
    /// share runs on web and desktop only; its defaults match the server's
    /// (everyone 720p30, Scout 1080p + 60fps, Guardian 2K, Legend 4K).
    func perkLines(forRank rank: Int) -> [String] {
        let s = monetizationConfig?.stream
        let screenGates: [(String, String)] = [
            ("4K", s?.k4 ?? "legend"), ("2K", s?.k2 ?? "guardian"), ("1080p", s?.p1080 ?? "scout"),
        ]
        let screen = screenGates.first { rank >= Self.tierRank($0.1) }?.0 ?? "720p"
        let fps = rank >= Self.tierRank(s?.fps60 ?? "scout") ? 60 : 30
        let camera = [CameraQuality.k4, .k2, .high].first { cameraQualityAllowed($0, rank: rank) }?.shortLabel ?? "720p"
        return ["Screen share up to \(screen) at \(fps) fps on web & desktop", "Camera up to \(camera)"]
    }

    /// Refresh the perk matrix. Failures are swallowed and keep the
    /// last good config (or nil → defaults), so an old server or a flaky
    /// network never changes entitlement behavior mid-session.
    func loadMonetizationConfig() async {
        if let cfg = try? await api.monetization() { monetizationConfig = cfg }
    }

    // MARK: Automatic presence (online ↔ idle)
    //
    // This device is "in use" while the app is in front and was touched within
    // 5 minutes, or is in a call; then "away" up to 30 minutes; otherwise, and
    // at once in the background, nobody is there (DevicePresence.use). Every
    // evaluation reports that to the gateway (Gateway.setDeviceUse), which
    // sends it only on a change.
    //
    // A server with multi-device presence (READY features.presence_activity,
    // or a self user carrying chosenStatus) derives the status everyone sees
    // from the chosen status plus the use of EVERY device: the phone in use
    // reads online even while the Mac would say away. The app then never
    // writes the status itself — only the status picker does.
    //
    // Older servers keep the legacy auto-away below: "Online" is an AUTOMATIC
    // mode there — while the chosen status is online the app flips to idle (5+
    // min without UI interaction and not in a call) and back to online on
    // activity. A MANUALLY chosen idle, dnd, and invisible are all manual and
    // untouched (tracked via `autoSetIdle` so a user-set idle is never
    // auto-bounced to online). Offline is handled by the gateway disconnect
    // (background/close). Pushes go through `autoStatusPush` (wired to
    // Session.setStatus) so it reuses the normal status path; the chosen
    // status is read via `currentChosenStatus`. AFK voice-channel relocation
    // is a separate, already-built server sweep (guilds.afkChannelId).
    /// Pushes an automatic status to the server (set by the app to
    /// Session.setStatus with `manual: false`, so no `statusSource: "manual"`
    /// marker). Legacy servers only; never called when `serverDerivesPresence`.
    var autoStatusPush: ((String) async -> Void)?
    /// Reads the user's current chosen status (set by the app to
    /// Session.currentUser's chosenStatus, or its status on an older server).
    var currentChosenStatus: (() -> String)?
    /// Whether Session.currentUser carries `chosenStatus` (set by the app).
    /// Session keeps it fresh from getMe and PATCH responses, while this
    /// store's `currentUser` can still be the cached copy an older build of
    /// the app wrote, without the field, until the first READY.
    var sessionUserCarriesChosenStatus: (() -> Bool)?
    /// Writes the own status the server pushed (chosen, effective) into
    /// Session.currentUser (set by the app), so the Settings picker follows a
    /// pick made on another device.
    var applySelfStatus: ((_ chosen: String, _ effective: String?) -> Void)?
    /// The same for our name, pictures and bio, changed on another device.
    var applySelfProfile: ((ProfileChange) -> Void)?
    /// What the server says of the server bar, for Session (which the bar is
    /// read from). Also without a word on it: that there is a connection again.
    var applyServerBar: ((ServerBar) -> Void)?
    /// Whether the app lock (Face ID) covers the app right now (set by the
    /// app to Session.locked, read live). The lock screen replaces the chat
    /// while it stays selected here, so readsCountAsSeen holds reads under it;
    /// the app calls noteAppUnlocked when it clears.
    var isAppLocked: (() -> Bool)?
    private var lastInteractionAt = Date()
    private var appActive = true
    /// True from scenePhase .background until the app is .active again: nobody
    /// is there then. `.inactive` changes nothing. From the front (Control
    /// Center, the app switcher, a notification pulled down) the app is still
    /// on the screen, so a glance at a banner doesn't flap the user's dot; on
    /// the way back from the background the last touch is an old one.
    private var appInBackground = false
    /// What was last reported to the gateway (nil before the first
    /// evaluation). Lets a touch after "away" re-evaluate at once.
    private var reportedUse: DeviceUse?
    /// True only when the auto-presence machine itself moved the user to
    /// "idle" (online → idle on inactivity). Mirrors the web client's
    /// `autoSetRef`: it lets us restore idle → online when the user becomes
    /// active again WITHOUT ever stomping a manually-chosen "idle" (or dnd /
    /// invisible). Cleared on any manual status pick (noteManualStatusChange).
    private var autoSetIdle = false
    private var autoPresenceRuns = false
    /// Fires when this device turns "away", and "not there", by the clock.
    private var autoPresenceTimer: Timer?
    /// Safety-net poll for the OPEN conversation (see startOpenChannelPolling).
    private var openChannelPollTimer: Timer?
    /// Coalesce the many reconcileOpenChannel triggers that pile up on a single
    /// foreground (immediate + +1.3s/+4s timed + RESUMED + 12s poll). A short
    /// in-flight guard + min-interval collapses the near-simultaneous duplicates
    /// to one while preserving every safety-net trigger: a call landing after
    /// the window (the +4s reconcile, a later RESUMED, the next poll tick) runs.
    private var reconcileInFlight = false
    private var lastReconcileAt: Date = .distantPast
    /// Becomes true after the first gateway READY. A later READY means we
    /// reconnected after a drop, so we re-sync state (events were missed while
    /// disconnected) — mirroring the web client re-bootstrapping on reconnect.
    private var didInitialReady = false
    /// One-shot: land on the DMs page on the first launch of a session — not on
    /// reconnect, and not over a notification/deep-link that already navigated.
    private var didLandInitialScreen = false

    var gatewayStatus: Gateway.Status { gateway.status }

    // MARK: Lifecycle

    func start(token: String, user: SelfUser?) {
        currentUserId = user?.id
        currentUser = user
        sendAttemptsEnabled = UserDefaults.standard.bool(forKey: Self.sendAttemptsKey)
        // Opened-attachment copies left by a previous run (killed while Quick
        // Look was showing one), and decrypted videos and voice notes left by
        // a crash or kill in an encrypted chat; nothing can be showing one yet.
        OpenedFileCopies.sweepAll()
        // Move any pre-app-group E2EE keys into the shared keychain so the
        // Notification Service Extension can decrypt previews (idempotent).
        migrateE2EEKeysToAppGroupIfNeeded()
        // Apple Watch poke app: activate the WCSession and re-push the token to
        // the watch whenever it refreshes (so a watch poke never uses a stale,
        // expired token). The targets ride along on each DM (re)load.
        WatchSync.shared.start()
        // PULL path: let the watch fetch LIVE credentials on demand (right
        // before it sends / pokes / loads) instead of only receiving whatever
        // we last pushed. Answers with the current token + the same DM targets
        // syncWatch() builds, so a rotated/stale token never blocks a wrist send.
        WatchSync.shared.snapshotProvider = { [weak self] in
            guard let self else { return .signedOut }
            return self.watchSnapshot()
        }
        // Premium camera-quality gate: give the voice layer a LIVE read of
        // the admin-configured monetization matrix vs the signed-in tier, so
        // its publish-time clamp always reflects the current membership
        // (gift, lapse, renewal) AND the current server config without any
        // sync choreography. nil self (signed out) → built-in defaults with
        // no membership (1080p ceiling), same as today.
        voice.cameraQualityAllowed = { [weak self] q in
            guard let self else { return q != .k2 && q != .k4 }
            return self.cameraQualityAllowed(q)
        }
        // Fetch the matrix itself fire-and-forget; failure keeps defaults.
        Task { await loadMonetizationConfig() }
        if !watchTokenObserverInstalled {
            watchTokenObserverInstalled = true
            NotificationCenter.default.addObserver(
                forName: APIClient.tokenRefreshedNotification, object: nil, queue: .main
            ) { [weak self] _ in
                Task { @MainActor in
                    self?.syncWatch()
                    self?.ensureIntentToken()
                }
            }
        }
        // Siri, the widget and the watch: the credential that outlives the
        // 15-minute access token (mint on sign-in; renewed below on
        // foreground and refresh).
        ensureIntentToken()
        gateway.onEvent = { [weak self] name, data in
            self?.handleEvent(name, data)
        }
        // Decide whether anybody is here BEFORE the socket opens, so the first
        // IDENTIFY carries it (a background VoIP launch must not read in use).
        startAutoPresence()
        gateway.connect(token: token)
        Task { await loadGuilds() }
        Task { await loadDMs() }
        Task { await loadReadStates() }
        // Notification mute levels — so the rail long-press menu shows Mute vs
        // Unmute correctly from the first interaction.
        Task { await loadNotificationOverrides() }
        // Load relationships up front so friend-aware UI (e.g. hiding "Report"
        // for friends) is correct anywhere, not just after visiting DMs.
        Task { await loadRelationships() }
        // Load supervision up front so a supervised child's parental controls
        // (e.g. filterProfanity → mask swear words) apply from the first render,
        // not only after they open Parental Controls. Mirrors web's startup
        // loadSupervision().
        Task { await loadFamily() }
        Task { await loadDmNicknames() }
        // F10: hydrate the per-user mute list from the shared voice-prefs blob
        // so a mute made on another device (or web) takes effect here.
        Task { await voice.loadVoicePrefs() }
        // Default landing: open to the Direct Messages page on a fresh launch
        // (once). Skipped when a notification/deep-link has already navigated
        // somewhere (a pushed route, an open channel, or a rail page), and never
        // re-fires on reconnect (start() runs on sign-in / cold VoIP launch, not
        // foreground reconnect). showDMs() lazily loads the DM list.
        if !didLandInitialScreen, stack.isEmpty, selectedChannel == nil, railPage == nil {
            didLandInitialScreen = true
            showDMs()
        }
        startOpenChannelPolling()
    }

    /// Callers (e.g. a 1:1 ring) whose hangup arrived before `dms` was loaded
    /// on a cold VoIP launch — the channel can't be resolved yet, so we stash
    /// the caller id and dismiss the CallKit ring once `dms` loads.
    private var pendingCallerCancels: Set<String> = []

    /// Connect the gateway from a background VoIP launch (PushKit) so the
    /// caller's hangup arrives as a normal event while iOS grants runtime for
    /// the active CallKit ring (no fragile cancel push needed).
    func ensureGatewayConnected(token: String, user: SelfUser?) {
        if currentUserId == nil {
            // Cold: never started this process — full start (connects + loads
            // DMs so the cancel can resolve the channel from the caller).
            start(token: token, user: user)
        } else {
            // Warm: the socket may be an iOS-suspended zombie — revive it so
            // the hangup event actually arrives.
            gateway.forceReconnect()
        }
    }

    /// Called when the app returns to the foreground. iOS commonly kills the
    /// gateway socket in the background with no close event, so we force an
    /// immediate reconnect. No-op if signed out.
    func foregroundReconnect() {
        guard currentUserId != nil else { return }
        gateway.forceReconnect()
        // Full lightweight REST re-sync on EVERY foreground — do not depend on
        // the gateway resume/replay landing. A short background resolves to
        // RESUMED (not READY), which only reconciles the OPEN channel: the DM
        // list order/previews, unread dots, and — critically — mention badges
        // never arrive from live events (MESSAGE_CREATE always writes
        // mentionCount:0), so they'd stay stale until a full READY or a manual
        // re-entry. A push-only message delivered while the socket was dead is
        // invisible to the lists entirely. REST is independent of the socket,
        // so mirror the READY reconnect re-sync here (all idempotent): lists +
        // read state converge within ~1s regardless of what the socket does.
        Task { await loadDMs() }
        Task { await loadReadStates() } // also refreshes the app-icon badge
        Task { await loadGuilds() }
        // DM nicknames: the server sends no event when one is set or cleared
        // on another device, and Siri on the watch now matches them, so a
        // stale one would decide who a wrist message goes to. Re-syncs the
        // watch only when something changed.
        Task { await loadDmNicknames() }
        // Admin may have retuned the monetization matrix while backgrounded.
        Task { await loadMonetizationConfig() }
        // Recover messages that arrived in the OPEN conversation while we were
        // backgrounded. The gateway RESUME replays missed frames just before
        // RESUMED (and we reconcile on RESUMED/READY too) — but this immediate
        // reconcile can RACE the socket resume, the replay flush, and the
        // network returning from a cold foreground; a lost race would otherwise
        // not retry until the 12s poll, which is the exact "I foreground after a
        // push and the new DM message isn't there" symptom. So reconcile NOW
        // and again AFTER the socket has had time to come back, so a just-missed
        // message appears within a couple seconds in every case. Each is a cheap
        // after-cursor fetch (usually zero rows) and dedup-safe via upsert.
        Task { await reconcileOpenChannel() }
        Task {
            try? await Task.sleep(nanoseconds: 1_300_000_000)
            await reconcileOpenChannel()
            try? await Task.sleep(nanoseconds: 2_700_000_000) // ~4s after foreground
            await reconcileOpenChannel()
        }
        // Guaranteed floor over the after-cursor reconciles above: also pull the
        // LATEST window and merge it (see refreshOpenChannelLatest) — the same
        // recovery re-opening the channel performs — so the open conversation
        // can NEVER sit stale after a resume, even if every reconcile above
        // missed. Once immediately, once after the socket has had time to settle.
        Task {
            await refreshOpenChannelLatest()
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            await refreshOpenChannelLatest()
        }
        // The open DM's disappearing-messages timer: a DM_SETTINGS_UPDATE
        // sent while the socket was dead is never replayed (past the resume
        // window the reconnect is a fresh READY), which left the header
        // badge on the old value until the DM was re-entered.
        if let c = selectedChannel, c.isDM { Task { await refreshDmTimer(c.id) } }
        // …and its Zekk Pet, for the same reason (and a clock re-read that
        // slept through the suspension).
        if let c = selectedChannel, c.type == "dm", zekkPetEnabled { Task { await loadDmPet(c.id) } }
        // Renew Siri's intent token when it's missing or within a week of
        // expiring (it then re-syncs on its own).
        ensureIntentToken()
        // Refresh the watch with the freshest token + targets on foreground.
        syncWatch()
    }

    // MARK: Automatic presence state machine

    /// Pure decision: the status to push, or nil when auto shouldn't act.
    /// The auto-machine only ever touches the online↔idle band, and ONLY for
    /// transitions it owns:
    ///   • chosen "online" + inactive  → "idle"   (auto-away)
    ///   • auto-set "idle" + active     → "online" (auto-return)
    /// A MANUALLY chosen "idle" (autoSetIdle == false), or "dnd"/"invisible",
    /// is left alone so the user's pick persists across launches/reconnects.
    /// Backgrounded → nil (the gateway disconnect sets offline; don't fight it).
    static func desiredAutoStatus(
        chosen: String,
        autoSetIdle: Bool,
        appActive: Bool,
        secondsSinceInteraction: TimeInterval,
        inCall: Bool
    ) -> String? {
        guard appActive else { return nil }
        let active = inCall || secondsSinceInteraction < DevicePresence.awayAfter
        if chosen == "online" {
            return active ? nil : "idle"
        }
        if chosen == "idle", autoSetIdle {
            return active ? "online" : nil
        }
        // Manual idle, dnd, invisible: never auto-act.
        return nil
    }

    /// The user manually picked a status — surrender automatic idle control so
    /// the choice sticks (a manual "idle" must not be auto-bounced to online,
    /// and a manual "online" re-enables auto-away from a clean slate).
    func noteManualStatusChange() { autoSetIdle = false }

    /// Record a user interaction (resets the idle clock). `evaluate: false` is
    /// the cheap hot path for app-wide touch/scroll — it ONLY bumps the
    /// timestamp (this fires constantly during scroll), and the timer finds
    /// it there. Discrete actions (send, open channel) use the default `true`.
    /// Exception: the first touch after this device reported anything but "in
    /// use" re-evaluates at once, so the user's dot turns (one evaluation —
    /// it reports "in use" and the guard closes).
    func noteInteraction(evaluate: Bool = true) {
        lastInteractionAt = Date()
        if evaluate || reportedUse != .inUse { evaluateAutoPresence() }
    }

    /// This device is in a call, a voice channel or a stage (or is joining).
    private var inCall: Bool {
        DevicePresence.isInCall(voice: voiceChannelId, stage: stageChannelId, hasFailed: voice.state == .failed)
    }
    private var wasInCall = false

    /// A call began, ended or failed here, possibly with the phone locked. Its
    /// end counts as a touch. Not while signing out, which drops the call too.
    private func callChanged() {
        guard inCall != wasInCall else { return }
        wasInCall = inCall
        if autoPresenceRuns { noteInteraction() }
    }

    /// Foreground/background transitions feed the state machine. `active` is
    /// scenePhase .active (open-channel polling, legacy auto-away);
    /// `background` is scenePhase .background (nobody is there).
    func setAppActive(_ active: Bool, background: Bool) {
        appActive = active
        if active || background { appInBackground = background }
        if active { lastInteractionAt = Date() }
        if active { startOpenChannelPolling() } else { stopOpenChannelPolling() }
        if active {
            // Disappearing messages: the expiry timer doesn't fire while the
            // app is suspended, so hide what expired meanwhile; then send the
            // read held back while the app wasn't in use, and read what the
            // open conversation shows now.
            pruneExpired()
            resumeReading()
            // Pushes show the app icon: keep it the theme family's.
            reconcileAppIcon()
        }
        evaluateAutoPresence()
        // Re-sync the home-screen badge to true unread on every fg/bg flip (a
        // push may have set a stale number while we were away).
        //
        // But NOT before the unread state exists. On a cold launch this runs
        // with `dms` and `readStates` still empty, so the count is 0 and the
        // badge a push correctly set gets wiped the moment the app is opened —
        // even if the user reads nothing. loadReadStates() refreshes the badge
        // when the real numbers arrive, so skipping here loses nothing.
        if !dms.isEmpty || !readStates.isEmpty {
            updateAppBadge()
        }
    }

    private func startAutoPresence() {
        appActive = true
        // start() also runs from a background VoIP launch (ensureGatewayConnected):
        // a ring must not mark the user as using this phone.
        appInBackground = UIApplication.shared.applicationState == .background
        lastInteractionAt = Date()
        autoPresenceRuns = true
        evaluateAutoPresence()
    }

    private func stopAutoPresence() {
        autoPresenceRuns = false
        autoPresenceTimer?.invalidate()
        autoPresenceTimer = nil
    }

    /// Safety net for the "stale open DM" bug: while the app is foreground AND a
    /// conversation is open, reconcile it every 12s. The gateway delivers live
    /// messages instantly in the normal case; this catches the rare miss — a
    /// silently half-dead socket the heartbeat watchdog hasn't tripped yet, a
    /// resume gap, or a push-only delivery — so the OPEN conversation can never
    /// sit behind for more than the interval. Previously a missed live message
    /// only surfaced after leaving + re-entering the channel (which re-fetches).
    /// Cheap: an `after`-cursor fetch that returns zero rows in the common case.
    private func startOpenChannelPolling() {
        openChannelPollTimer?.invalidate()
        // Near-live convergence for the OPEN conversation. The live gateway push
        // is the fast path, but when it silently fails to deliver (dead socket,
        // proxy not upgrading the WebSocket, missed frame) this reconcile is the
        // ONLY thing that surfaces an incoming message. Poll every 3s (was 12s)
        // so a message from the other person — or another of your own devices —
        // appears within a few seconds instead of only after a reload. Cheap:
        // an append-only `after` fetch returning zero rows when already current.
        // `.common` mode, NOT the default `Timer.scheduledTimer` (.default): the
        // main run loop switches to .eventTracking while a scroll drag or
        // deceleration is in flight, which suspends a .default timer. That is
        // precisely when the user is reading the chat and most likely to notice a
        // missing message.
        let poll = Timer(timeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.appActive else { return }
                // Voice roster heal for the server on screen. Rides this timer
                // rather than its own (every fifth tick, ~15s) so there is one
                // clock to reason about, and only while the app is active.
                if let gid = self.selectedGuild?.id,
                   Date().timeIntervalSince(self.lastGuildVoiceHeal) >= 15 {
                    self.lastGuildVoiceHeal = Date()
                    await self.reconcileGuildVoice(gid)
                }
                guard self.selectedChannel != nil else { return }
                await self.reconcileOpenChannel()
            }
        }
        RunLoop.main.add(poll, forMode: .common)
        openChannelPollTimer = poll
    }

    /// Re-read who is in voice across a whole server and replace our copy.
    ///
    /// The voice lists under channel rows were built from VOICE_STATE_UPDATE
    /// frames alone (plus READY), so one dropped frame left people invisible to
    /// everyone outside the call until somebody joined — the join's snapshot
    /// then made them all appear at once. This is the heal, keyed to the server
    /// the sidebar is showing. Other servers and DM calls are left alone.
    func reconcileGuildVoice(_ guildId: String) async {
        guard let states = try? await api.guildVoiceStates(guildId: guildId) else { return }
        // A server switch may have landed while the request was in flight;
        // applying a roster for a guild nobody is looking at is harmless, but
        // don't let it fight the current one either.
        var next = voiceStatesByUser
        let present = Set(states.map(\.userId))
        for (userId, vs) in next where vs.guildId == guildId && !present.contains(userId) {
            next[userId] = nil
        }
        for vs in states where vs.channelId != nil { next[vs.userId] = vs }
        if next != voiceStatesByUser { voiceStatesByUser = next }
    }

    private var lastGuildVoiceHeal = Date.distantPast

    private func stopOpenChannelPolling() {
        openChannelPollTimer?.invalidate()
        openChannelPollTimer = nil
    }

    /// Show the transient poke banner (emoji + sender) for 8 s, then clear it.
    /// The id guard means a newer poke landing mid-display owns the dismissal.
    /// 8 s — the one duration every app uses — gives time to tap it (open the
    /// sender) or tap the emoji (poke back); what outlives it is the pending
    /// poke (pendingPokes).
    func showPokeBanner(channelId: String, emoji: String, name: String, pokeType: String) {
        let banner = PokeBanner(emoji: emoji, name: name, channelId: channelId, pokeType: pokeType)
        pokeBanner = banner
        Task {
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            if pokeBanner?.id == banner.id { pokeBanner = nil }
        }
    }

    /// Show the transient achievement-unlock celebration banner for ~5s. The id
    /// guard means a newer unlock landing mid-display owns the dismissal.
    func showAchievementBanner(id: String, name: String, detail: String) {
        let banner = AchievementBanner(achievementId: id, name: name, detail: detail)
        achievementBanner = banner
        Task {
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            if achievementBanner?.id == banner.id { achievementBanner = nil }
        }
    }

    /// Tapped the poke banner → open the DM with the sender (the poke arrived on
    /// their DM channel). Cold-launch safe: reload DMs if it isn't in memory yet.
    func openPokeSender(_ banner: PokeBanner) {
        pokeBanner = nil
        let cid = banner.channelId
        guard !cid.isEmpty else { return }
        if let dm = dms.first(where: { $0.id == cid }) { jumpToDM(dm); return }
        Task {
            await loadDMs()
            if let dm = dms.first(where: { $0.id == cid }) { jumpToDM(dm) }
        }
    }

    /// Handle a `zekktris://` deep link (currently from the Home/Lock-Screen
    /// widget). `zekktris://dm/<channelId>` opens that DM at the composer.
    func handleDeepLink(_ url: URL) {
        guard url.scheme == "zekktris" else { return }
        switch url.host {
        case "dm":
            let cid = url.pathComponents.first(where: { $0 != "/" }) ?? ""
            openDMById(cid)
        case "device-login":
            // A QR/link carrying a device-login user code. This ONLY opens the
            // approval screen — it approves nothing. A link is exactly how a
            // phisher would deliver a code, and that screen is what stops the
            // attack (see DeviceLoginApprovalScreen in AuthViews.swift).
            if let code = DeviceLoginCode.extract(from: url.absoluteString) {
                pendingDeviceLogin = PendingDeviceLogin(userCode: code)
            }
        default:
            break
        }
    }

    /// Payload handed over by the Share Extension, if any.
    struct StagedShare {
        /// Lets the composer notice a new share (onChange) even when the
        /// conversation it is for is already on screen.
        let id = UUID()
        /// The conversation picked in the share sheet (a DM, group DM or guild
        /// channel); nil means the user picks one from the DM list.
        var channelId: String?
        let text: String?
        /// Filenames inside the App Group's SharedInbox directory.
        let files: [String]
        /// The share sheet's nonce for a send of this share that may have
        /// reached the server, and the conversation it went to: a failed
        /// upload, re-staged, or "Save for Zekktris" after a failure. The
        /// composer repeats it (ComposerResend). Kept apart from `channelId`,
        /// which goes nil when that conversation couldn't be opened.
        let resend: (nonce: String, channelId: String)?
        let receivedAt = Date()

        /// How long a share the app has taken waits for its conversation —
        /// to be picked from the DM list, or to open. Past it, the share is
        /// dropped rather than turning up in some unrelated conversation
        /// opened much later, and the user is told (expirePendingShare).
        /// Only this wait is short: a share the share sheet staged keeps for
        /// a day until the app is opened (ShareHandoff.stagedLifetime).
        static let waitLimit: TimeInterval = 600

        var isExpired: Bool { Date().timeIntervalSince(receivedAt) > Self.waitLimit }
    }

    /// Most recent staged share. MessageListView.takePendingShare puts it in
    /// the composer of the conversation it was shared to (or, when none was
    /// picked, the one the user picks from the DM list); the user presses send.
    @Published var pendingShare: StagedShare?

    /// Drop the waiting share and its files (the DM list banner's close button,
    /// a newer share, sign-out).
    func discardPendingShare() {
        if let share = pendingShare { removeSharedFiles(share.files) }
        pendingShare = nil
    }

    /// The waiting share ran out of time (StagedShare.waitLimit): drop it,
    /// and say so — it used to just vanish, and a photo someone shared was
    /// simply never seen again.
    func expirePendingShare() {
        guard pendingShare != nil else { return }
        discardPendingShare()
        errorText = "Your share waited 10 minutes for a conversation, so it was dropped. Share it again to send it."
    }

    /// Expire `shareId` when its wait is up, if it is still the one waiting.
    /// Re-checks the wall clock after each sleep: a suspended app's sleep can
    /// end early or late, and the share's age is what counts.
    private func scheduleShareExpiry(_ shareId: UUID) {
        Task { [weak self] in
            while true {
                guard let share = self?.pendingShare, share.id == shareId else { return }
                let left = StagedShare.waitLimit - Date().timeIntervalSince(share.receivedAt)
                if left <= 0 {
                    self?.expirePendingShare()
                    return
                }
                try? await Task.sleep(nanoseconds: UInt64((left + 0.5) * 1_000_000_000))
            }
        }
    }

    /// Read and CLEAR what the Share Extension staged in the App Group. Called
    /// whenever the app becomes active while signed in (RootView) — the
    /// extension cannot open the app itself. The extension sends on its own
    /// when it can (ShareExtension/ShareComposer.swift); what lands here is
    /// what it handed over instead: "Save for Zekktris", a conversation
    /// locked on this iPhone or outside the DMs, a share too large for it,
    /// or a background upload that failed (re-staged by ShareUploads). Never
    /// auto-sent, matching Android.
    ///
    /// Clearing is not optional: leaving it behind means the next unrelated
    /// launch re-opens someone's conversation with a stale photo attached.
    ///
    /// Returns whether there was a staged share to take.
    @discardableResult
    func consumeStagedShare() -> Bool {
        guard let d = UserDefaults(suiteName: AppGroupConfig.identifier) else { return false }
        let raw = d.dictionary(forKey: ShareHandoff.stagedKey)
        // On EVERY activation, not only when a share is waiting: the sheet
        // sends by itself now and stages nothing, so a sweep that ran only
        // after a staged share hardly ever ran — and what a sheet swiped away,
        // an extension killed mid-prepare, or a failure nobody saw leaves in
        // the App Group (full-size originals, plaintext copies of encrypted
        // media) stayed there for good.
        sweepSharedInbox(keeping: (raw?["files"] as? [String]) ?? [])
        guard let raw else { return false }
        d.removeObject(forKey: ShareHandoff.stagedKey)
        let files = (raw["files"] as? [String]) ?? []
        if let owner = raw["of"] as? String, let currentUserId, owner != currentUserId {
            removeSharedFiles(files)
            return false
        }

        // Ignore anything stale — a payload staged days ago is not what the
        // user is doing now, and silently attaching it would be baffling. A
        // day, not the 5 minutes this was: opening Zekktris six minutes after
        // sharing lost the photo without a word. Dropping one is said out loud.
        if ShareHandoff.isStale(stagedAt: raw["at"] as? TimeInterval) {
            removeSharedFiles(files)
            errorText = "A share from more than a day ago was too old to add. Share it again to send it."
            return true
        }

        // A newer share replaces one still waiting for its conversation.
        discardPendingShare()
        let channelId = raw["channelId"] as? String
        let sentNonce = ShareHandoff.validNonce(raw["nonce"] as? String)
        let staged = StagedShare(
            channelId: channelId,
            text: raw["text"] as? String,
            files: files,
            resend: sentNonce.flatMap { nonce in
                channelId.flatMap { $0.isEmpty ? nil : (nonce: nonce, channelId: $0) }
            }
        )
        // If the user picked a suggested conversation in the share sheet, go
        // straight there. Suggestions are DMs (ShareSuggestions) but also guild
        // channels (NotificationService donates every conversation that
        // notifies), so this resolves any channel id, not just the DM list.
        // Otherwise — or when that conversation can't be opened — show the DM
        // list (with a "pick a conversation" banner) so the payload lands in
        // the one they choose now, not in whatever happens to be open — the
        // same as Android. Navigate first: the composer only takes a share
        // while its list is on screen.
        if let cid = staged.channelId, !cid.isEmpty {
            pendingShare = staged
            let shareId = staged.id
            openFromPush(channelId: cid, messageId: nil, autojoin: false, reviveSocket: false, onUnresolved: { [weak self] in
                self?.pickConversationForShare(shareId)
            })
        } else {
            showDMs()
            pendingShare = staged
        }
        scheduleShareExpiry(staged.id)
        return true
    }

    /// The conversation picked in the share sheet couldn't be opened: drop
    /// the target and fall back to the DM list's "pick a conversation" banner,
    /// rather than leave the share waiting for a conversation that never
    /// appears. Only for the share it was opened for — a newer one may have
    /// replaced it, or the user may already have placed it.
    private func pickConversationForShare(_ shareId: UUID) {
        guard var share = pendingShare, share.id == shareId else { return }
        share.channelId = nil
        // DM list first, as in consumeStagedShare: with no conversation on
        // screen, no open composer can take the now-untargeted share.
        showDMs()
        pendingShare = share
    }

    /// Delete SharedInbox files older than a day that no share refers to any
    /// more — left behind when the app was killed with a share still waiting,
    /// or the extension was dismissed or killed half-way (while copying,
    /// preparing or encrypting). ShareOutbox too: a background upload's body,
    /// working folder and record are gone once it ends, unless the process
    /// that saw the end was killed first, and no upload lives a day (its
    /// session gives up after an hour). Runs on every activation
    /// (consumeStagedShare).
    private func sweepSharedInbox(keeping staged: [String]) {
        let cutoff = Date().addingTimeInterval(-86_400)
        func sweep(_ dir: URL?, keeping keep: Set<String>) {
            guard let dir, let names = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else { return }
            for name in names where !keep.contains(name) {
                let url = dir.appendingPathComponent(name)
                let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
                if let modified, modified < cutoff { try? FileManager.default.removeItem(at: url) }
            }
        }
        sweep(sharedInboxURL, keeping: Set(staged + (pendingShare?.files ?? [])))
        sweep(ShareHandoff.outboxURL, keeping: [])
    }

    /// The App Group directory the Share Extension copies shared files into.
    private var sharedInboxURL: URL? { ShareHandoff.inboxURL }

    /// Read a staged share's files and delete them — once they are in the
    /// composer, the copies in the App Group are only leftovers. Returns
    /// (attachment filename, bytes) with the extension's UUID prefix removed.
    func takeSharedFiles(_ names: [String]) -> [(filename: String, data: Data)] {
        guard let dir = sharedInboxURL else { return [] }
        var out: [(filename: String, data: Data)] = []
        for name in names where !name.contains("/") {
            let url = dir.appendingPathComponent(name)
            if let data = try? Data(contentsOf: url) {
                // "<36-char UUID>-<original name>" (ShareHandoff.newInboxURL).
                out.append((ShareHandoff.originalName(name), data))
            }
            try? FileManager.default.removeItem(at: url)
        }
        return out
    }

    private func removeSharedFiles(_ names: [String]) {
        guard let dir = sharedInboxURL else { return }
        for name in names where !name.contains("/") {
            try? FileManager.default.removeItem(at: dir.appendingPathComponent(name))
        }
    }

    /// Open a DM by channel id — resolve locally, else reload the DM list then
    /// jump. Mirrors openPokeSender's resolve-or-load pattern.
    func openDMById(_ channelId: String) {
        guard !channelId.isEmpty else { return }
        if let dm = dms.first(where: { $0.id == channelId }) { jumpToDM(dm); return }
        Task {
            await loadDMs()
            if let dm = dms.first(where: { $0.id == channelId }) { jumpToDM(dm) }
        }
    }

    /// Tapped the emoji on the poke banner → poke them back with the SAME variant.
    func pokeBack(_ banner: PokeBanner) {
        pokeBanner = nil
        pokeBack(channelId: banner.channelId, pokeType: banner.pokeType)
    }

    /// Poke back with the variant they used — the banner's emoji, the pokes
    /// strip's chip, the bar under the DM header. Answers their pending poke
    /// (the server resolves it, on every device). Cold-launch safe: loads
    /// the DM list if the DM isn't in it yet. One at a time per DM.
    func pokeBack(channelId cid: String, pokeType: String) {
        guard !cid.isEmpty, !pokeBackInFlight.contains(cid) else { return }
        let variant = PokeVariant(rawValue: pokeType) ?? .poke
        pokeBackInFlight.insert(cid)
        Task {
            var channel = dms.first(where: { $0.id == cid })
            if channel == nil { await loadDMs(); channel = dms.first(where: { $0.id == cid }) }
            if let channel { await poke(channel, variant: variant) }
            pokeBackInFlight.remove(cid)
        }
    }

    /// Whether the server derives the user's status from the devices' use, so
    /// this app must never write it automatically. The READY flag is the
    /// signal; a self user carrying `chosenStatus` (only such servers send
    /// it) also counts — this store's or the one Session holds, refreshed by
    /// getMe — so an auto-away PATCH can't slip out before the first READY,
    /// or while the socket can't connect, and loop: the server shows such an
    /// automatic away to updated clients as 'online', which would read as
    /// "still online, go Away" every minute.
    var serverDerivesPresence: Bool {
        gateway.supportsPresenceActivity || currentUser?.chosenStatus != nil
            || sessionUserCarriesChosenStatus?() == true
    }

    /// Report the use of this device to the gateway and, on an older server
    /// only, compute the legacy auto status and push it if it differs from the
    /// current chosen status.
    func evaluateAutoPresence() {
        // Report even without a self id: a cold background VoIP launch starts
        // with `user: nil`, and its IDENTIFY must still carry `active:false`
        // (a connection that never reports counts as in use server-side).
        let secs = Date().timeIntervalSince(lastInteractionAt)
        let use = DevicePresence.use(foreground: !appInBackground, secondsSinceTouch: secs, inCall: inCall)
        reportedUse = use
        // Always: it rides in IDENTIFY/RESUME (ignored by older servers) and
        // goes out as op 3 only on a change, only where it's supported.
        gateway.setDeviceUse(use)
        autoPresenceTimer?.invalidate()
        autoPresenceTimer = nil
        if autoPresenceRuns, let wait = DevicePresence.nextChange(
            foreground: !appInBackground, secondsSinceTouch: secs, inCall: inCall) {
            let timer = Timer(timeInterval: wait, repeats: false) { [weak self] _ in
                Task { @MainActor in self?.evaluateAutoPresence() }
            }
            RunLoop.main.add(timer, forMode: .common)
            autoPresenceTimer = timer
        }
        guard currentUserId != nil, !serverDerivesPresence else { return }
        let chosen = currentChosenStatus?() ?? "online"
        guard let desired = Self.desiredAutoStatus(
            chosen: chosen, autoSetIdle: autoSetIdle, appActive: appActive,
            secondsSinceInteraction: secs, inCall: inCall
        ) else { return }
        guard desired != chosen else { return }
        // Track which side of the auto-away transition we drove so a manual
        // idle is never mistaken for an auto idle on the next evaluation.
        if desired == "idle" { autoSetIdle = true }
        else if desired == "online" { autoSetIdle = false }
        Task { await autoStatusPush?(desired) }
    }

    func stop() {
        stopAutoPresence()
        stopOpenChannelPolling()
        gateway.disconnect()
        // Sign-out must revoke every Share Suggestion. These live in the SYSTEM
        // index, not in app state, so clearing `dms` below does nothing to them:
        // without this the share sheet of a signed-out phone keeps listing the
        // previous account's contacts by name and face, in every other app.
        ShareSuggestions.deleteAll()
        // The widget and the watch each hold a COPY of the token. Drop both,
        // or a signed-out phone keeps poking from the Home Screen — and after
        // a server switch they'd send the old server's token to the new one.
        // The intent token too: the server kills it with the session, but it
        // must not sit in the App Group, or on the watch, past sign-out. A
        // mint still in flight is cancelled so its answer can't put it back.
        intentTokenTask?.cancel()
        intentTokenTask = nil
        intentTokenAttemptAt = nil
        WidgetBridge.publish(dms: [], token: nil)
        WidgetBridge.publishSiriDirectory([])
        WidgetBridge.publishIntentToken(nil, expiresAt: nil)
        WidgetCenter.shared.reloadAllTimelines()
        // Siri's phrase index still holds this account's contacts by name
        // until it is rebuilt from the now-empty lists.
        ZekktrisShortcuts.updateAppShortcutParameters()
        WatchSync.shared.sync(.signedOut)
        // Opened attachments, decrypted ones included, belong to this account,
        // and so does what is half-written in its chats. (If nobody was signed
        // in, the app was started before the device had been unlocked for the
        // first time, and couldn't read who is.)
        OpenedFileCopies.sweepAll()
        if currentUserId != nil {
            ChatDrafts.forgetAll()
            EmojiCatalog.forgetRecents()
        }
        unsent = [:]
        // So do its attachment sends still uploading: stopped, so none can
        // land in (or be shown to) whoever signs in next.
        for job in uploadJobs.values { job.task?.cancel() }
        // URLCache.shared's disk tier is this account's too: its images, and
        // any API answer kept there (by an older build, whose API session used
        // it, or by a request outside APIClient to a server that doesn't send
        // no-store). Cleared off the main thread: it can hold 512 MB.
        DispatchQueue.global(qos: .utility).async { URLCache.shared.removeAllCachedResponses() }
        // A share still waiting for a conversation belongs to this account.
        discardPendingShare()
        currentUserId = nil
        currentUser = nil
        reportedUse = nil
        didInitialReady = false
        didLandInitialScreen = false
        readStates = [:]
        unreadBoundaryId = nil
        guilds = []
        channels = []
        messages = []
        messageCache = [:]
        messageCacheLRU = []
        wholeUpTo = [:]
        tailGappedChannelIds = []
        resetOpenWindowState()
        // Disappearing messages: this account's deadlines, timers and held read.
        expiryTimer?.invalidate()
        expiryTimer = nil
        expiryDeadlines = [:]
        serverClockOffset = nil
        heldAckChannelIds = []
        lastAckedMarker = [:]
        dmTimers = [:]
        dmTimerRevision = [:]
        dmMaxTtlSeconds = nil
        // Zekk Pets: this account's pets, dismissals and clock re-read; the
        // next sign-in may be to a server without them.
        petRefreshTask?.cancel()
        petRefreshTask = nil
        zekkPetEnabled = false
        dmPets = [:]
        dmPetRevision = [:]
        dismissedPetBanners = []
        // Pending pokes are this account's; the next sign-in may be to a
        // server that keeps none.
        pendingPokes = [:]
        pokeStateEnabled = false
        sendAttemptsEnabled = false
        // (pokeChangeSeq only ever grows: a DM-list fetch still in flight
        // compares against the count it started at.)
        pokeChangedAt = [:]
        pokeBackInFlight = []
        pokeSeenInFlight = []
        pokesUnseenAtOpen = [:]
        risingPoke = nil
        risenPokes = []
        petShakes = [:]
        pokeBanner = nil
        pictureProblem = nil
        notice = nil
        guildRights = [:]
        dms = []
        watchLists.signOut()
        // A DM fetch still in flight belongs to the session that ended: the
        // next one's loads must not join it (loadDMs), and its end must not
        // touch their spinner.
        dmsLoad.abandon()
        loadingDMs = false
        relationships = []
        dmNicknames = [:]
        dmNicknamesLoaded = false
        // (nicknameEditSeq only ever grows: a fetch in flight compares
        // against the count it started at.)
        nicknameEditedAt = [:]
        typing = [:]
        searchResults = []
        dmSearchResults = []
        sessions = []
        mentions = []
        discoverable = []
        adminStats = nil
        family = nil
        members = [:]
        roles = []
        profileUser = nil
        showMembers = false
        replyingTo = nil
        pins = []
        lightbox = nil
        saved = []
        savedIds = []
        presence = [:]
        // Clear the presence coalescing buffer too, or an in-flight flush
        // scheduled before logout could write prior-session statuses back into
        // the just-cleared map (~200ms window). Empty buffer → the flush
        // early-returns.
        pendingPresence.removeAll()
        presenceFlushScheduled = false
        inDMs = true   // DMs home (matches the default) so a re-login also lands clean
        railPage = nil
        showSettingsSheet = false
        stack = []
        threadList = []
        for id in [voiceChannelId, incomingCall?.channelId].compactMap({ $0 }) {
            CallManager.shared.callEnded(channelId: id, remoteEnded: false)
        }
        voiceChannelId = nil
        voiceStates = []
        voiceStatesByUser = [:]
        voiceTokenMissing = false
        incomingCall = nil
        rings = CallRings()
        // Hangups waiting for the DM list belong to this account's calls.
        pendingCallerCancels = []
        stageChannelId = nil
        stageParticipants = []
        myStageSpeaker = false
        stageTokenMissing = false
        Task { await voice.disconnect() }
        currentUserId = nil
        selectedGuild = nil
        selectedChannel = nil
        openSpot = nil
        sentHere = []
        sentAhead = nil
        failedSend = nil
        unsentTexts = []
        unsentRecordings.values.joined().forEach { $0.drop() }
        unsentRecordings = [:]
        decrypted = [:]
        replyOriginals = [:]
        e2eeKeyCache = [:]
        // Keyed by raw key bytes: they must not outlive the session either.
        verifierMemo = [:]
        clearDecryptedMedia()
        // Emoji bitmaps are per-session public assets with no ceiling; drop them
        // (and in-flight markers, so cleared emojis re-fetch) on sign-out so the
        // cache doesn't survive account switches unbounded.
        emojiImages = [:]
        emojiInFlight = []
        e2eeError = nil
    }

    // MARK: Selection

    func selectGuild(_ guild: Guild) {
        // Heal the voice roster for this server straight away rather than on
        // the next poll tick — opening a server is exactly when the user looks
        // at who is in its voice channels.
        lastGuildVoiceHeal = Date()
        Task { await reconcileGuildVoice(guild.id) }
        railPage = nil
        railContent = .normal
        inDMs = false
        // Wide layout: re-tapping the current guild shouldn't blank the
        // detail pane — land back on its first text channel.
        let first = isWideLayout && guild.id == selectedGuild?.id
            ? channels.first { $0.isText && !$0.isThread } : nil
        if let first, selectedChannel?.id == first.id, isShowingMessages(of: first) { return }
        resetStack()
        leaveOpenConversation()
        if guild.id == selectedGuild?.id {
            if let first { selectChannel(first) }
            return
        }
        selectedGuild = guild
        channels = []
        members = [:]
        guildEmojis = []
        Task { await loadChannels(guild) }
        Task { await loadMembers(guild) }
        Task { await loadRoles(guild) }
        Task { await loadEmojis() }
    }

    /// Switch the rail to DM mode.
    ///
    /// `preservingSelection` keeps `stack` + `selectedChannel` intact. ONLY the
    /// notification-tap path passes true, and only when the tapped DM is ALREADY
    /// the open conversation — because the reset below is destructive and, on
    /// that one path, silently fatal:
    ///
    /// `resetStack()` + `selectedChannel = nil`, followed (in the SAME MainActor
    /// turn) by re-pushing the identical `.messages(ch)` route, is INVISIBLE to
    /// SwiftUI. The stack goes [.messages(X)] → [] → [.messages(X)], but the turn
    /// is coalesced into one render whose routeKey (MainView.swift:542,
    /// "m-<id>-<depth>") is UNCHANGED. Same identity → same view instance →
    /// MessageListView's `.onAppear` (MessageViews.swift:333) does not re-fire →
    /// `openChannel()` never runs. That matters because openChannel is the ONLY
    /// writer that restores `selectedChannel` (:1491) — so it stayed nil, which
    /// in turn disabled EVERY recovery path, all of which guard on it:
    /// refreshOpenChannelLatest (:1968), reconcileOpenChannel (:1920), the 3s
    /// open-channel poll (:1157), and even the live MESSAGE_CREATE append
    /// (:4936). The conversation then sat stale with no network activity at all
    /// until the user backed out and re-entered (pop() → a real render of the
    /// root → a genuine identity change on re-entry → remount → load).
    func showDMs(preservingSelection: Bool = false) {
        railPage = nil
        railContent = .normal
        inDMs = true
        if !preservingSelection {
            resetStack()
            // Leave the open conversation the way pop() does: cache it, then
            // drop its rows and plaintext. jumpToDM (push, widget and deep-link
            // opens) comes through here and opens the next DM straight away;
            // without this, that DM's first frame drew the PREVIOUS
            // conversation's rows — decrypted E2EE text included — under the
            // new header, and the conversation being left was never cached
            // because selectedChannel was already nil when openChannel tried.
            leaveOpenConversation()
        }
        if dms.isEmpty { Task { await loadDMs() } }
    }

    func showMentions() {
        // Wide (iPad/Mac): fill the whole sidebar+detail area via railPage, like
        // Join/Create-server. Compact (iPhone): keep the existing in-rail content
        // view, which already works as intended.
        if isWideLayout {
            railPage = .mentions
            railContent = .normal
        } else {
            railPage = nil
            railContent = .mentions
        }
        resetStack()
    }

    // MARK: Navigation stack

    /// True when MainView is presenting the persistent three-pane layout
    /// (iPad / Mac, regular width). Changes route semantics from push
    /// (drill-down) to replace (master-detail) and hides back buttons.
    @Published var isWideLayout = false

    func selectChannel(_ channel: Channel) {
        noteInteraction()
        // Opening a DM is the strongest "this is a person I talk to" signal we
        // get, so it re-ranks the conversation in the system share sheet.
        // No-op for guild channels and cheap/throttled for DMs.
        donateShareSuggestion(channel)
        // Tell MainView this open is a cache hit (so it paints instantly) — it
        // then skips the route cross-fade and the conversation pops into place.
        openingCachedChannel = messageCache[channel.id] != nil
        if !isShowingMessages(of: channel) {
            openSpot = nil
            if selectedChannel?.id == channel.id {
                // Still selected, only covered by another page: then nothing
                // loads by itself, and it would open at an old place in its
                // history, or at the "New messages" of last time.
                freezeUnreadBoundary(channel)
                if openWindowIsGapped { Task { await loadLatestWindow() } }
            }
        }
        push(.messages(channel))
    }
    func openThreads(_ parent: Channel) { push(.threadList(parent)) }
    func clearChannel() { pop() }

    func push(_ route: Route) {
        // Any forward navigation closes the members view, so a drawer left open
        // at the channel-list root can't carry over and auto-open the sheet in
        // the channel you navigate into (e.g. via a notification tap).
        showMembers = false
        // Wide layout: sidebar selections REPLACE the detail pane instead of
        // stacking. Drill-downs within the detail (forum post -> its thread)
        // still stack so "back to posts" works: we only replace when the
        // current top is a leaf the sidebar owns (messages/voice) or empty.
        if isWideLayout {
            // Navigating to content always exits the mentions/saved inbox in
            // the wide layout (there's no back affordance to return through;
            // the rail highlight should track the visible pane). railPage is the
            // full-page host for Mentions on wide — clear it too, or the opened
            // channel never shows (the host keeps covering the detail pane).
            railContent = .normal
            railPage = nil
            switch stack.last {
            case nil, .messages?, .voice?:
                stack = [route]
            case .threadList?:
                // From a forum's post list, opening a post stacks; switching
                // channels from the sidebar replaces.
                if case .messages(let c) = route, c.isThread {
                    stack.append(route)
                } else {
                    stack = [route]
                }
            }
            return
        }
        stack.append(route)
    }
    func pop() {
        if !stack.isEmpty { stack.removeLast() }
        // Leaving a channel cancels any not-yet-consumed "jump to mention" /
        // notification deep-link target, so it can't apply to the next channel.
        pendingJump = nil
        pendingReplyMessageId = nil
        // Leaving ANY conversation closes the members view. Must run on every
        // pop (not just to root): a thread's people-icon tap sets showMembers
        // but can't present there; without clearing it on the way out it would
        // carry back to the parent text channel and auto-open the sheet.
        showMembers = false
        // Returning to the ROOT channel/DM list: drop the (potentially large)
        // message subtree NOW so the outgoing MessageListView collapses on the
        // SAME frame the 72pt server rail is re-inserted. Otherwise a populated
        // ScrollView/LazyVStack tears down a frame late and its still-full-width
        // layer covers the rail, eating its taps — the "rail dead after leaving
        // a channel that has messages" bug (an empty channel never hit it:
        // trivial subtree). openChannel() repopulates on the next open. Gated on
        // stack.isEmpty so popping a thread back to its parent channel (deeper
        // stack) doesn't wipe the parent's still-visible messages.
        if stack.isEmpty { leaveOpenConversation() }
    }

    /// Close the open conversation: cache its rows (snapshotCurrentChannel
    /// reads selectedChannel, so this must run before it is cleared), then drop
    /// its rows, decrypted plaintext and per-conversation state.
    private func leaveOpenConversation() {
        snapshotCurrentChannel()
        // After the snapshot, which reads the gap state of the rows it caches.
        resetOpenWindowState()
        messages = []
        selectedChannel = nil
        openSpot = nil
        pokesUnseenAtOpen = [:]
        risingPoke = nil
        typing = [:]
        replyingTo = nil
        pins = []
        decrypted = [:]
        replyOriginals = [:]
        unreadBoundaryId = nil
    }
    private func resetStack() { stack = []; threadList = []; showMembers = false; pendingJump = nil; pendingReplyMessageId = nil }

    /// True when `channel`'s message list is the page on screen — not merely
    /// the selected channel, which outlives its view (showMentions keeps it).
    func isShowingMessages(of channel: Channel) -> Bool {
        isShowingMessages(ofChannelId: channel.id)
    }

    func isShowingMessages(ofChannelId channelId: String) -> Bool {
        guard railPage == nil, case .messages(let c)? = stack.last else { return false }
        return c.id == channelId
    }

    /// The list of direct messages is the page on screen. A poke shows there by
    /// itself, as its emoji on the person's picture, and nothing may lie over
    /// the list (the owner's wish): no poke banner then.
    var isShowingDMList: Bool {
        inDMs && railContent == .normal && railPage == nil && stack.isEmpty
    }

    /// Opening a DM shows its poke (the bar under the header says who poked
    /// and offers Poke back). Separate from the read path: a poke creates no
    /// message, so a DM with nothing unread is never marked read. On a server
    /// that keeps pending pokes, opening marks it seen there — GET …/pokes
    /// flips it, and our other devices hear POKE_STATE — but it stays pending
    /// until it's answered. An older server keeps nothing to mark: the poke
    /// clears on open, as the pill always did.
    private func notePokeDMOpened(_ channelId: String) {
        raisePoke(channelId)
        // "Tap to open" is done, and it would cover the bar.
        if pokeBanner?.channelId == channelId { pokeBanner = nil }
        guard let pending = pendingPokes[channelId] else { return }
        guard serverKeeps(pending) else {
            setPendingPoke(channelId, nil)
            return
        }
        // Once per open: a re-appear (the keyboard, a sheet) mustn't ask again
        // while the first answer is on its way.
        guard !pending.seen, !pokeSeenInFlight.contains(channelId) else { return }
        pokeSeenInFlight.insert(channelId)
        Task {
            _ = await fetchPokeHistory(channelId)
            pokeSeenInFlight.remove(channelId)
        }
    }

    /// Their poke, unseen until now, in the chat that is on the screen: its
    /// emoji rises through it, once.
    private func raisePoke(_ channelId: String) {
        guard isShowingMessages(ofChannelId: channelId), readsCountAsSeen,
              let poke = pendingPoke(for: channelId), !poke.seen,
              risenPokes.insert(poke.id).inserted else { return }
        let rising = RisingPoke(channelId: channelId, pokeId: poke.id, emoji: poke.emoji,
                                count: poke.count, start: Date())
        risingPoke = rising
        petShakes[channelId] = rising.start
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(PokeBalloon.longest * 1_000_000_000))
            if self?.risingPoke == rising { self?.risingPoke = nil }
        }
    }

    /// The server keeps this poke's state: READY said so, or the poke came
    /// from the server with an id (the DM list, or a POKE carrying one —
    /// only such servers send them), which also covers a cold start that
    /// opens the DM before READY arrives.
    private func serverKeeps(_ poke: PendingPoke) -> Bool {
        pokeStateEnabled || UInt64(poke.id) != nil
    }

    /// The DM on screen has a poke nobody marked seen: mark it, as opening
    /// the DM does (notePokeDMOpened). A DM that was ALREADY open never runs
    /// that open again — the app came back to it (a push tap into the open
    /// chat, the app icon, Face ID), or its poke came in only through the DM
    /// list (a fresh READY after the socket slept replays no POKE) — so the
    /// user looked at the bar saying who poked while the DM row, the rail
    /// badge and their other devices went on calling it unseen. Called from
    /// those three places (openFromPush, resumeReading, hydratePendingPokes),
    /// with a read's gates (readsCountAsSeen: in use, not under the app
    /// lock). A poke sent a moment ago is looked at once more a little later
    /// instead: the server sends POKE just before it stores the poke, and a
    /// mark in between would mark nothing there while it read as seen here.
    private func markOnScreenPokeSeenIfNeeded(waitingForStore: Bool = true) {
        guard let c = selectedChannel, c.type == "dm", isShowingMessages(ofChannelId: c.id),
              readsCountAsSeen, let poke = pendingPokes[c.id], !poke.seen, serverKeeps(poke) else { return }
        raisePoke(c.id)
        if waitingForStore, PendingPokes.isJustSent(poke, now: Date()) {
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(PendingPokes.storeGraceSeconds * 1_000_000_000))
                self?.markOnScreenPokeSeenIfNeeded(waitingForStore: false)
            }
            return
        }
        notePokeDMOpened(c.id)
    }

    /// Called by MessageListView.onAppear to load the channel it shows.
    /// Guarded by id so a re-appear (keyboard etc.) doesn't reload.
    func openChannel(_ channel: Channel) {
        // Another conversation opening: what its poke history calls new is
        // what is unseen as of now (pokesUnseenAtOpen, filled by the fetch
        // notePokeDMOpened sends). Its rising emojis end with it, also where
        // one chat takes the other's place (iPad) instead of being left.
        if selectedChannel?.id != channel.id {
            pokesUnseenAtOpen = [:]
            risingPoke = nil
        }
        notePokeDMOpened(channel.id)
        guard selectedChannel?.id != channel.id else {
            // The view remounted for the channel that's ALREADY selected — e.g.
            // tapping a push notification INTO the open channel, re-tapping the
            // same DM in the list (going "back into" a conversation you were just
            // in), or (wide layout) Threads → re-tapping the same channel. We keep
            // scroll/decrypt state (no reset), but still top up from the server.
            //
            // Use refreshOpenChannelLatest() — a LATEST-window fetch (no cursor),
            // exactly what re-opening from scratch does — rather than the
            // after-cursor reconcileOpenChannel(). An after-cursor fetch only asks
            // for rows NEWER than what's loaded; if the store never saw the new
            // message (it arrived purely as a push while the gateway was asleep,
            // so `messages`/`dms.lastMessageId` don't know a newer id exists) the
            // reconcile's `knownLatest > after` guard is false and it fetches
            // nothing — the just-arrived message stays stranded until the 12s
            // poll. The latest-window merge always pulls the true tail and upserts
            // it in (dedup-safe), so "go back into the DM and the new message is
            // there" holds even when only a notification told us about it.
            if openSpot == nil { freezeUnreadBoundary(channel) }
            resumeReading()
            Task { await refreshOpenChannelLatest() }
            return
        }
        // The route animation has already consumed the cache-hit hint; clear it
        // so later non-cached navigations cross-fade normally.
        openingCachedChannel = false
        // Snapshot the channel we're LEAVING first — while `selectedChannel`
        // still points at it. snapshotCurrentChannel() reads selectedChannel?.id
        // and caches the resident `messages`; if we reassign selectedChannel
        // first, it would cache the OLD channel's messages under the NEW id
        // (cross-channel contamination). Mirrors what pop() already does.
        snapshotCurrentChannel()
        // The rows below are another conversation's: no gap, highlight or
        // buffered older page of the one we left carries over. (After the
        // snapshot, which reads the gap state of the rows it caches.)
        resetOpenWindowState()
        selectedChannel = channel
        openSpot = nil
        openFromServer = false
        sentHere = sentAhead.map { [$0] } ?? []
        sentAhead = nil
        // What an earlier open of this very chat still waits for was another
        // question (the window around a message, say).
        voidLoads()
        dropReplyJump()
        if pendingJump?.channelId != channel.id { pendingJump = nil }
        // Seed the new one from cache so a revisited conversation paints on THIS
        // frame (no empty→spinner→fade). loadMessages still runs below to
        // refresh + merge server truth. Rows whose disappearing deadline
        // passed while the chat was closed (or the app suspended) stay gone.
        messages = withoutExpired(messageCache[channel.id] ?? [])
        openHasPage = !messages.isEmpty
        if messageCache[channel.id] != nil { touchMessageCache(channel.id) }
        // Attachment sends still uploading into this chat: their bubbles went
        // with its rows when it was left, but the uploads ran on. (The fetch
        // below keeps them: in-flight sends always survive installWindow.)
        // And the texts that aren't sent.
        let bubbles = uploadPlaceholders(in: channel.id, besides: messages)
            + takeUnsentTexts(of: channel.id, besides: messages)
        if !bubbles.isEmpty {
            messages.append(contentsOf: bubbles)
            messages.sort(by: Message.olderFirst)
        }
        // Drop decrypted E2EE plaintext from the channel we're leaving —
        // it otherwise stayed resident for the whole session (only relock/
        // sign-out cleared it), defeating the "plaintext doesn't linger in
        // memory" intent and growing unbounded. decryptVisible() repopulates
        // for the new channel right after loadMessages.
        decrypted = [:]
        replyOriginals = [:]
        // If a locally cached key no longer matches this DM's verifier (it was
        // re-keyed, or belonged to a different password), drop it so we prompt
        // for the password rather than silently failing to decrypt. BEFORE the
        // seed decrypt below, so a stale key never decrypts the seeded rows.
        purgeStaleE2EEKey(channel)
        registerE2EEPurgeProofIfNeeded(channel)
        // Re-derive plaintext for any seeded rows immediately — synchronously,
        // see decryptVisible — so a cached E2EE convo is never shown as
        // undecryptable, not even for a frame (selectedChannel is set above).
        if !messages.isEmpty { decryptVisible() }
        typing = [:]
        replyingTo = nil
        pins = []
        hasMoreMessages = true
        loadingOlder = false
        pendingScrollAnchorId = nil
        freezeUnreadBoundary(channel)
        // Opened for one message (a notification, a mention) that is among
        // the remembered rows: shown at once, not after the server's answer.
        // That is the newest page then, as with any open, and the reader stays
        // at this message.
        if !oldMessageList, let id = pendingJump?.messageId, let m = messages.first(where: { $0.id == id }) {
            pendingScrollAnchorId = id
            pendingJump = nil
            if pendingReplyMessageId == id {
                pendingReplyMessageId = nil
                replyingTo = m
            }
        }
        Task {
            guard await loadMessages(channel), channel.id == selectedChannel?.id else { return }
            markChannelRead(channel)
            await loadSavedMembership(messages.map { $0.id })
        }
        Task { await loadPins(channel) }
        // The DM's disappearing-messages timer, so the header badge and the
        // settings row know it without opening the settings sheet.
        if channel.isDM { Task { await loadDmSettings(channel.id) } }
        // The 1:1 DM's Zekk Pet (header pet, adopt banner). Clears the
        // previous DM's clock re-read first.
        schedulePetRefresh()
        if channel.type == "dm", zekkPetEnabled { Task { await loadDmPet(channel.id) } }
    }

    /// Freeze the unread boundary (last-read id) before we ack on open, but
    /// only when the channel actually has unread messages past it.
    private func freezeUnreadBoundary(_ channel: Channel) {
        if let prevRead = readStates[channel.id]?.lastMessageId,
           let last = channel.lastMessageId, snowflakeGreater(last, than: prevRead) {
            unreadBoundaryId = prevRead
        } else {
            unreadBoundaryId = nil
        }
    }

    /// THE presence resolver: one map, one answer, every surface.
    ///
    /// There is deliberately NO `fallback:` parameter. It used to take one, and
    /// that parameter *was* the split-brain: each call site handed it a
    /// different per-object embedded status — a `listMembers` snapshot in the
    /// member list, a PER-MESSAGE `message.author.status` in the message row, a
    /// DM-list snapshot in the chat header — so two surfaces showing the same
    /// person side by side resolved to two different frozen values the moment
    /// `presence` had no entry. (The message-row one never refreshes at all: it
    /// is embedded at fetch time.)
    ///
    /// The answer is to keep the MAP complete rather than to paper over holes
    /// per-site — see `seedPresence`, which every REST loader now feeds
    /// (members, DM recipients, relationships, event attendees, message
    /// authors). Android reached the same shape in `AppStore.kt presenceOf` +
    /// `seedPresence`.
    func status(for userId: String?) -> String {
        if let userId {
            // The SELF user. On a server with multi-device presence our own
            // PRESENCE_UPDATEs reach us and `presence` holds the effective
            // status (online while any of our devices is in use, else away);
            // before the first one, the self user's `effectiveStatus` (an
            // older multi-device server sent it as `status`). Chosen Invisible
            // shows Invisible (those frames say offline). An older server
            // never echoes our own presence back, and there the chosen status
            // is the presence; a stale pre-connect "offline" (getMe ran before
            // the gateway identified) means nothing — while we're in the app
            // we are online, so report "online" unless a deliberate status
            // (idle/dnd/invisible) was chosen in Settings. See
            // DevicePresence.selfStatus.
            if userId == currentUserId {
                let chosen = DevicePresence.pickerStatus(
                    chosen: currentChosenStatus?() ?? currentUser?.chosenStatus,
                    status: currentUser?.status
                )
                return DevicePresence.selfStatus(
                    chosen: chosen, live: presence[userId],
                    effective: currentUser?.effectiveStatus ?? currentUser?.status,
                    serverDerives: serverDerivesPresence
                )
            }
            if let s = presence[userId] { return s }
        }
        return "offline"
    }

    /// Our own status as the server pushed it (READY, or the PRESENCE_UPDATE
    /// to our own connections): patch our copy of the self user and
    /// Session's, which the Settings picker reads. The pick goes to both
    /// `chosenStatus` and `status` (which carries the pick too); `effective`
    /// nil = leave `effectiveStatus` alone.
    private func noteSelfStatus(chosen: String, effective: String?) {
        if var u = currentUser {
            u.chosenStatus = chosen
            u.status = chosen
            if let effective { u.effectiveStatus = effective }
            if u != currentUser { currentUser = u }
        }
        applySelfStatus?(chosen, effective)
    }

    /// Snapshot of `presence` to hand to `seedPresence` — take it immediately
    /// BEFORE the fetch suspends.
    ///
    /// Folds buffered live events in first so the snapshot reflects known live
    /// state; events arriving DURING the fetch stay buffered and the debounced
    /// flush applies them afterwards, so a live event still wins.
    private func presenceSnapshot() -> [String: String] {
        flushPendingPresence()
        return presence
    }

    /// Fill the presence map from REST user snapshots — the ONE seeding rule,
    /// shared by every loader. (Android: `AppStore.kt seedPresence`.)
    ///
    /// The REST `status` is the point-in-time DB baseline, and applying it
    /// REPAIRS an entry that a missed PRESENCE_UPDATE left stale — which is the
    /// whole reason seeding exists (an "only write when missing" merge lets a
    /// single dropped event pin a user offline forever). But a live event that
    /// landed WHILE the fetch was in flight is fresher and must win, or locking
    /// the phone mid-load downgrades a just-online friend back to the snapshot.
    ///
    /// Nothing carries a timestamp, so freshness is inferred by diffing across
    /// the await. `before` is the map captured immediately before the network
    /// call; `presence` now also includes anything applied during it:
    ///   • entry changed during the fetch   → a live event won; keep it
    ///   • entry unchanged during the fetch → apply the REST baseline
    ///
    /// One assignment at the end: per-entry writes publish N times and
    /// re-render every observer once per user.
    private func seedPresence(_ users: [PublicUser], before: [String: String]) {
        guard !users.isEmpty else { return }
        var seeded = presence
        for u in users {
            guard let s = u.status else { continue }
            let changedDuringFetch = presence[u.id] != before[u.id]
            if !changedDuringFetch { seeded[u.id] = s }
        }
        if seeded != presence { presence = seeded }
    }

    // MARK: Loading

    private var guildsLoadTask: Task<Void, Never>?
    /// Single-flight: concurrent callers (start() + a deep-link's openFromPush)
    /// share ONE GET /guilds and ALL await its completion. An early-return guard
    /// would let the second caller return before `guilds` was populated, so a
    /// deep-link's guild resolution could silently no-op; awaiting the shared
    /// task fixes that and still avoids the double-fetch.
    func loadGuilds() async {
        if let existing = guildsLoadTask { await existing.value; return }
        let task = Task { await self.performLoadGuilds() }
        guildsLoadTask = task
        await task.value
        guildsLoadTask = nil
    }

    private func performLoadGuilds() async {
        loadingGuilds = true; errorText = nil
        defer { loadingGuilds = false }
        do {
            guilds = try await api.guilds()
            // Auto-select the first guild for a faster first paint — but NOT
            // when we've intentionally landed on DMs (the default launch view),
            // or this late guilds response would stomp the DMs landing. Also
            // require nothing to be open (selectedChannel == nil): on a resume,
            // foregroundReconnect re-runs loadGuilds, and reselecting a guild
            // here NILS selectedChannel (selectGuild), so a send fired into an
            // already-open DM would silently no-op (guard in send()). This is
            // the reported "message won't send / no bubble after resume" bug.
            if selectedGuild == nil, !inDMs, selectedChannel == nil, let first = guilds.first {
                selectGuild(first)
            }
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    private var dmsAge = ListAge()
    private let dmsLoad = SharedLoad()
    /// Single-flight (see loadGuilds): start(), the DMs landing, and a DM
    /// deep-link can all request a load; they share ONE GET /dms and await its
    /// real completion — so openFromPush reliably sees the loaded `dms` (an
    /// early-return guard could leave `dms` empty when it's checked) and we
    /// don't double-fetch.
    func loadDMs() async {
        await dmsLoad.join { [self] in await performLoadDMs() }
    }

    /// Apply any buffered PRESENCE_UPDATE events to `presence` in a single
    /// @Published mutation (only when something actually changed, to avoid a
    /// no-op render).
    private func flushPendingPresence() {
        guard !pendingPresence.isEmpty else { return }
        var next = presence
        var changed = false
        for (uid, status) in pendingPresence where next[uid] != status {
            next[uid] = status
            changed = true
        }
        pendingPresence.removeAll()
        if changed { presence = next }
    }

    // DELIBERATELY NOT STAMPING `lastSeenAt` LOCALLY on an observed
    // online→offline transition. It looks like a harmless freshness fix, and
    // it re-opens the exact hole the server's SQL guard exists to close.
    //
    // Going Invisible is broadcast as `offline`, indistinguishable from a real
    // disconnect. But the server only advances `last_seen_at` on a genuine
    // disconnect — never when its owner goes invisible. So a local stamp makes
    // the two cases diverge on refresh:
    //
    //   real disconnect → "just now",  refresh → still "just now"
    //   went Invisible  → "just now",  refresh → snaps back to "5h ago"
    //
    // A timestamp that jumps BACKWARDS is a reliable tell for "this person went
    // invisible, they're online right now" — precisely the bit Invisible
    // exists to hide. Showing a slightly stale value until the next
    // `loadRelationships()` is the correct trade.

    /// Debounce a flush of `pendingPresence` (~200ms). Coalesces a burst of
    /// presence events into one `presence` write. `presenceFlushScheduled`
    /// ensures only one timer is in flight.
    private func schedulePresenceFlush() {
        guard !presenceFlushScheduled else { return }
        presenceFlushScheduled = true
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 200_000_000)
            presenceFlushScheduled = false
            flushPendingPresence()
        }
    }

    private func performLoadDMs() async {
        // A sign-out while this is in flight: its answer is the old session's.
        let epochAtStart = sessionEpoch
        let request = dmsAge.ask(connection: gateway.connection)
        loadingDMs = true
        defer { if sessionEpoch == epochAtStart { loadingDMs = false } }
        // An E2EE change applied while this fetch is in flight (CHANNEL_UPDATE,
        // enable/disable) is newer than the response; see noteE2EEChange.
        let e2eeSeqAtStart = e2eeChangeSeq
        // Snapshot presence BEFORE the network call suspends. Any gateway
        // PRESENCE_UPDATE applied while we're awaiting mutates `presence`
        // (same MainActor, so it's serialized, not a data race) — diffing
        // against this snapshot tells `seedPresence` which users got a fresher
        // live status mid-fetch.
        let presenceBefore = presenceSnapshot()
        // Pending pokes changed live while this fetch is in flight are newer
        // than its answer (see hydratePendingPokes).
        let pokeSeqAtStart = pokeChangeSeq
        do {
            var fetched = try await api.listDMs()
            // Not the old account's list into the next one's screens, or onto
            // the watch.
            guard sessionEpoch == epochAtStart else { return }
            for i in fetched.indices {
                guard let at = e2eeChangedAt[fetched[i].id], at >= e2eeSeqAtStart,
                      let held = dms.first(where: { $0.id == fetched[i].id }) else { continue }
                fetched[i].e2eeEnabled = held.e2eeEnabled
                fetched[i].e2eeSalt = held.e2eeSalt
                fetched[i].e2eeVerifier = held.e2eeVerifier
                fetched[i].e2eePurgeProofSet = held.e2eePurgeProofSet
                fetched[i].e2eeSuppressed = held.e2eeSuppressed
            }
            // Encryption turned off while this device couldn't hear the
            // CHANNEL_UPDATE (socket down past the server's resume window, or
            // the app not running): this list is the only notice, so drop the
            // key as handleChannelUpdate does. After the loop above, so an E2EE
            // change applied during the fetch keeps its key. Not for a DM shown
            // unencrypted only because it's supervised: its encrypted history
            // is still there and reads with this key.
            let keyed = e2eeKeyedChannelIds()
            for dm in fetched where !dm.isE2EE && dm.e2eeSuppressed != true && keyed.contains(dm.id)
                && (e2eeChangedAt[dm.id] ?? Int.min) < e2eeSeqAtStart {
                relockE2EE(dm.id)
            }
            // Most-recently-active first. Numeric snowflake comparison — plain
            // string > is wrong across id-length boundaries ("99" > "100").
            // Channels with no messages fall back to their own id (creation).
            dms = fetched.sorted {
                snowflakeGreater($0.lastMessageId ?? $0.id, than: $1.lastMessageId ?? $1.id)
            }
            dmsAge.answer(request)
            watchLists.loadFinished(startedIn: epochAtStart)
            hydratePendingPokes(from: fetched, changedAfter: pokeSeqAtStart)
            // Every legacy encrypted DM we already hold the key for, not just
            // the open one (a cold start can select a DM before this loads).
            for dm in dms { registerE2EEPurgeProofIfNeeded(dm) }
            // A caller's hangup may have arrived before `dms` loaded on a cold
            // VoIP launch — now that DMs are here, dismiss those CallKit rings.
            if !pendingCallerCancels.isEmpty {
                for callerId in pendingCallerCancels {
                    if let cid = dms.first(where: {
                        $0.type == "dm" && ($0.recipients?.contains(where: { $0.id == callerId }) ?? false)
                    })?.id {
                        stopRinging(cid)
                    }
                }
                pendingCallerCancels.removeAll()
            }
            // Seed presence from the DM recipients through the shared rule
            // (see seedPresence): REST repairs a stale entry, a live event that
            // landed mid-fetch still wins.
            seedPresence(dms.flatMap { $0.recipients ?? [] }, before: presenceBefore)
        } catch {
            guard sessionEpoch == epochAtStart else { return }
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
        // The watch poke app's target list comes from the DM list — refresh it
        // whenever the DMs (re)load.
        syncWatch()
        // The lists just sent carry the nicknames ("wifey"), which load apart
        // from them (start, foreground, READY). If no nickname fetch has
        // succeeded in this session, they went without, and the watch
        // replaced the ones it had: Siri on the wrist couldn't find "wifey"
        // until the next foreground. Fetch them again; an answer that changes
        // anything re-sends the lists with them.
        if !dmNicknamesLoaded { Task { await loadDmNicknames() } }
    }

    /// The recent 1:1 DM peers the watch can poke / message, newest first.
    /// Shared by the proactive push (`syncWatch`) and the on-demand pull
    /// (`WatchSync.snapshotProvider`) so both hand the watch the same list.
    func watchTargets() -> [WatchTargetTuple] {
        dms
            .filter { $0.type == "dm" }
            .prefix(12)
            .map { dm -> WatchTargetTuple in
                // For E2EE DMs, relay the (verified) 32-byte key as base64 so the
                // watch can encrypt outgoing + decrypt incoming itself. The e2ee
                // flag rides along even when we have no key, so the watch knows to
                // refuse a plaintext send rather than leak. The streak lets the
                // wrist show what level you're at.
                let keyB64 = dm.isE2EE ? e2eeKey(for: dm)?.base64EncodedString() : nil
                // The names the watch's Siri extensions match against: the
                // three the phone's extensions use, plus the private nickname,
                // which the phone's Siri learns from its donations and the
                // watch's can only learn from here.
                let peer = dm.dmAvatarUser
                var linkedName: String?
                if let peerId = peer?.id { linkedName = ContactLinks.contactName(forUserId: peerId) }
                return (id: dm.id, name: dm.dmTitle, streak: dm.streak ?? 0, e2ee: dm.isE2EE,
                        e2eeKeyBase64: keyB64, username: peer?.username, contactName: linkedName,
                        nickname: dmNickname(peer?.id))
            }
    }

    /// EVERY 1:1 DM, for Siri on the watch: the 12 targets above are what the
    /// watch can poke and read, but a voice message should reach anyone the
    /// phone can. Names only, never a key.
    func watchDirectory() -> [WatchDirectoryEntry] {
        dms
            .filter { $0.type == "dm" }
            .compactMap { dm -> WatchDirectoryEntry? in
                guard let peer = dm.dmAvatarUser else { return nil }
                return WatchDirectoryEntry(
                    channelId: dm.id, userId: peer.id, name: dm.dmTitle,
                    username: peer.username ?? "",
                    contactName: ContactLinks.contactName(forUserId: peer.id),
                    e2ee: dm.isE2EE,
                    nickname: dmNickname(peer.id),
                )
            }
    }

    /// What the watch is sent, push and pull alike. The intent token is read
    /// back from the App Group, where ensureIntentToken keeps the one copy.
    /// The DM lists once they have loaded, [] from a sign-out until then
    /// (see WatchListGate.list).
    func watchSnapshot() -> WatchSnapshot {
        WatchSnapshot(
            token: api.token,
            intentToken: WidgetBridge.intentToken(),
            intentTokenExpiresAt: WidgetBridge.intentTokenExpiresAt(),
            targets: watchLists.list(watchTargets),
            directory: watchLists.list(watchDirectory),
            themeId: themeId,
        )
    }

    /// Push the current auth token + recent 1:1 DM peers to the Apple Watch
    /// poke app over WatchConnectivity. Cheap + coalesced (latest-wins).
    func syncWatch() {
        WatchSync.shared.sync(watchSnapshot())
        // The Home/Lock-Screen widget shares the same trigger (DM list / token
        // changed) — publish to the App Group + reload its timeline.
        syncWidgets()
    }

    /// Publish the recent DMs + token to the App Group so the WidgetKit
    /// extension can render the "Quick DM" widget and fire a one-tap poke, then
    /// nudge WidgetKit to reload. Cheap + idempotent (latest-wins).
    func syncWidgets() {
        // 30 rather than 12: the widget only ever shows a handful, but this is
        // also the list the SiriKit extension resolves "message <name>"
        // against first, and a voice request for someone you spoke to last
        // week should still find them. The App Intent reads the directory of
        // every 1:1 DM published below.
        //
        // The `type == "dm"` filter is load-bearing beyond the widget: these
        // lists are the ONLY thing Siri can address, so one-to-one DMs are the
        // only conversations Siri can send to. Group DMs and server channels
        // are unaddressable by construction, not by a check that could be
        // forgotten.
        let all = dms
            .filter { $0.type == "dm" }
            .map { channel -> WidgetDM in
                let peer = channel.dmAvatarUser
                // The name on a linked Contacts card, when there is one: what
                // the user actually says to Siri.
                var linkedName: String?
                if let peerId = peer?.id {
                    linkedName = ContactLinks.contactName(forUserId: peerId)
                }
                return WidgetDM(
                    id: channel.id,
                    name: channel.dmTitle,
                    streak: channel.streak ?? 0,
                    avatarURL: assetURL(peer?.avatarUrl)?.absoluteString,
                    isE2EE: channel.isE2EE,
                    peerUserId: peer?.id,
                    peerUsername: peer?.username,
                    contactName: linkedName,
                )
            }
        WidgetBridge.publish(dms: Array(all.prefix(30)), token: api.token)
        // Siri's directory: every 1:1 DM, newest first, names only. How many
        // of them are offered to Siri's phrase index is budgeted on the
        // reading side (ZekktrisPeerQuery.suggested); a spoken answer is
        // searched against all of them.
        WidgetBridge.publishSiriDirectory(all.map { dm -> WidgetDM in
            var entry = dm
            entry.avatarURL = nil
            return entry
        })
        WidgetCenter.shared.reloadAllTimelines()
        // A name spoken inside an App Shortcut phrase is matched against an
        // index Siri holds, not by asking the app, and that index is only
        // rebuilt when told. Without this a new DM — or a newly linked contact
        // name — is heard and dropped. (The SiriKit path uses donations
        // instead; this is the App Intents equivalent.)
        ZekktrisShortcuts.updateAppShortcutParameters()
    }

    /// Keep an intent token in the App Group for Siri, the widget and the
    /// watch: mint one when there is none or it expires within 7 days.
    ///
    /// Those processes can't refresh, so the access-token copy they were
    /// given died 15 minutes after the app was last used, and Siri sends
    /// failed with "continue in Zekktris". The intent token lasts 30 days and
    /// can only list DMs, send in a DM and poke. Minted with this session's
    /// normal Bearer token (refreshing it first if needed); an older server
    /// answers 404, which leaves it absent, and the extensions keep sending
    /// the access-token copy as before. Called on sign-in, on foreground and
    /// after a token refresh; at most one try per 10 minutes unless one
    /// succeeds.
    ///
    /// Also once when the stored token has no scopes recorded with it: it was
    /// minted before this build kept them, so whether it may upload files
    /// (the share sheet's photo send, 'dm-upload') is unknown, and a new one
    /// says. An older server lists none, which is stored as an empty list
    /// (see WidgetBridge.intentTokenScopes), so that is asked once, not on
    /// every foreground.
    func ensureIntentToken() {
        guard api.token?.isEmpty == false else { return }
        if WidgetBridge.intentToken() != nil,
           let expiry = WidgetBridge.intentTokenExpiry(),
           expiry.timeIntervalSinceNow > 7 * 86_400,
           WidgetBridge.intentTokenScopes() != nil {
            return
        }
        if let last = intentTokenAttemptAt, Date().timeIntervalSince(last) < 10 * 60 { return }
        intentTokenAttemptAt = Date()
        let api = self.api
        intentTokenTask = Task { [weak self] in
            do {
                let grant = try await api.mintIntentToken()
                // Signed out while it was in flight: stop() cancelled this,
                // and has already wiped the App Group.
                guard !Task.isCancelled, let self else { return }
                WidgetBridge.publishIntentToken(grant.token, expiresAt: grant.expiresAt, scopes: grant.scopes ?? [])
                // The watch gets it in the same context as everything else.
                self.syncWatch()
            } catch let err as APIError where err.status == 404 {
                // A server without intent tokens. One left from before a
                // downgrade would only be refused, so don't keep it.
                guard !Task.isCancelled else { return }
                WidgetBridge.publishIntentToken(nil, expiresAt: nil)
            } catch {
                // Offline, rate-limited, 5xx: keep whatever is stored; the
                // next foreground or refresh tries again.
            }
        }
    }

    // MARK: Share Suggestions (system share sheet)

    /// May we offer this account's conversations as share targets at all?
    ///
    /// A donation puts a contact's name + face into the share sheet of EVERY
    /// other app on the device, outside anything Zekktris can gate — so a
    /// supervised account that isn't allowed to DM must not donate, and anything
    /// already donated has to be revoked (see `loadFamily`). An unsupervised
    /// account has no `restrictions` blob and is always allowed.
    ///
    /// NOT A LIVE-SESSION TEST — this is NEW-1 on
    /// `ShareSuggestions.donationsEnabled`, and it is why donations are off.
    /// `stop()` nils `family`, and "no family blob" reads as allowed here, so a
    /// continuation resuming after sign-out passes this guard. It is still the
    /// right *supervision* check; it just cannot be the only gate. Anyone
    /// re-enabling donation must pair it with a positive check on a live
    /// `currentUserId`, captured at donate time and re-checked at write time.
    var shareSuggestionsAllowed: Bool {
        // NEW-1 FIX: a LIVE session is required, positively. This used to test
        // only the supervision blob, and `stop()` nils `family` on sign-out — so
        // a signed-out session read "no restrictions" as "allowed", and a send()
        // continuation resuming after logout could re-arm the latch and donate a
        // contact onto a signed-out phone. Android was protected by its
        // `phase != Ready` check; iOS had no equivalent. `stop()` also nils
        // currentUserId, so this is the same signal.
        guard currentUserId != nil else { return false }
        guard let family else { return true }
        if family.restrictedHeavily == true { return false }
        guard let r = family.restrictions else { return true }
        return r.allowMessaging && r.dmPolicy != "none"
    }

    /// Donate a DM to iOS Share Suggestions so it can be offered as a direct
    /// share target in other apps. Conversation identity only — the recipients,
    /// the name the VIEWER sees (personal nickname wins, same as everywhere
    /// else), and their avatar. Never message content, so E2EE DMs donate the
    /// same payload plaintext ones do.
    ///
    /// Cheap + throttled inside `ShareSuggestions`, so it's safe on every open
    /// and every send.
    ///
    /// LIVE: `donationsEnabled` is true, so this really does write to the
    /// system index. (Both this comment and QuickReply's header said it was a
    /// no-op long after the flag was turned back on — donated conversations are
    /// what carry `contactIdentifier` to Siri, so the difference matters.)
    /// Revocation — `deleteConversation` / `deleteAll` at the call sites in
    /// `stop()`, `blockUser`, `closeDM`, `CHANNEL_DELETE` and `loadFamily` — is
    /// unconditional and must stay live.
    /// `force` bypasses the once-a-minute throttle. Linking or unlinking a
    /// contact must take effect now — the donation is what carries (or drops)
    /// the contact identifier, and a throttled no-op reads as the feature not
    /// working.
    func donateShareSuggestion(_ channel: Channel, force: Bool = false) {
        guard channel.isDM, shareSuggestionsAllowed else { return }
        // Bots aren't share targets, and a DM with nobody left in it would
        // donate a faceless row.
        let peers = (channel.recipients ?? []).filter { $0.isBot != true }
        guard !peers.isEmpty else { return }
        // A blocked person must not be re-offered as a share target — otherwise
        // simply opening the (still-listed) DM would undo the revocation
        // `blockUser` just performed.
        //
        // NEW-3 FIX: scoped to 1:1, matching `blockUser`. Bailing on a blocked
        // participant of a GROUP DM was worse than no guard at all: `blockUser`
        // deliberately leaves group donations in place (the group is still live
        // for its other members), so refusing to re-donate meant the existing
        // entry could never be refreshed — freezing the blocked member's name and
        // face in the system index permanently.
        if channel.type == "dm",
           peers.contains(where: { relationshipType(with: $0.id) == "blocked" }) { return }
        // Re-arm after a sign-out / supervision `deleteAll()` latched donations
        // off: reaching here means a live session that the supervision gate
        // allows. Mirrors Android's `ShareShortcuts.enable()` in
        // `refreshShareShortcuts`.
        ShareSuggestions.enable()
        let recipients = peers.map {
            ShareSuggestions.Recipient(
                id: $0.id,
                name: dmNickname($0.id) ?? $0.name,
                avatarURL: assetURL($0.avatarUrl)
            )
        }
        ShareSuggestions.donate(
            ShareSuggestions.Conversation(
                channelId: channel.id,
                title: dmDisplayTitle(channel),
                isGroup: channel.type == "group_dm",
                recipients: recipients
            ),
            force: force
        )
    }

    /// Reorder sibling channels within a group (a category, or the
    /// uncategorized top level). Optimistically renumbers local positions so
    /// the list re-sorts immediately; reverts via reload on failure.
    /// Persist a whole channel order as `{id, position, parentId}` rows.
    ///
    /// `position` is the index WITHIN the sibling group — top-level categories,
    /// top-level channels, and each category's children are numbered
    /// independently. That is what the server stores and what the web client
    /// sends (apps/web/src/lib/useChannelDragReorder.ts), so all three clients
    /// agree on what a position means.
    ///
    /// Replaces an older single-parent version that took one `parentId` for the
    /// entire batch and so could only ever reorder inside one group — it could
    /// not express "this channel moved to that category", which is the whole
    /// point of dragging across headings.
    /// Save a dragged channel order, which the list shows at once. Returns nil
    /// once saved, else what to tell the person: why the server refused it, or
    /// that it left some of it out.
    func applyChannelOrder(_ changes: [ChannelMoves.Change]) async -> String? {
        guard let g = selectedGuild else { return nil }
        let before = channels
        channels = before.with(changes)
        let wanted = channelMoves
        // The server names only the rows it moved, and the page for this sends all.
        let moves = zip(before, channels).filter { $0 != $1 }.map(\.0.id)
        do {
            let list = ChannelsWrap(channels: before, permissions: guildRights[g.id])
            let moved = Set(try await channelList(g).save({ saved in
                ChannelsWrap(channels: saved.channels.with(changes), permissions: saved.permissions)
            }, of: list) { [api] in
                try await api.reorderChannels(guildId: g.id, channels: changes.map(\.json))
            }.map(\.id))
            guard selectedGuild?.id == g.id else { return nil }
            await loadChannels(g)
            // It also leaves out a channel that one moved out of one's own sight.
            let asWanted = moves.allSatisfy(moved.contains) || selectedGuild?.id != g.id || channelMoves.stands(like: wanted)
            return asWanted ? nil : "Some channels stay where they were: you can't manage them"
        } catch {
            if selectedGuild?.id == g.id { await loadChannels(g) }
            return "Couldn't save the new order: \((error as? APIError)?.message ?? error.localizedDescription)"
        }
    }

    func loadChannels(_ guild: Guild) async {
        loadingChannels = true
        defer { if guild.id == selectedGuild?.id { loadingChannels = false } }
        do {
            try await channelList(guild).reload()
            // Wide layout (iPad/Mac): land on the first text channel like the
            // web's "/" route, so the detail pane isn't an empty placeholder.
            if guild.id == selectedGuild?.id, isWideLayout, stack.isEmpty,
               let first = channels.first(where: { $0.isText && !$0.isThread }) {
                selectChannel(first)
            }
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// The channel list of each server that was looked at.
    private var channelLists: [String: Reloads<ChannelsWrap>] = [:]

    /// What one may do in each server that was looked at, as the server says
    /// (see CopyIds). It comes with the channels.
    @Published private(set) var guildRights: [String: String] = [:]

    func mayCopyIds(of guild: Guild) -> Bool {
        CopyIds.may(ownerId: guild.ownerId, userId: currentUserId, isInstanceAdmin: currentUser?.isAdmin == true,
                    rights: guildRights[guild.id])
    }

    func copyId(_ id: String, of what: String) {
        UIPasteboard.general.string = id
        notice = "\(what) ID copied"
    }

    private func channelList(_ guild: Guild) -> Reloads<ChannelsWrap> {
        if let list = channelLists[guild.id] { return list }
        let list = Reloads { [api] in
            try await api.channels(guildId: guild.id)
        } show: { [weak self] all in
            guard let self else { return }
            if guildRights[guild.id] != all.permissions { guildRights[guild.id] = all.permissions }
            // (Another server was chosen meanwhile.)
            guard guild.id == selectedGuild?.id else { return }
            // Only this guild, sorted by the server-provided position.
            channels = all.channels.sorted { ($0.position ?? 0) < ($1.position ?? 0) }
        }
        channelLists[guild.id] = list
        return list
    }

    /// The newest page of the open chat, or the window around the message the
    /// reader is to be taken to (pendingJump).
    ///
    /// Whoever is up in the history stays there, and so do the older rows they
    /// paged in: this also runs while a chat is open (a new connection, a
    /// message this app couldn't read), and the answer to an open's own load
    /// can come long after they began to scroll. `replacing`: they asked for
    /// the end of the chat, so nothing that was loaded has to stay.
    ///
    /// Returns false when it asked for nothing: a jump's window is on its way.
    @discardableResult
    func loadMessages(_ channel: Channel, replacing: Bool = false) async -> Bool {
        // "Jump to mention": load a window centered on the target id (instead of
        // the most recent page) and scroll to it once merged. Consumed up front
        // so it can't leak into a later, unrelated load.
        var jump: String?
        if let pending = pendingJump, pending.channelId == channel.id {
            jump = pending.messageId
            pendingJump = nil
        }
        let jumpId = jump
        if jumpId == nil, jumpLoad != nil, channel.id == selectedChannel?.id { return false }
        loadsBegun += 1
        let load = loadsBegun
        if jumpId != nil || replacing {
            jumpLoad = jumpId == nil ? nil : load
            presentLoad = jumpId == nil ? load : nil
            firstLoadThatCounts = load
            dropReplyJump()
        }
        loadsUnderWay.insert(load)
        loadingMessages = true
        defer {
            if jumpLoad == load { jumpLoad = nil }
            if presentLoad == load { presentLoad = nil }
            loadsUnderWay.remove(load)
            loadingMessages = loadsUnderWay.contains { $0 >= firstLoadThatCounts }
            // (No rows and no answer either: that is no empty chat.)
            if load >= firstLoadThatCounts, channel.id == selectedChannel?.id, openHasPage { openFromServer = true }
        }
        let loadedThen = Set(messages.map(\.id))
        // Whatever this loads replaces the rows a buffered older page was
        // fetched to go in front of.
        invalidateOlderPrefetch()
        let presenceBefore = presenceSnapshot()
        let gapEpoch = tailGapEpoch
        do {
            let fetched = try await api.messages(channelId: channel.id, limit: 50, around: jumpId)
            guard channel.id == selectedChannel?.id, load >= firstLoadThatCounts else { return true }
            // (What was asked for before this has nothing newer to say.)
            firstLoadThatCounts = load
            openHasPage = true
            // A jump's window ends about 25 rows past the target, so it may
            // stop short of the newest (see openWindowIsGapped).
            let gapped = jumpId.map {
                !aroundWindowReachesNewest(fetched, around: $0, limit: 50, channelId: channel.id)
            } ?? false
            let wasGapped = openWindowIsGapped
            var olderStay = false
            if jumpId == nil, !replacing, !oldMessageList {
                // (Another catch-up has just made it one, for a reader who is
                // up there.)
                if wasGapped { return true }
                let joins = !Self.latestLeavesGap(wholeRows, latest: fetched, pageSize: 50, kept: withoutExpired(fetched))
                if !joins, readerIsAbove(fetched) {
                    stopShortOfPresent(channel, before: fetched)
                    return true
                }
                // (A page that isn't full goes back to the very first message:
                // what is loaded from before it is gone from the server.)
                olderStay = joins && readerIsInHistory && fetched.count >= 50
            }
            let hadMore = hasMoreMessages
            let merged = installWindow(fetched, in: channel, loadedThen: gapped ? nil : loadedThen, keepingOlder: olderStay)
            openFromServer = true
            if gapped { openWholeUpTo = nil } else { reachedPresent(Self.newest(of: fetched), load: load) }
            setOpenWindowGap(gapped, endingAt: fetched)
            // (Past a gap nothing is read before it is loaded.)
            if !gapped { markChannelRead(channel) }
            // The latest window: the loaded rows reach the server's newest
            // again. A jump's window may not: mark it until a latest-window
            // fetch tops it up (kept for every jump window, even one that
            // reaches the newest — the read-state rollback guard has always
            // treated them that way).
            if jumpId == nil {
                noteTailReached(channel.id, epoch: gapEpoch)
            } else {
                tailGappedChannelIds.insert(channel.id)
            }
            // The present replaced a gapped window (Jump to present, a send
            // from it, a reconnect's reload): the reader's place in it is
            // gone with its rows, so the list lands at the bottom. A jump
            // brings its own anchor instead.
            if wasGapped, jumpId == nil { presentWindowToken &+= 1 }
            // Seed presence from the message AUTHORS. The message row's dot
            // reads the map like every other surface now, and its old
            // per-message `message.author.status` fallback was the worst of the
            // lot: a different frozen snapshot for every row, sitting one inch
            // from a member list showing a different frozen snapshot for the
            // same person. (The DTO resolves author.status at query time, so
            // these are current-at-fetch, not message-creation-time, values.)
            // For a user who has since left the guild this is the ONLY
            // presence source we get.
            seedPresence(merged.compactMap { $0.author }, before: presenceBefore)
            // A full page implies there may be older history to page back into.
            // A jump's window is only HALF older rows (the rest is the target
            // and what follows it), so judge its older half alone: the whole
            // page counted against 50 read "no more history" for any jump to a
            // message less than ~25 rows from the newest, and older paging
            // never started.
            if let jumpId {
                hasMoreMessages = Self.aroundWindowHasOlder(fetched, around: jumpId, limit: 50)
            } else if olderStay {
                hasMoreMessages = hadMore
            } else {
                hasMoreMessages = fetched.count >= 50
            }
            decryptVisible()
            // Jumped-to message is now loaded — scroll to it.
            if let jumpId { pendingScrollAnchorId = jumpId }
            // Notification tap into a guild channel — prefill a reply to the
            // message we deep-linked to, now that it's loaded.
            if let replyId = pendingReplyMessageId, replyId == jumpId {
                pendingReplyMessageId = nil
                if let m = messages.first(where: { $0.id == replyId }) { replyingTo = m }
            }
            // Self-heal a stale open: a MESSAGE_CREATE that arrived in the gap
            // between tap and openChannel was dropped from `messages` (it only
            // bumped the channel's lastMessageId), and/or this page read a
            // replica lagging the just-arrived message — so the newest message
            // is missing until you back out and re-enter. If the store knows of a
            // newer id than the newest row we loaded, pull the gap in once via
            // the `after` cursor. Skipped during a jump-to-mention load (that
            // wants the centered window, not the latest page). upsert is
            // dedup-safe and the fetch is best-effort + guarded on still being
            // the open channel, so the common (page-already-current) case is a
            // no-op with zero extra network calls.
            if jumpId == nil,
               let after = merged.last(where: { $0.id.allSatisfy(\.isNumber) })?.id,
               let knownLatest = dms.first(where: { $0.id == channel.id })?.lastMessageId
                   ?? channels.first(where: { $0.id == channel.id })?.lastMessageId,
               knownLatest.allSatisfy(\.isNumber),
               snowflakeGreater(knownLatest, than: after),
               let newer = try? await api.messages(channelId: channel.id, limit: 50, after: after),
               channel.id == selectedChannel?.id, load >= firstLoadThatCounts, !openWindowIsGapped,
               messages.contains(where: { $0.id == after }) {
                // Nothing live past the newest loaded row: the newer id the
                // store knows was deleted or disappeared before this device
                // loaded it (in a group DM, another member's read started the
                // clock, and only that reader is told the deadline). The
                // server moves its own last_message_id back to `after`; do
                // the same, or the DM keeps an unread dot and an app badge
                // count this open can't clear (the newest loaded row already
                // reads current, so markChannelRead acks nothing).
                if newer.isEmpty {
                    moveLastMessageBack(channel.id, from: knownLatest, to: after)
                }
                let shown = Set(messages.map { $0.id })
                for m in newer.sorted(by: Message.olderFirst) { upsert(m) }
                decryptVisible()
                ackCaughtUpRows(channel, shownBefore: shown)
            }
        } catch {
            // (Void: the load that counts has its own answer.)
            guard load >= firstLoadThatCounts else { return true }
            // Access to the open channel was revoked (made private / deleted)
            // out from under us — the server denies the read. Pop out so its
            // stale on-screen history isn't left readable. (Defense-in-depth on
            // top of the CHANNEL_DELETE pop and the reconnect re-validate.)
            if let status = (error as? APIError)?.status, status == 403 || status == 404,
               channel.id == selectedChannel?.id {
                // Drop any cached history so a revoked/private channel can't
                // repaint it from cache on a later reopen.
                messageCache.removeValue(forKey: channel.id)
                messageCacheLRU.removeAll { $0 == channel.id }
                clearChannel()
            } else {
                errorText = (error as? APIError)?.message ?? error.localizedDescription
                // Transient failure — e.g. opening a chat seconds after
                // foregrounding while the radio is still waking. The cache seed
                // stays on screen and nothing retried until the 12s poll: the
                // "I opened the chat and the new messages aren't there" gap.
                // Retry shortly (twice), guarded on this channel still being
                // open. reconcileOpenChannel does a full load when nothing is
                // loaded yet. Otherwise the newest page, not what came after
                // the newest row: that one may have come in live, past a hole
                // this load was to fill.
                //
                // A jump (a tapped notification, on that same waking radio)
                // stays one: whichever load comes next takes it along. With
                // rows on screen only so long: every catch-up waits for it.
                let cid = channel.id
                if let jumpId, pendingJump == nil { pendingJump = (cid, jumpId) }
                guard retryingLoadOf != cid else { return true }
                retryingLoadOf = cid
                Task {
                    defer { if retryingLoadOf == cid { retryingLoadOf = nil } }
                    for pause in [1_500_000_000, 2_500_000_000] as [UInt64] {
                        try? await Task.sleep(nanoseconds: pause)
                        guard selectedChannel?.id == cid else { return }
                        if pendingJump?.channelId == cid {
                            await loadMessages(channel)
                        } else if messages.isEmpty {
                            await reconcileOpenChannel()
                        } else {
                            await refreshOpenChannelLatest()
                        }
                    }
                    if let jumpId, pendingJump?.messageId == jumpId, !messages.isEmpty { pendingJump = nil }
                }
            }
        }
        return true
    }

    /// Rows per page of older (and newer) history. The server's maximum
    /// (MESSAGES_PAGE_MAX, accepted since the 2026-06-06 baseline): at 50 a
    /// fast flick through a long chat outran the one request paging allows at
    /// a time and stalled on the spinner every 50 rows.
    static let historyPageSize = 100

    /// The NEXT older page, fetched as soon as the previous one went in, so
    /// the request after it inserts at once instead of waiting a round trip
    /// while the reader flicks towards the spinner. Keyed by the conversation
    /// and the oldest loaded row it goes in front of: anything that changes
    /// those (an open, a reload, a jump, a delete or edit that might be in it)
    /// drops it — see invalidateOlderPrefetch. nil from the task = failed.
    private var olderPrefetch: (channelId: String, beforeId: String, task: Task<[Message]?, Never>)?

    /// Start fetching the page before `beforeId` into the buffer, unless it
    /// already is.
    private func startOlderPrefetch(channelId: String, beforeId: String) {
        if let p = olderPrefetch, p.channelId == channelId, p.beforeId == beforeId { return }
        olderPrefetch?.task.cancel()
        let api = self.api
        let limit = Self.historyPageSize
        let task = Task<[Message]?, Never> {
            try? await api.messages(channelId: channelId, limit: limit, before: beforeId)
        }
        olderPrefetch = (channelId, beforeId, task)
    }

    /// The buffered page for exactly this conversation and oldest row
    /// (awaiting it if it is still in flight), consuming the buffer; nil when
    /// there is none or its fetch failed.
    private func takeOlderPrefetch(channelId: String, beforeId: String) async -> [Message]? {
        guard let p = olderPrefetch, p.channelId == channelId, p.beforeId == beforeId else { return nil }
        let page = await p.task.value
        // Left in place while in flight, so nothing asks for the same page
        // twice. Dropped meanwhile (a delete or an edit that may be in it),
        // it is stale: the caller fetches afresh.
        guard let cur = olderPrefetch, cur.task == p.task else { return nil }
        olderPrefetch = nil
        return page
    }

    /// Drop the buffered older page: the rows it was fetched to go in front
    /// of were replaced, or a row in it may have been deleted or edited since.
    private func invalidateOlderPrefetch() {
        olderPrefetch?.task.cancel()
        olderPrefetch = nil
    }

    /// The oldest row that has been sent. (A text that failed can stand above
    /// it.)
    var oldestId: String? { messages.first { $0.id.allSatisfy(\.isNumber) }?.id }

    /// The answer to a repeat can be from before all rows here (see
    /// ConfirmedLanding.drop).
    private func isBeforeWindow(_ message: Message) -> Bool {
        hasMoreMessages && oldestId.map { snowflakeGreater($0, than: message.id) } == true
    }

    /// The list's hold while a fling decelerates: have the next older page
    /// fetched, without inserting it yet (see MessageListView.maybeLoadOlder).
    func prefetchOlderMessages() {
        guard let channel = selectedChannel, hasMoreMessages, !loadingMessages, let oldestId else { return }
        startOlderPrefetch(channelId: channel.id, beforeId: oldestId)
    }

    /// Page back into older history: the page before the current oldest —
    /// from the prefetch buffer when it holds it, else fetched now — put in
    /// front, mirroring the web's infinite scroll. Records a scroll anchor so
    /// the list can hold the user's position after the prepend, then buffers
    /// the page after it. Returns whether rows went in, or nil when it didn't
    /// ask (another page on its way, a window loading, nothing more to page)
    /// — the list can't count on seeing `loadingOlder` change for one that
    /// didn't: a buffered page that is already fetched is taken without a
    /// suspension, so loadingOlder goes true and back in one main-actor turn.
    @discardableResult
    func loadOlderMessages(_ count: Int? = nil, forOldList: Bool = true) async -> Bool? {
        let count = count ?? Self.historyPageSize
        // (Not a failed send of ours, which may stand in front of all others:
        // the server knows no such message.)
        guard let channel = selectedChannel, !loadingOlder, !loadingMessages,
              hasMoreMessages, let oldest = oldestId else { return nil }
        loadingOlder = true
        defer { loadingOlder = false }
        let older: [Message]
        if let buffered = await takeOlderPrefetch(channelId: channel.id, beforeId: oldest) {
            older = buffered
        } else {
            do {
                older = try await api.messages(channelId: channel.id, limit: count, before: oldest)
            } catch {
                // (The new list asks again as the reader goes on. They are
                // told once.)
                if forOldList || olderFailedAt != oldest {
                    errorText = (error as? APIError)?.message ?? error.localizedDescription
                }
                olderFailedAt = oldest
                return false
            }
        }
        olderFailedAt = nil
        // The rows this page goes in front of must still be the ones loaded.
        // Replaced while it was in flight (a jump, a reload, Jump to present),
        // they start somewhere else: put in front of them, the page would
        // leave a hole between the two that no paging reaches (Android's
        // Disappearing.prependOlderPage).
        guard channel.id == selectedChannel?.id, oldestId == oldest else { return false }
        if older.isEmpty { hasMoreMessages = false; return false }
        let sorted = older.sorted(by: Message.olderFirst)
        let existing = Set(messages.map { $0.id })
        let fresh = withoutExpired(sorted.filter { !existing.contains($0.id) })
        if fresh.isEmpty { hasMoreMessages = false; return false }
        settleSends(with: fresh)
        if forOldList { pendingScrollAnchorId = oldest }
        if messages.first?.id == oldest {
            messages.insert(contentsOf: fresh, at: 0)
        } else {
            messages = (fresh + messages).sorted(by: Message.olderFirst)
        }
        hasMoreMessages = older.count >= count
        decryptVisible()
        if forOldList, hasMoreMessages, let next = oldestId {
            startOlderPrefetch(channelId: channel.id, beforeId: next)
        }
        return true
    }

    /// The next page for the chat's list (ChatList), which asks as the reader
    /// gets near the end of what is loaded, and only then: nothing is fetched
    /// for later. nil: not asked.
    func pageOlder(in channelId: String) async -> Bool? {
        guard selectedChannel?.id == channelId else { return false }
        return await loadOlderMessages(Self.pageSize, forOldList: false)
    }

    func pageNewer(in channelId: String) async -> Bool? {
        guard selectedChannel?.id == channelId else { return false }
        guard !loadingNewer, !loadingMessages else { return nil }
        return await loadNewerMessages(Self.pageSize)
    }

    private static let pageSize = 50

    /// The list took the reader to the row they asked for.
    func finishJump(to id: String) {
        guard pendingScrollAnchorId == id else { return }
        pendingScrollAnchorId = nil
        pendingScrollAnchorCentered = false
    }

    /// Drop the open conversation's rows before `id`, keeping it and every
    /// row after it: the history paged in above the newest rows — once the
    /// reader is back at the bottom, or is taken there from far up in it
    /// (MessageListView.trimPagedHistory), or from above a reader moving back
    /// down to them (MessageListView.trimAbove). Scrolling up pages it back
    /// in, and the page before the new top is fetched now, so the first
    /// insert doesn't wait a round trip. Returns whether rows were dropped.
    ///
    /// Only in `channelId` (a list's delayed check can outlive a switch to
    /// another conversation), and never past a send of ours that isn't
    /// confirmed, the row kept first included: a failed one waiting for Retry
    /// would go with them, for good, and paging goes back from the first
    /// row's id, which for such a send is its nonce. A dropped row that a
    /// kept one replies to, or that a reply being written answers, stays for
    /// its quote (replyOriginals). The
    /// plaintext of the others goes: derived again from their ciphertext if
    /// they page back in, and none of it outlives a relock (relockE2EE clears
    /// only what the loaded rows and replyOriginals hold). Their link
    /// previews stay, keyed by id like any closed conversation's — a relock
    /// keeps only the loaded rows' anyway.
    @discardableResult
    func trimOpenHistory(keepingFrom id: String, in channelId: String) -> Bool {
        guard let channel = selectedChannel, channel.id == channelId,
              !loadingOlder, !loadingMessages,
              !openWindowIsGapped, pendingScrollAnchorId == nil,
              let start = messages.firstIndex(where: { $0.id == id }), start > 0,
              !messages[...start].contains(where: { $0.sendState != nil }) else { return false }
        let dropped = messages[..<start]
        let kept = messages[start...]
        let keptIds = Set(kept.map(\.id))
        // With the message a reply being written answers (the composer's
        // reply bar): its quote shows the moment it is sent.
        var quoted = Set(kept.compactMap(\.replyToId))
        if let answering = replyingTo?.id { quoted.insert(answering) }
        quoted.subtract(keptIds)
        var originals = replyOriginals.filter { quoted.contains($0.key) }
        for m in dropped where quoted.contains(m.id) { originals[m.id] = m }
        let gone = Set(dropped.map(\.id)).union(replyOriginals.keys)
            .subtracting(originals.keys).subtracting(keptIds)
        messages.removeFirst(start)
        if originals != replyOriginals { replyOriginals = originals }
        if decrypted.keys.contains(where: { gone.contains($0) }) {
            decrypted = decrypted.filter { !gone.contains($0.key) }
        }
        hasMoreMessages = true
        invalidateOlderPrefetch()
        if let oldestId { startOlderPrefetch(channelId: channel.id, beforeId: oldestId) }
        return true
    }

    /// Page NEWER history into a gapped window (see openWindowIsGapped): the
    /// rows after where its gap starts (gappedWindowEndId), put in below. The
    /// list asks when the reader reaches the window's bottom, and holds their
    /// place while the page goes in. Fewer than a full page back means the
    /// window now meets the present: the gap is closed, live messages append
    /// again, and what it brought in is read. Returns whether rows went in
    /// (in the caller's main-actor turn, before the list has laid them out).
    @discardableResult
    func loadNewerMessages(_ count: Int? = nil) async -> Bool {
        let count = count ?? Self.historyPageSize
        guard let channel = selectedChannel, openWindowIsGapped, !loadingNewer, !loadingMessages,
              let after = gappedWindowEndId else { return false }
        loadingNewer = true
        defer { loadingNewer = false }
        let gapEpoch = tailGapEpoch
        loadsBegun += 1
        let load = loadsBegun
        guard let newer = try? await api.messages(channelId: channel.id, limit: count, after: after),
              channel.id == selectedChannel?.id, openWindowIsGapped,
              // The window it continues is still the one loaded (not
              // replaced, and not extended by another page meanwhile).
              gappedWindowEndId == after else { return false }
        let reachesPresent = newer.count < count
        let shown = Set(messages.map { $0.id })
        let fresh = withoutExpired(newer.sorted(by: Message.olderFirst)
            .filter { !shown.contains($0.id) })
        if !fresh.isEmpty {
            settleSends(with: fresh)
            // Added then sorted: a send of ours at the window's end (in
            // flight, or one that landed while bringing the present in
            // failed) stays below the rows that came before it.
            var next = messages
            next.append(contentsOf: fresh)
            next.sort(by: Message.olderFirst)
            messages = next
            decryptVisible()
        }
        if reachesPresent {
            setOpenWindowGap(false, endingAt: [])
            reachedPresent(Self.newest(of: newer) ?? after, load: load)
            noteTailReached(channel.id, epoch: gapEpoch)
        } else {
            // Still short of the present: the gap now starts after this page.
            setOpenWindowGap(true, endingAt: newer)
        }
        // The page's rows are on screen below the reader, as a latest
        // window's are on an open: read them (the catch-up acks the reconcile
        // and the reload make). Nothing past the gap is acked until it loads.
        ackCaughtUpRows(channel, shownBefore: shown)
        return !fresh.isEmpty
    }

    /// Replace a gapped window with the conversation's latest page — the list's
    /// "Jump to present", a send from the window, a push tap for a new
    /// message. loadMessages does the replace (sends in flight stay), clears
    /// the gap and bumps presentWindowToken, which lands the list at the
    /// bottom.
    func loadLatestWindow() async {
        guard let channel = selectedChannel else { return }
        pendingJump = nil
        voidLoads()
        dropReplyJump()
        await loadMessages(channel, replacing: true)
    }

    /// Sending from a gapped window: the message goes to the end of the
    /// conversation, not the end of this window, so bring the present in
    /// (concurrently — the send's optimistic row is kept by the replace and
    /// lands at the bottom of the latest page). Discord and Slack do the same.
    private func leaveGappedWindow(toSendIn channel: Channel) {
        if channel.id == selectedChannel?.id { headForPresent() }
    }

    /// The reader goes to the end of the chat. What was still to take them
    /// elsewhere no longer counts, and a window that stops short of the end
    /// gives way to the newest page. (Which may be on its way already.)
    func headForPresent() {
        guard openWindowIsGapped else { return dropJumps() }
        dropReplyJump()
        pendingJump = nil
        if presentLoad == nil { Task { await loadLatestWindow() } }
    }

    /// The reader goes to a message that is loaded, and there they stay.
    private func showLoaded(_ id: String, centered: Bool = false) {
        dropJumps()
        pendingScrollAnchorCentered = centered
        pendingScrollAnchorId = id
    }

    /// Nothing that is still loading is to take the reader elsewhere. (It may
    /// have been this open's only load: another one takes its place.)
    private func dropJumps() {
        dropReplyJump()
        pendingJump = nil
        guard jumpLoad != nil || presentLoad != nil, let channel = selectedChannel else { return }
        voidLoads()
        Task { await loadMessages(channel) }
    }

    /// Whether a window fetched `around` a message reaches the conversation's
    /// newest. The server returns limit/2 rows before the target, the target,
    /// and fills the rest with rows after it (listMessages in the API's
    /// services/messages.ts; servers from before 2026-06 return limit/2 after
    /// it): fewer after it than that means nothing newer exists. A window
    /// holding the newest id the store knows of reaches it too. Errs towards
    /// "gapped": a window wrongly marked heals itself the first time the
    /// reader reaches its bottom (loadNewerMessages finds nothing after it),
    /// while one wrongly left unmarked would hide new messages under a gap.
    private func aroundWindowReachesNewest(_ page: [Message], around targetId: String,
                                           limit: Int, channelId: String) -> Bool {
        let anchorFound = page.contains { $0.id == targetId }
        let newerSlots = max(1, limit - limit / 2 - (anchorFound ? 1 : 0))
        if page.filter({ snowflakeGreater($0.id, than: targetId) }).count < newerSlots { return true }
        let serverIds = page.map(\.id).filter { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
        guard let newest = serverIds.max(by: { snowflakeGreater($1, than: $0) }),
              let known = dms.first(where: { $0.id == channelId })?.lastMessageId
                ?? channels.first(where: { $0.id == channelId })?.lastMessageId,
              known.allSatisfy(\.isNumber) else { return false }
        return !snowflakeGreater(known, than: newest)
    }

    /// Whether older history may exist before a window fetched `around` a
    /// message: its half up to and including the target came back full.
    /// Counted with the target, so it reads the same on servers whose half
    /// includes the anchor (before 2026-06) and on those that fetch the anchor
    /// apart and fill limit/2 older rows besides — at worst one extra request
    /// that comes back empty.
    static func aroundWindowHasOlder(_ page: [Message], around targetId: String, limit: Int) -> Bool {
        page.filter { !snowflakeGreater($0.id, than: targetId) }.count >= limit / 2
    }

    /// Replace the open conversation's rows with a freshly fetched window
    /// (any order — the API sends newest-first; shown oldest-first, bottom =
    /// newest) and return what was installed. Known deadlines live in
    /// expiryDeadlines, so this page (built before our read stamped
    /// expiresAt) can't wipe them; rows whose deadline passed are dropped
    /// even if the sweep hasn't run yet.
    ///
    /// `loadedThen`: the rows there were when this window was asked for. What
    /// has come in since stays below it; of the others, whatever the window
    /// doesn't hold is gone from the server. nil: the window stops short of
    /// the present. Below it, new rows would sit under a gap nothing fills.
    @discardableResult
    private func installWindow(_ page: [Message], in channel: Channel, loadedThen: Set<String>?,
                               keepingOlder: Bool = false) -> [Message] {
        var merged = withoutExpired(page.sorted(by: Message.olderFirst))
        settleSends(with: merged)
        // Keep anything that arrived over the gateway while the fetch was
        // in flight (it's in `messages` but not in the page) — replacing
        // the array outright dropped those rows.
        let fetchedIds = Set(merged.map { $0.id })
        // Keep ONLY genuinely concurrent gateway arrivals. With the
        // per-channel cache now seeding `messages`, seed rows must not be
        // re-merged here, or a message deleted while the channel was closed
        // (the delete event only mutates an OPEN channel) would resurrect.
        // The seed paints instantly; this refresh replaces it with server
        // truth for the latest window.
        // (From further up than the page goes nothing stays, unless the reader
        // is there: a catch-up that ended before this page began leaves a
        // hole between the two.)
        let start = page.map(\.id).min(by: { snowflakeGreater($1, than: $0) })
        let whole = keepingOlder ? Set(wholeRows.map(\.id)) : []
        let live = messages.filter {
            $0.channelId == channel.id && !fetchedIds.contains($0.id)
                // ALWAYS keep in-flight / failed optimistic sends (sendState
                // != nil) — otherwise a resume-triggered refresh landing
                // while a placeholder is on screen could drop it, making the
                // send silently vanish.
                && ($0.sendState != nil
                    || (start.map { [id = $0.id] in snowflakeGreater($0, than: id) } == true
                        ? whole.contains($0.id) : loadedThen?.contains($0.id) == false))
        }
        if !live.isEmpty {
            merged.append(contentsOf: withoutExpired(live))
            merged.sort(by: Message.olderFirst)
        }
        let replaced = messages
        messages = merged
        // Server truth for the window: an original a trim kept for a quote
        // (replyOriginals) may have been deleted or edited while the socket
        // was down, so they go, as on a fresh open — a reply whose original
        // isn't loaded says "Replying to a message". So does the plaintext of
        // every row that left, so a relock still clears all of this chat's
        // (relockE2EE clears what the loaded rows and replyOriginals hold);
        // decryptVisible derives again what comes back.
        let kept = Set(merged.map(\.id))
        let gone = Set(replaced.map(\.id)).union(replyOriginals.keys).subtracting(kept)
        if !replyOriginals.isEmpty { replyOriginals = [:] }
        if decrypted.keys.contains(where: { gone.contains($0) }) {
            decrypted = decrypted.filter { !gone.contains($0.key) }
        }
        return merged
    }

    /// More came while this app was away than the latest `page` holds, and the
    /// reader is up in the history. They stay where they are: what is loaded
    /// becomes a window that stops short of the newest message (see
    /// openWindowIsGapped), from which they read on down, or jump, to it.
    private func stopShortOfPresent(_ channel: Channel, before page: [Message]) {
        let serverId: (String) -> Bool = { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
        guard let first = page.map(\.id).filter(serverId).min(by: { snowflakeGreater($1, than: $0) }) else { return }
        // What came in live since the connection is back lies past the gap.
        let whole = Set(wholeRows.map(\.id))
        messages.removeAll { serverId($0.id) && !(whole.contains($0.id) && snowflakeGreater(first, than: $0.id)) }
        openWholeUpTo = nil
        tailGappedChannelIds.insert(channel.id)
        setOpenWindowGap(true, endingAt: messages)
        openWindowNewerCount = page.filter { $0.authorId != currentUserId }.count
    }

    /// A new connection: nothing says what was missed before it.
    private func doubtRows() {
        doubtLoadsUnderWay()
        for (id, rows) in messageCache where wholeUpTo[id] == nil && id != selectedChannel?.id {
            wholeUpTo[id] = Self.newest(of: rows)
        }
        if openWholeUpTo == nil, !openWindowIsGapped { openWholeUpTo = Self.newest(of: messages) }
    }

    /// The loaded rows without those that may lie past missing ones.
    private var wholeRows: [Message] {
        guard let last = openWholeUpTo else { return messages }
        return messages.filter { $0.id.allSatisfy(\.isNumber) && !snowflakeGreater($0.id, than: last) }
    }

    /// The rows are whole up to `newest`, which was the chat's newest message
    /// when `load` was asked for. (In doubt, whatever came after it is asked
    /// for at once.)
    private func reachedPresent(_ newest: String?, load: Int) {
        openWholeUpTo = load > doubtedLoads ? nil : newest
        if openWholeUpTo != nil { Task { await reconcileOpenChannel() } }
    }

    /// Something isn't shown now that a load already under way may have been
    /// answered without.
    private func doubtLoadsUnderWay() { doubtedLoads = loadsBegun }

    private static func newest(of rows: [Message]) -> String? {
        rows.lazy.map(\.id).filter { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
            .max(by: { snowflakeGreater($1, than: $0) })
    }

    /// Mark (or clear) the open window as gapped, with where the gap starts:
    /// the newest server row of `page` — the window as fetched, or the newer
    /// page just added below it. A page without one leaves the cursor as is.
    private func setOpenWindowGap(_ gapped: Bool, endingAt page: [Message]) {
        openWindowIsGapped = gapped
        guard gapped else {
            gappedWindowEndId = nil
            return
        }
        let serverIds = page.map(\.id).filter { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
        if let end = serverIds.max(by: { snowflakeGreater($1, than: $0) }) {
            gappedWindowEndId = end
        }
    }

    /// The open conversation's window state, reset whenever its rows stop
    /// being the ones it described (another conversation opens, this one
    /// closes, sign-out).
    private func resetOpenWindowState() {
        setOpenWindowGap(false, endingAt: [])
        openWindowNewerCount = 0
        loadingNewer = false
        olderFailedAt = nil
        pendingScrollAnchorCentered = false
        highlightClearTask?.cancel()
        highlightClearTask = nil
        if highlightedMessageId != nil { highlightedMessageId = nil }
        invalidateOlderPrefetch()
    }

    /// Wash a row for a moment (a reply jump's target), so the eye finds it
    /// on landing. One row's data changes on and one on off, so only those
    /// re-render (MessageRow is Equatable).
    func flashMessage(_ id: String) {
        highlightClearTask?.cancel()
        highlightedMessageId = id
        highlightClearTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled, let self, self.highlightedMessageId == id else { return }
            self.highlightedMessageId = nil
        }
    }

    /// Rows back from the newest beyond which a LOADED reply target is
    /// reached through a fresh window around it instead of in place, with the
    /// old message list only (ChatList goes to any loaded row). Landing
    /// on a row in the lazy part of the list makes everything from it down
    /// eager (MessageListView.restoreAnchor), so hundreds of rows back that
    /// is hundreds of rows built and measured at once.
    private static let jumpInPlaceMaxRowsBack = 160
    /// The message the reader tapped (a quote, a notification) and that isn't
    /// loaded yet. Another one, a trip to the end, a send or another chat lets
    /// go of it: it would take them away again.
    private var replyJumpTo: String?
    func dropReplyJump() { replyJumpTo = nil }

    /// A tap on a reply's quote: show the message it answers.
    ///  • Loaded (and not too far back): centre it and wash it.
    ///  • Not loaded: fetch a window around it BEFORE touching anything; when
    ///    the original is gone (deleted, or past its disappearing deadline)
    ///    say so and leave the reader where they are; otherwise put that
    ///    window in place of the rows (sends in flight stay; it is gapped
    ///    when it stops short of the newest — "Jump to present" brings them
    ///    back), then centre and wash it.
    func jumpToMessage(_ id: String) {
        guard let channel = selectedChannel else { return }
        if let index = messages.firstIndex(where: { $0.id == id }),
           !oldMessageList || messages.count - index <= Self.jumpInPlaceMaxRowsBack {
            showLoaded(id, centered: true)
            flashMessage(id)
            return
        }
        guard replyJumpTo != id else { return }
        replyJumpTo = id
        let loadedThen = Set(messages.map(\.id))
        loadsBegun += 1
        let load = loadsBegun
        Task {
            let presenceBefore = presenceSnapshot()
            let fetched: [Message]
            do {
                fetched = try await api.messages(channelId: channel.id, limit: 50, around: id)
            } catch {
                guard replyJumpTo == id else { return }
                replyJumpTo = nil
                errorText = (error as? APIError)?.message ?? error.localizedDescription
                return
            }
            guard replyJumpTo == id, channel.id == selectedChannel?.id else { return }
            replyJumpTo = nil
            // `around` a deleted or expired message still returns its
            // neighbours, just not the message itself.
            guard fetched.contains(where: { $0.id == id }), !isExpiredLocally(id) else {
                // An original a trim kept for its quote no longer shows what
                // is gone. (Its plaintext stays while its row is loaded.)
                if replyOriginals[id] != nil {
                    replyOriginals[id] = nil
                    if messagesById[id] == nil { decrypted[id] = nil }
                }
                errorText = "Original message isn't available"
                return
            }
            invalidateOlderPrefetch()
            // The newest page a new connection asked for doesn't replace it.
            voidLoads()
            pendingJump = nil
            let gapped = !aroundWindowReachesNewest(fetched, around: id, limit: 50, channelId: channel.id)
            let merged = installWindow(fetched, in: channel, loadedThen: gapped ? nil : loadedThen)
            openFromServer = true
            if gapped { openWholeUpTo = nil } else { reachedPresent(Self.newest(of: fetched), load: load) }
            // Marked like any jump's window in loadMessages (the read-state
            // rollback guard), until a latest-window fetch tops it up.
            tailGappedChannelIds.insert(channel.id)
            setOpenWindowGap(gapped, endingAt: fetched)
            if !gapped { markChannelRead(channel) }
            seedPresence(merged.compactMap { $0.author }, before: presenceBefore)
            hasMoreMessages = Self.aroundWindowHasOlder(fetched, around: id, limit: 50)
            decryptVisible()
            pendingScrollAnchorCentered = true
            pendingScrollAnchorId = id
            flashMessage(id)
        }
    }

    /// Pull any messages that arrived in the OPEN conversation while we were
    /// backgrounded / the socket was suspended, and append them — so new
    /// messages show on return without having to leave and re-enter the
    /// channel. Surgical: fetches only messages NEWER than the newest we hold
    /// (server `after` cursor), so it preserves scroll position and doesn't
    /// flash, and it's dedup-safe via `upsert`, so it can't double up with the
    /// gateway's RESUME replay. Best-effort — a failure just leaves things as
    /// they were. Called on foreground because the RESUMED path intentionally
    /// skips the READY full-resync and a resume gap (or a message delivered to
    /// the now-discarded suspended socket) can otherwise be missed.
    func reconcileOpenChannel() async {
        guard let channel = selectedChannel else { return }
        // Foregrounding back into an already-open channel (no re-open, so
        // markChannelRead won't fire) should still clear any notifications
        // that landed for it while we were backgrounded. Kept BEFORE the
        // coalescing guard so it fires on every trigger, not just the winner.
        clearDeliveredNotifications(forChannel: channel.id)
        // Coalesce the storm of triggers one foreground produces: skip if a
        // reconcile is already running, or one completed within the last ~1.2s
        // (the immediate + RESUMED calls collide here). 1.2s is below the +1.3s
        // timer gap, so the intended second safety-net reconcile still fires;
        // the +4s call, a later RESUMED, and the 12s poll all fall outside and
        // still run — the safety net is intact.
        //
        // Nor in a window around an older message: "newer than the newest
        // loaded" is the gap, not a catch-up. Filling it 50 rows a tick —
        // each chunk followed down by a reader sitting at the window's bottom
        // — was the chat that kept scrolling on its own after opening an old
        // notification. The reader pages it in (loadNewerMessages) or jumps
        // to the present.
        if reconcileInFlight || openWindowIsGapped { return }
        if Date().timeIntervalSince(lastReconcileAt) < 1.2 { return }
        reconcileInFlight = true
        defer { reconcileInFlight = false; lastReconcileAt = Date() }
        // Cursor on the newest SERVER-confirmed message (a numeric snowflake);
        // skip optimistic placeholders, whose ids are send nonces the server
        // can't page from. The greatest id, not the last row: a row out of
        // order must never move the cursor back. (After a new connection the
        // last one nothing is missing before: see wholeUpTo.) Nothing loaded
        // yet → a normal load instead.
        guard openHasPage || loadingMessages,
              let afterId = Self.newest(of: wholeRows) ?? Self.newest(of: messages) else {
            let shown = Set(messages.map { $0.id })
            await loadMessages(channel)
            ackCaughtUpRows(channel, shownBefore: shown)
            return
        }
        loadsBegun += 1
        let load = loadsBegun
        do {
            let newer = try await api.messages(channelId: channel.id, limit: 50, after: afterId)
            // (Or became one while this was in flight. And if the rows were
            // replaced, these may not be the next ones any more.)
            guard channel.id == selectedChannel?.id, !openWindowIsGapped,
                  messages.contains(where: { $0.id == afterId }) else { return }
            if newer.count < 50 {
                reachedPresent(Self.newest(of: newer) ?? afterId, load: load)
            } else {
                openWholeUpTo = Self.newest(of: newer)
            }
            guard !newer.isEmpty else { return }
            let shown = Set(messages.map { $0.id })
            for m in newer.sorted(by: Message.olderFirst) { upsert(m) }
            ackCaughtUpRows(channel, shownBefore: shown)
        } catch {
            // Best-effort background refresh — don't surface a toast.
        }
    }

    /// BULLETPROOF catch-up for the OPEN conversation. Fetches the LATEST
    /// window (no `after` cursor — the exact call re-opening the channel makes,
    /// which the user has confirmed always recovers a missed message) and
    /// MERGES it via `upsert` so it never resets scroll or drops loaded history.
    ///
    /// This exists because the after-cursor `reconcileOpenChannel` — however
    /// many times we retry it — can still leave the open chat stale on a
    /// resume-from-suspension: a slow/failed cursor fetch, the reconcile
    /// coalescing window swallowing the retry, or the socket resume racing the
    /// network all produce the "I foreground into the DM and the new message
    /// isn't there until I back out and re-enter" symptom. The plain latest
    /// fetch shares none of those failure modes, so it's the guaranteed floor:
    /// every foreground and every notification-tap-into-an-already-open chat
    /// runs it, and a message that slipped through every live path appears
    /// without the user having to leave and re-enter.
    func refreshOpenChannelLatest() async {
        guard let channel = selectedChannel else { return }
        // Don't fight an in-progress deep-link jump to an OLD message (that
        // loads a window AROUND the id); a latest-window merge would append a
        // disjoint block and yank the view. Every other case wants the latest.
        if pendingJump?.channelId == channel.id || jumpLoad != nil { return }
        // The same for a window around an older message that is already
        // loaded (openWindowIsGapped): the reader is reading it, and the
        // latest page merged below it would sit under a hole nothing fills.
        // Its "Jump to present" (or a send) brings the present in.
        if openWindowIsGapped { return }
        let gapEpoch = tailGapEpoch
        let loadedThen = Set(messages.map(\.id))
        loadsBegun += 1
        let load = loadsBegun
        guard let latest = try? await api.messages(channelId: channel.id, limit: 50) else { return }
        guard channel.id == selectedChannel?.id, pendingJump?.channelId != channel.id,
              jumpLoad == nil, !openWindowIsGapped, load >= firstLoadThatCounts else { return }
        if !openFromServer { openFromServer = true }
        let shown = Set(messages.map { $0.id })
        let kept = withoutExpired(latest)
        let leavesGap = Self.latestLeavesGap(wholeRows, latest: latest, pageSize: 50, kept: kept)
        if leavesGap, readerIsAbove(latest) {
            stopShortOfPresent(channel, before: latest)
            return
        }
        if leavesGap {
            // More than a page was missed (a long suspension in a busy
            // channel): merged, the page would sit above the loaded rows
            // with a hole between them that no paging reaches — older paging
            // starts below the page, the poll's cursor past it. REPLACE
            // instead, as a jump does (sends in flight stay), so older
            // paging walks back from the page into what was missed, and land
            // the list on it. Android's Disappearing.latestLeavesGap.
            invalidateOlderPrefetch()
            firstLoadThatCounts = load
            installWindow(latest, in: channel, loadedThen: loadedThen)
            hasMoreMessages = true
            decryptVisible()
            // (ChatList knows whether its reader is at the end.)
            if oldMessageList { presentWindowToken &+= 1 }
        } else {
            for m in latest.sorted(by: Message.olderFirst) { upsert(m) }
        }
        reachedPresent(Self.newest(of: latest), load: load)
        noteTailReached(channel.id, epoch: gapEpoch)
        ackCaughtUpRows(channel, shownBefore: shown)
    }

    /// Whether the latest page `latest` (newest `pageSize` messages, any
    /// order) leaves a hole above the loaded `rows`: it is full, `rows` don't
    /// hold its oldest row, and they hold confirmed rows below it. A loaded row
    /// inside the page proves nothing — one that arrived live after a
    /// reconnect sits above the hole. `kept` is the page less the rows expired
    /// here, and its oldest is the row `rows` must hold. A short page reaches
    /// back to the conversation's start. Mirrors Android's
    /// Disappearing.latestLeavesGap.
    static func latestLeavesGap(_ rows: [Message], latest: [Message], pageSize: Int, kept: [Message]) -> Bool {
        guard latest.count >= pageSize else { return false }
        let isServerId: (String) -> Bool = { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
        guard let oldest = kept.map(\.id).filter(isServerId)
            .min(by: { snowflakeGreater($1, than: $0) }) else { return false }
        return !rows.contains { $0.id == oldest }
            && rows.contains { isServerId($0.id) && snowflakeGreater(oldest, than: $0.id) }
    }

    // MARK: Read state / unread

    func loadReadStates() async {
        guard let states = try? await api.listReadStates() else { return }
        var map: [String: ReadState] = [:]
        for s in states { map[s.channelId] = s }
        readStates = map
        updateAppBadge()
    }

    /// Pending coalesced server acks, keyed by channel id. Each MESSAGE_CREATE
    /// in the open channel calls markChannelRead; without coalescing that was
    /// one POST /ack per incoming message in a busy channel. The local marker
    /// updates immediately (UI stays correct); the network ack trails on a
    /// short timer and always sends the NEWEST marker at fire time.
    private var pendingAckTasks: [String: Task<Void, Never>] = [:]
    /// Channels whose read was held back because the app wasn't in use;
    /// setAppActive(true) and noteAppUnlocked replay the open one's
    /// (replayHeldAck).
    private var heldAckChannelIds: Set<String> = []

    /// Whether a read may count as SEEN: the app is the active foreground
    /// app and the app lock (Face ID) isn't covering it. An ack starts
    /// disappearing messages' countdowns (and flips the sender's "Read"), so
    /// a message that lands while the phone is in a pocket — during a call,
    /// a background gateway, the app switcher — or while the lock screen
    /// stands in for the chat (which stays selected under it) must not count
    /// as read until the user is back.
    private var readsCountAsSeen: Bool {
        appActive && !appInBackground && !(isAppLocked?() ?? false)
    }

    /// An encrypted DM this device holds no key for shows the unlock panel
    /// in place of its messages (the same test as the chat screen's lock
    /// gate), so having it open isn't reading them: a read that would start
    /// a disappearing message's countdown waits for the unlock. Without such
    /// messages the read goes through as before, so a DM never unlocked on
    /// this device still clears its unread dot.
    private func readWouldStartUnseenTimers(_ channel: Channel) -> Bool {
        let live = liveCopy(of: channel)
        guard live.isE2EE, !hasE2EEKey(for: live) else { return false }
        if dmTimer(channel.id) != nil { return true }
        guard channel.id == selectedChannel?.id else { return false }
        let me = currentUserId
        return messages.contains { $0.expireAfterSeconds != nil && ($0.authorId ?? $0.author?.id) != me }
    }

    /// Mark a channel read up to its newest known message and ack server-side.
    /// Held (not dropped) while the app isn't active or is under the app
    /// lock, while another page covers the chat, or while a locked DM's read
    /// would start disappearing timers; setAppActive(true), noteAppUnlocked,
    /// the chat's reappearance and unlockE2EE replay it.
    func markChannelRead(_ channel: Channel) {
        guard readsCountAsSeen, isShowingMessages(of: channel), !readWouldStartUnseenTimers(channel) else {
            heldAckChannelIds.insert(channel.id)
            return
        }
        // Opening/seeing a channel clears any of its delivered push
        // notifications from Notification Center (and the lock screen) so the
        // user isn't left staring at a banner for a conversation they've
        // already read. Runs before the early-returns below so it fires on
        // every open — DMs, text channels, and forum posts alike — even when
        // the read marker is already current.
        clearDeliveredNotifications(forChannel: channel.id)
        // Use the newest CONFIRMED (numeric-id) message — an in-flight optimistic
        // send carries a UUID nonce as its id, which must never be written to
        // readStates or POSTed as the ack messageId. Mirrors reconcileOpenChannel.
        // (Nor what this app knows of but couldn't load yet. If the server
        // has no messages left, the one the list names is gone.)
        let open = channel.id == selectedChannel?.id
        let newestConfirmed = open ? messages.last(where: { $0.id.allSatisfy(\.isNumber) })?.id : nil
        let newest = newestConfirmed ?? (open && !openFromServer ? nil : channel.lastMessageId)
        guard let last = newest, !last.isEmpty else { return }
        if let rs = readStates[channel.id], rs.lastMessageId == last, (rs.mentionCount ?? 0) == 0 {
            // Nothing new for the marker. But only an ack starts a
            // disappearing message's countdown (of every row up to the acked
            // id not counting yet), and the marker can read current without
            // one: our own reply moves it server-side — from a notification,
            // too — and that starts nothing, and a catch-up can merge
            // someone else's row below it. So ack once more while the open
            // conversation shows a row whose countdown we don't know: once
            // per marker (an ack of it started every row it covers), and not
            // while one is pending (it carries this marker anyway).
            if lastAckedMarker[channel.id] != last, pendingAckTasks[channel.id] == nil,
               showsUnstartedTimer(channel) {
                scheduleAck(channel.id)
            }
            return
        }
        readStates[channel.id] = ReadState(channelId: channel.id, lastMessageId: last, mentionCount: 0)
        updateAppBadge()
        scheduleAck(channel.id)
    }

    /// The marker each channel's last successful ack from this device sent
    /// (see markChannelRead's current-marker case).
    private var lastAckedMarker: [String: String] = [:]

    /// Whether the open conversation shows someone else's message sent with
    /// a disappearing timer whose deadline this device doesn't know — one
    /// that, as far as we can tell, no read has started yet.
    private func showsUnstartedTimer(_ channel: Channel) -> Bool {
        guard channel.id == selectedChannel?.id else { return false }
        let me = currentUserId
        return messages.contains { m in
            guard m.expireAfterSeconds != nil, expiryDeadlines[m.id] == nil,
                  m.id.allSatisfy(\.isNumber) else { return false }
            return (m.authorId ?? m.author?.id) != me
        }
    }

    /// Disappearing messages: rows a REST catch-up merges into the open
    /// conversation — after a reconnect, on foreground, from the 3 s poll, a
    /// push tap or re-entering the open chat — arrive without the
    /// MESSAGE_CREATE that acks a live one, and only an ack starts their
    /// countdowns (a GET just stamps viewedAt). Reads the conversation when
    /// it now shows someone else's message that wasn't in `shownBefore`;
    /// markChannelRead holds it while the app isn't in use, and acks even a
    /// marker that already reads current when such a row's countdown isn't
    /// known.
    private func ackCaughtUpRows(_ channel: Channel, shownBefore: Set<String>) {
        guard channel.id == selectedChannel?.id else { return }
        let me = currentUserId
        let brought = messages.contains {
            !shownBefore.contains($0.id) && ($0.authorId ?? $0.author?.id) != me
        }
        if brought { markChannelRead(channel) }
    }

    /// The user can see the open conversation again — the app is back in
    /// use, or the app lock just cleared: send the read it held back, then
    /// count what it shows as read (a catch-up may have merged rows while
    /// reads were held). markChannelRead holds it again if the app still
    /// isn't in use.
    private func resumeReading() {
        replayHeldAck()
        if let c = selectedChannel, isShowingMessages(of: c) { markChannelRead(c) }
        // Its poke too: one that landed while the app wasn't in use (the
        // POKE handler's own look found it inactive and never looked again).
        markOnScreenPokeSeenIfNeeded()
    }

    /// The app lock (Face ID) just cleared: the chat it covered is on screen
    /// again, so send the read held back under the lock screen.
    func noteAppUnlocked() {
        guard currentUserId != nil else { return }
        resumeReading()
    }

    /// Back in the foreground (or just unlocked): send the read the open
    /// conversation held back. Only that one — a chat left meanwhile wasn't
    /// being read.
    private func replayHeldAck() {
        guard !heldAckChannelIds.isEmpty else { return }
        let held = heldAckChannelIds
        heldAckChannelIds = []
        guard let channel = selectedChannel, held.contains(channel.id) else { return }
        markChannelRead(channel)
        // Still not readable (inactive again, or still locked): held again.
        if heldAckChannelIds.contains(channel.id) { return }
        // Held inside the debounce, the local marker had already moved, so
        // markChannelRead found nothing new to send: send it from here.
        if pendingAckTasks[channel.id] == nil { scheduleAck(channel.id) }
    }

    /// Send the channel's newest local read marker to the server, trailing
    /// a 1 s debounce. Cancelling the prior task also removes the
    /// interleaved-response race: at most one ack per channel is in flight,
    /// carrying the newest local marker.
    private func scheduleAck(_ channelId: String) {
        pendingAckTasks[channelId]?.cancel()
        pendingAckTasks[channelId] = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.pendingAckTasks[channelId] = nil
            // Left the foreground (or the DM was relocked) inside the
            // debounce: hold it for the replay (the local marker has already
            // moved, so the replay re-sends it from here rather than through
            // markChannelRead).
            let lockedOpen = self.selectedChannel.map { $0.id == channelId && self.readWouldStartUnseenTimers($0) } ?? false
            guard self.readsCountAsSeen, !lockedOpen else {
                self.heldAckChannelIds.insert(channelId)
                return
            }
            // The open conversation's newest confirmed row when the map reads
            // older: a read-state refetch (loadReadStates, on reconnect and
            // foreground, beside the catch-up merges) replaces the whole map
            // with the server's marker, and one landing inside the debounce
            // sent that older marker — an ack that starts none of the merged
            // rows' countdowns.
            var marker = self.readStates[channelId]?.lastMessageId ?? ""
            if channelId == self.selectedChannel?.id,
               let newest = self.messages.last(where: { $0.id.allSatisfy(\.isNumber) })?.id,
               marker.isEmpty || snowflakeGreater(newest, than: marker) {
                marker = newest
            }
            guard !marker.isEmpty else { return }
            if let rs = try? await self.api.ackChannel(channelId: channelId, messageId: marker) {
                self.lastAckedMarker[channelId] = marker
                // Only apply if the server marker is >= the local one — a slow
                // response for an older ack must not regress a newer marker
                // (the server itself upserts with GREATEST).
                let local = self.readStates[channelId]?.lastMessageId
                let apply: Bool
                if let serverMarker = rs.lastMessageId, let localMarker = local {
                    apply = serverMarker == localMarker || snowflakeGreater(serverMarker, than: localMarker)
                } else {
                    apply = (local == nil)
                }
                if apply { self.readStates[channelId] = rs }
            }
        }
    }

    /// True when a channel has messages newer than the user's last ack.
    func isChannelUnread(_ channel: Channel) -> Bool {
        guard let last = channel.lastMessageId, !last.isEmpty else { return false }
        if isShowingMessages(of: channel) { return false }
        guard let rs = readStates[channel.id], let read = rs.lastMessageId, !read.isEmpty else {
            return true
        }
        return snowflakeGreater(last, than: read)
    }

    func mentionCount(for channelId: String) -> Int {
        readStates[channelId]?.mentionCount ?? 0
    }

    /// iOS app-icon badge count: unread DM conversations + total mention count.
    /// Matches the server's push-badge semantic (services/readStates.unreadBadge
    /// Count) so the home-screen badge stays roughly in sync whether it was last
    /// set by a push (app closed) or by the app itself (running).
    var unreadBadgeCount: Int {
        let dmUnread = dms.filter { isChannelUnread($0) }.count
        let mentions = readStates.values.reduce(0) { $0 + ($1.mentionCount ?? 0) }
        return dmUnread + mentions
    }

    /// Set the iOS app-icon badge to the current unread count (0 clears it).
    /// Called on foreground, after loads/reads, and on realtime events that
    /// change unread — so the badge tracks unread while the app runs, and the
    /// push's aps.badge takes over while it's closed.
    func updateAppBadge() {
        UNUserNotificationCenter.current().setBadgeCount(unreadBadgeCount) { _ in }
    }

    /// Remove any delivered notifications for a channel from Notification
    /// Center when the user opens/reads it. Message pushes set
    /// aps['thread-id'] = channelId AND carry channelId in their top-level
    /// data (see services/apns.ts + routes/messages.ts), so a delivered
    /// notification for this channel matches either on `threadIdentifier`
    /// or via the shared `channelId(from:)` extractor — the latter also
    /// catches pokes, whose thread-id is `poke-<channelId>` but whose data
    /// still carries the channelId.
    ///
    /// The getDeliveredNotifications completion is `@Sendable` and runs off
    /// the main actor, so it captures nothing non-Sendable: it re-acquires
    /// `UNUserNotificationCenter.current()` rather than closing over an outer
    /// reference, and skips the badge (the open channel never counts toward
    /// it — `isChannelUnread` is false for the selected channel — and
    /// markChannelRead already refreshes it on the read path).
    func clearDeliveredNotifications(forChannel channelId: String) {
        UNUserNotificationCenter.current().getDeliveredNotifications { delivered in
            let ids = delivered
                .filter { note in
                    let content = note.request.content
                    if content.threadIdentifier == channelId { return true }
                    return NotificationDelegate.channelId(from: content.userInfo) == channelId
                }
                .map { $0.request.identifier }
            guard !ids.isEmpty else { return }
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids)
        }
    }

    /// Keep a channel/DM's lastMessageId current as messages arrive, so unread
    /// indicators react even for channels that aren't open.
    private func bumpChannelLastMessage(_ channelId: String, _ messageId: String) {
        if let i = channels.firstIndex(where: { $0.id == channelId }),
           (channels[i].lastMessageId.map { snowflakeGreater(messageId, than: $0) } ?? true) {
            // Update in place WITHOUT the didSet re-sort / mentionContextVersion
            // bump (lastMessageId isn't a sort key), then mirror into the derived
            // sortedChannels the list renders so the unread dot still updates.
            bumpingLastMessage = true
            channels[i].lastMessageId = messageId
            bumpingLastMessage = false
            if let j = sortedChannels.firstIndex(where: { $0.id == channelId }) {
                sortedChannels[j].lastMessageId = messageId
            }
        }
        if let i = dms.firstIndex(where: { $0.id == channelId }),
           (dms[i].lastMessageId.map { snowflakeGreater(messageId, than: $0) } ?? true) {
            dms[i].lastMessageId = messageId
            // The DM list is recency-sorted (see performLoadDMs) — unlike the
            // position-sorted channel list, a new message DOES change DM order.
            // Re-sort so the just-active conversation jumps to the top; republish
            // only when the order actually changed to avoid needless re-renders.
            let resorted = dms.sorted {
                snowflakeGreater($0.lastMessageId ?? $0.id, than: $1.lastMessageId ?? $1.id)
            }
            if resorted.map(\.id) != dms.map(\.id) {
                dms = resorted
            }
        }
    }

    /// The one move back bumpChannelLastMessage never makes: when the row a
    /// channel/DM's lastMessageId points at leaves the loaded rows (deleted,
    /// or past its disappearing deadline) — `before` held it, `after` doesn't
    /// — fall back to the newest server row still loaded below it. That's
    /// what the server's own rollback (rollbackChannelWatermark) stores, and
    /// no event tells clients. Left on a row no one can load, the DM reads
    /// unread (dot and app badge) and opening it acks nothing, since the
    /// newest loaded row already reads current: in a timed group DM, every
    /// member who wasn't the first reader. Only when that row WAS loaded and
    /// the loaded rows reach the server's newest, so `after` holds the tail:
    /// not while tailGappedChannelIds marks the conversation (loaded before a
    /// fresh READY, so messages missed in between may sit below the removed
    /// row; or a jump's window around an older message, so the messages
    /// past its end were never loaded), since moving back past those would
    /// hide them as read. Otherwise (or with no older row loaded) it stays,
    /// and loadMessages' self-heal moves it back on open. Mirrors the web's
    /// rollbackDmRecency and Android's rollBackLastMessage.
    private func rollBackLastMessage(_ channelId: String, before: [Message], after: [Message]) {
        guard !tailGappedChannelIds.contains(channelId) else { return }
        guard let gone = dms.first(where: { $0.id == channelId })?.lastMessageId
                ?? channels.first(where: { $0.id == channelId })?.lastMessageId,
              before.contains(where: { $0.id == gone }),
              !after.contains(where: { $0.id == gone }) else { return }
        var back: String?
        // Pet notices never become the watermark (the server skips them too).
        for m in after where m.channelId == channelId && !m.id.isEmpty
            && m.id.allSatisfy(\.isNumber) && snowflakeGreater(gone, than: m.id)
            && !ZekkPet.isNotice(m) {
            if let b = back, !snowflakeGreater(m.id, than: b) { continue }
            back = m.id
        }
        if let back { moveLastMessageBack(channelId, from: gone, to: back) }
    }

    /// Set a channel/DM's lastMessageId from `gone` back to the older `back`,
    /// only while it still reads `gone` (a newer arrival meanwhile wins), the
    /// same in-place way bumpChannelLastMessage moves it forward. Re-sorts
    /// the DM list (recency moved) and refreshes the app badge.
    private func moveLastMessageBack(_ channelId: String, from gone: String, to back: String) {
        guard snowflakeGreater(gone, than: back) else { return }
        var moved = false
        if let i = channels.firstIndex(where: { $0.id == channelId }), channels[i].lastMessageId == gone {
            bumpingLastMessage = true
            channels[i].lastMessageId = back
            bumpingLastMessage = false
            if let j = sortedChannels.firstIndex(where: { $0.id == channelId }) {
                sortedChannels[j].lastMessageId = back
            }
            moved = true
        }
        if let i = dms.firstIndex(where: { $0.id == channelId }), dms[i].lastMessageId == gone {
            dms[i].lastMessageId = back
            let resorted = dms.sorted {
                snowflakeGreater($0.lastMessageId ?? $0.id, than: $1.lastMessageId ?? $1.id)
            }
            if resorted.map(\.id) != dms.map(\.id) {
                dms = resorted
            }
            moved = true
        }
        if moved { updateAppBadge() }
    }

    /// `channelId`'s loaded rows hold its latest window again: clear its
    /// tailGappedChannelIds mark. `epoch` is tailGapEpoch when that window's
    /// fetch went out; one sent before the READY that marked it may still
    /// miss what the socket dropped, so it clears nothing.
    private func noteTailReached(_ channelId: String, epoch: Int) {
        if epoch == tailGapEpoch { tailGappedChannelIds.remove(channelId) }
    }

    // MARK: Threads / forums

    func loadThreads(_ parent: Channel) async {
        loadingThreads = true
        defer { loadingThreads = false }
        do {
            // Server returns active-first, then archived.
            threadList = try await api.threads(channelId: parent.id)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    func createForumPost(in forum: Channel, title: String, content: String) async -> Channel? {
        do {
            let result = try await api.createForumPost(forumChannelId: forum.id, title: title, content: content)
            threadList.insert(result.post, at: 0)
            return result.post
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            return nil
        }
    }

    func createThread(from message: Message, in channel: Channel, name: String?) async -> Channel? {
        do {
            return try await api.createThread(channelId: channel.id, messageId: message.id, name: name)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            return nil
        }
    }

    // MARK: Voice

    func openVoice(_ channel: Channel) {
        if channel.isE2EE && e2eeKey(for: channel) == nil {
            e2eeError = "Unlock this conversation to start an encrypted call."
            return
        }
        push(.voice(channel))
        if channel.isStage {
            if stageChannelId != channel.id { Task { await joinStage(channel) } }
        } else if voiceChannelId != channel.id {
            Task { await joinVoice(channel) }
        }
    }

    func joinVoice(_ channel: Channel) async {
        voiceConnecting = true
        voiceTokenMissing = false
        defer { voiceConnecting = false }
        // In it on another device: then it is that one's seat, and a join that
        // fails here leaves it alone. (A move is for this device to follow.)
        let mine = currentUserId.flatMap { voiceStatesByUser[$0] }
        let isThere = mine?.channelId == channel.id && mine?.moved != true
        do {
            // One room at a time: properly leave a stage (server + SFU) before
            // joining voice — otherwise the server keeps us in the stage roster
            // and the old LiveKit room stays connected.
            if stageChannelId != nil { await leaveStage() }
            // Own the channel BEFORE the network round-trip so the outgoing
            // "Calling…" overlay (outgoingCall) and the CallKit End handler can
            // reference it while the join is in flight — without this, an End
            // pressed mid-join saw voiceChannelId == nil and failed to hang up.
            voiceChannelId = channel.id
            ownLeftChannelId = nil
            await takingBack?.value // Or the server might hear of it after this join.
            let res = try await api.joinVoice(channelId: channel.id)
            // Abort if a leave/hangup raced the in-flight join (voiceChannelId
            // was cleared/changed) — otherwise we'd connect a room nobody's in.
            guard voiceChannelId == channel.id else {
                // That leave may have reached the server before the join did.
                if voiceChannelId == nil, !isThere { takeBack(channel.id) }
                return
            }
            voiceStates = res.channelVoiceStates
            // Merge the authoritative snapshot into the sidebar presence map.
            for vs in res.channelVoiceStates { voiceStatesByUser[vs.userId] = vs }
            // (CallKit is ring-only now — outgoing calls don't register a
            // system call; the in-app Calling… overlay handles the UX and
            // LiveKit keeps full ownership of the audio session.)
            if let token = res.token, let url = res.wsUrl, !token.isEmpty, !url.isEmpty {
                let key: Data? = channel.isE2EE ? e2eeKey(for: channel) : nil
                await voice.connect(url: url, token: token, e2eeKey: key, tag: channel.id)
                // Leave raced the connect — tear the just-connected room back down.
                guard voiceChannelId == channel.id else { await voice.disconnect(); return }
                // connect() swallows its own failure (it sets .failed rather than
                // throwing), so this catch block is never entered for an SFU
                // failure and the slot stays claimed. openVoice's
                // `voiceChannelId != channel.id` gate then silently refuses every
                // retry — the user has to hang up a call they were never in
                // before they can try again. Production showed exactly that:
                // seven failed joins spread over ten hours, each needing a manual
                // hangup first. Surrender the slot when the join didn't take.
                if !voice.isConnected {
                    await joinFailed(channel.id, voice.lastError ?? "Couldn't connect to the call.", isThere: isThere)
                }
            } else {
                voiceTokenMissing = true
            }
        } catch {
            let why = (error as? APIError)?.message ?? error.localizedDescription
            errorText = why
            // Only surrender the slot if it's still OURS. A slow join that fails
            // AFTER the user has already started (and connected) a different
            // call would otherwise nil the newer call's voiceChannelId — leaving
            // a live LiveKit room with no call UI anywhere and the mic still
            // publishing ("people can still hear me but there's no call
            // screen"). Mirrors the success path's guard at :2236.
            if voiceChannelId == channel.id { await joinFailed(channel.id, why, isThere: isThere) }
        }
    }

    /// The server may have let us in, and nobody is to wait for somebody who
    /// isn't there.
    private func joinFailed(_ channelId: String, _ why: String, isThere: Bool) async {
        guard CallManager.shared.hasAnswered(channelId) else {
            voiceChannelId = nil
            if !isThere { takeBack(channelId) }
            return
        }
        // Answered on the system's call screen: that would stand there for good
        // with nothing behind it. So the call ends, for whoever calls too.
        let token = CallManager.shared.declineToken(for: channelId)
        CallManager.shared.callFailed(channelId: channelId)
        errorText = why
        await leaveCurrentVoice(notifyServer: !isThere, hangupCue: false)
        if !isThere { await decline(channelId, token: token) }
    }

    private func takeBack(_ channelId: String) {
        if let me = currentUserId, voiceStatesByUser[me]?.channelId == channelId {
            voiceStatesByUser.removeValue(forKey: me)
        }
        takingBack = Task { await api.leaveVoice(channelId: channelId) }
    }

    /// `notifyServer` is false only when another of our devices took the call
    /// over (see VoiceManager.onConnectionLost): the server's leave is
    /// per-user, so it would remove that device's voice state instead of ours.
    /// `hangupCue` is false only when LiveKit itself lost the call (see the
    /// cue below).
    func leaveCurrentVoice(notifyServer: Bool = true, hangupCue: Bool = true) async {
        // Collapse the many overlapping teardown triggers (red button, CallKit
        // End, the 1:1 auto-end Task, READY reconciliation, self-evict) into a
        // single teardown. Without this, two leaveCurrentVoice runs raced into
        // two Room teardowns and crashed LiveKit's audio worker thread.
        guard !isLeavingVoice else { return }
        isLeavingVoice = true
        defer { isLeavingVoice = false }
        let id = voiceChannelId
        // Also stops a ringback, synchronously (voiceChannelId's didSet →
        // updateRingback): its stop is queued before the HANGUP cue below and
        // before the teardown.
        voiceChannelId = nil
        voiceStates = []
        voiceTokenMissing = false
        // For a 1:1 DM, purge the whole channel's presence rows — not just our
        // own — so a missed peer LEAVE can't strand a stale callee row that
        // makes the NEXT outgoing call think the callee already answered (the
        // "caller dropped straight into the call" bug). Guild/group voice keeps
        // other participants visible in the sidebar after we leave, so there we
        // only remove ourselves.
        if let id, let dm = dms.first(where: { $0.id == id }), dm.type == "dm" {
            voiceStatesByUser = voiceStatesByUser.filter { $0.value.channelId != id }
        } else if let uid = currentUserId {
            voiceStatesByUser.removeValue(forKey: uid)
        }
        popVoiceRoutes()
        if let id { CallManager.shared.callEnded(channelId: id, remoteEnded: false) }
        // HANGUP cue. This is the single chokepoint for EVERY call end — the red
        // button, the CallKit End action, the 1:1 auto-end when the peer leaves,
        // a server evict/decline, and READY reconciliation all funnel through
        // here — so the sound fires exactly once whether we hung up or they did.
        // (`isLeavingVoice` above collapses the overlapping triggers, so it can't
        // double-fire.) Played BEFORE voice.disconnect(): the call still owns the
        // audio session, so the cue never has to touch session configuration.
        // Except when LiveKit itself lost the call (onConnectionLost): it has
        // already stopped its engine and released the session (the call is
        // .failed, so callAudioActive is false), and the cue would claim the
        // session for itself (VoiceSounds' no-call branch: .playback +
        // setActive) right while CallKit ends its call and this teardown flips
        // the engine gate: the concurrent reconfiguration this flow exists to
        // avoid, leaving a non-mixable session active that keeps other apps'
        // audio from resuming. A dropped call ends silently instead.
        if id != nil, hangupCue { VoiceSounds.play(.hangup) }
        await voice.disconnect()
        if let id, notifyServer { await api.leaveVoice(channelId: id) }
    }

    /// Remove any voice screens from the navigation stack — hanging up
    /// should never leave the user stranded on a dead call UI.
    private func popVoiceRoutes() {
        stack.removeAll { route in
            if case .voice = route { return true }
            return false
        }
    }

    /// Upload a new icon/banner for a guild (MANAGE_GUILD). It can take a
    /// while, and another one may be selected by the end.
    func uploadGuildImage(guildId: String, kind: String, _ picture: SpotPicture) async -> String? {
        do {
            let updated: Guild = kind == "banner"
                ? try await api.uploadGuildBanner(guildId: guildId, picture)
                : try await api.uploadGuildIcon(guildId: guildId, picture)
            if let i = guilds.firstIndex(where: { $0.id == updated.id }) { guilds[i] = updated }
            if selectedGuild?.id == updated.id { selectedGuild = updated }
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }

    // MARK: Stage channels

    /// The stage whose answer is still to come: the server may have us on it already.
    private(set) var joiningStageId: String?

    func joinStage(_ channel: Channel) async {
        stageConnecting = true
        stageTokenMissing = false
        joiningStageId = channel.id
        defer { stageConnecting = false; joiningStageId = nil }
        do {
            // Leaving any plain voice room first (one LiveKit room at a time).
            // Must be a REAL leave: tell the server and disconnect the SFU —
            // otherwise we stay in the old voice roster and keep receiving the
            // old room's audio under the stage UI.
            if voiceChannelId != nil { await leaveCurrentVoice() }
            let res = try await api.joinStage(channelId: channel.id)
            stageChannelId = channel.id
            myStageSpeaker = res.participant.isSpeaker
            if let token = res.token, let url = res.wsUrl, !token.isEmpty, !url.isEmpty {
                await voice.connect(url: url, token: token, publishMic: res.participant.isSpeaker)
            } else {
                stageTokenMissing = true
            }
            await refreshStage()
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            stageChannelId = nil
        }
    }
    func refreshStage() async {
        guard let id = stageChannelId else { return }
        let participants: [StageParticipant]
        do { participants = try await api.listStageParticipants(channelId: id).participants } catch {
            // Kicked, or the stage is hidden from us or gone.
            if stageChannelId == id, let status = (error as? APIError)?.status, status == 403 || status == 404 {
                await leaveStage(notifyServer: false)
            }
            return
        }
        // A leave (or a hop to another stage) can land while the roster fetch is
        // in flight — publishing a stale roster would repopulate a stage we've
        // already walked out of. Mirrors joinVoice's post-await guard.
        guard stageChannelId == id else { return }
        stageParticipants = participants
        guard let uid = currentUserId else { return }
        guard let me = participants.first(where: { $0.userId == uid }) else {
            // The server has taken us off it.
            await leaveStage(notifyServer: false)
            return
        }
        // If a moderator flipped my speaker status, re-fetch a token gated on
        // the new role and reconnect (audience↔speaker needs a new publish grant).
        if me.isSpeaker != myStageSpeaker {
            myStageSpeaker = me.isSpeaker
            if let again = try? await api.joinStage(channelId: id) {
                // Re-check BEFORE connecting: a leave that raced this in-flight
                // promotion would otherwise bring a LIVE, PUBLISHING MIC up in a
                // stage the user has already left. The re-join above also put us
                // back in the server's stage roster, so undo it on the way out.
                guard stageChannelId == id else { await api.leaveStage(channelId: id); return }
                if let token = again.token, let url = again.wsUrl, !token.isEmpty, !url.isEmpty {
                    await voice.connect(url: url, token: token, publishMic: me.isSpeaker)
                    // Leave raced the connect — tear the just-connected room back down.
                    guard stageChannelId == id else { await voice.disconnect(); return }
                }
            }
        }
    }
    /// `notifyServer` is false when we aren't on it any more, or another of our
    /// devices is: the server's leave is per person.
    func leaveStage(notifyServer: Bool = true) async {
        let id = stageChannelId
        stageChannelId = nil
        stageParticipants = []
        stageTokenMissing = false
        myStageSpeaker = false
        if let uid = currentUserId { voiceStatesByUser.removeValue(forKey: uid) }
        popVoiceRoutes()
        await voice.disconnect()
        if let id, notifyServer { await api.leaveStage(channelId: id) }
    }
    func raiseStageHand() async {
        guard let id = stageChannelId else { return }
        do { try await api.raiseHand(channelId: id); await refreshStage() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func lowerStageHand() async {
        guard let id = stageChannelId else { return }
        do { try await api.lowerHand(channelId: id); await refreshStage() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func setStageSpeaker(_ userId: String, isSpeaker: Bool) async {
        guard let id = stageChannelId else { return }
        do { try await api.setStageSpeaker(channelId: id, userId: userId, isSpeaker: isSpeaker); await refreshStage() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    var myStageHandRaised: Bool {
        guard let uid = currentUserId else { return false }
        return stageParticipants.first(where: { $0.userId == uid })?.handRaised ?? false
    }

    // MARK: Call overlay (outgoing ring + minimized bar)

    /// The voice or stage channel we're currently connected to, if any.
    var activeVoiceOrStageId: String? { stageChannelId ?? voiceChannelId }
    var activeCallChannel: Channel? {
        guard let id = activeVoiceOrStageId else { return nil }
        return channels.first(where: { $0.id == id }) ?? dms.first(where: { $0.id == id })
    }
    /// True when the screen on top is the voice/stage screen for the active call.
    var isViewingActiveCall: Bool {
        guard let id = activeVoiceOrStageId, case .voice(let ch)? = stack.last else { return false }
        return ch.id == id
    }
    /// When set, we're the caller of a 1:1 DM and the callee hasn't answered.
    var outgoingCall: (channel: Channel, callee: PublicUser)? {
        // A 1:1 DM by its TYPE: a group DM down to one other member is still
        // a group DM, which the server never rings, so "Calling…" would sit
        // there for good.
        guard let cid = voiceChannelId, let dm = dms.first(where: { $0.id == cid }),
              dm.type == "dm" else { return nil }
        // Once the callee has been in this call, it is never "Calling…" again.
        // When they hang up they're briefly absent until our auto-end runs,
        // which flashed this overlay at the end of every answered call (web's
        // partnerSeenRef does the same).
        guard ringOutPeerSeenChannelId != cid else { return nil }
        let others = dm.recipients ?? []
        guard others.count == 1, let callee = others.first else { return nil }
        // Read the callee's presence from the GLOBAL voice map, not the
        // channel-scoped `voiceStates` array. `voiceStatesByUser` is upserted
        // BEFORE the `voiceChannelId` guard in applyVoiceState, so it captures
        // the callee answering even in the race where their JOIN arrives while
        // our own REST join is still in flight (web mirrors this via
        // voiceStatesForChannel). Reading `voiceStates` left the overlay stuck
        // on "Calling…" after the callee answered.
        if voiceStatesByUser.values.contains(where: { $0.channelId == cid && $0.userId == callee.id }) { return nil }
        return (dm, callee)
    }

    // MARK: Ringback (the caller's "ring… ring…")

    /// The call whose peer has been in it: the ringback latch. Once they have
    /// answered, "nobody else here" never rings again for that call — when
    /// they hang up it is briefly true until our own auto-end runs, and
    /// without the latch every answered call ended on a ringback blip. Set
    /// from the voice states and from LiveKit (onRemoteParticipantSeen),
    /// dropped whenever voiceChannelId changes. Published because
    /// outgoingCall reads it: a latch set by LiveKit alone must still take
    /// the "Calling…" overlay down.
    @Published private(set) var ringOutPeerSeenChannelId: String?
    /// Whether RingbackPlayer is ringing; it is only told on a change.
    private var ringingOut = false
    /// The no-answer hang-up for the call ringing out, and that call's id.
    private var ringOutCapTask: Task<Void, Never>?
    private var ringOutCapChannelId: String?

    /// Re-decide the caller's ringback (CallRingback.shouldRing) and start or
    /// stop it. Called from every input's change: our voice channel, the
    /// voice-state map, joinVoice finishing, our own "left", and the Room's
    /// state and deafen (VoiceManager.onStateChange). Synchronous, so a stop
    /// is queued before whatever the caller does next — leaveCurrentVoice's
    /// HANGUP cue, a teardown.
    ///
    /// Rings only on THIS device, the one that placed the call: another of
    /// our devices sees the same voice states but has no voiceChannelId. No
    /// server change, so it works the same against older servers.
    func updateRingback() {
        var ring = false
        if let cid = voiceChannelId, stageChannelId == nil {
            let peerPresent = voiceStatesByUser.values.contains {
                $0.channelId == cid && $0.userId != currentUserId
            }
            if peerPresent, ringOutPeerSeenChannelId != cid { ringOutPeerSeenChannelId = cid }
            ring = CallRingback.shouldRing(
                isOneToOneDM: dms.first(where: { $0.id == cid })?.type == "dm",
                roomConnected: voice.state == .connected && !voiceConnecting && !voiceTokenMissing,
                peerPresent: peerPresent,
                peerEverPresent: ringOutPeerSeenChannelId == cid,
                selfRemoved: ownLeftChannelId == cid,
                deafened: voice.isDeafened,
                // The cap hangs the call up (armRingOutCap), which ends the
                // ring through voiceChannelId.
                capExpired: false
            )
            if ring { armRingOutCap(cid) }
        }
        // Answered, ended, or a different call: no no-answer hang-up for it.
        if let capped = ringOutCapChannelId,
           voiceChannelId != capped || ringOutPeerSeenChannelId == capped {
            ringOutCapTask?.cancel()
            ringOutCapTask = nil
            ringOutCapChannelId = nil
        }
        guard ring != ringingOut else { return }
        ringingOut = ring
        if ring {
            callLog.info("ringback: start")
            RingbackPlayer.shared.start()
        } else {
            callLog.info("ringback: stop")
            RingbackPlayer.shared.stop()
        }
    }

    /// Hang up a 1:1 call nobody answered after CallRingback.noAnswerSeconds,
    /// with "No answer". Longer than the iOS callee's 45 s ring, which
    /// declines server-side, so it only ever ends calls to web and Android
    /// callees, which don't time out and would let a caller ring forever.
    /// Armed once per call, when it first rings, and kept through a deafen
    /// (still unanswered). The hang-up is an ordinary leave, so the server
    /// records the missed call as usual.
    private func armRingOutCap(_ channelId: String) {
        guard ringOutCapChannelId != channelId else { return }
        ringOutCapTask?.cancel()
        ringOutCapChannelId = channelId
        ringOutCapTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(CallRingback.noAnswerSeconds * 1_000_000_000))
            guard !Task.isCancelled, let self,
                  self.voiceChannelId == channelId,
                  self.ringOutPeerSeenChannelId != channelId else { return }
            // Last look at LiveKit's own roster before hanging up: someone in
            // the Room has answered, whatever the voice states (and every
            // presence signal before this) missed. Latch it instead, which
            // stops the ring and the "Calling…" overlay.
            if self.voice.hasRemoteParticipants {
                callLog.info("ringback: peer in the Room at the no-answer cap — keeping the call")
                self.ringOutPeerSeenChannelId = channelId
                self.updateRingback()
                return
            }
            callLog.info("ringback: no answer — hanging up")
            self.errorText = "No answer"
            await self.leaveCurrentVoice()
        }
    }

    func leaveActiveCall() async {
        if stageChannelId != nil { await leaveStage() } else { await leaveCurrentVoice() }
    }
    func returnToActiveCall() {
        if let ch = activeCallChannel { push(.voice(ch)) }
    }

    func toggleVoiceMute() async {
        // Unmuting while deafened undeafens too (VoiceManager.toggleMute), and
        // the server's selfDeaf has to follow then.
        let wasDeafened = voice.isDeafened
        await voice.toggleMute()
        if let id = voiceChannelId {
            reportMuteToCallKit(channelId: id)
            let deafChanged = voice.isDeafened != wasDeafened
            await api.updateVoiceState(channelId: id, selfMute: voice.isMuted,
                                       selfDeaf: deafChanged ? voice.isDeafened : nil)
        }
    }

    func toggleVoiceDeafen() async {
        await voice.toggleDeafen()
        if let id = voiceChannelId {
            reportMuteToCallKit(channelId: id)
            await api.updateVoiceState(channelId: id, selfMute: serverSelfMute, selfDeaf: voice.isDeafened)
        }
    }

    /// The selfMute to report. In push-to-talk `isMuted` is only the talk
    /// button at rest, and a push-to-talk member is reported unmuted (the
    /// join, setPushToTalk, the web), so there only a deafen mutes them.
    /// Otherwise an undeafen re-sent the at-rest mute: peers saw a muted icon
    /// on someone talking, and the AFK sweep moved them.
    private var serverSelfMute: Bool {
        voice.pushToTalkEnabled ? voice.isDeafened : voice.isMuted
    }

    func setPushToTalk(_ on: Bool) {
        voice.setPushToTalk(on)
        guard let id = voiceChannelId, voice.isConnected else { return }
        // Push-to-talk never mirrors into CallKit: drop a CallKit mute an earlier
        // in-app mute left behind (it would silence the talk button on iOS 17+),
        // and on leaving push-to-talk report where the mic lands.
        CallManager.shared.reportMuted(channelId: id, muted: on ? false : voice.isDeafened)
        // Either way an earlier in-app mute no longer holds the mic (the talk
        // button opens it in push-to-talk; leaving push-to-talk opens it), so
        // clear the server's selfMute too unless deafened. Otherwise peers see
        // a muted icon on a live mic and the AFK sweep moves a talking member.
        if !voice.isDeafened {
            Task { await api.updateVoiceState(channelId: id, selfMute: false, selfDeaf: nil) }
        }
    }

    /// Keep a CallKit-owned 1:1 call's mute in step with an in-app change
    /// (CallManager.reportMuted; a no-op for calls CallKit doesn't own). Not
    /// in push-to-talk: there `isMuted` is just the talk button at rest, and on
    /// iOS 17+ a CallKit mute also mutes the input system-wide, which would
    /// silence the talk button too.
    private func reportMuteToCallKit(channelId: String) {
        guard !voice.pushToTalkEnabled else { return }
        CallManager.shared.reportMuted(channelId: channelId, muted: voice.isMuted)
    }

    func toggleVoiceCamera() async {
        await voice.toggleCamera()
    }

    private func applyVoiceState(_ vs: VoiceState) {
        // Global sidebar presence map: channelId == nil means "left voice".
        if vs.channelId == nil {
            voiceStatesByUser.removeValue(forKey: vs.userId)
        } else {
            voiceStatesByUser[vs.userId] = vs
        }
        guard let active = voiceChannelId else { return }
        if vs.userId == currentUserId {
            if vs.channelId == nil { ownLeftChannelId = active }
            else if vs.channelId == active { ownLeftChannelId = nil }
        }
        // Stable join order: update IN PLACE (planetary seating — first-in
        // stays closest; remove+append used to shuffle a user to the
        // outermost orbit on every mute toggle). Removals compact the
        // order so the next joiner inherits the freed orbit.
        //
        // JOIN/LEAVE cues ride the same three branches, because they already
        // encode exactly the transitions we want:
        //   - update-in-place  = a mute/deafen/video toggle, NOT an arrival — silent
        //   - remove           = they left this channel (or moved away)  → LEAVE
        //   - append           = they arrived in this channel            → JOIN
        // Never for ourselves (our own arrival/exit is CONNECT/HANGUP, and
        // doubling them is wrong) and never for another channel: `active` is the
        // channel we are connected to, and a state for anywhere else matches no
        // branch. Participants already present when WE joined came in via
        // joinVoice's snapshot, so entering a busy channel doesn't blip either.
        // VoiceSounds rate-limits these, so five people arriving at once is one
        // blip rather than a chord.
        let isOther = vs.userId != currentUserId
        if let i = voiceStates.firstIndex(where: { $0.userId == vs.userId }) {
            if vs.channelId == active { voiceStates[i] = vs }
            else {
                voiceStates.remove(at: i)
                if isOther { VoiceSounds.play(.leave) }
            }
        } else if vs.channelId == active {
            voiceStates.append(vs)
            if isOther { VoiceSounds.play(.join) }
        }



        // 1:1 DM auto-end (web parity): when no other participant remains in
        // our active 1:1 DM call, hang up our side too instead of stranding a
        // solo call. Keyed on "no non-self peer left" rather than `wasInCall`
        // so it still fires when the peer's JOIN lost the voiceChannelId race
        // (never added to voiceStates). If the DM isn't cached yet (cold-start
        // answer before loadDMs), resolve it once and re-check — mirrors
        // handleIncomingCall's loadDMs-and-retry. group_dm / guild voice are
        // intentionally excluded (they legitimately keep one person).
        // The event MUST be about this DM's own peer. Without that check the
        // guard was just "some other user moved to some other channel", which is
        // true for e.g. a friend joining an unrelated guild voice channel — and
        // because an OUTGOING call has no peer present for its entire ring-out,
        // `peerStillPresent` is false the whole time, so any such stray event
        // hung up the user's own ringing call ("it hangs up by itself / their
        // phone just stops ringing"). `recipients` already excludes self, so for
        // a 1:1 DM it is exactly the peer.
        if vs.userId != currentUserId, vs.channelId != active {
            let peerStillPresent = voiceStates.contains { $0.userId != currentUserId && $0.channelId == active }
            if !peerStillPresent {
                if let dm = dms.first(where: { $0.id == active }) {
                    if dm.type == "dm",
                       dm.recipients?.contains(where: { $0.id == vs.userId }) == true {
                        Task { await leaveCurrentVoice() }
                    }
                } else {
                    Task { [weak self] in
                        await self?.loadDMs()
                        guard let self, self.voiceChannelId == active,
                              let dm = self.dms.first(where: { $0.id == active }), dm.type == "dm",
                              dm.recipients?.contains(where: { $0.id == vs.userId }) == true,
                              !self.voiceStates.contains(where: { $0.userId != self.currentUserId && $0.channelId == active })
                        else { return }
                        await self.leaveCurrentVoice()
                    }
                }
            }
        }

        // Server evicted US (callee declined the call, a kick, or a
        // moderator disconnect): our own state going nil while we still
        // think we're connected means hang up locally — otherwise the
        // SFU connection and the call UI linger.
        // A nil channelId doesn't say WHICH channel we left, and the server also
        // sends one to the OLD channel when we (or another of our devices) join a
        // different one, after joinVoice already pointed voiceChannelId at the
        // new channel. Hang up only if the server no longer has us in `active`.
        // It has then already removed or moved our state, so no DELETE: that is
        // per user and would remove a state another of our devices now holds.
        if vs.userId == currentUserId, vs.channelId == nil {
            Task { [weak self] in
                guard let self else { return }
                // Only a definitive answer may end the call. A timeout, 5xx or offline
                // moment says nothing about `active`. A real eviction also removes us from
                // the SFU, so participantRemoved's fallback and READY reconciliation end
                // the call if both attempts fail.
                var states: [VoiceState]?
                var gone = false
                for attempt in 0..<2 where states == nil && !gone {
                    if attempt > 0 { try? await Task.sleep(nanoseconds: 2_000_000_000) }
                    do {
                        states = try await self.api.channelVoiceStates(channelId: active)
                    } catch let e as APIError where e.status == 403 || e.status == 404 {
                        gone = true // we can no longer see the channel (kicked, deleted)
                    } catch {}
                }
                guard self.voiceChannelId == active else { return }
                if let states, states.contains(where: { $0.userId == self.currentUserId }) { return }
                if states != nil || gone { await self.leaveCurrentVoice(notifyServer: false) }
            }
        }
    }

    /// Participants currently in a given voice/stage channel (sidebar rows).
    func voiceParticipants(in channelId: String) -> [VoiceState] {
        voiceStatesByUser.values
            .filter { $0.channelId == channelId }
            .sorted { $0.userId < $1.userId }
    }

    /// If the gateway reports OUR voice state moved to a channel different from
    /// the one we're connected to, a moderator dragged us (the server already
    /// evicted us from the old SFU room). Disconnect and rejoin the new one,
    /// mirroring the web's self-move handling. Best-effort: if the target
    /// channel isn't in the loaded set (a cross-guild move) we skip rather than
    /// guess, leaving the user to rejoin manually.
    /// Only for states the server marks `moved` (a moderator move or the AFK
    /// sweep), or, from a server older than that flag, once it has also
    /// removed us from the connected channel's Room (whichever of the two
    /// lands second calls this; see voice.onRemovedByServer) without an own
    /// "left" for that channel: a kick or decline sends one, and after it
    /// another device's join elsewhere would look like that move. Any other own
    /// state naming another channel is one of our other devices joining it
    /// (or a late echo of our own earlier join), which leaves our Room alone:
    /// rejoining would take that device's call. The old channel's "left"
    /// event, handled in applyVoiceState, ends this device's call instead.
    private func handleVoiceSelfMove(_ vs: VoiceState) {
        guard vs.userId == currentUserId,
              let newId = vs.channelId,
              let connected = voiceChannelId,
              connected != newId,
              vs.moved == true
                || (voice.removedByServerTag == connected && ownLeftChannelId != connected),
              // Moderators move people within their server. Nobody is taken out
              // of a private call, or put into one.
              !dms.contains(where: { $0.id == connected }),
              let target = channels.first(where: { $0.id == newId })
        else { return }
        Task {
            await voice.disconnect()
            await joinVoice(target)
        }
    }

    // MARK: 1:1 calls (in-app ringing)

    /// Detect an incoming DM call from a VOICE_STATE_UPDATE: someone *else*
    /// joined voice on a DM we're a recipient of, and we're not already in it.
    /// Apply the `voice_states` snapshot from a READY frame. The READY `d`
    /// payload uses a snake_case `voice_states` key whose elements are the
    /// camelCase VoiceState DTOs the gateway sends live. Rebuilds the global
    /// presence map, reconciles our own call state, and replays any in-flight
    /// ring that we missed while the socket was down.
    private func applyReadyVoiceStates(_ data: Data) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rows = obj["voice_states"] as? [[String: Any]] else { return }
        let states: [VoiceState] = rows.compactMap { row in
            guard let d = try? JSONSerialization.data(withJSONObject: row) else { return nil }
            return try? JSONDecoder().decode(VoiceState.self, from: d)
        }
        // Rebuild the sidebar/DM voice-presence map from the authoritative
        // snapshot (channelId == nil shouldn't appear here, but guard anyway).
        var map: [String: VoiceState] = [:]
        for vs in states where vs.channelId != nil { map[vs.userId] = vs }
        voiceStatesByUser = map
        // The snapshot is authoritative: listing us in the active channel
        // settles any own "left" we saw for it before the socket dropped (the
        // live own state that would have cleared it may be what got lost).
        if let active = voiceChannelId,
           states.contains(where: { $0.userId == currentUserId && $0.channelId == active }) {
            ownLeftChannelId = nil
        }

        // Reconcile our OWN call: if we believe we're in a call but the
        // snapshot doesn't list us there, it ended while we were suspended —
        // tear the dead call down locally so the stale voiceChannelId stops
        // swallowing future rings (and our own call button works again).
        // Skip the reconcile-leave while a join is actively in flight: joinVoice
        // sets voiceChannelId BEFORE awaiting api.joinVoice, so a READY landing
        // in that window has no voice_state row for us yet and would tear down a
        // call we're mid-answering. voiceConnecting is false for a genuinely
        // stale call from a suspended session, so those are still torn down.
        if let active = voiceChannelId, !voiceConnecting,
           !states.contains(where: { $0.userId == currentUserId && $0.channelId == active }) {
            callLog.info("READY: reconcile stale voiceChannelId \(active, privacy: .public) (not in snapshot) — leaving")
            Task { await leaveCurrentVoice() }
        } else if let active = voiceChannelId, !voiceConnecting,
                  let dm = dms.first(where: { $0.id == active }), dm.type == "dm",
                  ringOutPeerSeenChannelId == active,
                  states.contains(where: { $0.userId == currentUserId && $0.channelId == active }),
                  !states.contains(where: { $0.userId != currentUserId && $0.channelId == active }) {
            // We're still in a 1:1 DM call per the snapshot, but the PEER is
            // gone from it — they left while our socket was down, so the live
            // LEAVE never reached us. The READY snapshot omits a left peer's
            // row (server sends no row), so this is the reconnect-gap fix for
            // "call doesn't hang up when the other person leaves." (Somebody who
            // has never been in it hasn't left: we are still ringing them.)
            callLog.info("READY: 1:1 peer gone from snapshot — leaving")
            Task { await leaveCurrentVoice() }
        }

        // Replay incoming-call detection for 1:1 DM rings that survive only in
        // this snapshot (the live VOICE_STATE_UPDATE arrived on our dead
        // socket). Gate on the local DM list so guild-voice rows don't trigger
        // a wasted loadDMs; handleIncomingCall re-applies the self/dup guards.
        // Our own row says that a call was answered on another device meanwhile,
        // and ends a ring that still goes on here.
        for vs in states where vs.userId == currentUserId
            || dms.contains(where: { $0.id == vs.channelId && $0.type == "dm" }) {
            handleIncomingCall(vs)
        }
        // NOTE: a "cancel stale rings absent from the READY snapshot" pass used
        // to live here (to clear a ghost ring after a missed hangup). It was
        // removed: on a cold-start/locked call the VoIP push reports the ring,
        // THEN the gateway connects and READY arrives — and if the caller's
        // voice_state hadn't propagated into that snapshot yet, the pass would
        // CANCEL the legitimate, just-appeared incoming ring. A lingering ghost
        // ring is a far smaller problem than silently dropping a real call, so
        // the cancel is not worth the risk on this timing-sensitive path.
    }

    private func handleIncomingCall(_ vs: VoiceState) {
        guard let channelId = vs.channelId else {
            // Caller hung up / declined (leftDto carries channelId=null).
            // Resolve the channel even when `incomingCall` is nil — that's the
            // case when the ring came via a PushKit VoIP push (app backgrounded)
            // and the in-app ring state was never set, which left the CallKit
            // ring stuck. Prefer the live incomingCall, else map caller → the
            // 1:1 DM whose other recipient is them. remoteCancelled no-ops when
            // no CallKit UUID maps the channel, so a wrong/absent match is safe.
            let cid = (vs.userId == incomingCall?.callerId ? incomingCall?.channelId : nil)
                ?? dms.first(where: {
                    $0.type == "dm" && ($0.recipients?.contains(where: { $0.id == vs.userId }) ?? false)
                })?.id
            if let cid {
                stopRinging(cid)
            } else {
                // dms not loaded yet (cold VoIP launch) — remember the caller and
                // dismiss once loadDMs resolves the channel.
                pendingCallerCancels.insert(vs.userId)
            }
            return
        }
        callLog.info("ring? caller=\(vs.userId, privacy: .public) ch=\(channelId, privacy: .public) me=\(self.currentUserId ?? "nil", privacy: .public) inVoice=\(self.voiceChannelId ?? "nil", privacy: .public)")
        // We are now present in this DM call on ANOTHER device (answered there).
        // The DM-channel fan-out delivers our OWN join to every device of ours,
        // so this device's ring is stale. Dismiss the local CallKit ring +
        // in-app overlay WITHOUT a server decline/hangup — the call is live on
        // the other device, and a decline here would evict the caller from the
        // SFU and kill it. Scope tightly: only when this device is ringing or
        // isn't itself joined to that channel, so an outgoing/self-join echo on
        // the ANSWERING device (voiceChannelId == channelId) never misfires.
        if vs.userId == currentUserId {
            if incomingCall?.channelId == channelId || voiceChannelId != channelId {
                stopRinging(channelId)
                callLog.info("ring dismissed: answered elsewhere ch=\(channelId, privacy: .public)")
            }
            return
        }
        guard isNewRing(channelId) else {
            callLog.info("ring dropped by guard (already-in-channel/dup/declined)")
            return
        }
        // The DM may not be cached yet (first-ever call from this person,
        // or the ring raced the initial loadDMs). Fetch and retry ONCE
        // instead of silently dropping the ring — this was the main
        // "some calls don't come through" failure.
        guard let dm = dms.first(where: { $0.id == channelId }) else {
            callLog.info("DM \(channelId, privacy: .public) not cached (\(self.dms.count) DMs); loadDMs + retry")
            Task { [weak self] in
                await self?.loadDMs()
                guard let self, self.isNewRing(channelId),
                      let dm = self.dms.first(where: { $0.id == channelId })
                else {
                    callLog.error("ring dropped: DM \(channelId, privacy: .public) still not found after loadDMs (\(self?.dms.count ?? -1) DMs)")
                    return
                }
                self.presentIncomingCall(dm: dm, callerId: vs.userId)
            }
            return
        }
        presentIncomingCall(dm: dm, callerId: vs.userId)
    }

    private func isNewRing(_ channelId: String) -> Bool {
        rings.isNew(channelId, here: voiceChannelId, ringing: incomingCall?.channelId,
                    mine: currentUserId.flatMap { voiceStatesByUser[$0]?.channelId })
    }

    /// Whoever calls has hung up, or it was answered or declined.
    private func stopRinging(_ channelId: String) {
        CallManager.shared.remoteCancelled(channelId: channelId)
        if incomingCall?.channelId == channelId { incomingCall = nil }
        if rings.answering == channelId { rings.answering = nil }
    }

    private func presentIncomingCall(dm: Channel, callerId: String) {
        let channelId = dm.id
        let callerName = dm.recipients?.first(where: { $0.id == callerId })?.name ?? dm.dmTitle
        // Ring policy: the system (CallKit) call screen rings ONLY when the
        // app isn't frontmost — in the foreground the in-app overlay is the
        // ring. This also keeps CallKit's audio-session ownership away from
        // live calls (it silenced both directions). Settings → Notifications
        // can turn the system ring off entirely.
        let ringEnabled = UserDefaults.standard.object(forKey: "zk.notifyCalls") == nil
            || UserDefaults.standard.bool(forKey: "zk.notifyCalls")
        callLog.info("presenting ring (ch \(channelId, privacy: .public), ringEnabled=\(ringEnabled), fg=\(UIApplication.shared.applicationState == .active))")
        if ringEnabled && UIApplication.shared.applicationState != .active {
            CallManager.shared.reportIncoming(channelId: channelId, callerName: callerName)
        }
        incomingCall = IncomingCall(
            channelId: channelId,
            callerId: callerId,
            callerName: callerName,
            channel: dm
        )
    }

    func acceptCall() {
        guard let call = incomingCall else { return }
        // Route through CallKit (falls back to direct answer): onAnswer
        // clears incomingCall and joins.
        CallManager.shared.answerFromApp(channelId: call.channelId)
    }

    func declineCall() {
        guard let call = incomingCall else { return }
        CallManager.shared.endFromApp(channelId: call.channelId)
    }

    /// Take a call that rings here, however it was answered.
    private func answer(_ channel: Channel) {
        // Locked, with NO key on this device: openVoice would only say so, and
        // leave the system's call screen "answered" with nothing behind it
        // while whoever calls goes on waiting. The SAME keychain-backed check
        // openVoice makes, so a key that IS there (just not in memory yet)
        // still answers normally.
        guard !channel.isE2EE || e2eeKey(for: channel) != nil else {
            e2eeError = "Unlock this conversation to answer the encrypted call."
            CallManager.shared.endFromApp(channelId: channel.id) // onEnd declines it.
            return
        }
        if incomingCall?.channelId == channel.id { incomingCall = nil }
        guard voiceChannelId != channel.id else { return push(.voice(channel)) }
        rings.answering = channel.id
        Task {
            if stageChannelId != nil { await leaveStage() } // Closes every such screen.
            // Over meanwhile, whoever hung up: joining now would call them back.
            guard rings.answering == channel.id else { return }
            rings.answering = nil
            push(.voice(channel))
            await joinVoice(channel)
        }
    }

    /// Say no to a call, or hang up if this device is in it. `token`: what came
    /// with the ring, if anything did (APIClient.declineCall).
    func decline(_ channelId: String, token: String?) async {
        if voiceChannelId == channelId { return await leaveCurrentVoice() }
        let hold = BackgroundHold("decline")
        stopRinging(channelId)
        rings.declining.insert(channelId)
        await api.declineCall(channelId: channelId, token: token)
        rings.declining.remove(channelId)
        hold.end()
    }

    // MARK: Channel updates

    /// Merge a CHANNEL_UPDATE into local state. Keeps DM E2EE fields current so
    /// a re-keyed conversation re-prompts (and a freshly-enabled one locks).
    private func handleChannelUpdate(_ updated: Channel) {
        // Encryption turned off by the other person or on another of our
        // devices (our own disableE2EE relocks itself): the server purged the
        // history, so drop the key, decrypted text and media and opened-file
        // copies here too; purgeStaleE2EEKey below only runs for the open
        // chat. Read before `dms` / selectedChannel take the update, and
        // relock before decryptVisible below can use the old key. Not when
        // the DM only reads unencrypted because it's now supervised: nothing
        // was purged, and the key still reads its history. But a supervised
        // DM that loses the flag was really turned off, so that relocks too.
        let prev = liveCopy(of: updated)
        if (prev.isE2EE || prev.e2eeSuppressed == true) && !updated.isE2EE
            && updated.e2eeSuppressed != true {
            relockE2EE(updated.id)
        }
        // Also for a DM `dms` doesn't list yet, so a DM list load in flight
        // can't relock a key unlocked after this update (performLoadDMs).
        if updated.isDM { noteE2EEChange(updated.id) }
        if let i = dms.firstIndex(where: { $0.id == updated.id }) {
            // The gateway Channel DTO never carries `streak` (it's only
            // attached on the REST DM list), so a wholesale replace here
            // would WIPE a loaded streak on any unrelated CHANNEL_UPDATE
            // (e.g. an E2EE toggle/re-key). Carry the old value forward.
            var u = updated
            if u.streak == nil { u.streak = dms[i].streak }
            dms[i] = u
        }
        let list = updated.guildId.flatMap { channelLists[$0] }
        list?.changed()
        if let j = channels.firstIndex(where: { $0.id == updated.id }) {
            var u = updated
            // An order of our own is on its way, and this may be older. The
            // list is loaded again after that one.
            if list?.isSaving == true {
                u.position = channels[j].position
                u.parentId = channels[j].parentId
            }
            u.restricted = channels.lock(of: channels[j], in: u.parentId)
            channels[j] = u
        }
        if selectedChannel?.id == updated.id {
            let previous = selectedChannel
            selectedChannel = updated
            // A re-key (new salt/verifier) invalidates any cached key. (When it
            // does, relockE2EE bumps e2eeUnlockVersion itself.)
            purgeStaleE2EEKey(updated)
            registerE2EEPurgeProofIfNeeded(updated)
            // If we still hold a valid key, decrypt anything already loaded.
            decryptVisible()
            // Re-evaluate the lock gate when E2EE was just turned on/off or
            // re-keyed — and ONLY then. Every message row carries
            // e2eeUnlockVersion, and every encrypted image/video keys its load
            // task on it, so bumping it for any CHANNEL_UPDATE (a rename, a
            // topic, a last-message move) re-rendered every row and restarted
            // every media task in the open conversation for nothing.
            if previous?.e2eeEnabled != updated.e2eeEnabled
                || previous?.e2eeSalt != updated.e2eeSalt
                || previous?.e2eeVerifier != updated.e2eeVerifier {
                e2eeUnlockVersion += 1
            }
        }
    }

    // MARK: Reactions

    /// Per-device optimistic reaction directions we've applied locally and are
    /// still awaiting the gateway echo for. Keyed by channel+message+emoji+add/rem
    /// so a rapid same-device toggle (add then remove) tracks each echo separately.
    /// Lets us swallow only THIS device's own echoes while letting an own-reaction
    /// made on ANOTHER device through to update the open DM live.
    private var pendingSelfReactionKeys: Set<String> = []

    private func reactionKey(_ channelId: String, _ messageId: String, _ emoji: String, add: Bool) -> String {
        "\(channelId)|\(messageId)|\(emoji)|\(add ? "add" : "rem")"
    }

    /// Toggle the current user's reaction for an emoji, optimistically.
    func toggleReaction(_ message: Message, emoji: String) async {
        guard let channelId = selectedChannel?.id,
              let mi = messages.firstIndex(where: { $0.id == message.id }) else { return }
        let hasMine = (messages[mi].reactions ?? []).first(where: { $0.emoji == emoji })?.me == true
        // Record the optimistic direction so we can distinguish this device's own
        // gateway echo (swallow it) from the same reaction made on another device
        // (apply it live). The failure revert below is local-only — no server call,
        // no echo — so we do NOT insert a key there.
        let add = !hasMine
        pendingSelfReactionKeys.insert(reactionKey(channelId, message.id, emoji, add: add))
        applyReaction(messageId: message.id, emoji: emoji, delta: hasMine ? -1 : 1, isMe: true)
        do {
            if hasMine {
                try await api.removeReaction(channelId: channelId, messageId: message.id, emoji: emoji)
            } else {
                try await api.addReaction(channelId: channelId, messageId: message.id, emoji: emoji)
            }
        } catch {
            // Revert on failure.
            applyReaction(messageId: message.id, emoji: emoji, delta: hasMine ? 1 : -1, isMe: true)
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Apply a reaction event from the gateway. Our own reaction echoes from THIS
    /// device are swallowed (already applied optimistically); an own-reaction made
    /// on ANOTHER device is applied live with `me` so both the count and the
    /// "reacted by me" highlight update; everyone else's adjusts the count only.
    private func handleReactionEvent(add: Bool, channelId: String, messageId: String, userId: String?, emoji: String) {
        guard channelId == selectedChannel?.id else { return }
        if let userId, userId == currentUserId {
            let key = reactionKey(channelId, messageId, emoji, add: add)
            if pendingSelfReactionKeys.remove(key) != nil { return } // echo of this device's optimistic tap
            // Own reaction from another device: apply live, isMe:true so the
            // highlight (not just the count) updates.
            applyReaction(messageId: messageId, emoji: emoji, delta: add ? 1 : -1, isMe: true)
            return
        }
        applyReaction(messageId: messageId, emoji: emoji, delta: add ? 1 : -1, isMe: false)
    }

    private func applyReaction(messageId: String, emoji: String, delta: Int, isMe: Bool) {
        guard let mi = messages.firstIndex(where: { $0.id == messageId }) else { return }
        var reactions = messages[mi].reactions ?? []
        if let ri = reactions.firstIndex(where: { $0.emoji == emoji }) {
            var r = reactions[ri]
            r.count += delta
            if isMe { r.me = delta > 0 }
            if r.count <= 0 {
                reactions.remove(at: ri)
            } else {
                reactions[ri] = r
            }
        } else if delta > 0 {
            reactions.append(ReactionAggregate(emoji: emoji, count: 1, me: isMe))
        }
        mutateMessage(at: mi) { $0.reactions = reactions }
    }

    // MARK: Sending

    /// The freshest copy this store holds of `channel`, for deciding HOW to
    /// send to it: encrypted or not, and with which key.
    ///
    /// The send functions are handed the conversation the composer displays,
    /// and that `Channel` is the one its navigation route was pushed with — a
    /// snapshot nothing updates afterwards. An E2EE flip lands only in
    /// `selectedChannel` and `dms` (applyE2EEState, handleChannelUpdate). So
    /// deciding from the snapshot sent in PLAINTEXT right after the user turned
    /// encryption on from DM settings, or the peer turned it on while the chat
    /// was open — and after a re-key or a disable, encrypted under a stale
    /// verifier or refused. WHERE to send (the id) is still the caller's; only
    /// the state comes from here, falling back to the snapshot for a channel
    /// this store doesn't list.
    ///
    /// `dms` is checked BEFORE `selectedChannel`: both take the gateway events,
    /// but only `dms` is replaced by a REST reload (loadDMs on a reconnect's
    /// READY or a foreground), which is how an E2EE change missed while the
    /// socket was down arrives. `selectedChannel` never sees that, so trusting
    /// it first sent in PLAINTEXT to a DM the peer encrypted while this app was
    /// suspended. It stays the fallback for a DM not listed yet; `channels`
    /// covers guild channels. The chat screen's lock gate reads this too.
    func liveCopy(of channel: Channel) -> Channel {
        if let dm = dms.first(where: { $0.id == channel.id }) { return dm }
        if let selected = selectedChannel, selected.id == channel.id { return selected }
        return channels.first(where: { $0.id == channel.id }) ?? channel
    }

    /// How what is sent to `channel` has to go: encrypted with this key, or
    /// readable (nil), or not at all (NotSent). `place`: see `waitingTexts`.
    private func sendingKey(_ channel: Channel, _ place: Int? = nil) async throws -> Data? {
        guard channel.isDM else { return nil }
        let sender = currentUserId
        func now() async throws -> Data? {
            let key = try await Sealing.key(
                isEncrypted: { liveCopy(of: channel).isE2EE },
                key: { e2eeKey(for: liveCopy(of: channel)) },
                isUpToDate: dmsAreUpToDate)
            // That can take a while. Nobody's words go out in the next one's name.
            guard currentUserId == sender else { throw NotSent.signedOut }
            return key
        }
        let key = try await now()
        guard let place else { return key }
        await waitingTexts.turn(of: place)
        return try await now()
    }

    private func forTheWire(_ text: String, in channel: Channel, _ place: Int? = nil) async throws -> String {
        try Sealing.seal(text, with: await sendingKey(channel, place))
    }

    /// Texts that wait for the list of chats all hear of it at the same
    /// moment. They go out one after the other, as they were written.
    private let waitingTexts = Line()

    private func placeIfWaiting(_ channel: Channel) -> Int? {
        guard channel.isDM, waitingTexts.isAnyone(in: channel.id)
                || (!isDMListUpToDate && !liveCopy(of: channel).isE2EE) else { return nil }
        return waitingTexts.place(in: channel.id)
    }

    private var isDMListUpToDate: Bool {
        dmsAge.isUpToDate(isConnected: gateway.status == .ready, connection: gateway.connection)
    }

    /// Asks the server if need be. false: it can't be asked.
    private func dmsAreUpToDate() async -> Bool {
        if isDMListUpToDate { return true }
        let before = dmsAge.requests, asker = currentUserId
        await loadDMs()
        guard currentUserId == asker else { return false }
        if isDMListUpToDate { return true }
        // That can have been one that was on its way already.
        if !dmsAge.isNewer(than: before) { await loadDMs() }
        return dmsAge.isNewer(than: before)
    }

    /// Which chats are encrypted isn't what we have.
    private func encryptionIsNews() {
        dmsAge.forget()
        Task { await loadDMs() }
    }

    /// `nonce`: a repeat of a send that may already be on the server — a
    /// share the share sheet couldn't finish (ComposerResend) — else a new one.
    func send(_ raw: String, in channel: Channel, nonce resendNonce: String? = nil) async {
        let content = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // Target the channel the composer is displaying — NOT selectedChannel,
        // which can be transiently niled by a foreground loadGuilds reselect
        // (see performLoadGuilds). Relying on selectedChannel here silently
        // dropped sends after a resume-from-suspension, with the composer draft
        // already cleared → message vanished with no bubble.
        guard !content.isEmpty else { return }
        noteInteraction()
        let nonce = resendNonce ?? newNonce()
        leaveGappedWindow(toSendIn: channel)

        let sender = currentUserId
        // (Whether it is a bot's command was asked first: another chat can be
        // open by now.)
        let isOpen = selectedChannel == nil || selectedChannel?.id == channel.id
        let reply = isOpen ? replyingTo : nil, replyId = reply?.id

        // Optimistic placeholder: shows instantly, keyed by the nonce so the
        // confirmed message replaces it. Plaintext is mapped so E2EE renders.
        var placeholder = Message(
            optimisticNonce: nonce, channelId: channel.id, content: content,
            author: selfPublicUser, authorId: currentUserId,
            replyToId: replyId, createdAt: isoNow()
        )
        // The DM's current disappearing timer, so the row's timer icon shows
        // before the echo (the server's snapshot replaces it).
        if channel.isDM { placeholder.expireAfterSeconds = dmTimer(channel.id) }
        decrypted[nonce] = content
        if isOpen {
            messages.append(placeholder)
            replyingTo = nil
        } else {
            unsentTexts.append(placeholder)
        }

        let place = placeIfWaiting(channel)
        defer { if let place { waitingTexts.leave(place) } }
        do {
            let wire = try await forTheWire(content, in: channel, place)
            let message = try await api.sendMessage(channelId: channel.id, content: wire, nonce: nonce, replyToId: replyId)
            unsentTexts.removeAll { $0.id == nonce }
            // Land the confirmed message when we're still viewing this channel,
            // OR when selection is momentarily unknown (nil) — the placeholder
            // lives in `messages` for the displayed channel, so replacing it in
            // place is correct. A genuine navigate-away (selectedChannel is a
            // DIFFERENT channel) correctly skips; the gateway echo + loadMessages
            // will surface it on return.
            if selectedChannel == nil || channel.id == selectedChannel?.id {
                seedSentText(message, wire: wire, plaintext: content)
                upsert(message)
            }
            // Re-sort this DM to the top of the recency-sorted list IMMEDIATELY
            // off the REST response — don't wait on the gateway echo (~1s later,
            // or absent while the socket is reconnecting / just resumed). Uses
            // the confirmed server snowflake (not the UUID nonce) so the numeric
            // compare works; idempotent + forward-only so the later echo is a
            // no-op. Outside the selection guard: a DM you navigated away from
            // mid-send should still bump.
            bumpChannelLastMessage(channel.id, message.id)
            // Sending is the other half of the Share Suggestions signal (the
            // first is opening). Only the CONVERSATION is donated here — never
            // `content`/`wire`, so an E2EE DM donates exactly what a plaintext
            // one does. Outside the selection guard for the same reason as the
            // bump above.
            donateShareSuggestion(channel)
        } catch {
            if arrived(nonce) != nil || currentUserId != sender { return }
            if error as? NotSent == .tooLong {
                // Retry wouldn't help. It is to be made shorter.
                discard(nonce)
                giveBack(content, to: channel.id)
                if replyingTo == nil, selectedChannel?.id == channel.id { replyingTo = reply }
            } else {
                markSendFailed(nonce, error)
            }
            errorText = error.localizedDescription
        }
    }

    /// Retry a previously-failed optimistic message, reusing its nonce (== id)
    /// so the server dedupes if the first attempt actually landed.
    func retrySend(_ messageId: String) async {
        guard let idx = messages.firstIndex(where: { $0.id == messageId && $0.sendState == "failed" }),
              let channel = selectedChannel else { return }
        let placeholder = messages[idx], sender = currentUserId
        let plaintext = decrypted[messageId] ?? placeholder.content ?? ""
        mutateMessage(at: idx) { $0.sendState = "sending" }
        sentHere.insert(messageId)
        let place = placeIfWaiting(channel)
        defer { if let place { waitingTexts.leave(place) } }
        do {
            let wire = try await forTheWire(plaintext, in: channel, place)
            let message = try await api.sendMessage(channelId: channel.id, content: wire, nonce: messageId, replyToId: placeholder.replyToId)
            unsentTexts.removeAll { $0.id == messageId }
            if channel.id == selectedChannel?.id {
                seedSentText(message, wire: wire, plaintext: plaintext)
                upsert(message)
            }
            // A retried send that finally lands should also bump the DM to the
            // top immediately (see send()), not wait on the gateway echo.
            bumpChannelLastMessage(channel.id, message.id)
        } catch {
            if arrived(messageId) != nil || currentUserId != sender { return }
            markSendFailed(messageId, error)
            errorText = error.localizedDescription
        }
    }

    /// Show the server's answer to a send as the text this device sent, so an
    /// encrypted DM doesn't decrypt what it just encrypted. Only when the
    /// answer carries this request's own `wire` content: a repeat of a send
    /// that already landed is answered with the stored message (server
    /// migration 0139), which in an encrypted DM holds the first attempt's
    /// ciphertext and may have been edited since. Otherwise nothing is
    /// seeded, and upsert's decryptOne decrypts what the server returned.
    private func seedSentText(_ message: Message, wire: String, plaintext: String) {
        guard message.content == wire else { return }
        decrypted[message.id] = plaintext
    }

    /// Remove an optimistic message from the list.
    func discard(_ messageId: String) {
        sentHere.remove(messageId)
        unsentTexts.removeAll { $0.id == messageId }
        let count = messages.count
        messages.removeAll { $0.id == messageId && $0.sendState != nil }
        // Its plaintext copy, keyed by its id (the send's nonce).
        if messages.count < count { decrypted[messageId] = nil }
    }

    private func markSendFailed(_ id: String, _ error: Error) {
        cameToNothing(id, error)
        // (Sent, then deleted: what Retry sends is another message.)
        let next = mayResend(id) ? id : UUID().uuidString
        if let idx = messages.firstIndex(where: { $0.id == id }) {
            if next != id { decrypted[next] = decrypted.removeValue(forKey: id) }
            messages[idx] = messages[idx].failed(retriedAs: next)
        } else if let idx = unsentTexts.firstIndex(where: { $0.id == id }) {
            unsentTexts[idx] = unsentTexts[idx].failed(retriedAs: next)
        }
    }

    /// Texts on their way, or failed, in chats that aren't open: their
    /// bubbles, which are back when the chat is.
    private var unsentTexts: [Message] = []

    /// (Not one that got there: its row is among `rows`.)
    private func takeUnsentTexts(of channelId: String, besides rows: [Message]) -> [Message] {
        let landed = Set(rows.filter(isOwnPlaceholderEcho).compactMap(\.nonce))
        let texts = unsentTexts.filter { $0.channelId == channelId && !landed.contains($0.id) }
        unsentTexts.removeAll { $0.channelId == channelId }
        return texts
    }

    /// The signed-in user as a PublicUser, for authoring optimistic messages.
    private var selfPublicUser: PublicUser? {
        guard let u = currentUser else { return nil }
        return PublicUser(
            id: u.id, username: u.username, displayName: u.displayName,
            avatarUrl: u.avatarUrl, status: u.effectiveStatus ?? u.status, isBot: false,
            customStatus: u.customStatus, customStatusEmoji: u.customStatusEmoji,
            avatarDecoration: u.avatarDecoration
        )
    }

    /// Shared ISO-8601 formatter (default options). Allocating one per call
    /// is needless work on hot paths (isoNow on every send, etc.); AppStore is
    /// @MainActor so single-threaded reuse is safe.
    private static let iso8601 = ISO8601DateFormatter()

    /// Millisecond-precision ISO formatter used ONLY for optimistic-send
    /// timestamps, so a placeholder created in the same second as a server row
    /// still sorts AFTER it (the server emits fractional seconds; a
    /// whole-second placeholder would string-compare as earlier).
    private static let iso8601Millis: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    /// Current time as an ISO-8601 string for optimistic placeholders.
    private func isoNow() -> String {
        Self.iso8601Millis.string(from: Date())
    }

    /// Send a sticker as its own message. Not available in E2EE channels
    /// (the sticker reference is stored server-side in plaintext).
    func sendSticker(_ sticker: Sticker) async {
        guard let channel = selectedChannel else { return }
        if liveCopy(of: channel).isE2EE { errorText = "Stickers aren't available in encrypted channels."; return }
        let what = "sticker \(sticker.id) to \(channel.id)", nonce = nonce(for: what)
        leaveGappedWindow(toSendIn: channel)
        sendsWithoutPlaceholder += 1
        defer { sendsWithoutPlaceholder -= 1 }
        do {
            let message = try await api.sendMessage(channelId: channel.id, content: "", nonce: nonce, stickerId: sticker.id)
            if channel.id == selectedChannel?.id {
                if !isBeforeWindow(message) { upsert(message) }
                replyingTo = nil
            }
        } catch {
            cameToNothing(nonce, error)
            if mayResend(nonce) { failedSend = (what, nonce) }
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Load the current guild's sticker set for the picker.
    func loadStickers() async {
        guard let g = selectedGuild else { guildStickers = []; return }
        do { guildStickers = try await api.listGuildStickers(guildId: g.id) }
        catch { guildStickers = [] }
    }

    /// Load the current guild's custom emoji (for the picker + inline render).
    func loadEmojis() async {
        guard let g = selectedGuild else { guildEmojis = []; return }
        // (Not if another server was opened in the meantime.)
        if let emojis = try? await api.listGuildEmojis(guildId: g.id), selectedGuild?.id == g.id { guildEmojis = emojis }
    }

    func uploadEmoji(name: String, filename: String, contentType: String, data: Data) async -> String? {
        guard let g = selectedGuild else { return "No server selected." }
        do {
            let e = try await api.uploadGuildEmoji(guildId: g.id, name: name, filename: filename, contentType: contentType, data: data)
            guildEmojis.append(e)
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }
    func deleteEmoji(_ e: GuildEmoji) async {
        guard let g = selectedGuild else { return }
        do { try await api.deleteGuildEmoji(guildId: g.id, emojiId: e.id); guildEmojis.removeAll { $0.id == e.id } }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func uploadSticker(name: String, description: String?, filename: String, contentType: String, data: Data) async -> String? {
        guard let g = selectedGuild else { return "No server selected." }
        do {
            let s = try await api.uploadGuildSticker(guildId: g.id, name: name, description: description, filename: filename, contentType: contentType, data: data)
            guildStickers.append(s)
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }
    func deleteSticker(_ s: Sticker) async {
        guard let g = selectedGuild else { return }
        do { try await api.deleteGuildSticker(guildId: g.id, stickerId: s.id); guildStickers.removeAll { $0.id == s.id } }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// Return a cached, inline-sized image for a custom emoji, kicking off a
    /// one-time download (which republishes `emojiImages`) when not present.
    func emojiImage(for emoji: GuildEmoji) -> UIImage? {
        if let img = emojiImages[emoji.id] { return img }
        if !emojiInFlight.contains(emoji.id), let url = assetURL(emoji.url) {
            emojiInFlight.insert(emoji.id)
            Task { [weak self] in
                // Decode + resize OFF the main actor — AppStore is @MainActor, so
                // a plain Task would run the download + UIImage decode + render on
                // main and hitch the emoji picker / inline-emoji scroll. Hop back
                // only to store the result.
                let img: UIImage? = await Task.detached(priority: .userInitiated) {
                    let data = try? await URLSession.shared.data(from: url).0
                    return data.flatMap { AppStore.resizedEmoji($0, points: 20) }
                }.value
                self?.emojiInFlight.remove(emoji.id)
                if let img { self?.emojiImages[emoji.id] = img }
            }
        }
        return nil
    }

    /// Downscale raw image data to a square `points`-pt image at screen scale,
    /// so it renders at a sensible size when interpolated inline in `Text`.
    nonisolated static func resizedEmoji(_ data: Data, points: CGFloat) -> UIImage? {
        guard let img = UIImage(data: data) else { return nil }
        let target = CGSize(width: points, height: points)
        let fmt = UIGraphicsImageRendererFormat.default()
        let renderer = UIGraphicsImageRenderer(size: target, format: fmt)
        return renderer.image { _ in img.draw(in: CGRect(origin: .zero, size: target)) }
    }

    // MARK: Webhooks

    func loadWebhooks(_ channelId: String) async {
        loadingWebhooks = true
        defer { loadingWebhooks = false }
        do { channelWebhooks = try await api.listChannelWebhooks(channelId: channelId) }
        catch { channelWebhooks = [] }
    }
    func createWebhook(channelId: String, name: String) async -> Webhook? {
        do {
            let wh = try await api.createWebhook(channelId: channelId, name: name)
            channelWebhooks.insert(wh, at: 0)
            return wh
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription; return nil }
    }
    func deleteWebhook(_ wh: Webhook) async {
        do { try await api.deleteWebhook(webhookId: wh.id); channelWebhooks.removeAll { $0.id == wh.id } }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    // MARK: Scheduled messages

    func loadScheduled() async {
        loadingScheduled = true
        defer { loadingScheduled = false }
        do { scheduledMessages = try await api.listScheduledMessages() }
        catch { scheduledMessages = [] }
    }
    func scheduleMessage(_ content: String, in channel: Channel, at date: Date) async -> String? {
        let iso = Self.iso8601.string(from: date)
        do {
            // Encrypted, the server keeps it and sends it as it is.
            let wire = try await forTheWire(content, in: channel)
            let sm = try await api.scheduleMessage(channelId: channel.id, content: wire, scheduledFor: iso)
            scheduledMessages.append(sm)
            scheduledMessages.sort { $0.scheduledFor < $1.scheduledFor }
            return nil
        } catch { return error.localizedDescription }
    }
    func cancelScheduled(_ sm: ScheduledMessage) async {
        do { try await api.cancelScheduledMessage(id: sm.id); scheduledMessages.removeAll { $0.id == sm.id } }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// Display text for a scheduled message in the sender's pending list.
    /// E2EE scheduled messages are stored as ciphertext; decrypt with the
    /// conversation key when available, else show a lock note.
    func scheduledDisplayContent(_ sm: ScheduledMessage) -> String {
        guard let content = sm.content, !content.isEmpty else { return "" }
        guard content.hasPrefix(E2EE.wirePrefixV3) else { return content }
        // A DM normally lives in `dms`, but search both lists and use whichever
        // candidate yields a working key (avoids picking a keyless duplicate).
        let candidates = channels.filter { $0.id == sm.channelId } + dms.filter { $0.id == sm.channelId }
        for channel in candidates {
            if let key = e2eeKey(for: channel), let plain = E2EE.decrypt(content, key: key) {
                return plain
            }
        }
        return "🔒 Encrypted — unlock this conversation to preview"
    }

    // MARK: Channel permission overrides

    func loadChannelOverrides(_ channelId: String) async {
        loadingOverrides = true
        defer { loadingOverrides = false }
        do { channelOverrides = try await api.listChannelOverrides(channelId: channelId) }
        catch { channelOverrides = [] }
    }
    func saveChannelOverride(channelId: String, targetId: String, type: String = "role", allow: UInt64, deny: UInt64) async -> String? {
        do {
            try await api.putChannelOverride(
                channelId: channelId, targetId: targetId, type: type,
                allow: Permissions.serialize(allow), deny: Permissions.serialize(deny)
            )
            await loadChannelOverrides(channelId)
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// Remove a channel/category permission override (role or member).
    func deleteChannelOverride(channelId: String, targetId: String, type: String) async -> String? {
        do {
            try await api.deleteChannelOverride(channelId: channelId, targetId: targetId, type: type)
            await loadChannelOverrides(channelId)
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// Send one or more picked photos/videos/files as a SINGLE message (the server
    /// accepts up to 10 attachments). In an E2EE DM every attachment is
    /// encrypted with the channel key (.zke suffix) so the server only ever
    /// sees ciphertext — same scheme as the message text.
    /// If it comes to nothing, the attachments and the caption are the chat's
    /// again (`unsent`), so the user can retry without re-selecting everything.
    ///
    /// `channel` is the conversation the composer is DISPLAYING, exactly as in
    /// `send(_:in:)`. This used to read `selectedChannel`, which can be nil
    /// while a chat is still on screen (a foreground reselect — see the note
    /// in send(_:in:)). The send then returned false with no error, so the
    /// composer quietly put the picks back and nothing was uploaded — while
    /// text in the same chat still sent.
    ///
    /// `nonce`: the composer's choice (ComposerResend) — a new one, or the
    /// nonce of a send this repeats (`isResend`), whose message may already
    /// be on the server. Either way this try gets an attemptId of its own.
    func sendAttachments(
        _ attachments: [PendingAttachment],
        caption: String,
        in channel: Channel,
        nonce chosenNonce: String? = nil,
        isResend: Bool = false
    ) async {
        guard !attachments.isEmpty else { return }
        let sender = currentUserId
        // As the chat is when Send is tapped: it can be closed or change while
        // this waits for its files.
        let channel = liveCopy(of: channel)
        let nonce = chosenNonce ?? newNonce()
        leaveGappedWindow(toSendIn: channel)
        // The reply showing when Send was tapped. Text can be sent while this
        // upload runs, and that send takes (and clears) `replyingTo` or the
        // user picks a new one for it, so don't read it again later.
        let sentReplyId = replyingTo?.id
        // Switching apps mid-upload used to freeze the send on the spot (and
        // fail it on the way back): ask for background time while it runs.
        let hold = BackgroundHold("zk.attachment-send")
        defer { hold.end() }

        // The optimistic bubble, in the chat at once: the user's own photos
        // under a progress ring each, videos and documents as rows with a bar
        // (PendingUploadAttachmentsView), and the phase in its footer — where
        // all there used to be was a spinner on the Send button, for however
        // long a video took. Its attachments point at `zk-upload://<nonce>/<i>`,
        // the job's previews, and are never fetched. The confirmed message
        // replaces it by nonce exactly like a text send's placeholder (upsert),
        // and like that one it is never cached (snapshotCurrentChannel keeps
        // confirmed rows only).
        var placeholder = Message(
            optimisticNonce: nonce, channelId: channel.id, content: caption,
            author: selfPublicUser, authorId: currentUserId,
            replyToId: sentReplyId, createdAt: isoNow()
        )
        placeholder.attachments = attachments.enumerated().map { i, att in
            Attachment(id: "\(nonce)-\(i)", url: "zk-upload://\(nonce)/\(i)",
                       filename: att.filename, contentType: att.mime, size: att.bytes)
        }
        if channel.isDM { placeholder.expireAfterSeconds = dmTimer(channel.id) }
        let job = UploadJob(
            id: nonce, channelId: channel.id, placeholder: placeholder, attachments: attachments,
            attemptId: UUID().uuidString, isResend: isResend && chosenNonce != nil)
        uploadJobs[nonce] = job
        uploadJobIds.append(nonce)
        // Same landing rule as the confirmed message below.
        if selectedChannel == nil || channel.id == selectedChannel?.id {
            messages.append(placeholder)
        }

        // The work runs as the job's own Task, so the bubble's × (cancelUpload)
        // reaches whichever step it is in: a video export, the encryption, or
        // the request.
        let work = Task { () -> Bool in
            await self.performAttachmentSend(
                attachments, caption: caption, in: channel,
                nonce: nonce, replyToId: sentReplyId, job: job)
        }
        job.task = work
        let ok = await work.value

        uploadJobs[nonce] = nil
        uploadJobIds.removeAll { $0 == nonce }
        // Failed or cancelled: the bubble goes. Sent: the confirmed message has
        // replaced it by nonce already (upsert, or the gateway echo); one still
        // here would be drawing a job that's gone, so it goes too.
        if let idx = messages.firstIndex(where: { $0.id == nonce && $0.sendState != nil }) {
            messages.remove(at: idx)
        }
        // Nor does it reach whoever has signed in since.
        guard !ok, currentUserId == sender else { return }
        // It may have landed even so (an error after the server stored it, a
        // connection lost after the bytes went up): Send again, unchanged, is
        // a retry with this nonce, answered with the stored message if there
        // is one. Not after a cancel, or "sent, then deleted" (mayResend).
        let resend = mayResend(nonce)
            ? ComposerResend(nonce: nonce, channelId: channel.id, text: caption,
                             attachmentIds: attachments.map(\.id), replyToId: sentReplyId)
            : nil
        attachments.forEach { $0.wasSent = resend != nil }
        // Of what couldn't be had, the user has been told.
        giveBack(caption, attachments.filter { !$0.isMissing }, resend, to: channel.id)
    }

    /// What waits for a chat's composer, by chat. Words wait on the device
    /// (ChatDrafts): the app can be ended before the chat is open again.
    @Published private(set) var unsent: [String: UnsentMessage] = [:]

    /// From a send that came to nothing.
    func giveBack(_ text: String, _ attachments: [PendingAttachment] = [], _ resend: ComposerResend? = nil, to channelId: String) {
        ChatDrafts.giveBack(text, for: channelId)
        if let resend, !text.isEmpty { ChatDrafts.remember(resend, for: channelId) }
        let before = unsent[channelId]
        unsent[channelId] = UnsentMessage(
            attachments: (before?.attachments ?? []) + attachments, resend: before == nil ? resend : nil)
    }

    /// The composer goes, but not the chat: the app's lock takes the place of
    /// every page, and a window of another width has other pages. What was
    /// chosen or recorded waits for the next one; the text is in ChatDrafts. If
    /// the user has left the chat, that is a finished recording, which can't be
    /// made again, and what a send has had, to no avail.
    func keep(_ composer: ComposerAttachments, _ resend: ComposerResend?, _ recorder: VoiceRecorder, of channel: Channel) {
        let isOpen = isOpen(channel), recording = recorder.leave(keepingAll: isOpen)
        guard currentUserId != nil else { recording?.drop(); return }
        if let recording { giveBack(recording, to: channel.id) }
        guard resend != nil || (isOpen ? !composer.all.isEmpty : composer.all.contains(where: \.wasSent)) else { return }
        giveBack("", composer.take(), resend, to: channel.id)
    }

    /// The same for the chat's recorder.
    @Published private(set) var unsentRecordings: [String: [VoiceTake]] = [:]

    func giveBack(_ recording: VoiceTake, to channelId: String) {
        unsentRecordings[channelId, default: []].append(recording)
    }

    func takeRecording(for channel: Channel) -> VoiceTake? {
        guard isOpen(channel), let first = unsentRecordings[channel.id]?.first else { return nil }
        unsentRecordings[channel.id]?.removeFirst()
        return first
    }

    /// For the composer of `channel`. Not for a page on its way out, which
    /// would take it along.
    func takeUnsent(for channel: Channel) -> (words: String, what: UnsentMessage?)? {
        guard isOpen(channel) else { return nil }
        let words = ChatDrafts.takeBack(channel.id)
        let what = unsent[channel.id]
            ?? ChatDrafts.resend(for: channel.id).map { UnsentMessage(attachments: [], resend: $0) }
        if unsent[channel.id] != nil { unsent[channel.id] = nil }
        return (words, what)
    }

    private func isOpen(_ channel: Channel) -> Bool {
        stack.contains { if case .messages(let open) = $0 { open.id == channel.id } else { false } }
    }

    /// Attachment sends in flight, by nonce. NOT @Published: each job is its
    /// own ObservableObject, observed only by its bubble (see UploadJob), so
    /// progress never re-renders the chat. `uploadJobIds` is the published
    /// part, and it changes only when a send starts or ends.
    private var uploadJobs: [String: UploadJob] = [:]
    @Published private(set) var uploadJobIds: [String] = []
    /// Tries of sends the user cancelled, by attemptId. The × can race the
    /// last bytes, so such a try can still post its message: the echo that
    /// carries its attemptId is deleted instead of shown (MESSAGE_CREATE).
    private var cancelledUploadAttempts: Set<String> = []
    /// The nonces of those that were a send's first try. A server from before
    /// the attemptId doesn't echo it: such an echo is known by its nonce,
    /// which no earlier try used. Never a resend's: its nonce is shared with
    /// the earlier try, whose message — delivered before this try began —
    /// may echo late (replayed on a resume), and isn't the cancel's to take.
    private var cancelledUploadNonces: Set<String> = []
    /// Nonces an attachment send must not be repeated with (mayResend). Never
    /// emptied: one short string per cancel or "sent, then deleted".
    private var unresendableNonces: Set<String> = []

    /// Whether the picks of an attachment send that didn't go through may be
    /// sent again with its nonce (ComposerResend). Not once the user
    /// cancelled it: a cancelled send that lands anyway is deleted on
    /// arrival (cancelledUploadAttempts and cancelledUploadNonces, which
    /// forget it then — hence a set of its own). Nor once the server
    /// answered that the message was sent and then deleted: the same nonce
    /// only gets that answer again, and Send would never work — a new one
    /// posts it anew.
    func mayResend(_ nonce: String) -> Bool { !unresendableNonces.contains(nonce) }

    /// The in-flight send behind an optimistic bubble (its message id is the
    /// send's nonce), if that bubble is an attachment upload.
    func uploadJob(_ nonce: String) -> UploadJob? { uploadJobs[nonce] }

    /// The bubble's ×: stop that send. The composer gets the picks back, as
    /// after a failure. Refused once every byte is up (UploadJob.cancel).
    func cancelUpload(_ nonce: String) {
        guard let job = uploadJobs[nonce], job.cancel() else { return }
        cancelledUploadAttempts.insert(job.attemptId)
        if !job.isResend { cancelledUploadNonces.insert(nonce) }
        unresendableNonces.insert(nonce)
    }

    /// A cancelled send reached the server anyway: delete it, so cancelled
    /// means not sent.
    private func discardCancelledSend(channelId: String, messageId: String) {
        Task { try? await api.deleteMessage(channelId: channelId, messageId: messageId) }
    }

    /// The same with a page of the chat, for the echo was lost with the
    /// connection. (In a direct chat the server lets go of a message for a
    /// minute only. After that it stays, and shows.)
    private func takeBackIfCancelled(_ message: Message) {
        guard let nonce = message.nonce, isOwnPlaceholderEcho(message),
              cancelledUploadNonces.remove(nonce) != nil else { return }
        Task { try? await delete(message, from: message.channelId) }
    }

    /// A page can hold sends of ours whose answer and echo never got here.
    /// Their rows take the place of the bubbles, which go.
    private func settleSends(with page: [Message]) {
        page.forEach(takeBackIfCancelled)
        let bubbles = Set(messages.lazy.filter { $0.sendState != nil }.map(\.id))
        for message in page where !bubbles.isEmpty && isOwnPlaceholderEcho(message) {
            guard let nonce = message.nonce, bubbles.contains(nonce) else { continue }
            keepPictures(of: uploadJobs[nonce], in: message)
            discard(nonce)
        }
    }

    /// The message of a send of ours, if it is among the rows: it got there,
    /// whatever became of the answer.
    func arrived(_ nonce: String) -> Message? {
        messages.last { $0.nonce == nonce && $0.sendState == nil && isOwnPlaceholderEcho($0) }
    }

    /// The bubbles of sends still uploading into `channelId` — put back when
    /// the chat is reopened mid-upload (leaving it dropped its rows). Not one
    /// whose message is among `rows` already (its echo reached the cache
    /// while the request was still waiting on its answer).
    private func uploadPlaceholders(in channelId: String, besides rows: [Message]) -> [Message] {
        // Only our own rows can be one of these uploads, landed.
        let landed = Set(rows.filter { isOwnPlaceholderEcho($0) }.compactMap(\.nonce))
        return uploadJobs.values
            .filter { $0.channelId == channelId && !landed.contains($0.id) }
            .map { $0.placeholder }
    }

    /// The steps of one attachment send (see sendAttachments), each moving the
    /// job's phase: Loading i/n (what wasn't here yet) → Waiting (for the one
    /// before it) → Preparing (with a video export's percentage) → Encrypting
    /// i/n (E2EE) → Uploading → Processing. Returns false on failure or cancel;
    /// an error is shown for a failure only.
    private func performAttachmentSend(
        _ attachments: [PendingAttachment],
        caption: String, in channel: Channel,
        nonce: String, replyToId sentReplyId: String?, job: UploadJob
    ) async -> Bool {
        // STEP 0 — Send doesn't have to wait until everything chosen has been
        // read: that is waited for here, with the bubble on screen.
        guard let chosen = await filesOnceHere(attachments, for: job) else { return false }
        job.setPhase(.waiting)
        var isSent = false
        await uploadTurns.take {
            isSent = await self.upload(chosen, caption: caption, in: channel, nonce: nonce, replyToId: sentReplyId, job: job)
        }
        return isSent
    }

    /// One at a time: what goes up is in memory several times over, as it was
    /// chosen, smaller, encrypted, and in the request.
    private let uploadTurns = Turns(1, patience: nil)

    private func upload(
        _ chosen: [PendingAttachment.File],
        caption: String, in channel: Channel,
        nonce: String, replyToId sentReplyId: String?, job: UploadJob
    ) async -> Bool {
        job.setPhase(.preparing(nil))
        // STEP 1 — shrink the media BEFORE anything else touches it, and in
        // particular before encryption. Once a blob is encrypted it is opaque
        // `application/octet-stream` to the server, which skips both the WebP
        // backstop and the nightly compression sweep, and has no key anyway —
        // so this is the ONLY moment an E2EE photo/video can be made smaller.
        // See MediaPrep for the measured 37x gap this closes.
        //
        // Detached so a 1920px re-encode (and especially a 720p video export)
        // never runs on the main actor. A detached task doesn't inherit
        // cancellation, so the job's cancel is handed on to it; and a video
        // export's progress is the bubble's "Preparing NN%".
        let inputs = chosen.map {
            MediaPrep.Input(data: $0.data, filename: $0.filename, contentType: $0.mime)
        }
        let prep = Task.detached(priority: .userInitiated) {
            await MediaPrep.prepareAll(inputs, onProgress: { @Sendable fraction in
                Task { @MainActor in job.preparing(fraction) }
            })
        }
        let prepared = await withTaskCancellationHandler {
            await prep.value
        } onCancel: {
            prep.cancel()
        }
        if Task.isCancelled { return false }
        for item in prepared {
            if item.videoExportFailed {
                // Non-fatal by design: the original goes up rather than
                // blocking the send. Logged so an oversized upload can be
                // explained after the fact.
                mediaLog.notice("video export failed, uploading original (\(item.originalBytes, privacy: .public) bytes)")
            } else if item.data.count != item.originalBytes {
                mediaLog.info("prepared \(item.originalBytes, privacy: .public) -> \(item.data.count, privacy: .public) bytes")
            }
        }

        do {
            var files: [UploadFile] = []
            // Encrypt or not by the conversation's state NOW — after the prep
            // above, which can take a while for a video — but never readable
            // where Send was tapped in an encrypted one.
            let key = try await sendingKey(channel)
            if channel.isE2EE, key == nil {
                pictureProblem = "This conversation isn't encrypted any more, so your message wasn't sent."
                return false
            }
            let wireCaption = try Sealing.seal(caption, with: key)
            if let key {
                for (i, att) in prepared.enumerated() {
                    job.setPhase(.encrypting(i + 1, prepared.count))
                    // A THUMBNAIL IS MANDATORY for an E2EE image. The server
                    // cannot generate one (it only ever sees ciphertext), so if
                    // the client doesn't ship one this attachment is stored as a
                    // preview-less original forever — which is what left 90 of
                    // the 268 E2EE images on the live server unreapable and
                    // unpreviewable. This used to be best-effort and silent.
                    // Failing the send loudly is the lesser harm: the composer
                    // restores the picks on `false`, so the user just retries.
                    if att.isImage, att.thumbnail == nil {
                        pictureProblem = "Couldn't build a preview for \(att.filename), so it wasn't sent. Try again, or pick a different photo."
                        return false
                    }
                    // Sealed off the main actor: one AES-GCM pass over a whole
                    // 100 MB video held the UI for as long as it ran — the
                    // very moment "Encrypting 2/3" has to be drawn.
                    let sealed = await Task.detached(priority: .userInitiated) { () -> (file: Data?, thumb: Data?) in
                        (E2EE.encryptData(att.data, key: key),
                         att.isImage ? att.thumbnail.flatMap { E2EE.encryptData($0, key: key) } : nil)
                    }.value
                    if Task.isCancelled { return false }
                    guard let enc = sealed.file, !att.isImage || sealed.thumb != nil else {
                        pictureProblem = "Encryption failed."
                        return false
                    }
                    // Pixel dims (images only), sent as plaintext metadata so the
                    // recipient reserves the slot before decrypt — the server
                    // can't measure the ciphertext. Dims aren't sensitive (same
                    // as the plaintext voice duration/waveform). They describe
                    // the POST-downscale bytes, EXIF-corrected.
                    files.append(UploadFile(
                        data: enc,
                        filename: att.filename + ".zke",
                        contentType: "application/octet-stream",
                        width: att.width, height: att.height, thumbData: sealed.thumb
                    ))
                }
            } else {
                // The plain path already had a server-side backstop, but doing
                // it here too is what the server asks for ("clients are expected
                // to compress + convert before upload" — services/uploads.ts)
                // and it saves the same bytes on the way UP. The server still
                // generates the thumbnail for non-E2EE uploads.
                files = prepared.map {
                    UploadFile(data: $0.data, filename: $0.filename, contentType: $0.contentType)
                }
            }
            job.setFileSizes(files.map { Int64($0.data.count) })
            job.setPhase(.uploading)
            var message = try await api.sendMessageMultipart(
                channelId: channel.id, content: wireCaption, nonce: nonce, files: files, replyToId: sentReplyId,
                attemptId: job.attemptId,
                onProgress: { @Sendable progress in
                    Task { @MainActor in job.apply(progress) }
                }
            )
            // The server's word on this answer, not part of the message.
            let storedEarlier = message.repeated == true
            message.repeated = nil
            // The × raced the last bytes and the server answered anyway.
            if job.cancelRequested {
                // Its echo came first and was dropped and deleted by this
                // try's attemptId (MESSAGE_CREATE): this try stored it.
                guard cancelledUploadAttempts.contains(job.attemptId) else { return false }
                // A message this try stored: cancelled means not sent. (Its
                // echo is dropped too: by this try's attemptId, or, from a
                // server without send_attempts, by its nonce — there every
                // try has a nonce of its own.)
                guard storedEarlier else {
                    discardCancelledSend(channelId: channel.id, messageId: message.id)
                    return false
                }
                // The answer to a repeated nonce: the message an earlier try
                // stored, delivered (and maybe read) before this one began.
                // Not this cancel's to take back: it was sent, and shows so.
                // (Or this try's own, stored by a request the transport
                // replayed, with its echo still to come: then it went through
                // before the × did, and this is the same answer.)
                cancelledUploadAttempts.remove(job.attemptId)
                cancelledUploadNonces.remove(nonce)
            }
            // Same landing rule as send(_:in:): still viewing this channel, or
            // selection momentarily unknown (nil) while its chat is on screen.
            if selectedChannel == nil || channel.id == selectedChannel?.id {
                upsert(message)
                if key != nil, !caption.isEmpty { seedSentText(message, wire: wireCaption, plaintext: caption) }
                // Only the reply this send carried: not one picked meanwhile.
                if replyingTo?.id == sentReplyId { replyingTo = nil }
            }
            return true
        } catch {
            // A cancel lands here too (URLError.cancelled): the user's own
            // doing, not an error to show.
            if job.cancelRequested || Task.isCancelled { return false }
            if arrived(nonce) != nil {
                if replyingTo?.id == sentReplyId { replyingTo = nil }
                return true
            }
            cameToNothing(nonce, error)
            pictureProblem = error.localizedDescription
            return false
        }
    }

    /// The files of a send, in order; the bubble draws each as soon as it is
    /// here. nil: cancelled, or one can't be had, and then the user is told.
    private func filesOnceHere(_ attachments: [PendingAttachment], for job: UploadJob) async -> [PendingAttachment.File]? {
        var files: [Int: PendingAttachment.File] = [:]
        await withTaskGroup(of: (Int, PendingAttachment.File?).self) { group in
            for (i, attachment) in attachments.enumerated() {
                group.addTask { (i, await attachment.file()) }
            }
            for await (i, file) in group {
                guard let file else { return group.cancelAll() }
                files[i] = file
                job.arrived(i, file)
            }
        }
        if Task.isCancelled { return nil }
        guard files.count == attachments.count else {
            if let note = PendingAttachment.note(attachments) { pictureProblem = note + " The message wasn't sent." }
            return nil
        }
        if let note = PendingAttachment.tooMuch(attachments) {
            pictureProblem = note
            return nil
        }
        return attachments.indices.compactMap { files[$0] }
    }

    /// Where a fetched ciphertext is: in memory, or in a download's temp file.
    private enum CipherSource: Sendable {
        case bytes(Data)
        case file(URL)
    }

    /// Fetch + decrypt an encrypted attachment (.zke) with the channel key.
    /// Returns nil when the key isn't unlocked or the blob doesn't verify.
    ///
    /// `onProgress` gets (bytes received, bytes expected — nil without a
    /// length) as the ciphertext downloads: the file chip's and the encrypted
    /// video's "Downloading 42% · 14.7 of 35.0 MB". Cancelling the calling
    /// task cancels the download (nil back).
    func decryptedAttachmentData(
        _ attachment: Attachment, in channel: Channel,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async -> Data? {
        // Return cached plaintext if we've already decrypted this attachment this
        // session — avoids re-fetching the .zke blob and re-running crypto every
        // time the row reappears. The cache is cleared on relock/sign-out, so a
        // hit always means the conversation is still unlocked.
        if let cached = cachedMedia(attachment.id) {
            return cached
        }
        guard channel.isE2EE, let key = e2eeKey(for: channel),
              let url = assetURL(attachment.url) else { return nil }
        // With a progress reader: a download task, not the whole-body
        // data(from:) — it says how far it has got, where a 100 MB video used
        // to sit behind a spinner that said nothing for as long as it took.
        // Its temp file holds CIPHERTEXT and is deleted as soon as it has been
        // read; the plaintext stays in memory, as before. Without one (inline
        // photos, the lightbox) the data path stays, URL cache and all.
        let source: CipherSource
        if let onProgress {
            guard let (file, _) = try? await api.download(url, onProgress: onProgress) else { return nil }
            source = .file(file)
        } else {
            guard let (blob, _) = try? await URLSession.shared.data(from: url) else { return nil }
            source = .bytes(blob)
        }
        // AES-GCM open over the whole (multi-MB) blob runs OFF the main actor so
        // it doesn't jank scroll the moment an encrypted photo realizes — the
        // PBKDF2 path already hops off-main the same way (deriveKeyOffMain).
        // The file read too: it can be 100 MB.
        let plain = await Task.detached(priority: .userInitiated) { () -> Data? in
            switch source {
            case .bytes(let blob):
                return E2EE.decryptData(blob, key: key)
            case .file(let file):
                defer { try? FileManager.default.removeItem(at: file) }
                guard let blob = try? Data(contentsOf: file) else { return nil }
                return E2EE.decryptData(blob, key: key)
            }
        }.value
        guard let plain else { return nil }
        // Don't cache stale plaintext if the conversation was relocked while we
        // were off-main.
        guard e2eeKey(for: channel) != nil else { return nil }
        cacheMedia(attachment.id, plain)
        return plain
    }

    /// Fetch + decrypt the SMALL encrypted thumbnail (.zke) for an attachment.
    /// Inline views show this instead of the full blob — far fewer bytes to
    /// download + decrypt — while the lightbox / Save still use
    /// decryptedAttachmentData (full resolution). Cached under a distinct
    /// ":thumb" key so it never collides with the full image. Returns nil when
    /// there's no thumbnail (old messages) — callers fall back to the full blob.
    func decryptedThumbnailData(_ attachment: Attachment, in channel: Channel) async -> Data? {
        guard let thumbURL = attachment.thumbnailUrl else { return nil }
        let cacheKey = attachment.id + ":thumb"
        if let cached = cachedMedia(cacheKey) { return cached }
        guard channel.isE2EE, let key = e2eeKey(for: channel),
              let url = assetURL(thumbURL) else { return nil }
        guard let (blob, _) = try? await URLSession.shared.data(from: url) else { return nil }
        let plain = await Task.detached(priority: .userInitiated) {
            E2EE.decryptData(blob, key: key)
        }.value
        guard let plain, e2eeKey(for: channel) != nil else { return nil }
        cacheMedia(cacheKey, plain)
        return plain
    }

    /// LRU read: returns the cached plaintext for an attachment and marks it
    /// most-recently-used, or nil on a miss.
    private func cachedMedia(_ id: String) -> Data? {
        guard let data = decryptedMedia[id] else { return nil }
        if let i = decryptedMediaLRU.firstIndex(of: id) {
            decryptedMediaLRU.remove(at: i)
            decryptedMediaLRU.append(id)
        }
        return data
    }

    /// LRU write: stores plaintext, then evicts the least-recently-used entries
    /// until back within the count/byte budget (never evicting the just-stored
    /// one). No eviction happens on memory pressure — only on budget overflow.
    private func cacheMedia(_ id: String, _ data: Data) {
        if let existing = decryptedMedia[id] {
            decryptedMediaBytes -= existing.count
            if let i = decryptedMediaLRU.firstIndex(of: id) { decryptedMediaLRU.remove(at: i) }
        }
        decryptedMedia[id] = data
        decryptedMediaLRU.append(id)
        decryptedMediaBytes += data.count
        while (decryptedMediaBytes > decryptedMediaMaxBytes || decryptedMedia.count > decryptedMediaMaxCount),
              decryptedMediaLRU.count > 1 {
            let evict = decryptedMediaLRU.removeFirst()
            if let removed = decryptedMedia.removeValue(forKey: evict) {
                decryptedMediaBytes -= removed.count
            }
        }
    }

    /// Drop all decrypted plaintext (relock / sign-out): plaintext must not
    /// outlive the key.
    private func clearDecryptedMedia() {
        decryptedMedia = [:]
        decryptedMediaLRU = []
        decryptedMediaBytes = 0
        // Decoded E2EE thumbnail bitmaps are plaintext pixels too — drop them on
        // relock/sign-out so they never outlive the key.
        EncryptedThumbCache.clear()
        EncryptedImageSizes.clear()
        // Link-preview embeds resolved from decrypted E2EE plaintext are also
        // derived plaintext — drop them (and the in-flight set) too.
        e2eeEmbeds = [:]
        e2eeEmbedResolving = []
    }

    /// Send a recorded voice message: the audio file plus its duration and
    /// waveform. In E2EE DMs the audio is encrypted (.zke) like any other
    /// attachment; the duration + waveform stay plaintext metadata (no
    /// content leak) so the player can draw the bars before decrypting.
    /// `channel` is the conversation on screen — see sendAttachments for why
    /// not `selectedChannel` (a nil selection silently dropped the recording).
    ///
    /// Returns whether it was sent. If not, the composer's recorder bar keeps
    /// the recording, to be sent again.
    func sendVoiceMessage(_ take: VoiceTake, in channel: Channel) async -> Bool {
        guard let data = try? Data(contentsOf: take.file) else { errorText = "Couldn't read recording."; return false }
        let nonce = take.nonce, sentReplyId = take.replyToId, sender = currentUserId
        sentHere.insert(nonce)
        leaveGappedWindow(toSendIn: channel)
        sendsWithoutPlaceholder += 1
        defer { sendsWithoutPlaceholder -= 1 }
        do {
            var sendData = data
            var sendName = "voice-message.m4a"
            // audio/mp4 in an encrypted DM too — NOT the octet-stream every
            // other sealed file goes up as. A server checks a voice part's
            // DECLARED type and refuses anything that isn't audio/* (every
            // server before 2026-12, self-hosted ones included), which is why
            // no encrypted voice note was ever delivered: each send came back
            // 400 "Voice message attachment must be an audio file". It reveals
            // nothing — a server stores any .zke part as octet-stream whatever
            // it was declared as. Don't "fix" this back to octet-stream.
            let sendType = "audio/mp4"
            let key = try await sendingKey(channel)
            if let key {
                // Off the main actor, like an attachment's (sendAttachments).
                let sealed = await Task.detached(priority: .userInitiated) {
                    E2EE.encryptData(data, key: key)
                }.value
                guard let enc = sealed else {
                    errorText = "Encryption failed."
                    return false
                }
                sendData = enc
                sendName = "voice-message.m4a.zke"
            }
            let file = UploadFile(data: sendData, filename: sendName, contentType: sendType)
            let message = try await api.sendMessageMultipart(
                channelId: channel.id, content: "", nonce: nonce, files: [file],
                replyToId: sentReplyId,
                // 1…300 whole seconds, or the server refuses the note.
                voiceMessage: ["durationSeconds": min(VoiceClipFormat.maxDurationSeconds, max(1, take.duration)),
                               "waveform": take.waveform]
            )
            // Our own clip, its plaintext already in hand: playing it back
            // needn't download and decrypt what this device just recorded.
            // (Only while the key is still here — the cache goes with it.)
            if key != nil, hasE2EEKey(for: channel.id), let att = message.attachments?.first {
                cacheMedia(att.id, data)
            }
            if selectedChannel == nil || channel.id == selectedChannel?.id {
                if !isBeforeWindow(message) { upsert(message) }
                if replyingTo?.id == sentReplyId { replyingTo = nil }
            }
            return true
        } catch {
            if arrived(nonce) != nil {
                if replyingTo?.id == sentReplyId { replyingTo = nil }
                return true
            }
            guard currentUserId == sender else { return false }
            cameToNothing(nonce, error)
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            return false
        }
    }

    /// Edit one of the current user's messages. Re-encrypts for E2EE channels.
    func editMessage(_ message: Message, newContent: String) async {
        let trimmed = newContent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let channel = selectedChannel else { return }
        let sender = currentUserId
        do {
            let wire = try await forTheWire(trimmed, in: channel)
            let updated = try await api.editMessage(channelId: channel.id, messageId: message.id, content: wire)
            if wire != trimmed { decrypted[message.id] = trimmed }
            if channel.id == selectedChannel?.id { upsert(updated) }
        } catch {
            guard currentUserId == sender else { return }
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Delete one of the current user's messages.
    func deleteMessage(_ message: Message) async {
        guard let channel = selectedChannel else { return }
        do {
            try await delete(message, from: channel.id)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    private func delete(_ message: Message, from channelId: String) async throws {
        try await api.deleteMessage(channelId: channelId, messageId: message.id)
        guard channelId == selectedChannel?.id else { return }
        // Removed here first, the MESSAGE_DELETE echo finds no row to
        // move lastMessageId back from, so do it now.
        let before = messages
        removeMessage(id: message.id)
        rollBackLastMessage(channelId, before: before, after: messages)
    }

    /// Persist the open channel's current rows so reopening it paints instantly.
    /// Caches only server-confirmed rows. What isn't sent is kept apart
    /// (unsentTexts, uploadJobs), where its send can find it.
    ///
    /// Only the newest page (50 rows) is kept. On reopen loadMessages replaces
    /// the seed with the server's latest 50 a moment later and drops every
    /// older seed row anyway, so caching paged-in history only meant painting
    /// a much taller list first and then deleting a block of it above the
    /// viewport while the open was still settling.
    private func snapshotCurrentChannel() {
        guard let id = selectedChannel?.id, !messages.isEmpty else { return }
        unsentTexts += messages.filter { $0.sendState != nil && uploadJobs[$0.id] == nil }
        // A window around an older message isn't the conversation's latest
        // page. Cached, it would seed the next open with old history (painted,
        // then swapped for the latest window a moment later), and live
        // messages for the closed chat would be appended to its end, below
        // the gap. Drop the entry instead: the next open loads cold.
        if openWindowIsGapped {
            messageCache.removeValue(forKey: id)
            messageCacheLRU.removeAll { $0 == id }
            tailGappedChannelIds.remove(id)
            return
        }
        let confirmed = messages.filter { $0.sendState == nil }
        if !confirmed.isEmpty {
            messageCache[id] = Array(confirmed.suffix(Self.messageCachePageSize))
            touchMessageCache(id)
        }
    }

    /// Rows kept per cached conversation: one server page.
    private static let messageCachePageSize = 50

    /// Mark a channel most-recently-used and evict the least-recently-used
    /// channels once the cache exceeds its budget (never the selected one).
    private func touchMessageCache(_ id: String) {
        if let i = messageCacheLRU.firstIndex(of: id) { messageCacheLRU.remove(at: i) }
        messageCacheLRU.append(id)
        while messageCacheLRU.count > messageCacheMax {
            guard let victim = messageCacheLRU.first(where: { $0 != selectedChannel?.id }) else { break }
            messageCacheLRU.removeAll { $0 == victim }
            messageCache.removeValue(forKey: victim)
            wholeUpTo.removeValue(forKey: victim)
            tailGappedChannelIds.remove(victim)
        }
    }

    /// A message of the open chat was deleted. (A page the server read just
    /// before can't bring it back: see expiryDeadlines.)
    private func removeMessage(id: String) {
        expiryDeadlines[id] = serverNowDate()
        messages.removeAll { $0.id == id }
        decrypted[id] = nil
        if replyOriginals[id] != nil { replyOriginals[id] = nil }
    }

    /// Remove rows from a closed conversation's cache (no-op when it holds
    /// none of them), moving its lastMessageId back if one was its newest.
    private func dropFromCache(_ channelId: String, ids: Set<String>) {
        guard let rows = messageCache[channelId], rows.contains(where: { ids.contains($0.id) }) else { return }
        let kept = rows.filter { !ids.contains($0.id) }
        messageCache[channelId] = kept
        rollBackLastMessage(channelId, before: rows, after: kept)
    }

    // MARK: Disappearing messages (local expiry)

    /// Message id → when it disappears, in SERVER time, from REST `expiresAt`
    /// and MESSAGE_EXPIRY. Kept apart from the Message rows so a DTO that
    /// lacks the field (the viewer's own first page is built before the read
    /// stamps it, MESSAGE_UPDATE broadcasts never carry it) can't wipe a known
    /// deadline. A passed deadline is remembered for `expiryRetain` so a
    /// refetch racing the server sweep can't bring the row back. (A deleted
    /// message's is the moment it was deleted.)
    private var expiryDeadlines: [String: Date] = [:]
    private let expiryRetain: TimeInterval = 10 * 60
    /// Server clock minus this device's clock, from MESSAGE_EXPIRY's
    /// server_now (nil until one arrives). Delivery latency makes it a slight
    /// underestimate, so a skewed device hides a message a little late, never
    /// early.
    private var serverClockOffset: TimeInterval?
    /// ONE timer for every countdown, armed for the earliest future deadline.
    private var expiryTimer: Timer?

    /// The server-minus-device offset in force: MESSAGE_EXPIRY's once known,
    /// else the lower bound the last message page's Date header gave
    /// (APIClient.dateClockOffset), else none. A page's expiresAt often
    /// never gets a MESSAGE_EXPIRY — after a cold start, or when another
    /// device (or the first group-DM reader) started the clock, this read
    /// starts nothing — and comparing it with a fast device clock hid the
    /// row early. Mirrors Android's clockOffsetMs().
    private func clockOffset() -> TimeInterval { serverClockOffset ?? api.dateClockOffset ?? 0 }

    /// This device's clock in server time.
    private func serverNowDate() -> Date { Date().addingTimeInterval(clockOffset()) }

    /// A server ISO time (with or without fractional seconds).
    private func parseServerTime(_ iso: String) -> Date? {
        iso.isEmpty ? nil : messageDate(iso)
    }

    /// True when the message's deadline has passed on this device.
    private func isExpiredLocally(_ id: String) -> Bool {
        guard let at = expiryDeadlines[id] else { return false }
        return at <= serverNowDate()
    }

    /// Record the deadlines REST rows carry; true when one was new.
    private func harvestDeadlines(_ rows: [Message]) -> Bool {
        var learned = false
        for m in rows {
            guard let iso = m.expiresAt, let at = parseServerTime(iso) else { continue }
            if expiryDeadlines[m.id] != at {
                expiryDeadlines[m.id] = at
                learned = true
            }
        }
        return learned
    }

    /// `rows` without the ones that have already disappeared. Every ingest
    /// path runs through here (or upsert's own check) so the cache seed, a
    /// page load or the 3 s poll can't resurrect an expired row before the
    /// server's sweep deletes it. Re-arms the timer when a row carried a new
    /// deadline.
    private func withoutExpired(_ rows: [Message]) -> [Message] {
        if harvestDeadlines(rows) { scheduleExpiryTimer() }
        if expiryDeadlines.isEmpty { return rows }
        let now = serverNowDate()
        guard rows.contains(where: { (expiryDeadlines[$0.id] ?? .distantFuture) <= now }) else { return rows }
        return rows.filter { (expiryDeadlines[$0.id] ?? .distantFuture) > now }
    }

    /// Hide every message whose deadline has passed — the open conversation
    /// in ONE array assignment (one index rebuild, one list update), the
    /// closed conversations' caches, and anything derived from those rows
    /// (decrypted plaintext, E2EE link previews, a reply in progress) — then
    /// re-arm the timer. Runs when the timer fires, when MESSAGE_EXPIRY lands
    /// and on foreground (a suspended app's timer doesn't fire).
    func pruneExpired() {
        let now = serverNowDate()
        var gone = Set<String>()
        for (id, at) in expiryDeadlines where at <= now { gone.insert(id) }
        if !gone.isEmpty {
            let removedRows = messages.filter { gone.contains($0.id) }
            if !removedRows.isEmpty {
                let before = messages
                messages = messages.filter { !gone.contains($0.id) }
                closeLightboxShowing(removedRows)
                if let cid = selectedChannel?.id { rollBackLastMessage(cid, before: before, after: messages) }
            }
            for cid in Array(messageCache.keys) { dropFromCache(cid, ids: gone) }
            if replyOriginals.keys.contains(where: { gone.contains($0) }) {
                replyOriginals = replyOriginals.filter { !gone.contains($0.key) }
            }
            if decrypted.keys.contains(where: { gone.contains($0) }) {
                decrypted = decrypted.filter { !gone.contains($0.key) }
            }
            if e2eeEmbeds.keys.contains(where: { gone.contains($0) }) {
                e2eeEmbeds = e2eeEmbeds.filter { !gone.contains($0.key) }
            }
            e2eeEmbedResolving.subtract(gone)
            if let r = replyingTo, gone.contains(r.id) { replyingTo = nil }
        }
        // Only now forget long-passed deadlines: their rows are gone from
        // every copy above, and the server's reads have dropped them. (Done
        // first, a suspension longer than expiryRetain past a deadline — the
        // timer doesn't fire meanwhile, and the sweep's MESSAGE_DELETE hit a
        // dead socket — forgot the deadline and left its row on screen.)
        let forgetBefore = now.addingTimeInterval(-expiryRetain)
        if expiryDeadlines.values.contains(where: { $0 < forgetBefore }) {
            expiryDeadlines = expiryDeadlines.filter { $0.value >= forgetBefore }
        }
        scheduleExpiryTimer()
    }

    /// An open image viewer showing an attachment of one of `rows` closes
    /// with them. Matched by attachment id (encrypted) or URL; a viewer whose
    /// URL can't be matched stays open, as before.
    private func closeLightboxShowing(_ rows: [Message]) {
        guard let lb = lightbox else { return }
        let attachments = rows.flatMap { $0.attachments ?? [] }
        guard !attachments.isEmpty else { return }
        let ids = Set(attachments.map { $0.id })
        let urls = attachments.map { $0.url }.filter { !$0.isEmpty }
        let shows = lb.items.contains { item in
            if let enc = item.encrypted, ids.contains(enc.attachment.id) { return true }
            guard let shown = item.url?.absoluteString else { return false }
            return urls.contains { shown.hasSuffix($0) }
        }
        if shows { lightbox = nil }
    }

    /// Arm the one expiry timer for the earliest deadline still ahead (or
    /// none). `.common` run-loop mode so it fires during a scroll, like the
    /// open-channel poll. No clamp needed: a Timer takes a 4-week fire date.
    private func scheduleExpiryTimer() {
        expiryTimer?.invalidate()
        expiryTimer = nil
        // One read, so `now` and the fire date use the same offset.
        let offset = clockOffset()
        let now = Date().addingTimeInterval(offset)
        var earliest: Date?
        for at in expiryDeadlines.values where at > now {
            if let e = earliest, e <= at { continue }
            earliest = at
        }
        guard let next = earliest else { return }
        // The deadline on this device's clock, a hair late so the re-check
        // in pruneExpired sees it as passed. A later, smaller offset (a new
        // page's Date header) can make it fire early: pruneExpired then
        // finds nothing due and re-arms.
        let fireAt = next.addingTimeInterval(0.05 - offset)
        let timer = Timer(fire: fireAt, interval: 0, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.pruneExpired() }
        }
        RunLoop.main.add(timer, forMode: .common)
        expiryTimer = timer
    }

    // MARK: Polls

    /// Toggle the current user's vote on a poll option. For single-choice
    /// polls the server retracts any prior vote automatically. Updated tallies
    /// arrive via MESSAGE_UPDATE.
    func togglePollVote(message: Message, option: PollOption) async {
        guard let channel = selectedChannel, let poll = message.poll else { return }
        let voted = poll.myVotes.contains(option.id)
        do {
            if voted {
                try await api.removePollVote(channelId: channel.id, pollId: poll.id, optionId: option.id)
            } else {
                try await api.voteOnPoll(channelId: channel.id, pollId: poll.id, optionId: option.id)
            }
            // Record our own ballot locally. The MESSAGE_UPDATE broadcast is
            // shared by every recipient and carries no per-user vote state
            // (upsert preserves local myVotes), so without this the user's
            // selection would never render.
            if let mi = messages.firstIndex(where: { $0.id == message.id }),
               var p = messages[mi].poll, p.id == poll.id {
                if voted {
                    p.myVotes.removeAll { $0 == option.id }
                } else {
                    if !p.multipleChoice { p.myVotes = [] }
                    p.myVotes.append(option.id)
                }
                mutateMessage(at: mi) { $0.poll = p }
            }
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Create a poll in `channel`. Not used for E2EE channels (the composer
    /// hides the poll button there). Returns why it isn't posted, if it isn't.
    /// `nonce`: the same for another try of the same poll.
    func sendPoll(
        question: String, options: [String], multipleChoice: Bool, durationHours: Int, nonce: String, in channel: Channel
    ) async -> String? {
        sentHere.insert(nonce)
        leaveGappedWindow(toSendIn: channel)
        sendsWithoutPlaceholder += 1
        defer { sendsWithoutPlaceholder -= 1 }
        do {
            if try await sendingKey(channel) != nil { throw NotSent("Polls aren't available in encrypted chats.") }
            let message = try await api.sendPoll(
                channelId: channel.id, question: question, options: options,
                multipleChoice: multipleChoice, durationHours: durationHours, nonce: nonce
            )
            if channel.id == selectedChannel?.id, !isBeforeWindow(message) { upsert(message) }
            return nil
        } catch {
            if arrived(nonce) != nil { return nil }
            cameToNothing(nonce, error)
            return error.localizedDescription
        }
    }

    // MARK: Search

    func searchMessages(_ query: String) async {
        guard let channel = selectedChannel else { return }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { searchResults = []; return }
        searching = true
        defer { searching = false }
        do {
            searchResults = try await api.searchMessages(channelId: channel.id, query: q)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            searchResults = []
        }
    }

    func clearSearch() { searchResults = [] }

    /// Cross-DM search — spans every DM conversation via /users/@me/dms/search
    /// (same server FTS as the per-channel search).
    func searchDMs(_ query: String) async {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { dmSearchResults = []; return }
        dmSearching = true
        defer { dmSearching = false }
        do {
            dmSearchResults = try await api.searchDirectMessages(query: q)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            dmSearchResults = []
        }
    }

    func clearDMSearch() { dmSearchResults = [] }

    // MARK: Active sessions

    /// Load the current user's active auth sessions (GET /users/@me/sessions).
    func loadSessions() async {
        sessionsLoading = true
        defer { sessionsLoading = false }
        do {
            sessions = try await api.listSessions()
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Revoke one session (DELETE /users/@me/sessions/:id). On success drop it
    /// from the list; on failure surface the message via errorText.
    func revokeSession(_ s: UserSession) async {
        do {
            try await api.revokeSession(id: s.id)
            sessions.removeAll { $0.id == s.id }
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    // MARK: Typing

    func triggerTyping() {
        // The software keyboard lives in its own window, out of reach of the
        // app-window touch watcher — typing must keep this device active.
        // (Already throttled by the composer.)
        noteInteraction(evaluate: false)
        guard let channel = selectedChannel else { return }
        Task { await api.triggerTyping(channelId: channel.id) }
    }

    private func handleTypingStart(channelId: String, userId: String?) {
        guard channelId == selectedChannel?.id, let userId, userId != currentUserId else { return }
        typing[userId] = Date().addingTimeInterval(8)
        // Drop the entry ~8s after the latest keystroke (later events bump it).
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            guard let self else { return }
            if let expiry = self.typing[userId], expiry <= Date() {
                self.typing[userId] = nil
            }
        }
    }

    // MARK: Friends

    func loadRelationships() async {
        loadingRelationships = true
        defer { loadingRelationships = false }
        let presenceBefore = presenceSnapshot()
        do {
            let fetched = try await api.listRelationships()
            relationships = fetched
            // Friends render off the presence map like every other surface, and
            // a friend who shares no guild and no DM appears in NO other REST
            // snapshot — so without this seed the map holds nothing for them and
            // their row drew no dot AT ALL, while `rel.user.status` in the very
            // same struct said "online". (Android: AppStore.kt loadRelationships.)
            seedPresence(fetched.map { $0.user }, before: presenceBefore)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    // MARK: Personal DM nicknames

    /// Whether `dmNicknames` holds this session's answer from the server.
    /// Until it does, an empty map means "not loaded yet", not "none".
    private var dmNicknamesLoaded = false
    /// Counts local nickname edits; `nicknameEditedAt` holds the count of
    /// each user's latest. A fetch keeps the edits made while it was in
    /// flight: the server may have answered before their saves landed.
    private var nicknameEditSeq = 0
    private var nicknameEditedAt: [String: Int] = [:]
    /// People whose nickname is being saved. One save per person at a time
    /// (the editor disables Save and Remove meanwhile): a second save's
    /// fallback would be the first one's value, which may never land.
    @Published private(set) var nicknameSavesInFlight: Set<String> = []

    private func noteNicknameEdit(_ userId: String) {
        nicknameEditSeq += 1
        nicknameEditedAt[userId] = nicknameEditSeq
    }

    func loadDmNicknames() async {
        let epochAtStart = sessionEpoch
        let editSeqAtStart = nicknameEditSeq
        var map: [String: String]
        do {
            map = try await api.getDmNicknames()
        } catch let error as APIError where error.status == 404 {
            // A server from before nicknames: there are none to wait for.
            if sessionEpoch == epochAtStart { dmNicknamesLoaded = true }
            return
        } catch {
            return
        }
        guard sessionEpoch == epochAtStart else { return }
        for (userId, at) in nicknameEditedAt where at > editSeqAtStart {
            map[userId] = dmNicknames[userId]
        }
        dmNicknamesLoaded = true
        guard map != dmNicknames else { return }
        dmNicknames = map
        // Siri on the watch matches nicknames too ("Send a Zekktris message
        // to wifey"), and they load apart from the DM list. Not before the DM
        // list has loaded: until then the watch is sent no lists to carry
        // them, and the DM load's own sync sends them.
        if dmsLoadedOnce { WatchSync.shared.sync(watchSnapshot()) }
    }

    /// The viewer's personal nickname for a user (non-empty), or nil.
    func dmNickname(_ userId: String?) -> String? {
        guard let userId, let n = dmNicknames[userId], !n.isEmpty else { return nil }
        return n
    }

    /// Nickname-aware DM title: the peer's nickname for a 1:1 DM if set, else
    /// the channel's normal dmTitle. Use everywhere a DM peer's name shows.
    func dmDisplayTitle(_ channel: Channel) -> String {
        if channel.isDM, let peer = channel.recipients?.first, let n = dmNickname(peer.id) {
            return n
        }
        return channel.dmTitle
    }

    /// Set (non-empty) or clear (nil/empty) the personal DM nickname for a user.
    /// Optimistic; reverts on failure. Returns nil on success or an error string.
    func setDmNickname(userId: String, to nickname: String?) async -> String? {
        guard !nicknameSavesInFlight.contains(userId) else {
            return "Still saving your last change. Try again in a moment."
        }
        nicknameSavesInFlight.insert(userId)
        defer { nicknameSavesInFlight.remove(userId) }
        let trimmed = nickname?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let saved: String? = trimmed.isEmpty ? nil : trimmed
        let prev = dmNicknames[userId]
        let epochAtStart = sessionEpoch
        let markBefore = nicknameEditedAt[userId]
        noteNicknameEdit(userId)
        // This edit's mark: still there when no newer edit of this nickname
        // has been made since.
        let mark = nicknameEditSeq
        dmNicknames[userId] = saved
        do {
            if let saved {
                try await api.setDmNickname(userId: userId, nickname: saved)
            } else {
                try await api.clearDmNickname(userId: userId)
            }
        } catch {
            // Not into the next account's nicknames after a sign-out, nor over
            // a newer edit.
            if sessionEpoch == epochAtStart, nicknameEditedAt[userId] == mark {
                dmNicknames[userId] = prev  // revert
                // The edit no longer outranks a fetch's answer, whenever the
                // fetch started: the server's nickname beats `prev`, which is
                // nil when this ran before the first fetch landed.
                nicknameEditedAt[userId] = markBefore
                // A sync while the save was in flight may have carried it.
                if dmsLoadedOnce { WatchSync.shared.sync(watchSnapshot()) }
                // And a fetch that landed DURING the save kept this edit over
                // the server's answer: ask again.
                Task { await loadDmNicknames() }
            }
            return (error as? APIError)?.message ?? error.localizedDescription
        }
        guard sessionEpoch == epochAtStart else { return nil }
        if nicknameEditedAt[userId] == mark {
            // A fetch that started while this save was in flight may have been
            // answered before it landed, and put the old nickname back. Put
            // this one back, and mark it again, so a fetch still in flight
            // keeps it too.
            noteNicknameEdit(userId)
            if dmNicknames[userId] != saved { dmNicknames[userId] = saved }
        }
        // The watch's Siri matches nicknames (see loadDmNicknames).
        if dmsLoadedOnce { WatchSync.shared.sync(watchSnapshot()) }
        return nil
    }

    func startDM(with user: PublicUser) async -> Channel? {
        do {
            let channel = try await api.openDM(recipientId: user.id)
            if !dms.contains(where: { $0.id == channel.id }) {
                dms.insert(channel, at: 0)
            }
            return channel
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            return nil
        }
    }

    /// Returns nil on success, or an error message to show inline.
    func addFriend(username: String) async -> String? {
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return "Enter a username." }
        do {
            try await api.sendFriendRequestByUsername(name)
            await loadRelationships()
            return nil
        } catch {
            return (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    func acceptFriend(_ user: PublicUser) async {
        do {
            try await api.acceptFriendRequest(targetId: user.id)
            reloadDmPets(with: user.id)
            await loadRelationships()
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    func removeFriend(_ user: PublicUser) async {
        do {
            try await api.removeFriend(targetId: user.id)
            reloadDmPets(with: user.id)
            await loadRelationships()
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    func blockUser(_ user: PublicUser) async {
        do {
            try await api.blockUser(targetId: user.id)
            // Blocking doesn't close the DM, so its Share Suggestion would
            // otherwise keep offering the blocked person's name and face in
            // every other app's share sheet. Revoke it. 1:1 only — a group DM is
            // still a live conversation for everyone else in it.
            for dm in dms where dm.type == "dm"
                && (dm.recipients ?? []).contains(where: { $0.id == user.id }) {
                ShareSuggestions.deleteConversation(dm.id)
            }
            reloadDmPets(with: user.id)
            await loadRelationships()
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    func unblockUser(_ user: PublicUser) async {
        do {
            try await api.unblockUser(targetId: user.id)
            reloadDmPets(with: user.id)
            await loadRelationships()
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    // MARK: Mentions

    func loadMentions() async {
        loadingMentions = true
        defer { loadingMentions = false }
        do {
            mentions = try await api.listMentions()
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Dismiss one mention from the inbox. Optimistic with rollback.
    func deleteMention(_ id: String) async {
        let prev = mentions
        mentions.removeAll { $0.id == id }
        do { try await api.deleteMention(messageId: id) }
        catch {
            mentions = prev
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Clear every mention from the inbox. Optimistic with rollback.
    func clearMentions() async {
        let prev = mentions
        mentions = []
        do { try await api.clearMentions() }
        catch {
            mentions = prev
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Hydrate the user's notification mute levels (rail menu shows Mute vs
    /// Unmute). Best-effort — a failure just leaves the menu defaulting to Mute.
    func loadNotificationOverrides() async {
        guard let rows = try? await api.notificationOverrides() else { return }
        var map: [String: String] = [:]
        // Key by "type:id" so a channel override and its guild override can
        // coexist and resolve in channel>guild order (a bare-id key aliased
        // them and couldn't express precedence).
        for r in rows { if let lvl = r.level { map["\(r.targetType):\(r.targetId)"] = lvl } }
        notificationOverrides = map
    }

    func isGuildMuted(_ guildId: String) -> Bool {
        notificationOverrides["guild:\(guildId)"] == "nothing"
    }

    /// Mute/unmute a whole guild. Optimistic local update + PUT; the server's
    /// push fan-out honors the override immediately.
    func setGuildMuted(_ guildId: String, _ muted: Bool) async {
        let key = "guild:\(guildId)"
        let prev = notificationOverrides[key]
        if muted { notificationOverrides[key] = "nothing" }
        else { notificationOverrides.removeValue(forKey: key) }
        do {
            try await api.setNotificationOverride(
                targetType: "guild", targetId: guildId, level: muted ? "nothing" : nil)
        } catch {
            // Roll back on failure.
            if let prev { notificationOverrides[key] = prev }
            else { notificationOverrides.removeValue(forKey: key) }
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }

    }

    /// Effective notification level for a channel: explicit channel override,
    /// else the guild override, else "all" (mirrors the server + web).
    func channelLevel(_ channelId: String, guildId: String?) -> String {
        if let ch = notificationOverrides["channel:\(channelId)"] { return ch }
        if let gid = guildId, let g = notificationOverrides["guild:\(gid)"] { return g }
        return "all"
    }

    /// Set this channel's notification level (all/mentions/nothing) — a personal
    /// setting independent of the guild. "all" = server notifications (the
    /// explicit opt-in the push fan-out honors); "nothing" = mute. Optimistic
    /// local update + PUT, with rollback on failure.
    func setChannelLevel(_ channelId: String, _ level: String) async {
        let key = "channel:\(channelId)"
        let prev = notificationOverrides[key]
        notificationOverrides[key] = level
        do {
            try await api.setNotificationOverride(
                targetType: "channel", targetId: channelId, level: level)
        } catch {
            if let prev { notificationOverrides[key] = prev }
            else { notificationOverrides.removeValue(forKey: key) }
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Mark every channel in a guild read (rail long-press). Applies the
    /// server's returned read markers locally so unread dots + mention badges
    /// clear without a refetch, then refreshes the app badge.
    func markGuildRead(_ guildId: String) async {
        guard let updated = try? await api.markGuildRead(guildId: guildId) else { return }
        for rs in updated { readStates[rs.channelId] = rs }
        updateAppBadge()
    }

    /// Poke/nudge the other party in a DM. The poke reaches them as a live
    /// POKE event (and a push), so we just fire the request and surface any
    /// error. Poking is also an ANSWER: any poke waiting for us in this DM
    /// is resolved by the server, so it goes here at once (the POKE echo and
    /// POKE_STATE confirm it).
    func poke(_ channel: Channel, variant: PokeVariant) async {
        do {
            try await api.poke(channelId: channel.id, pokeType: variant.rawValue)
            setPendingPoke(channel.id, nil)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Recent pokes received on this DM (max 6), for the poke history popover.
    /// `seen == false` marks one as new since the DM was opened — not since
    /// this fetch: opening it already asked the server, which marked them all
    /// seen then (pokesUnseenAtOpen).
    func pokeHistory(_ channel: Channel) async -> [PokeHistoryEntry] {
        let history = await fetchPokeHistory(channel.id) ?? []
        let newSinceOpen = pokesUnseenAtOpen[channel.id] ?? []
        guard !newSinceOpen.isEmpty else { return history }
        return history.map { p in
            guard p.seen != false, newSinceOpen.contains(p.id) else { return p }
            return PokeHistoryEntry(id: p.id, pokeType: p.pokeType, initiatorId: p.initiatorId,
                                    recipientId: p.recipientId, createdAt: p.createdAt,
                                    initiatorName: p.initiatorName, seen: false)
        }
    }

    /// GET …/pokes — the history, and the "looked at" signal: the server
    /// marks this DM's pokes seen, so ours is too once it answers. Only the
    /// poke that was pending when we asked: a newer one that landed during
    /// the request is still unseen. nil when the request failed (nothing is
    /// marked then; a server before the history route answers 404 and has
    /// no pending pokes to mark).
    private func fetchPokeHistory(_ channelId: String) async -> [PokeHistoryEntry]? {
        let askedAbout = pendingPokes[channelId]?.id
        guard let history = try? await api.listPokes(channelId: channelId) else { return nil }
        if let askedAbout, var pending = pendingPokes[channelId], pending.id == askedAbout, !pending.seen {
            pending.seen = true
            setPendingPoke(channelId, pending)
        }
        // This answer is the last to see them unseen (the request marked
        // them seen): remember which were, for the popover's "New" dot.
        let unseen = history.filter { $0.seen == false }.map(\.id)
        if !unseen.isEmpty, selectedChannel?.id == channelId {
            pokesUnseenAtOpen[channelId, default: []].formUnion(unseen)
        }
        return history
    }

    /// The × on a pending poke (the pokes strip, the bar under the DM
    /// header): "seen it, not poking back". Gone here at once; the server
    /// resolves it on every device (POKE_STATE). An older server (404: no
    /// such route) keeps nothing to dismiss, so the local dismissal is the
    /// whole of it. Any other failure puts it back — unless something newer
    /// has changed it since — and says so.
    func dismissPoke(_ channelId: String) {
        guard let dismissed = pendingPokes[channelId] else { return }
        setPendingPoke(channelId, nil)
        guard serverKeeps(dismissed) else { return }
        let changeAtDismiss = pokeChangedAt[channelId]
        Task {
            do {
                try await api.dismissPoke(channelId: channelId)
            } catch let error as APIError where error.status == 404 {
                return
            } catch {
                guard pendingPokes[channelId] == nil, pokeChangedAt[channelId] == changeAtDismiss else { return }
                setPendingPoke(channelId, dismissed)
                errorText = (error as? APIError)?.message ?? "Couldn't dismiss the poke."
            }
        }
    }

    /// A poke back sent from outside the app's own screens (a notification's
    /// Poke back, QuickReply.pokeBack): the poke waiting here is answered.
    func noteAnsweredPoke(_ channelId: String) {
        setPendingPoke(channelId, nil)
    }

    /// Write one DM's pending poke (nil = none), recording the change so a
    /// DM list fetched before it can't undo it. A poke that goes away —
    /// answered, dismissed, or the server says so — also takes its delivered
    /// notification out of Notification Center: nothing is left to act on.
    private func setPendingPoke(_ channelId: String, _ poke: PendingPoke?) {
        pokeChangeSeq += 1
        pokeChangedAt[channelId] = pokeChangeSeq
        let had = pendingPokes[channelId] != nil
        if pendingPokes[channelId] != poke { pendingPokes[channelId] = poke }
        if had, poke == nil { clearDeliveredPokeNotifications(forChannel: channelId) }
    }

    /// Seed pendingPokes from a fetched DM list: what it carries, unless a
    /// live event or one of our own actions changed that DM after `seq`, the
    /// change count when the fetch was sent (PendingPokes.hydrated).
    private func hydratePendingPokes(from fetched: [Channel], changedAfter seq: Int) {
        var listed: [String: PendingPoke] = [:]
        for dm in fetched where dm.type == "dm" {
            if let poke = dm.pendingPoke, poke.isUsable { listed[dm.id] = poke }
        }
        let changed = Set(pokeChangedAt.filter { $0.value > seq }.keys)
        let next = PendingPokes.hydrated(pendingPokes, fetched: listed,
                                         authoritative: pokeStateEnabled, changedSince: changed)
        // A poke the list took away — answered or dismissed on another device
        // while this one couldn't hear POKE_STATE — takes its delivered
        // notification with it, as setPendingPoke does (this assignment goes
        // around that). Left there, its Poke back sent a poke nobody meant.
        for channelId in PendingPokes.droppedByFetch(pendingPokes, next, now: Date()) {
            clearDeliveredPokeNotifications(forChannel: channelId)
        }
        if next != pendingPokes { pendingPokes = next }
        // The DM on screen may have just got its poke this way (nothing
        // marks it seen otherwise).
        markOnScreenPokeSeenIfNeeded()
    }

    /// Take a DM's delivered poke notifications (thread `poke-<channelId>`)
    /// out of Notification Center. The getDeliveredNotifications completion is
    /// `@Sendable` and runs off the main actor, so it captures only the
    /// thread id and re-acquires the center (as clearDeliveredNotifications).
    private func clearDeliveredPokeNotifications(forChannel channelId: String) {
        let thread = "poke-\(channelId)"
        UNUserNotificationCenter.current().getDeliveredNotifications { delivered in
            let ids = delivered
                .filter { $0.request.content.threadIdentifier == thread }
                .map { $0.request.identifier }
            guard !ids.isEmpty else { return }
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids)
        }
    }

    /// Pokes in this DM are muted: its notifications are set to Nothing. Its
    /// poke then stays off the loud surfaces — the banner, the haptic, the
    /// watch flash, the pokes strip, Mentions, the rail badge — as its push
    /// does; the row's badge and the bar inside the DM stay, quietly.
    func isPokeMuted(_ channelId: String) -> Bool {
        channelLevel(channelId, guildId: nil) == "nothing"
    }

    /// A DM's pending poke, while it's within the server's 72-hour window.
    func pendingPoke(for channelId: String) -> PendingPoke? {
        guard let poke = pendingPokes[channelId], !poke.isExpired(at: Date()) else { return nil }
        return poke
    }

    /// What Mentions' Pokes section lists: one row per 1:1 DM in the DM list
    /// with a poke waiting, newest first, muted DMs left out.
    var visiblePendingPokes: [(dm: Channel, poke: PendingPoke)] {
        guard !pendingPokes.isEmpty else { return [] }
        let now = Date()
        return dms
            .compactMap { dm -> (dm: Channel, poke: PendingPoke)? in
                guard dm.type == "dm", let poke = pendingPokes[dm.id], !poke.isExpired(at: now),
                      !isPokeMuted(dm.id) else { return nil }
                return (dm, poke)
            }
            .sorted { PendingPokes.newestFirst($0.poke, $1.poke) }
    }

    /// The newest of those not looked at yet — the rail's DM-tile badge
    /// shows its emoji. nil once every waiting poke has been seen.
    var newestUnseenPoke: PendingPoke? {
        visiblePendingPokes.first { !$0.poke.seen }?.poke
    }


    /// To a mention's message, in whichever server it is.
    func openMention(_ mention: Mention) {
        if let ch = channelInMemory(mention.channelId) { openMention(mention, in: ch); return }
        Task {
            if let ch = await reachChannel(mention.channelId) {
                openMention(mention, in: ch)
            } else {
                errorText = "Original message isn't available"
            }
        }
    }

    private func openMention(_ mention: Mention, in ch: Channel) {
        // The mention's channel can still be SELECTED without its message list
        // being on screen: opening Mentions resets the stack but keeps
        // selectedChannel. Then nothing would navigate, and the anchor set
        // below would sit unconsumed (the list's onChange never sees it), so
        // close it and take the full open path below instead — the same one a
        // mention in another channel takes.
        if selectedChannel?.id == ch.id, !isShowingMessages(of: ch) {
            leaveOpenConversation()
        }
        if selectedChannel?.id == ch.id {
            if messages.contains(where: { $0.id == mention.id }) {
                // Already loaded — just scroll to it.
                showLoaded(mention.id)
            } else {
                // Same channel but the mention is outside the loaded window —
                // fetch a window AROUND it, then scroll. Drive loadMessages
                // directly: selectChannel/openChannel is id-guarded and would
                // NOT reload the already-open channel (leaving a silent no-op).
                // loadMessages consumes pendingJump as the `around:`
                // cursor and sets pendingScrollAnchorId once merged.
                pendingJump = (ch.id, mention.id)
                Task { await loadMessages(ch) }
            }
        } else {
            // Land ON the mentioned message: load a window around it, then scroll.
            pendingJump = (ch.id, mention.id)
            selectChannel(ch)
        }
    }

    // MARK: Server creation / join / discovery

    func createServer(name: String, description: String?, icon: SpotPicture? = nil, banner: SpotPicture? = nil) async {
        do {
            let result = try await api.createGuild(name: name, description: description)
            let gid = result.guild.id
            // Upload the optional picture + banner to the freshly-created guild
            // before reloading, so the loaded guild already carries them.
            var iconError: String?, bannerError: String?
            if let icon {
                do { _ = try await api.uploadGuildIcon(guildId: gid, icon) }
                catch { iconError = error.localizedDescription }
            }
            if let banner {
                do { _ = try await api.uploadGuildBanner(guildId: gid, banner) }
                catch { bannerError = error.localizedDescription }
            }
            await loadGuilds()
            enterNewServer(result.guild)
            pictureProblem = SpotPicture.leftOut(picture: iconError, banner: bannerError)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Pictures or a backup can take a while to upload: whoever has gone
    /// elsewhere meanwhile stays there.
    private func enterNewServer(_ guild: Guild) {
        guard railPage == .createServer else { return }
        selectGuild(guilds.first(where: { $0.id == guild.id }) ?? guild)
    }

    /// Import a guild backup/template file as a NEW server (clone). On success
    /// the new guild is loaded + selected and this returns nil; on failure it
    /// returns the error message so the import sheet can show it inline.
    func importServer(backup: Data, name: String?) async -> String? {
        do {
            let result = try await api.importGuild(backup: backup, nameOverride: name)
            await loadGuilds()
            enterNewServer(result.guild)
            return nil
        } catch {
            let msg = (error as? APIError)?.message ?? error.localizedDescription
            errorText = msg
            return msg
        }
    }

    /// Strip a pasted invite URL down to the bare code. Shared by preview + join
    /// so both resolve the same code.
    private func cleanInviteCode(_ code: String) -> String {
        let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
        // Any server's invite link: keep whatever follows "/invite/".
        if let r = trimmed.range(of: "/invite/") {
            return String(trimmed[r.upperBound...]).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        }
        return trimmed
    }

    /// Public preview of an invite (GET /invites/:code) so the user sees the
    /// server before joining. Returns nil (and sets errorText) on failure.
    func previewInvite(_ code: String) async -> InvitePreview? {
        let cleaned = cleanInviteCode(code)
        guard !cleaned.isEmpty else { return nil }
        do {
            return try await api.previewInvite(code: cleaned)
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            return nil
        }
    }

    /// Accept an invite. Returns true on success (guild loaded + selected).
    @discardableResult
    func joinByInvite(code: String) async -> Bool {
        let cleaned = cleanInviteCode(code)
        guard !cleaned.isEmpty else { return false }
        do {
            let result = try await api.acceptInvite(code: cleaned)
            await loadGuilds()
            if let guild = guilds.first(where: { $0.id == result.guildId }) {
                selectGuild(guild)
            }
            return true
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            return false
        }
    }

    func loadDiscoverable(q: String? = nil, category: String? = nil) async {
        loadingDiscoverable = true
        defer { loadingDiscoverable = false }
        do { discoverable = try await api.listDiscoverable(q: q, category: category) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// Guild Settings → Discovery opt-in (MANAGE_GUILD). Returns an error
    /// string on failure; GUILD_UPDATE propagates the new state.
    func setGuildDiscovery(discoverable: Bool, description: String?, category: String?) async -> String? {
        guard let guild = selectedGuild else { return "No server selected." }
        do {
            try await api.setGuildDiscovery(
                guildId: guild.id, discoverable: discoverable,
                description: description, category: category)
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }

    func joinDiscoverable(_ guild: DiscoverableGuild) async {
        do {
            try await api.joinDiscoverable(guildId: guild.id)
            await loadGuilds()
            discoverable.removeAll { $0.id == guild.id }
            if let g = guilds.first(where: { $0.id == guild.id }) { selectGuild(g) }
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    // MARK: Admin (instance)

    func loadAdminStats() async {
        loadingAdminStats = true
        defer { loadingAdminStats = false }
        do { adminStats = try await api.adminStats() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    func loadAdminUsers(q: String, bannedOnly: Bool) async {
        loadingAdminUsers = true
        defer { loadingAdminUsers = false }
        do { adminUsers = try await api.adminListUsers(q: q, bannedOnly: bannedOnly) }
        catch {
            adminUsers = []
            errorText = "Couldn't load users: \((error as? APIError)?.message ?? error.localizedDescription)"
        }
    }
    /// Patch one row of the admin user list in place. Internal (not private) so
    /// the Account Info page can keep the list in step with what it just did.
    func patchAdminUser(_ id: String, _ mutate: (inout AdminUser) -> Void) {
        if let i = adminUsers.firstIndex(where: { $0.id == id }) { mutate(&adminUsers[i]) }
    }
    /// Ban for a duration ("1m"|"3m"|"6m"|"perm"). Covers text + voice.
    func adminBan(_ u: AdminUser, duration: String = "perm") async {
        do {
            try await api.adminBanUser(userId: u.id, duration: duration)
            let months = duration == "1m" ? 1 : duration == "3m" ? 3 : duration == "6m" ? 6 : 0
            let until = months > 0
                ? Self.iso8601.string(from: Date().addingTimeInterval(Double(months) * 30 * 86_400))
                : nil
            patchAdminUser(u.id) {
                $0.bannedAt = Self.iso8601.string(from: Date())
                $0.bannedUntil = until
            }
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func adminUnban(_ u: AdminUser) async {
        do {
            try await api.adminUnbanUser(userId: u.id)
            patchAdminUser(u.id) { $0.bannedAt = nil; $0.bannedUntil = nil }
        }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// Set an instance role: "administrator" | "moderator" | "none". The two
    /// flags are mutually exclusive (mirrors the server).
    func adminSetRole(_ u: AdminUser, role: String) async {
        do {
            try await api.adminSetRole(userId: u.id, role: role)
            patchAdminUser(u.id) {
                $0.isAdmin = role == "administrator"
                $0.isModerator = role == "moderator"
            }
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func adminLogout(_ u: AdminUser) async {
        do { try await api.adminLogoutUser(userId: u.id) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func adminDeleteUser(_ u: AdminUser) async {
        do { try await api.adminDeleteUser(userId: u.id); adminUsers.removeAll { $0.id == u.id } }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// Reopen the user's one-time DOB change.
    func adminResetDob(_ u: AdminUser) async {
        do { try await api.adminResetDobLock(userId: u.id) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// Give a perk tier ("scout"|"guardian"|"legend" × "1m"|"3m"|"6m"|"forever").
    func adminGift(_ u: AdminUser, tier: String, duration: String) async {
        do {
            try await api.adminGiftSubscription(userId: u.id, tier: tier, duration: duration)
            patchAdminUser(u.id) { $0.subscriptionTier = tier }
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// Remove a user's perk tier (cosmetics are free, so nothing else changes).
    func adminRemoveMembership(_ u: AdminUser) async {
        do {
            try await api.adminRemoveSubscription(userId: u.id)
            patchAdminUser(u.id) { $0.subscriptionTier = nil }
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    func loadAdminGuilds(q: String) async {
        loadingAdminGuilds = true
        defer { loadingAdminGuilds = false }
        do { adminGuilds = try await api.adminListGuilds(q: q) }
        catch { adminGuilds = [] }
    }
    func adminDeleteGuild(_ g: AdminGuild) async {
        do { try await api.adminDeleteGuild(guildId: g.id); adminGuilds.removeAll { $0.id == g.id } }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    // MARK: Family / parental controls

    func loadFamily() async {
        loadingFamily = true
        defer { loadingFamily = false }
        do { family = try await api.familyMe() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
        // Supervision can revoke DMs at any time (a parent flips a switch, the
        // grace period lapses into restricted-heavily), and anything donated
        // while messaging was allowed is still sitting in the SYSTEM share
        // sheet. This withdraws it whenever loadFamily() comes back denying
        // DMs: at sign-in / cold `start()`, when the Parental Controls screen
        // appears, after this device requests/accepts/removes a family link,
        // on FAMILY_REQUEST_CREATE / FAMILY_FLAG_CREATE, and — the case that
        // matters for latency — on FAMILY_SUPERVISION_UPDATE, which the server
        // pushes to the subject after ANY write that changes what they may do.
        // That last one is unconditional (it does not require `family` to
        // already be loaded), so a parent revoking DMs mid-session withdraws
        // the donations on this device within a round-trip, not at the child's
        // next launch. If the connection is down, the wipe still lands on the
        // next loadFamily() above.
        if !shareSuggestionsAllowed { ShareSuggestions.deleteAll() }
    }

    func familyRequestLink(username: String) async {
        let u = username.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !u.isEmpty else { return }
        do { try await api.familyRequestLink(username: u); await loadFamily() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func familyAccept(_ user: FamilyUser) async {
        do { try await api.familyAcceptLink(parentId: user.id); await loadFamily() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func familyRemove(_ user: FamilyUser) async {
        do { try await api.familyRemoveLink(otherId: user.id); await loadFamily() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// Child invites a guardian by email. Returns a user-facing status string
    /// ("pending" | "awaiting_signup") on success, nil on error.
    func familyRequestParent(email: String) async -> String? {
        let e = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !e.isEmpty else { return nil }
        do { let status = try await api.familyRequestParent(email: e); await loadFamily(); return status }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription; return nil }
    }
    /// What came of accepting a child's request (familyAcceptChild).
    enum FamilyAcceptOutcome: Equatable {
        case accepted
        case needsEmailConfirmation
        /// The server's reason, for the screen to show.
        case failed(String)
    }

    /// Accept a child's request to be supervised. The child asked by email, so
    /// only the proven owner of the address may accept: until this account
    /// has confirmed its email the server refuses (403 EMAIL_NOT_VERIFIED),
    /// which comes back as `.needsEmailConfirmation` so Parental Controls can
    /// explain it and offer the confirmation link. Other refusals come back
    /// with the server's words rather than in `errorText`: its toast sits
    /// under the full-screen Parental Controls page on a phone, unseen.
    func familyAcceptChild(_ user: FamilyUser) async -> FamilyAcceptOutcome {
        do {
            try await api.familyAcceptChildRequest(childId: user.id)
            await loadFamily()
            return .accepted
        } catch let apiError as APIError
                    where EmailVerification.isNotVerified(status: apiError.status, code: apiError.code,
                                                          message: apiError.message) {
            return .needsEmailConfirmation
        } catch {
            return .failed((error as? APIError)?.message ?? error.localizedDescription)
        }
    }

    /// A guardian's yes or no to another one. Nil when it went through, else the
    /// server's reason, for the page to show (its toast would sit under it).
    func familyAnswerGuardian(_ adult: FamilyUser, for child: FamilyUser, allow: Bool) async -> String? {
        do {
            try await api.familyAnswerGuardian(childId: child.id, userId: adult.id, allow: allow)
            await loadFamily()
            return nil
        } catch {
            await loadFamily()
            return (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    func loadChildRestrictions(_ childId: String) async {
        do { childRestrictions[childId] = try await api.familyChildRestrictions(childId: childId) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// Apply a child's restrictions (optimistically), reverting via the server's
    /// echoed value on success or surfacing an error on failure.
    func setChildRestrictions(_ childId: String, _ r: ChildRestrictions) async {
        childRestrictions[childId] = r
        do { childRestrictions[childId] = try await api.familySetRestrictions(childId: childId, r) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    // MARK: Guild members (name resolution)

    func loadMembers(_ guild: Guild) async {
        // Snapshot BEFORE the fetch suspends. This used to be missing: the old
        // inline seed claimed "same rule as loadDMs" in its comment but had no
        // `presenceBefore`, so it applied the pre-flip REST baseline
        // unconditionally and CLOBBERED any PRESENCE_UPDATE that landed during
        // the in-flight listMembers — a window the 200 ms presence coalescing
        // debounce actively widens.
        let presenceBefore = presenceSnapshot()
        do {
            let list = try await api.listMembers(guildId: guild.id)
            var map: [String: GuildMember] = [:]
            for m in list { map[m.userId] = m }
            members = map
            seedPresence(list.map { $0.user }, before: presenceBefore)
        } catch {
            // Non-fatal — names just fall back to a generic label.
        }
    }

    /// Display name for a user id from the loaded guild members, or nil if we
    /// don't have them. (Server nicknames were removed — DM nicknames are
    /// resolved separately via dmNickname.)
    func memberName(_ userId: String) -> String? {
        guard let m = members[userId] else { return nil }
        return m.user.name
    }
    func memberUser(_ userId: String) -> PublicUser? { members[userId]?.user }

    // MARK: Channel management (owner-gated client-side; server enforces perms)

    // MARK: Permissions

    /// Effective guild permission bits for a member. Owner and any role
    /// with ADMINISTRATOR expand to all bits; otherwise the OR of @everyone
    /// plus the member's assigned roles. Mirrors computeMemberGuildPerms.
    func memberPermissions(_ userId: String) -> UInt64 {
        guard let guild = selectedGuild else { return 0 }
        if guild.ownerId == userId { return Permissions.allBits }
        let memberRoleIds = Set(members[userId]?.roleIds ?? [])
        var acc: UInt64 = 0
        for r in roles where r.id == guild.id || memberRoleIds.contains(r.id) {
            acc |= Permissions.parse(r.permissions)
        }
        if Permissions.has(acc, Permissions.ADMINISTRATOR) { return Permissions.allBits }
        return acc
    }
    var myPermissions: UInt64 { currentUserId.map { memberPermissions($0) } ?? 0 }
    // Guild-management permissions must be FALSE while the foreground channel
    // is a direct message — `selectedGuild`/`roles`/`members` linger from the
    // last-viewed server (showDMs / "Message"-from-profile don't clear them),
    // which otherwise let you e.g. assign yourself a role inside a DM. Derive
    // the DM context from the nav stack (reliable across every DM-entry path,
    // unlike the `inDMs` flag which startDM→push doesn't set).
    var isViewingDM: Bool {
        if inDMs { return true }
        switch stack.last {
        case .messages(let ch)?, .threadList(let ch)?, .voice(let ch)?:
            return ch.isDM
        case nil:
            return false
        }
    }
    func iHavePermission(_ bit: Int) -> Bool {
        !isViewingDM && Permissions.has(myPermissions, bit)
    }

    /// Gated client-side; the server still enforces the real check. Owner
    /// short-circuits (covers servers where our member row isn't loaded).
    var canManageChannels: Bool {
        guard let g = selectedGuild, !isViewingDM else { return false }
        if g.ownerId == currentUserId { return true }
        return iHavePermission(Permissions.MANAGE_CHANNELS)
    }
    var canManageRoles: Bool {
        guard let g = selectedGuild, !isViewingDM else { return false }
        if g.ownerId == currentUserId { return true }
        return iHavePermission(Permissions.MANAGE_ROLES)
    }
    var canKickMembers: Bool {
        guard let g = selectedGuild, !isViewingDM else { return false }
        if g.ownerId == currentUserId { return true }
        return iHavePermission(Permissions.KICK_MEMBERS)
    }
    var canBanMembers: Bool {
        guard let g = selectedGuild, !isViewingDM else { return false }
        if g.ownerId == currentUserId { return true }
        return iHavePermission(Permissions.BAN_MEMBERS)
    }
    var canModerateMembers: Bool {
        guard let g = selectedGuild, !isViewingDM else { return false }
        if g.ownerId == currentUserId { return true }
        return iHavePermission(Permissions.MODERATE_MEMBERS)
    }
    /// MANAGE_INVITES (bit 22) — list + revoke a guild's invites. Distinct from
    /// CREATE_INVITE (bit 11, which only lets you mint one). Owner short-circuits.
    var canManageInvites: Bool {
        guard let g = selectedGuild, !isViewingDM else { return false }
        if g.ownerId == currentUserId { return true }
        return iHavePermission(Permissions.MANAGE_INVITES)
    }

    // MARK: Member moderation

    func kickMember(_ userId: String) async {
        guard let g = selectedGuild else { return }
        do {
            try await api.kickMember(guildId: g.id, userId: userId)
            members[userId] = nil
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func banMember(_ userId: String) async {
        guard let g = selectedGuild else { return }
        do {
            try await api.banMember(guildId: g.id, userId: userId)
            members[userId] = nil
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// File a report against a member of the current guild. `reason` is one of
    /// spam | harassment | nsfw | violence | other. Surfaces to moderators in
    /// the guild settings → Reports queue.
    func reportUser(_ userId: String, reason: String, details: String? = nil) async {
        guard let g = selectedGuild else { return }
        do {
            _ = try await api.createReport(guildId: g.id, targetType: "user",
                                           targetUserId: userId, reason: reason, details: details)
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// Time a member out for `minutes` (0 clears the timeout).
    func timeoutMember(_ userId: String, minutes: Int) async {
        guard let g = selectedGuild else { return }
        let until = minutes > 0
            ? Self.iso8601.string(from: Date().addingTimeInterval(Double(minutes) * 60))
            : nil
        do {
            let updated = try await api.timeoutMember(guildId: g.id, userId: userId, until: until)
            members[userId] = updated
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    var isGuildOwner: Bool {
        !isViewingDM && selectedGuild?.ownerId != nil && selectedGuild?.ownerId == currentUserId
    }
    var canManageGuild: Bool {
        if isGuildOwner { return true }
        return iHavePermission(Permissions.MANAGE_GUILD)
    }
    var canManageWebhooks: Bool {
        if isGuildOwner { return true }
        return iHavePermission(Permissions.MANAGE_WEBHOOKS)
    }
    var canManageEmojis: Bool {
        if isGuildOwner { return true }
        return iHavePermission(Permissions.MANAGE_EMOJIS)
    }
    var canManageEvents: Bool {
        if isGuildOwner { return true }
        return iHavePermission(Permissions.MANAGE_EVENTS)
    }

    // MARK: Guild settings

    func editGuild(name: String, description: String, rulesContent: String? = nil) async -> String? {
        guard let g = selectedGuild else { return nil }
        var patch: [String: Any] = ["name": name]
        patch["description"] = description.isEmpty ? NSNull() : description
        if let rules = rulesContent {
            patch["rulesContent"] = rules.isEmpty ? NSNull() : rules
        }
        do {
            let updated = try await api.patchGuild(guildId: g.id, patch: patch)
            selectedGuild = updated
            if let i = guilds.firstIndex(where: { $0.id == updated.id }) { guilds[i] = updated }
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// True when our membership in the active guild is still pending rules
    /// acknowledgement (onboarding gate).
    var amPendingOnboarding: Bool {
        guard let uid = currentUserId else { return false }
        return members[uid]?.membershipState == "pending"
    }
    func acknowledgeOnboarding() async {
        guard let g = selectedGuild, let uid = currentUserId else { return }
        do {
            try await api.acknowledgeOnboarding(guildId: g.id)
            members[uid]?.membershipState = "active"
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    // MARK: DM settings

    /// Each DM's disappearing-messages timer for NEW messages, by channel id:
    /// seconds, 0 = off; absent = not known yet. Fed by loadDmSettings (on DM
    /// open and by the settings sheet), DM_SETTINGS_UPDATE, the timer-change
    /// notice and our own save. Drives the header badge and the settings row.
    @Published private(set) var dmTimers: [String: Int] = [:]
    /// Bumped on every dmTimers write that isn't a settings fetch, so a fetch
    /// that was already in flight can't overwrite a newer value with its
    /// older answer.
    private var dmTimerRevision: [String: Int] = [:]
    /// The longest timer the server accepts (DmSettings.maxTtlSeconds) from
    /// the last settings fetch; nil = an older server (10 s ... 1 day) or not
    /// fetched yet.
    @Published private(set) var dmMaxTtlSeconds: Int?
    /// This user's notification-preview choice for the open DM. nil = not set
    /// (use the E2EE-aware default).
    @Published var dmNotifShowContent: Bool?
    @Published var loadingDmSettings = false
    /// The newest loadDmSettings call; only it writes the open-DM values
    /// above (an older, slower answer may be for another DM).
    private var dmSettingsLoadSeq = 0

    /// The DM's disappearing-messages timer in seconds, nil when off or not
    /// known yet.
    func dmTimer(_ channelId: String) -> Int? {
        guard let s = dmTimers[channelId], s > 0 else { return nil }
        return s
    }
    /// True once the DM's timer is known (fetched, or learned from an event).
    func isDmTimerKnown(_ channelId: String) -> Bool { dmTimers[channelId] != nil }

    /// Record a DM's timer from an event or our own save (nil = off).
    private func setDmTimer(_ channelId: String, _ seconds: Int?) {
        let value = max(0, seconds ?? 0)
        dmTimerRevision[channelId, default: 0] &+= 1
        if dmTimers[channelId] != value { dmTimers[channelId] = value }
    }

    func loadDmSettings(_ channelId: String) async {
        dmSettingsLoadSeq &+= 1
        let seq = dmSettingsLoadSeq
        let revision = dmTimerRevision[channelId] ?? 0
        loadingDmSettings = true
        defer { if seq == dmSettingsLoadSeq { loadingDmSettings = false } }
        do {
            let settings = try await api.getDmSettings(channelId: channelId)
            // Per channel, so it's right whichever DM is open now.
            applyFetchedDmTimer(channelId, settings, since: revision)
            if seq == dmSettingsLoadSeq {
                dmMaxTtlSeconds = settings.maxTtlSeconds
                dmNotifShowContent = settings.notificationShowContent
            }
        } catch {
            // Keep a known timer: a failed fetch says nothing about it.
            if seq == dmSettingsLoadSeq { dmNotifShowContent = nil }
        }
    }
    /// Re-read a DM's timer after a reconnect or on foreground: a
    /// DM_SETTINGS_UPDATE sent while the socket was down is never replayed
    /// (the web refetches on wake for the same reason). Only the timer, so
    /// it can't disturb what the settings sheet shows (loading state, the
    /// notification-preview choice) or clear it on a failed fetch.
    func refreshDmTimer(_ channelId: String) async {
        let revision = dmTimerRevision[channelId] ?? 0
        guard let settings = try? await api.getDmSettings(channelId: channelId) else { return }
        applyFetchedDmTimer(channelId, settings, since: revision)
    }
    /// A settings fetch's timer, skipped when an event or a save wrote a
    /// newer value since the fetch started (`revision`).
    private func applyFetchedDmTimer(_ channelId: String, _ settings: DmSettings, since revision: Int) {
        guard (dmTimerRevision[channelId] ?? 0) == revision else { return }
        let value = max(0, settings.ttlSecondsAfterRead ?? 0)
        if dmTimers[channelId] != value { dmTimers[channelId] = value }
    }
    /// Change the DM's disappearing-messages timer (nil = off). Optimistic;
    /// reverts and sets errorText on failure. Repeating the current value
    /// sends nothing. Returns whether the server took it.
    @discardableResult
    func setDmTtl(_ channelId: String, _ seconds: Int?) async -> Bool {
        let next = max(0, seconds ?? 0)
        let prev = dmTimers[channelId]
        if prev == next { return true }
        setDmTimer(channelId, seconds)
        let revision = dmTimerRevision[channelId] ?? 0
        do {
            try await api.updateDmSettings(channelId: channelId, ttlSecondsAfterRead: next > 0 ? next : nil)
            return true
        } catch {
            // Revert unless something newer (an event, another save) landed.
            if (dmTimerRevision[channelId] ?? 0) == revision {
                dmTimerRevision[channelId, default: 0] &+= 1
                if let prev { dmTimers[channelId] = prev } else { dmTimers.removeValue(forKey: channelId) }
            }
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            return false
        }
    }
    /// Set this user's notification-preview choice for the open DM (private).
    /// Persist the notification-preview choice. The caller applies the
    /// optimistic value SYNCHRONOUSLY (so the Toggle doesn't snap back when
    /// SwiftUI re-reads its binding); this only writes through to the server
    /// and reverts to `fallback` if that write fails.
    func persistDmNotifShowContent(_ channelId: String, _ value: Bool?, fallback: Bool?) async {
        do { try await api.setDmNotificationPreview(channelId: channelId, showContent: value) }
        catch { dmNotifShowContent = fallback; errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    /// Persist the per-user DM read-receipts preference (mirrors web's
    /// ReadReceiptsToggle). Optimistic: the caller flips
    /// currentUser?.dmReadReceiptsEnabled first; on failure we roll back to
    /// `fallback`, on success we adopt the canonical server response.
    func persistDmReadReceiptsEnabled(_ value: Bool, fallback: Bool?) async {
        do { currentUser = try await api.updateProfile(["dmReadReceiptsEnabled": value]) }
        catch {
            currentUser?.dmReadReceiptsEnabled = fallback
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    // MARK: Zekk Pet

    /// The server has Zekk Pets (READY features.zekk_pet). The app shows no
    /// pet UI without it.
    @Published private(set) var zekkPetEnabled = false
    /// Each 1:1 DM's pet, by channel id; absent = not fetched yet. Fed by
    /// loadDmPet (when a 1:1 DM or its pet card opens, on reconnect /
    /// foreground, at the clock boundaries the mood turns on, and after a
    /// block / unblock / friendship or supervision change), DM_PET_UPDATE and
    /// our own invite / accept / decline / rename.
    @Published private(set) var dmPets: [String: DmPetState] = [:]
    /// Bumped on every dmPets write that isn't a fetch, so a fetch already in
    /// flight keeps the newer pet (its eligibility and streak still apply).
    private var dmPetRevision: [String: Int] = [:]
    /// Adopt-banner dismissals for this session, "channelId:kind" — hiding
    /// the adopt prompt doesn't also hide a later invite.
    @Published private(set) var dismissedPetBanners: Set<String> = []
    /// Re-reads the open DM's pet at the next 18:00 UTC / midnight UTC.
    private var petRefreshTask: Task<Void, Never>?

    /// The DM's pet state, only on a server with pets and only for 1:1 DMs.
    func petState(for channel: Channel) -> DmPetState? {
        guard zekkPetEnabled, channel.type == "dm" else { return nil }
        return dmPets[channel.id]
    }

    func isPetBannerDismissed(_ channelId: String, _ kind: ZekkPet.BannerKind) -> Bool {
        dismissedPetBanners.contains("\(channelId):\(kind.rawValue)")
    }
    func dismissPetBanner(_ channelId: String, _ kind: ZekkPet.BannerKind) {
        dismissedPetBanners.insert("\(channelId):\(kind.rawValue)")
    }

    /// Fetch a 1:1 DM's pet. A failed fetch keeps what's known.
    func loadDmPet(_ channelId: String) async {
        guard zekkPetEnabled else { return }
        let revision = dmPetRevision[channelId] ?? 0
        guard let state = try? await api.getDmPet(channelId: channelId) else { return }
        var next = state
        // A DM_PET_UPDATE or our own change landed meanwhile: keep its pet.
        if (dmPetRevision[channelId] ?? 0) != revision, let known = dmPets[channelId] {
            next.pet = known.pet
            // The pet went away while this fetch was in flight (cancelled,
            // expired, ran away), but the answer still saw it — and the server
            // says "not eligible" whenever a pet exists. Work it out as the
            // server would for no pet, from the answer's live streak and gate;
            // otherwise the Adopt bar stays hidden and nothing refetches (the
            // pet-gone refetch only runs for a DM that had already loaded).
            if known.pet == nil, state.pet != nil {
                next.eligible = state.canAct && state.streak >= state.minStreak
            }
        }
        if dmPets[channelId] != next { dmPets[channelId] = next }
        schedulePetRefresh()
    }

    /// Re-read the pet of every loaded 1:1 DM with this person. A block or
    /// unblock (and, under a friends-only DM restriction, a friendship
    /// starting or ending) opens or closes its pet actions (GET's canAct),
    /// and no event says so. Called once the REST change has answered, so
    /// the fetch sees it.
    private func reloadDmPets(with userId: String) {
        guard zekkPetEnabled else { return }
        for dm in dms where dm.type == "dm" && dmPets[dm.id] != nil
            && (dm.recipients ?? []).contains(where: { $0.id == userId }) {
            Task { await loadDmPet(dm.id) }
        }
    }

    /// Record a DM's pet from an event or our own change (nil = gone).
    private func setDmPet(_ channelId: String, _ pet: PetDTO?) {
        dmPetRevision[channelId, default: 0] &+= 1
        // Not fetched yet: whether the DM may adopt is unknown until
        // loadDmPet answers, so assume not (no banner) rather than guess. An
        // invite is only ever sent on a streak of at least the minimum, so
        // take that for one until the fetch says otherwise (Accept doesn't
        // hide behind "keep a streak going" while the DM opens).
        var state = dmPets[channelId]
            ?? DmPetState(pet: nil, eligible: false,
                          streak: pet?.status == .invited ? ZekkPet.minStreak : 0,
                          minStreak: ZekkPet.minStreak)
        state.pet = pet
        if dmPets[channelId] != state { dmPets[channelId] = state }
        schedulePetRefresh()
    }

    enum PetChange {
        case invite, accept, decline
        case rename(String)
    }

    /// Invite / accept / decline (or cancel) / rename. Sets errorText on
    /// failure and resyncs — a 409 or 404 means this view was behind (the
    /// other person invited or accepted first, the invite expired…).
    /// Returns whether the server took it.
    @discardableResult
    func changeDmPet(_ channelId: String, _ change: PetChange) async -> Bool {
        let revision = dmPetRevision[channelId] ?? 0
        do {
            let pet: PetDTO?
            switch change {
            case .invite: pet = try await api.inviteDmPet(channelId: channelId)
            case .accept: pet = try await api.acceptDmPet(channelId: channelId)
            case .decline:
                try await api.declineDmPet(channelId: channelId)
                pet = nil
            case .rename(let name): pet = try await api.renameDmPet(channelId: channelId, name: name)
            }
            // A DM_PET_UPDATE came in meanwhile: the server publishes the
            // change's own event before it answers, and one socket keeps
            // order, so the pet from events is this change's or a newer one
            // (a send that fed it while we waited). The answer may be older;
            // leave it. No event (socket down, a no-op rename): it goes in.
            if (dmPetRevision[channelId] ?? 0) == revision { setDmPet(channelId, pet) }
            // No pet any more: whether the DM may invite again (and its
            // streak) only comes with a fetch.
            if pet == nil { await loadDmPet(channelId) }
            return true
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
            Task { await loadDmPet(channelId) }
            return false
        }
    }

    /// Arm (or clear) the one sleeping re-read for the open 1:1 DM's pet: the
    /// mood turns on the clock alone at 18:00 UTC and at midnight UTC, and so
    /// does the live streak the bar's Adopt / Accept need (it breaks at
    /// midnight UTC); no event says so. A suspended app's sleep is caught up
    /// by the foreground refresh instead.
    private func schedulePetRefresh() {
        petRefreshTask?.cancel()
        petRefreshTask = nil
        let now = serverNowDate()
        guard let c = selectedChannel, c.type == "dm", let state = dmPets[c.id],
              let at = ZekkPet.refreshAt(state, selfId: currentUserId, now: now) else { return }
        // `at` is always ahead (a boundary counts until its slack is over).
        // Any pet update re-arms, another DM's too: one inside the slack
        // fires at that same time, not later past the slack, where the next
        // re-arm would drop the boundary.
        let delay = max(0, at.timeIntervalSince(now))
        let channelId = c.id
        petRefreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled, let self else { return }
            // Fired: a re-arm from here on (an update while this fetch is in
            // flight, or the fetch's own) arms the next one and leaves this
            // fetch alone.
            self.petRefreshTask = nil
            guard self.selectedChannel?.id == channelId else { return }
            await self.loadDmPet(channelId)
        }
    }

    func closeDM(_ channel: Channel) async {
        do {
            try await api.closeDM(channelId: channel.id)
            dms.removeAll { $0.id == channel.id }
            // Revoke the share-sheet suggestion with it — a closed conversation
            // that keeps offering itself as a share target in other apps is a
            // leak of a contact the user just removed.
            ShareSuggestions.deleteConversation(channel.id)
            if selectedChannel?.id == channel.id { clearChannel() }
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func deleteSelectedGuild() async {
        guard let g = selectedGuild else { return }
        do { try await api.deleteGuild(guildId: g.id); guilds.removeAll { $0.id == g.id }; showDMs() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func leaveSelectedGuild() async {
        guard let g = selectedGuild else { return }
        do { try await api.leaveGuild(guildId: g.id); guilds.removeAll { $0.id == g.id }; showDMs() }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func createInvite(channel: Channel, maxUses: Int?, ttlSeconds: Int?) async -> Invite? {
        do { return try await api.createInvite(channelId: channel.id, maxUses: maxUses, ttlSeconds: ttlSeconds) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription; return nil }
    }
    /// Fetch the selected guild's invites for the management view. Returns nil
    /// on failure (the view shows a retry); empty array is a valid "none yet".
    func listGuildInvites() async -> [Invite]? {
        guard let g = selectedGuild else { return nil }
        do { return try await api.listGuildInvites(guildId: g.id) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription; return nil }
    }
    func revokeInvite(_ code: String) async -> Bool {
        do { try await api.revokeInvite(code: code); return true }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription; return false }
    }

    func createChannel(type: String, name: String, parentId: String?,
                       topic: String?, linkUrl: String?) async -> String? {
        guard let guild = selectedGuild else { return "No server selected." }
        do {
            _ = try await api.createGuildChannel(guildId: guild.id, type: type, name: name,
                                                 parentId: parentId, topic: topic, linkUrl: linkUrl)
            await loadChannels(guild)
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// `moves` says the category was changed: `parentId` is only sent then.
    func editChannel(_ channel: Channel, name: String, topic: String, parentId: String?, moves: Bool, rateLimitPerUser: Int? = nil) async -> String? {
        guard let guild = selectedGuild else { return nil }
        var patch: [String: Any] = ["name": name]
        patch["topic"] = topic.isEmpty ? NSNull() : topic
        if !channel.isCategory {
            if moves { patch["parentId"] = parentId ?? NSNull() }
            if let slow = rateLimitPerUser { patch["rateLimitPerUser"] = slow }
        }
        do {
            _ = try await api.patchChannel(channelId: channel.id, patch: patch)
            await loadChannels(guild)
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }

    func deleteChannel(_ channel: Channel) async {
        guard let guild = selectedGuild else { return }
        do {
            try await api.deleteChannel(channelId: channel.id)
            if selectedChannel?.id == channel.id { clearChannel() }
            await loadChannels(guild)
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// Purge (soft-delete) every message in a text channel/thread. Loops the
    /// endpoint until the server reports done (each call caps at 1000 rows).
    /// Returns (totalDeleted, nil) on success or (nil, errorMessage). The
    /// server's MESSAGE_DELETE_BULK clears the open view and CHANNEL_UPDATE
    /// refreshes the sidebar/unread, so no manual cleanup is needed here.
    func purgeChannel(_ channel: Channel) async -> (Int?, String?) {
        do {
            var total = 0
            for _ in 0..<50 {
                let r = try await api.purgeChannel(channelId: channel.id)
                total += r.deleted
                if r.done { break }
            }
            return (total, nil)
        } catch {
            return (nil, (error as? APIError)?.message ?? error.localizedDescription)
        }
    }

    // MARK: Roles

    func loadRoles(_ guild: Guild) async {
        do { roles = try await api.listRoles(guildId: guild.id) }
        catch { roles = [] }
    }

    func color(fromRGB rgb: Int) -> Color {
        Color(hex: UInt32(max(0, min(0xFFFFFF, rgb))))
    }

    /// A role's display color, or nil when it has none (0).
    func roleColor(_ role: Role) -> Color? {
        role.color == 0 ? nil : color(fromRGB: role.color)
    }

    /// The color a member's name should paint in — the highest-position
    /// role they hold that has a non-zero color (@everyone never paints).
    func memberColor(_ userId: String) -> Color? {
        guard let rids = members[userId]?.roleIds, !rids.isEmpty else { return nil }
        let assigned = Set(rids)
        var best: Role?
        for r in roles {
            if r.id == selectedGuild?.id { continue }
            guard assigned.contains(r.id), r.color != 0 else { continue }
            if best == nil || r.position > best!.position { best = r }
        }
        guard let b = best else { return nil }
        return color(fromRGB: b.color)
    }

    /// The raw RGB Int a member's name should paint in (the same role pick as
    /// `memberColor`), or nil for none. Value-type message rows snapshot this
    /// Int — not a `Color` — into their Equatable data, because SwiftUI's
    /// synthesized `Color` equality isn't a reliable change signal; the Int is
    /// resolved back via `color(fromRGB:)` at render. See MessageRowData.
    func memberColorRGB(_ userId: String) -> Int? {
        guard let rids = members[userId]?.roleIds, !rids.isEmpty else { return nil }
        let assigned = Set(rids)
        var best: Role?
        for r in roles {
            if r.id == selectedGuild?.id { continue }
            guard assigned.contains(r.id), r.color != 0 else { continue }
            if best == nil || r.position > best!.position { best = r }
        }
        return best?.color
    }

    func memberHasRole(_ userId: String, _ roleId: String) -> Bool {
        members[userId]?.roleIds?.contains(roleId) == true
    }

    func createRole(name: String, color: Int, hoist: Bool, mentionable: Bool, permissions: String) async -> String? {
        guard let guild = selectedGuild else { return "No server selected." }
        do {
            _ = try await api.createRole(guildId: guild.id, name: name, color: color, hoist: hoist, mentionable: mentionable, permissions: permissions)
            await loadRoles(guild); return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }
    func editRole(_ role: Role, name: String, color: Int, hoist: Bool, mentionable: Bool, selfAssignable: Bool, permissions: String) async -> String? {
        guard let guild = selectedGuild else { return nil }
        let patch: [String: Any] = ["name": name, "color": color, "hoist": hoist, "mentionable": mentionable, "selfAssignable": selfAssignable, "permissions": permissions]
        do {
            _ = try await api.patchRole(guildId: guild.id, roleId: role.id, patch: patch)
            await loadRoles(guild); return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }
    func deleteRole(_ role: Role) async {
        guard let guild = selectedGuild else { return }
        do { try await api.deleteRole(guildId: guild.id, roleId: role.id); await loadRoles(guild) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    /// Grant/revoke a role for a member, then update the cached member.
    func toggleMemberRole(_ userId: String, role: Role) async {
        guard let guild = selectedGuild else { return }
        var set = Set(members[userId]?.roleIds ?? [])
        if set.contains(role.id) { set.remove(role.id) } else { set.insert(role.id) }
        do {
            let updated = try await api.patchMemberRoles(guildId: guild.id, userId: userId, roleIds: Array(set))
            members[userId] = updated
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    // MARK: Self-assignable + reaction roles

    func loadSelfAssignableRoles() async {
        guard let g = selectedGuild else { selfAssignableRoles = []; return }
        loadingSelfRoles = true
        defer { loadingSelfRoles = false }
        do { selfAssignableRoles = try await api.listSelfAssignableRoles(guildId: g.id) }
        catch { selfAssignableRoles = [] }
    }
    func toggleSelfRole(_ role: Role) async {
        guard let g = selectedGuild, let uid = currentUserId else { return }
        let have = memberHasRole(uid, role.id)
        do {
            if have { try await api.revokeSelfRole(guildId: g.id, roleId: role.id) }
            else { try await api.assignSelfRole(guildId: g.id, roleId: role.id) }
            var set = Set(members[uid]?.roleIds ?? [])
            if have { set.remove(role.id) } else { set.insert(role.id) }
            members[uid]?.roleIds = Array(set)
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    func loadReactionRoles() async {
        guard let g = selectedGuild else { reactionRoles = []; return }
        loadingReactionRoles = true
        defer { loadingReactionRoles = false }
        do { reactionRoles = try await api.listReactionRoles(guildId: g.id) }
        catch { reactionRoles = [] }
    }
    func addReactionRole(messageId: String, channelId: String, emoji: String, roleId: String) async -> String? {
        guard let g = selectedGuild else { return "No server selected." }
        do {
            try await api.upsertReactionRole(guildId: g.id, messageId: messageId, channelId: channelId, emoji: emoji, roleId: roleId)
            await loadReactionRoles()
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }
    func deleteReactionRole(_ m: ReactionRoleMapping) async {
        guard let g = selectedGuild else { return }
        do { try await api.deleteReactionRole(guildId: g.id, messageId: m.messageId, emoji: m.emoji); reactionRoles.removeAll { $0.id == m.id } }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }

    // MARK: Scheduled events

    func loadEvents() async {
        guard let g = selectedGuild else { events = []; return }
        loadingEvents = true
        defer { loadingEvents = false }
        do { events = try await api.listEvents(guildId: g.id) }
        catch { events = [] }
    }
    func createEvent(name: String, description: String?, startAt: Date, endAt: Date?, locationKind: String, channelId: String?, locationText: String?) async -> String? {
        guard let g = selectedGuild else { return "No server selected." }
        let iso = Self.iso8601
        var body: [String: Any] = ["name": name, "startAt": iso.string(from: startAt), "locationKind": locationKind]
        if let d = description, !d.isEmpty { body["description"] = d }
        if let e = endAt { body["endAt"] = iso.string(from: e) }
        if locationKind == "voice_channel", let c = channelId { body["locationChannelId"] = c }
        if locationKind == "external", let t = locationText, !t.isEmpty { body["locationText"] = t }
        do {
            let ev = try await api.createEvent(guildId: g.id, body: body)
            events.append(ev); events.sort { $0.startAt < $1.startAt }
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }
    func updateEvent(_ ev: ScheduledEvent, name: String, description: String?, startAt: Date, endAt: Date?, locationKind: String, channelId: String?, locationText: String?) async -> String? {
        guard let g = selectedGuild else { return "No server selected." }
        let iso = Self.iso8601
        var patch: [String: Any] = ["name": name, "startAt": iso.string(from: startAt), "locationKind": locationKind]
        patch["description"] = (description?.isEmpty == false) ? description! : NSNull()
        patch["endAt"] = endAt.map { iso.string(from: $0) } ?? NSNull()
        if locationKind == "voice_channel" {
            patch["locationChannelId"] = channelId ?? NSNull(); patch["locationText"] = NSNull()
        } else {
            patch["locationText"] = (locationText?.isEmpty == false) ? locationText! : NSNull(); patch["locationChannelId"] = NSNull()
        }
        do {
            let updated = try await api.updateEvent(guildId: g.id, eventId: ev.id, patch: patch)
            replaceEvent(updated)
            return nil
        } catch { return (error as? APIError)?.message ?? error.localizedDescription }
    }
    func cancelEvent(_ ev: ScheduledEvent) async {
        guard let g = selectedGuild else { return }
        do { let updated = try await api.updateEvent(guildId: g.id, eventId: ev.id, patch: ["status": "canceled"]); replaceEvent(updated) }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func deleteEvent(_ ev: ScheduledEvent) async {
        guard let g = selectedGuild else { return }
        do { try await api.deleteEvent(guildId: g.id, eventId: ev.id); events.removeAll { $0.id == ev.id } }
        catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func rsvpEvent(_ ev: ScheduledEvent, status: String) async {
        guard let g = selectedGuild else { return }
        do {
            if ev.myRsvp == status { try await api.clearEventRsvp(guildId: g.id, eventId: ev.id) }
            else { try await api.rsvpEvent(guildId: g.id, eventId: ev.id, status: status) }
            await loadEvents()
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    private func replaceEvent(_ ev: ScheduledEvent) {
        if let i = events.firstIndex(where: { $0.id == ev.id }) { events[i] = ev }
        else { events.append(ev) }
    }

    func loadEventAttendees(_ event: ScheduledEvent, status: String) async {
        guard let g = selectedGuild else { eventAttendees = []; return }
        loadingAttendees = true
        defer { loadingAttendees = false }
        let presenceBefore = presenceSnapshot()
        do {
            let fetched = try await api.listEventAttendees(guildId: g.id, eventId: event.id, status: status)
            eventAttendees = fetched
            // Attendee rows draw a dot from the map like everything else; an
            // attendee we've never otherwise loaded had no entry at all.
            seedPresence(fetched.map { $0.user }, before: presenceBefore)
        }
        catch { eventAttendees = [] }
    }
    func loadMyEvents() async {
        loadingMyEvents = true
        defer { loadingMyEvents = false }
        do { myEvents = try await api.listMyUpcomingEvents() }
        catch { myEvents = [] }
    }

    // MARK: Quick switcher

    /// Gather channels across every guild (reusing the loaded set for the
    /// current guild) so the switcher can jump anywhere.
    func loadSwitcherChannels() async {
        loadingSwitcher = true
        defer { loadingSwitcher = false }
        // Fetch all guilds concurrently — the previous serial loop made the
        // switcher's open latency the SUM of every guild's round-trip.
        // Results keyed by guild id so ordering stays deterministic
        // (guild-list order) regardless of response arrival.
        let current = selectedGuild?.id
        let currentChannels = channels
        let api = self.api
        let fetched = await withTaskGroup(of: (String, [Channel]).self) { group -> [String: [Channel]] in
            for g in guilds where g.id != current {
                let gid = g.id
                group.addTask {
                    (gid, (try? await api.channels(guildId: gid))?.channels ?? [])
                }
            }
            var out: [String: [Channel]] = [:]
            for await (gid, chs) in group { out[gid] = chs }
            return out
        }
        var all: [Channel] = []
        for g in guilds {
            if g.id == current {
                all.append(contentsOf: currentChannels)
            } else {
                all.append(contentsOf: fetched[g.id] ?? [])
            }
        }
        switcherChannels = all
    }
    func jumpToChannel(_ channel: Channel) {
        if let gid = channel.guildId, gid != selectedGuild?.id, let g = guilds.first(where: { $0.id == gid }) {
            selectGuild(g)
        }
        selectChannel(channel)
    }
    func jumpToGuild(_ guild: Guild) { selectGuild(guild) }
    func jumpToDM(_ dm: Channel) {
        // Already reading this DM (a poke banner from the person you're talking
        // to, their widget, sharing to them): stay put and top it up. Going
        // through showDMs() + selectChannel() pops and re-pushes the SAME route
        // ("m-<id>-1"), so the page is not remounted and openChannel never runs
        // — and showDMs would have just closed the conversation, leaving an
        // empty, dead chat. Same shape as openFromPush's alreadyOpen path.
        if selectedChannel?.id == dm.id, case .messages(let open)? = stack.last, open.id == dm.id {
            showDMs(preservingSelection: true)
            notePokeDMOpened(dm.id)
            pendingJump = nil
            Task { await refreshOpenChannelLatest() }
            return
        }
        showDMs()
        selectChannel(dm)
    }

    // MARK: Profile cards

    func openProfile(_ user: PublicUser) {
        profileUser = user
        // Fill a HOLE in the presence map, nothing more. The card resolves its
        // dot through `status(for:)` like every other surface now, and
        // `openProfile(byId:)` can hand us someone who appears in no other
        // snapshot (a mention chip for a non-member). Deliberately never
        // OVERWRITES an existing entry: this `user` may be a struct the caller
        // has been holding since it was rendered, and letting a stale embedded
        // status win over live presence is exactly the split-brain the
        // `fallback:` parameter used to cause.
        if user.id != currentUserId, presence[user.id] == nil, let s = user.status {
            presence[user.id] = s
        }
    }
    /// Open a profile from a mention id. Guild members resolve instantly from
    /// the cached member list; anyone else (e.g. the other person in a DM) is
    /// fetched. Used by tappable @user mention chips.
    func openProfile(byId userId: String) {
        if let u = memberUser(userId) { openProfile(u); return }
        Task {
            if let u = try? await api.getUserProfile(userId: userId) { openProfile(u) }
        }
    }

    /// RE-ENTRANCY GUARD for every lightbox opener. `.fullScreenCover(item:)`
    /// re-presents whenever the item's identity changes, so a second open while
    /// one is already up (double-tap, or two async opens both completing) made
    /// the viewer flicker/stack — dismissing one revealed another. A lightbox is
    /// full-screen, so there's never a legitimate reason to open a second one
    /// on top; ignore the extra open. Dismissal sets `lightbox = nil`, which
    /// re-arms this.
    private var lightboxIsUp: Bool { lightbox != nil }

    func openLightbox(_ url: URL) {
        guard !lightboxIsUp else { return }
        lightbox = LightboxImage(url: url)
    }
    /// Open the viewer on a SET of images (a message's gallery), paged from
    /// startIndex — swipe left/right between them.
    func openLightbox(items: [LightboxItem], startIndex: Int) {
        guard !items.isEmpty, !lightboxIsUp else { return }
        lightbox = LightboxImage(items: items, startIndex: startIndex)
    }

    /// Open the paged lightbox across a message's photos — handling BOTH plain
    /// (by URL) and encrypted (decrypted to an in-memory image) — starting on
    /// the tapped one. Encrypted decryption is cached, so repeat opens are fast.
    func openImageLightbox(images: [Attachment], tapped: String, in channel: Channel) async {
        var items: [LightboxItem] = []
        var startIndex = 0
        for att in images {
            let item: LightboxItem?
            if channel.isE2EE, att.filename?.hasSuffix(".zke") == true {
                // Carry a LAZY encrypted reference — the visible LightboxPage
                // decrypts + downsamples on-appear, so only the current/adjacent
                // pages decrypt (not the whole message's photo set up front). The
                // decrypt cache dedups repeat access. Mirrors the gallery
                // lightbox (MessageViews.openGalleryLightbox).
                item = LightboxItem(encrypted: (att, channel))
            } else if let url = assetURL(att.url) {
                item = LightboxItem(url: url)
            } else {
                item = nil
            }
            if let item {
                if att.id == tapped { startIndex = items.count }
                items.append(item)
            }
        }
        // Route through the guarded setter so a double-tap (two Tasks) can't
        // present two stacked lightboxes.
        openLightbox(items: items, startIndex: startIndex)
    }

    /// Save every photo/video in a message to the Photos library; returns how
    /// many were saved. Handles encrypted photos (decrypt then save) too.
    /// `meter`, when given, follows along — which item of how many, and that
    /// item's download (the Save-all button's "Saving 2 of 3 · 42%").
    func saveMediaToPhotos(_ media: [Attachment], in channel: Channel, meter: TransferMeter? = nil) async -> Int {
        defer { meter?.end() }
        var saved = 0
        for (i, att) in media.enumerated() {
            meter?.begin(item: i + 1, of: media.count)
            let progress = meter?.sink()
            if channel.isE2EE, att.filename?.hasSuffix(".zke") == true {
                // Grid only groups encrypted IMAGES, so decrypt → save the bytes.
                if let data = await decryptedAttachmentData(att, in: channel, onProgress: progress),
                   await PhotoSaver.save(data: data) {
                    saved += 1
                }
                continue
            }
            guard let url = assetURL(att.url) else { continue }
            if att.isVideo {
                if await saveVideoToPhotos(from: url, onProgress: progress) { saved += 1 }
            } else if att.isImage,
                      let data = await RetryingImage.loadData(url),
                      await PhotoSaver.save(data: data) {
                saved += 1
            }
        }
        return saved
    }

    private func saveVideoToPhotos(
        from url: URL, onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async -> Bool {
        // Photos goes by the extension; the download's own temp file has none.
        let ext = url.pathExtension.isEmpty ? "mp4" : url.pathExtension
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString + "." + ext)
        // performChanges copies the file into the library before it returns, so
        // deleting the temp afterward (defer) is safe and leaves nothing behind.
        defer { try? FileManager.default.removeItem(at: tmp) }
        do {
            // Straight to disk, with progress. data(from:) pulled the whole
            // video into memory first, behind a "Saving…" that never moved.
            let (downloaded, _) = try await api.download(url, onProgress: onProgress)
            do {
                try FileManager.default.moveItem(at: downloaded, to: tmp)
            } catch {
                try? FileManager.default.removeItem(at: downloaded)
                throw error
            }
            if PHPhotoLibrary.authorizationStatus(for: .addOnly) == .notDetermined {
                _ = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            }
            let auth = PHPhotoLibrary.authorizationStatus(for: .addOnly)
            guard auth == .authorized || auth == .limited else { return false }
            try await PHPhotoLibrary.shared().performChanges {
                PHAssetCreationRequest.creationRequestForAssetFromVideo(atFileURL: tmp)
            }
            return true
        } catch {
            return false
        }
    }

    // MARK: Forwarding

    /// Forward a message into another channel, then jump there so the
    /// forward is visible. Targets are limited to channels we can reach.
    ///
    /// Sent `notARead`: it's picked from another chat, and the destination
    /// can be an encrypted DM this device holds no key for, where the unlock
    /// panel stands in for what waits there. Counted as a read, it started
    /// those disappearing countdowns unseen. The open that follows reads the
    /// DM like any other (behind that panel, once unlockE2EE replays the
    /// held read), and the server's held-marker CHANNEL_ACK sets back the
    /// marker our own echo moved. The flag changes nothing outside DMs.
    func forwardMessage(_ message: Message, to channel: Channel) async {
        let what = "\(message.id) to \(channel.id)", nonce = nonce(for: what)
        do {
            _ = try await api.sendMessage(channelId: channel.id, content: "",
                                          nonce: nonce, forwardFromMessageId: message.id,
                                          notARead: true)
            if selectedChannel?.id == channel.id {
                // Into this very chat: it ends with the forward, and that is
                // where they go, as with any message they send.
                headForPresent()
                openSpot = .end
            } else {
                sentAhead = nonce
            }
            selectChannel(channel)
        } catch {
            cameToNothing(nonce, error)
            if mayResend(nonce) { failedSend = (what, nonce) }
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// The last forward or sticker that came to nothing. There is nothing to
    /// show for it, but done once more, it repeats its nonce: it may have got
    /// there even so.
    private var failedSend: (what: String, nonce: String)?

    private func nonce(for what: String) -> String {
        defer { failedSend = nil }
        guard let failed = failedSend, failed.what == what, arrived(failed.nonce) == nil else { return newNonce() }
        sentHere.insert(failed.nonce)
        return failed.nonce
    }

    // MARK: Saved messages

    func loadSaved() async {
        loadingSaved = true
        defer { loadingSaved = false }
        do { saved = try await api.listSavedMessages() }
        catch { saved = [] }
    }
    func isSaved(_ messageId: String) -> Bool { savedIds.contains(messageId) }
    func toggleSave(_ message: Message) async {
        let wasSaved = savedIds.contains(message.id)
        do {
            if wasSaved {
                try await api.unsaveMessage(messageId: message.id)
                savedIds.remove(message.id)
                saved.removeAll { $0.message.id == message.id }
            } else {
                try await api.saveMessage(messageId: message.id)
                savedIds.insert(message.id)
            }
        } catch { errorText = (error as? APIError)?.message ?? error.localizedDescription }
    }
    func loadSavedMembership(_ ids: [String]) async {
        guard !ids.isEmpty else { return }
        do { savedIds.formUnion(try await api.savedMembership(messageIds: ids)) }
        catch {}
    }

    // MARK: Replies

    func setReply(_ message: Message) { replyingTo = message }
    func cancelReply() { replyingTo = nil }

    /// A reply is back in the composer of `channel`. What it answers need not
    /// be loaded (the app was closed meanwhile, or it is far up the chat).
    func setReply(again original: String, in channel: Channel) {
        guard replyingTo == nil else { return }
        replyingTo = loaded(original) ?? Message(notLoaded: original, channelId: channel.id)
    }

    /// Who wrote what is being answered, once that is known.
    var replyingToName: String? {
        guard let replyingTo else { return nil }
        return (loaded(replyingTo.id) ?? replyingTo).author?.name
    }

    /// Resolve a replied-to message from the loaded message list (for
    /// rendering the small quoted preview), or the originals a trim kept for
    /// their quotes (replyOriginals). Nil if it isn't loaded.
    func repliedMessage(for message: Message) -> Message? {
        message.replyToId.flatMap(loaded)
    }

    private func loaded(_ id: String) -> Message? { messagesById[id] ?? replyOriginals[id] }

    // MARK: Pins

    func loadPins(_ channel: Channel) async {
        loadingPins = true
        defer { loadingPins = false }
        do { pins = try await api.listPinnedMessages(channelId: channel.id) }
        catch { pins = [] }
    }

    func togglePin(_ message: Message) async {
        guard let channel = selectedChannel else { return }
        do {
            if message.pinned == true {
                try await api.unpinMessage(channelId: channel.id, messageId: message.id)
            } else {
                try await api.pinMessage(channelId: channel.id, messageId: message.id)
            }
            // Refresh both the pin list and the message's own pinned flag.
            await loadPins(channel)
            if let idx = messages.firstIndex(where: { $0.id == message.id }) {
                mutateMessage(at: idx) { $0.pinned = !(message.pinned == true) }
            }
        } catch {
            errorText = (error as? APIError)?.message ?? error.localizedDescription
        }
    }

    /// Relationship type with a user ("friend" | "incoming_request" |
    /// "outgoing_request" | "blocked"), or nil if none.
    func relationshipType(with userId: String) -> String? {
        relationships.first(where: { $0.user.id == userId })?.type
    }

    // MARK: Gateway events

    private func handleEvent(_ name: String, _ data: Data) {
        switch name {
        case "RESUMED":
            // The socket resumed (replay caught us up) WITHOUT a fresh READY,
            // so the READY re-sync above never runs. A resume replay can be
            // incomplete at the edge — and a zombie-socket reconnect that
            // resumes while we're actively in the app (no foreground
            // transition, so foregroundReconnect's reconcile never fired) would
            // otherwise leave the open conversation missing a message until the
            // user backs out and re-enters. Defensively reconcile the open
            // channel (cheap after-cursor fetch, dedup-safe via upsert).
            Task { await reconcileOpenChannel() }
            applyServerBar?(ServerBar())
        case "READY":
            // Consume the voice_states snapshot the server ships in READY.
            // Without this, two things broke after a reconnect: (a) a stale
            // voiceChannelId (a call that ended while we were suspended, whose
            // self-left event hit a dead socket) was never cleared, so
            // handleIncomingCall's `voiceChannelId != channelId` guard
            // permanently swallowed future rings for that DM; (b) a ring that
            // arrived during the socket gap — recoverable only from this
            // snapshot on a fresh IDENTIFY — was thrown away. The web client
            // consumes voice_states here too (VOICE_STATES_SET).
            applyReadyVoiceStates(data)
            doubtRows()
            // Our chosen status may have been changed on another device while
            // this one was away. (Only the choice: READY's `effectiveStatus`
            // can predate this connection's own recompute, whose
            // PRESENCE_UPDATE follows right behind.)
            if let d = jsonDict(data), let u = d["user"] as? [String: Any],
               let chosen = u["chosenStatus"] as? String {
                noteSelfStatus(chosen: chosen, effective: nil)
            }
            // Changed on another device while this one was away.
            applyServerBar?(ServerBar.read(jsonDict(data)?["user"] as? [String: Any]))
            // Zekk Pets come with READY's features. The open 1:1 DM's pet:
            // fetched now on the first READY (a DM opened before it arrived
            // skipped the fetch) and re-read after a reconnect (a
            // DM_PET_UPDATE sent while the socket was down is never replayed).
            let features = jsonDict(data)?["features"] as? [String: Any]
            let petsOn = features?["zekk_pet"] as? Bool == true
            if zekkPetEnabled != petsOn { zekkPetEnabled = petsOn }
            if petsOn, let c = selectedChannel, c.type == "dm" {
                Task { await loadDmPet(c.id) }
            }
            // Pending pokes: this server keeps them (opening a DM marks its
            // poke seen rather than clearing it, × dismisses it everywhere,
            // and a DM the list carries none for has none), so the DM list a
            // reconnect reloads below is the whole truth. Without the flag,
            // entries come from live pokes and clear on open, as before.
            let pokeStateOn = features?["poke_state"] as? Bool == true
            if pokeStateEnabled != pokeStateOn { pokeStateEnabled = pokeStateOn }
            sendAttemptsEnabled = features?["send_attempts"] as? Bool == true
            UserDefaults.standard.set(sendAttemptsEnabled, forKey: Self.sendAttemptsKey)
            if didInitialReady {
                // A READY after the first one means we reconnected following a
                // drop. Re-sync state, since dispatch events were missed while
                // the socket was down (the web client re-bootstraps here too).
                // Every conversation loaded so far may stop short of the
                // server's newest: mark them now, before any later dispatch
                // is handled, so a row removed meanwhile can't move
                // lastMessageId back past what was missed (the open one's
                // reload below clears its own mark).
                tailGappedChannelIds.formUnion(messageCache.keys)
                if let c = selectedChannel { tailGappedChannelIds.insert(c.id) }
                tailGapEpoch += 1
                Task { await loadGuilds() }
                Task { await loadDMs() }
                Task { await loadReadStates() }
                // Nicknames changed elsewhere while the socket was down (see
                // foregroundReconnect); the web client reloads them here too.
                Task { await loadDmNicknames() }
                // Re-pull the (server-filtered) channel list and re-validate the
                // open channel: a channel may have been made PRIVATE while we
                // were disconnected (offline clients aren't sent the per-user
                // CHANNEL_DELETE — they must refresh on reconnect, like web). If
                // our open channel is no longer visible, pop out of it instead
                // of leaving a now-private channel on screen.
                if let c = selectedChannel {
                    Task {
                        if let g = selectedGuild, !c.isDM { await loadChannels(g) }
                        if c.isDM || channels.contains(where: { $0.id == c.id }) {
                            // What this reload brings in was missed live, so
                            // no MESSAGE_CREATE acked it (disappearing
                            // countdowns start from the ack).
                            let shown = Set(messages.map { $0.id })
                            // (A window around an old message stays: whoever
                            // reads there goes on from it to the present.)
                            guard !openWindowIsGapped else { return }
                            await loadMessages(c)
                            ackCaughtUpRows(c, shownBefore: shown)
                        } else {
                            clearChannel()
                        }
                    }
                    // A DM_SETTINGS_UPDATE sent while the socket was down is
                    // never replayed: re-read the open DM's timer (header
                    // badge, send placeholder).
                    if c.isDM { Task { await refreshDmTimer(c.id) } }
                } else if let g = selectedGuild {
                    // Only its list of channels is open: what is new in them
                    // was missed, too. (Not loadChannels, which opens the
                    // first one in the wide layout.)
                    Task { try? await channelList(g).reload() }
                }
                // Presence deltas missed while suspended are unrecoverable
                // (no resume/replay) — refetch members so guild status dots
                // converge from the REST snapshot.
                if let g = selectedGuild { Task { await loadMembers(g) } }
            }
            didInitialReady = true
        case "MESSAGE_CREATE":
            let message: Message
            do {
                message = try ownSendIdsOnly(JSONDecoder().decode(Message.self, from: data))
            } catch {
                // A decode failure must be LOUD in development (it
                // silently swallowed webhook/system messages before) and
                // self-healing in production: refetch the visible channel
                // so the missed message still appears.
                #if DEBUG
                print("[zk] MESSAGE_CREATE decode failed: \(error)\n\(String(data: data.prefix(600), encoding: .utf8) ?? "<binary>")")
                #endif
                if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let cid = obj["channelId"] as? String {
                    // A Zekk Pet notice moves no one's recency (see below).
                    let petNotice = (obj["type"] as? String) == "system_pet"
                        || ((obj["metadata"] as? [String: Any])?["kind"] as? String) == "pet"
                    if let mid = obj["id"] as? String, !mid.isEmpty, !petNotice {
                        bumpChannelLastMessage(cid, mid)
                    }
                    if cid == selectedChannel?.id, let c = selectedChannel {
                        Task {
                            let shown = Set(messages.map { $0.id })
                            guard !openWindowIsGapped else { return }
                            await loadMessages(c)
                            ackCaughtUpRows(c, shownBefore: shown)
                        }
                    }
                }
                return
            }
            // An attachment send the user cancelled whose last bytes beat the
            // ×: the server posted it anyway. Cancelled means not sent —
            // delete it rather than show it. Known by the try's attemptId
            // (or, from a server that doesn't echo one, a first try's nonce);
            // never by a resend's nonce alone, which an earlier try's
            // delivered message carries too (cancelledUploadNonces).
            if (message.authorId ?? message.author?.id) == currentUserId,
               message.attemptId.map({ cancelledUploadAttempts.contains($0) }) == true
                || message.nonce.map({ cancelledUploadNonces.contains($0) }) == true {
                if let attemptId = message.attemptId { cancelledUploadAttempts.remove(attemptId) }
                if let nonce = message.nonce { cancelledUploadNonces.remove(nonce) }
                discardCancelledSend(channelId: message.channelId, messageId: message.id)
                return
            }
            // A Zekk Pet notice is quiet (no buzz, no push) and, as on the
            // server (which never moves the DM's last_message_id for one) and
            // the web, it isn't activity: it doesn't lift the DM to the top
            // of the list, light an unread dot or count on the app badge.
            let isPetNotice = ZekkPet.isNotice(message)
            if !isPetNotice { bumpChannelLastMessage(message.channelId, message.id) }
            // The disappearing-timer notice also says what the timer now is:
            // apply it in case the DM_SETTINGS_UPDATE beside it is lost.
            let isTimerNotice = DisappearingTimer.isNotice(message)
            if isTimerNotice, let seconds = message.metadata?.timerSeconds {
                setDmTimer(message.channelId, seconds)
            }
            // The server's daily check posts its asleep / ran-away pet notices
            // under user A, who did nothing — so only a pet notice WE caused
            // moves our read marker below; any other must not hide unread
            // messages.
            let petNoticeByOther = isPetNotice && message.metadata?.actorId != currentUserId
            // A user's message supersedes their typing indicator (web parity).
            if let author = message.authorId ?? message.author?.id, !petNoticeByOther {
                typing.removeValue(forKey: author)
                // Our OWN message must never light an unread dot for us —
                // advance our local read marker immediately (the message we
                // just sent from THIS or another device). The server also
                // advances it on create, but doing it locally clears the dot
                // without a round-trip. Guarded by snowflakeGreater so an
                // out-of-order echo can't regress the marker.
                if author == currentUserId {
                    let prev = readStates[message.channelId]?.lastMessageId
                    if prev == nil || snowflakeGreater(message.id, than: prev!) {
                        readStates[message.channelId] = ReadState(
                            channelId: message.channelId, lastMessageId: message.id, mentionCount: 0)
                    }
                    // Our own message in a DM with a poke waiting for us
                    // answers it: the server resolves it on any live send and
                    // says so in POKE_STATE, and an older server keeps no
                    // state, so it goes as the message lands (from any of our
                    // devices). Not for a notice (a pet or timer notice is no
                    // reply) and, where the server keeps the state, not for a
                    // message without a nonce: a scheduled message firing
                    // carries none and isn't an answer (its author wasn't
                    // there), so the server's word decides those.
                    if let pending = pendingPokes[message.channelId],
                       !(message.type ?? "default").hasPrefix("system"),
                       message.nonce != nil || !serverKeeps(pending) {
                        setPendingPoke(message.channelId, nil)
                    }
                }
            }
            if message.channelId == selectedChannel?.id,
               openWindowIsGapped, !holdsRow(for: message) {
                // The open window stops short of the present (see
                // openWindowIsGapped): this message belongs past its gap.
                // Appended, it would sit under a hole nothing fills; acked,
                // it would start a disappearing countdown for a row the
                // reader can't see. Count it for "Jump to present" instead
                // (not our own — from another device — nor a quiet notice).
                doubtLoadsUnderWay()
                let author = message.authorId ?? message.author?.id
                if author != currentUserId, !isTimerNotice, !isPetNotice {
                    openWindowNewerCount += 1
                }
            } else if message.channelId == selectedChannel?.id {
                upsert(message)
                if let c = selectedChannel { markChannelRead(c) }
            } else if var cached = messageCache[message.channelId] {
                // Keep an existing cache CURRENT for closed channels. Without
                // this, a live/RESUME-replayed message for a channel you're not
                // viewing was dropped entirely (only the unread dot bumped) —
                // so re-opening that chat seeded a stale cache and the newest
                // messages didn't paint until the refresh fetch landed (or, if
                // that fetch failed right after foregrounding, until the 12s
                // poll). Dedup by id; cap from the front to bound memory.
                if !cached.contains(where: { $0.id == message.id }), !isExpiredLocally(message.id) {
                    cached.append(message)
                    let cap = Self.messageCachePageSize
                    if cached.count > cap { cached.removeFirst(cached.count - cap) }
                    messageCache[message.channelId] = cached
                }
            }
            // Tactile feedback for a message from SOMEONE ELSE. The phone buzzes
            // (2–3 taps) when the message lands in the channel you're viewing and
            // that channel isn't muted; the watch buzzes for incoming DMs while
            // its app is reachable (mirrors the poke relay below). The
            // disappearing-timer notice is quiet, as in Signal (the server
            // doesn't push it either), and so is a Zekk Pet notice.
            if let a = message.authorId ?? message.author?.id, a != currentUserId, !isTimerNotice, !isPetNotice {
                if message.channelId == selectedChannel?.id,
                   channelLevel(message.channelId, guildId: selectedChannel?.guildId) != "nothing" {
                    Haptics.incomingMessage()
                }
                if dms.contains(where: { $0.id == message.channelId }) {
                    WatchSync.shared.sendIncomingMessage()
                }
            }
            // (Pokes are no longer messages — see the POKE event case below.)
            // Reflect the new unread on the home-screen badge. For a message in
            // the OPEN channel, markChannelRead already refreshed the badge (and
            // the open channel never counts toward it — isChannelUnread is false
            // for the selected channel), so this only matters for closed
            // channels. Gating it avoids a second full recompute + system
            // setBadgeCount per inbound message in a busy open channel.
            if message.channelId != selectedChannel?.id {
                updateAppBadge()
            }
        case "MESSAGE_UPDATE":
            // Payload is the full Message DTO (camelCase), e.g. edits/pins.
            // Only a row that is LOADED is patched (web parity, AppState's
            // MESSAGE_UPDATE). An update to an older message — a poll vote is
            // broadcast per vote, a pin, a link preview resolving — was
            // upserted, i.e. inserted at the TOP of the list, and the next
            // older page then paged back from that stray row, silently
            // skipping the history between.
            if let m = try? JSONDecoder().decode(Message.self, from: data),
               m.channelId == selectedChannel?.id {
                if messagesById[m.id] != nil {
                    upsert(m)
                } else {
                    // It may be in the buffered older page, now stale.
                    invalidateOlderPrefetch()
                    // An original kept for a quote whose text changed: the
                    // quote falls back as on a fresh open rather than show
                    // the old text.
                    if let kept = replyOriginals[m.id], kept.text != m.text {
                        replyOriginals[m.id] = nil
                        decrypted[m.id] = nil
                    }
                    // Its link previews, kept by a trim, may be for the old
                    // text: resolved again if it pages back in.
                    if e2eeEmbeds[m.id] != nil { e2eeEmbeds[m.id] = nil }
                    e2eeEmbedResolving.remove(m.id)
                }
            }
        case "DM_STREAK_UPDATE":
            // Payload snake_case: { channel_id, streak }. Update the streak
            // chip live instead of waiting for the next DM-list fetch.
            if let d = jsonDict(data), let cid = d["channel_id"] as? String,
               let streak = d["streak"] as? Int {
                if let i = dms.firstIndex(where: { $0.id == cid }) { dms[i].streak = streak }
                if selectedChannel?.id == cid { selectedChannel?.streak = streak }
                // A DM without a pet may just have become able to adopt one
                // (or the banner's day count moved), and an open invite may
                // be acceptable again (its streak was rebuilt); DM_PET_UPDATE
                // doesn't cover that, so re-read a DM we've already loaded.
                if zekkPetEnabled, let known = dmPets[cid],
                   known.pet == nil || known.pet?.status == .invited {
                    Task { await loadDmPet(cid) }
                }
            }
        case "DM_PET_UPDATE":
            // A 1:1 DM's Zekk Pet changed (either person, the server's daily
            // check, another of our devices). Payload is camelCase like
            // DM_SETTINGS_UPDATE: { channelId, pet } — null = gone (declined,
            // cancelled, expired, ran away), when whether the DM may adopt
            // again only comes with a fetch.
            if let payload = try? JSONDecoder().decode(DmPetUpdatePayload.self, from: data) {
                let loaded = dmPets[payload.channelId] != nil
                setDmPet(payload.channelId, payload.pet)
                if payload.pet == nil, loaded { Task { await loadDmPet(payload.channelId) } }
            } else if let d = jsonDict(data), let cid = d["channelId"] as? String, dmPets[cid] != nil {
                // A pet this build can't read: fetch it instead.
                Task { await loadDmPet(cid) }
            }
        case "POKE":
            // A nudge, not a message. Payload snake_case: { channel_id,
            // poke_type, emoji, initiator_id, initiator_name, id, created_at }
            // (id and created_at only from servers with features.poke_state).
            // Sent to both people in the DM. Ours — from this device or
            // another — answers the poke waiting for us there. Theirs becomes
            // the DM's pending poke (what outlives the banner for someone who
            // wasn't looking) and, unless the DM is muted, buzzes, flashes on
            // the watch (if its app is up) and shows the banner — not while
            // the DM is on screen, where the bar under its header says it.
            if let d = jsonDict(data), let initiator = d["initiator_id"] as? String {
                let channelId = (d["channel_id"] as? String) ?? ""
                if initiator == currentUserId {
                    if !channelId.isEmpty {
                        setPendingPoke(channelId, nil)
                        petShakes[channelId] = Date()
                    }
                } else {
                    let emoji = (d["emoji"] as? String) ?? "👉"
                    let name = (d["initiator_name"] as? String) ?? "Someone"
                    let pokeType = (d["poke_type"] as? String) ?? "poke"
                    if !channelId.isEmpty {
                        let now = Date()
                        let poke = PendingPokes.incoming(
                            id: d["id"] as? String, pokeType: pokeType, emoji: emoji,
                            initiatorId: initiator, createdAt: d["created_at"] as? String, now: now)
                        setPendingPoke(channelId, PendingPokes.receiving(pendingPokes[channelId], poke, now: now))
                        raisePoke(channelId)
                        // Both follow-ups wait a second: the server sends POKE
                        // just BEFORE it stores the poke, and a read in between
                        // wouldn't see it yet.
                        //
                        // A DM this list doesn't have yet (they just opened it):
                        // fetch it, so its row and the pokes strip can show it
                        // (a list read too soon would say nothing is pending
                        // there and take this entry away). Landing in the DM on
                        // screen while the app is in use, it's seen as it lands
                        // — the bar under the header shows it — where the server
                        // keeps it (marked too soon, the server's copy would
                        // stay unseen); an older server's stays until the DM is
                        // next opened, as before.
                        let unlisted = !dms.contains(where: { $0.id == channelId })
                        let onScreen = isShowingMessages(ofChannelId: channelId)
                        if unlisted || onScreen {
                            Task {
                                try? await Task.sleep(nanoseconds: 1_000_000_000)
                                if unlisted { await loadDMs() }
                                if isShowingMessages(ofChannelId: channelId), readsCountAsSeen,
                                   let held = pendingPokes[channelId], serverKeeps(held) {
                                    notePokeDMOpened(channelId)
                                }
                            }
                        }
                    }
                    if channelId.isEmpty || !isPokeMuted(channelId) {
                        WatchSync.shared.sendPoke(emoji: emoji, name: name)
                        // (The list can't show a poke that names no chat.)
                        if !isShowingMessages(ofChannelId: channelId), channelId.isEmpty || !isShowingDMList {
                            showPokeBanner(channelId: channelId, emoji: emoji, name: name, pokeType: pokeType)
                        }
                        Haptics.poke()
                    }
                }
            }
        case "POKE_STATE":
            // Our pending poke on one DM changed somewhere else: looked at on
            // another device (seen), answered or dismissed anywhere, or a
            // block either way (pending: null). Only to our own connections,
            // only from servers with features.poke_state; snake_case like
            // POKE: { channel_id, pending: { id, poke_type, emoji,
            // initiator_id, created_at, count, seen } | null }.
            if let d = jsonDict(data), let channelId = d["channel_id"] as? String, !channelId.isEmpty {
                if let raw = d["pending"] as? [String: Any] {
                    // One this build can't read changes nothing.
                    if let state = PendingPoke(wire: raw) {
                        setPendingPoke(channelId, PendingPokes.applyingState(pendingPokes[channelId], state))
                    }
                } else {
                    setPendingPoke(channelId, nil)
                }
            }
        case "ACHIEVEMENT_UNLOCK":
            // A new achievement just unlocked (only sent to our own connections).
            // Payload snake-free: { id, name, description, marker }. Celebrate.
            if let d = jsonDict(data), let name = d["name"] as? String {
                let id = (d["id"] as? String) ?? ""
                let detail = (d["description"] as? String) ?? ""
                showAchievementBanner(id: id, name: name, detail: detail)
                Haptics.poke()
            }
        case "MESSAGE_DELETE":
            // Payload is snake_case: { id, channel_id }. A closed chat's cache
            // drops it too, so reopening can't repaint it (the disappearing
            // sweep's delete is the author's only signal when the reader has
            // read receipts off). Either way, a removed newest row moves the
            // channel's lastMessageId back (rollBackLastMessage), as the
            // server's does.
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let cid = obj["channel_id"] as? String,
               let id = obj["id"] as? String {
                if cid == selectedChannel?.id {
                    let before = messages
                    removeMessage(id: id)
                    if replyingTo?.id == id { replyingTo = nil }
                    rollBackLastMessage(cid, before: before, after: messages)
                    // Not loaded: it may be in the buffered older page.
                    if before.count == messages.count { invalidateOlderPrefetch() }
                } else {
                    dropFromCache(cid, ids: [id])
                }
            }
        case "MESSAGE_DELETE_BULK":
            // Payload is snake_case: { ids, channel_id }. Moves lastMessageId
            // back like MESSAGE_DELETE.
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let cid = obj["channel_id"] as? String,
               let ids = obj["ids"] as? [String] {
                if cid == selectedChannel?.id {
                    let before = messages
                    for id in ids { removeMessage(id: id) }
                    if let r = replyingTo, ids.contains(r.id) { replyingTo = nil }
                    rollBackLastMessage(cid, before: before, after: messages)
                    // Some may be in the buffered older page.
                    invalidateOlderPrefetch()
                } else {
                    dropFromCache(cid, ids: Set(ids))
                }
            }
        case "PRESENCE_UPDATE":
            // Server payload is snake_case: { user_id, guild_id, status }.
            // Buffer + debounce (see pendingPresence) instead of writing the
            // @Published `presence` per event — one batched write per ~200ms
            // keeps the cold-launch burst from re-rendering the gesture/nav
            // container on every frame. The buffer holds the latest status per
            // user, so the flush applies the freshest value.
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let uid = obj["user_id"] as? String,
               let status = obj["status"] as? String {
                pendingPresence[uid] = status
                schedulePresenceFlush()
                // Our own: the frame to our own connections also carries our
                // chosen status, so a pick made on another device reaches the
                // Settings picker here (multi-device presence servers only).
                if let me = currentUserId,
                   let own = DevicePresence.selfFields(fromPresenceUpdate: obj, selfId: me) {
                    noteSelfStatus(chosen: own.chosen, effective: own.effective)
                }
            }
        case "TYPING_START":
            // Server payload is snake_case: { channel_id, user_id }.
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let cid = obj["channel_id"] as? String {
                handleTypingStart(channelId: cid, userId: obj["user_id"] as? String)
            }
        case "VOICE_STATE_UPDATE":
            // Payload is the camelCase VoiceState DTO (channelId null = left).
            if let vs = try? JSONDecoder().decode(VoiceState.self, from: data) {
                callLog.info("VOICE_STATE_UPDATE recv user=\(vs.userId, privacy: .public) ch=\(vs.channelId ?? "nil", privacy: .public)")
                handleVoiceSelfMove(vs)
                applyVoiceState(vs)
                handleIncomingCall(vs)
            } else {
                callLog.error("VOICE_STATE_UPDATE decode FAILED: \(String(data: data.prefix(300), encoding: .utf8) ?? "<binary>", privacy: .public)")
            }
        case "CHANNEL_UPDATE":
            // Full channel DTO. Among other things this propagates E2EE
            // enable / disable / re-key to the other recipient *and* to our
            // other devices, so they pick up the current salt + verifier
            // without waiting for a relaunch.
            if let updated = try? JSONDecoder().decode(Channel.self, from: data) {
                handleChannelUpdate(updated)
            }
        case "MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE":
            // Payload is snake_case: { channel_id, message_id, user_id, emoji }.
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let cid = obj["channel_id"] as? String,
               let mid = obj["message_id"] as? String,
               let emoji = obj["emoji"] as? String {
                handleReactionEvent(
                    add: name == "MESSAGE_REACTION_ADD",
                    channelId: cid, messageId: mid,
                    userId: obj["user_id"] as? String, emoji: emoji
                )
            }
        case "MESSAGE_REACTION_REMOVE_ALL":
            // All reactions cleared on one message — patch that row in place.
            // The previous full loadMessages() refetch reloaded the whole
            // channel (and reset scroll-adjacent state) for a one-field change.
            if let d = jsonDict(data), (d["channel_id"] as? String) == selectedChannel?.id,
               let mid = d["message_id"] as? String,
               let idx = messages.firstIndex(where: { $0.id == mid }) {
                mutateMessage(at: idx) { $0.reactions = [] }
            }
        case "MESSAGE_POLL_UPDATE":
            // Poll closed/updated (payload: { channel_id, message_id, closed_at }).
            // Patch the one message's poll.closedAt in place rather than
            // refetching the whole channel. myVotes/options/totalVoters are kept
            // from the local row — this focused delta carries no poll body and
            // no per-recipient state (myVotes would arrive empty on a refetch's
            // broadcast anyway).
            if let d = jsonDict(data), (d["channel_id"] as? String) == selectedChannel?.id,
               let messageId = d["message_id"] as? String,
               let closedAt = d["closed_at"] as? String,
               let idx = messages.firstIndex(where: { $0.id == messageId }),
               var poll = messages[idx].poll, poll.closedAt != closedAt {
                poll.closedAt = closedAt
                mutateMessage(at: idx) { $0.poll = poll }
            }
        case "CHANNEL_PINS_UPDATE":
            // Pins changed (payload: { channel_id, last_pin_timestamp }).
            if let d = jsonDict(data), (d["channel_id"] as? String) == selectedChannel?.id,
               let c = selectedChannel { Task { await loadPins(c) } }
        case "CHANNEL_CREATE", "CHANNEL_DELETE":
            // Channel added/removed: DMs go to the DM list, guild channels to
            // the open guild's channel list. A CHANNEL_DELETE also arrives when
            // a channel is made PRIVATE for us (override change) — not just on
            // real deletion — so pop out of it if we're inside, otherwise we'd
            // keep reading the already-loaded history of a now-private channel.
            if let ch = try? JSONDecoder().decode(Channel.self, from: data) {
                // A deleted / made-private channel must not keep cached history
                // that could flash on a later reopen.
                if name == "CHANNEL_DELETE" { messageCache.removeValue(forKey: ch.id) }
                if ch.id == stageChannelId { Task { await refreshStage() } }
                if let gid = ch.guildId {
                    // Immediate pop for the direct match (the common case).
                    if name == "CHANNEL_DELETE", ch.id == selectedChannel?.id { clearChannel() }
                    if gid == selectedGuild?.id, let g = selectedGuild {
                        Task {
                            await loadChannels(g)
                            // Category-cascade: a private parent drops its
                            // children without a direct id match above. If our
                            // open guild channel is no longer in the filtered
                            // list, it lost visibility — pop out. Guard on
                            // guildId so a stale-guild event never pops a DM.
                            if let sel = selectedChannel, sel.guildId == gid,
                               !channels.contains(where: { $0.id == sel.id }) {
                                messageCache.removeValue(forKey: sel.id)
                                clearChannel()
                            }
                        }
                    }
                } else {
                    // A DM that went away must stop being offered as a system
                    // share target too. `closeDM` covers the local user's own
                    // close; this is every REMOTE removal (the other side closed
                    // it, a block, moderation) — clearing `dms` below does
                    // nothing to the donation, which lives in the system index.
                    if name == "CHANNEL_DELETE", ch.isDM {
                        ShareSuggestions.deleteConversation(ch.id)
                    }
                    Task { await loadDMs() }
                }
            }
        case "CHANNEL_ACK":
            // Cross-device read-state sync: server echoes our ack to all our clients.
            if let rs = try? JSONDecoder().decode(ReadState.self, from: data) {
                readStates[rs.channelId] = rs
                updateAppBadge()
            }
        case "GUILD_CREATE", "GUILD_DELETE":
            // Joined/left/created/deleted a guild — refresh the rail, and the
            // stage we're on: it may have been that one's.
            Task { await loadGuilds() }
            Task { await refreshStage() }
        case "GUILD_MEMBER_ADD":
            // Cache the new member immediately so mentions of them resolve to
            // their real name instead of flashing "@user" until the member list
            // is opened. (Previously this only reloaded when the member list
            // happened to be on screen, so a freshly-joined account showed as
            // "@user" everywhere until then.) Mirrors GUILD_MEMBER_UPDATE.
            if let m = try? JSONDecoder().decode(GuildMember.self, from: data),
               m.guildId == nil || m.guildId == selectedGuild?.id {
                members[m.userId] = m
            } else if showMembers, let g = selectedGuild, let d = jsonDict(data),
                      ((d["guildId"] as? String) ?? (d["guild_id"] as? String)) == g.id {
                Task { await loadMembers(g) }
            }
        case "GUILD_MEMBER_REMOVE":
            // Refresh the member list if it's open for the affected guild.
            if showMembers, let g = selectedGuild, let d = jsonDict(data),
               ((d["guildId"] as? String) ?? (d["guild_id"] as? String)) == g.id {
                Task { await loadMembers(g) }
            }
        case "USER_UPDATE":
            if let change = ProfileChange(jsonDict(data)) { followProfile(change) }
        case "SERVER_BAR_UPDATE":
            applyServerBar?(ServerBar.read(jsonDict(data)))
        case "GUILD_EMOJIS_UPDATE":
            if let d = jsonDict(data), (d["guild_id"] as? String) == selectedGuild?.id {
                Task { await loadEmojis() }
            }
        case "GUILD_STICKERS_UPDATE":
            if let d = jsonDict(data), (d["guild_id"] as? String) == selectedGuild?.id {
                Task { await loadStickers() }
            }
        case "STAGE_PARTICIPANTS_UPDATE":
            // Stage roster changed; refresh if we're viewing that stage.
            if let d = jsonDict(data), (d["channel_id"] as? String) == stageChannelId {
                Task { await refreshStage() }
            }
        case "SCHEDULED_EVENT_CREATE", "SCHEDULED_EVENT_UPDATE", "SCHEDULED_EVENT_DELETE":
            // Refresh the open guild's events, but only if already loaded —
            // matching the web, which doesn't pre-populate guilds whose events
            // modal was never opened.
            if !events.isEmpty, let g = selectedGuild, let d = jsonDict(data),
               ((d["guildId"] as? String) ?? (d["guild_id"] as? String)) == g.id {
                Task { await loadEvents() }
            }
        case "GUILD_UPDATE":
            // Full guild DTO: name/icon/banner/description edits, live.
            if let g = try? JSONDecoder().decode(Guild.self, from: data) {
                if let i = guilds.firstIndex(where: { $0.id == g.id }) { guilds[i] = g }
                if selectedGuild?.id == g.id { selectedGuild = g }
            }
        case "GUILD_MEMBER_UPDATE":
            // Full member DTO: nickname / role changes, live.
            if let m = try? JSONDecoder().decode(GuildMember.self, from: data),
               m.guildId == nil || m.guildId == selectedGuild?.id {
                let before = members.updateValue(m, forKey: m.userId)
                // With other roles one may do something else here.
                if m.userId == currentUserId, before?.roleIds != m.roleIds, let guild = selectedGuild {
                    Task { try? await channelList(guild).reload() }
                }
            }
        case "GUILD_ROLE_CREATE", "GUILD_ROLE_UPDATE":
            // Full role DTO. Only the selected guild's roles are held locally.
            if let r = try? JSONDecoder().decode(Role.self, from: data),
               r.guildId == nil || r.guildId == selectedGuild?.id {
                if let i = roles.firstIndex(where: { $0.id == r.id }) {
                    roles[i] = r
                } else {
                    roles.append(r)
                }
            }
        case "GUILD_ROLE_DELETE":
            // Payload is snake_case: { guild_id, role_id }.
            if let d = jsonDict(data),
               (d["guild_id"] as? String) == selectedGuild?.id,
               let rid = d["role_id"] as? String {
                roles.removeAll { $0.id == rid }
            }
        case "MESSAGE_DELIVERED", "MESSAGE_VIEWED":
            // DM read receipts, sent to the message author. Payload is
            // snake_case: { channel_id, message_ids[], delivered_at|viewed_at }.
            if let d = jsonDict(data),
               let cid = d["channel_id"] as? String, cid == selectedChannel?.id,
               let ids = d["message_ids"] as? [String] {
                let idSet = Set(ids)
                // Batch all receipt patches into a SINGLE array republish:
                // mutating messages[i] in a loop fires the didSet index rebuild
                // AND an objectWillChange per element — O(N·K) rebuilds + K list
                // re-renders for one receipt event. Mirror the USER_UPDATE batch
                // pattern: mutate a local copy, assign once (guarded so a
                // no-match event doesn't republish).
                var newMessages = messages
                var changed = false
                for i in newMessages.indices where idSet.contains(newMessages[i].id) {
                    if name == "MESSAGE_VIEWED" {
                        newMessages[i].viewedAt = d["viewed_at"] as? String
                        if newMessages[i].deliveredAt == nil {
                            newMessages[i].deliveredAt = newMessages[i].viewedAt
                        }
                    } else {
                        newMessages[i].deliveredAt = d["delivered_at"] as? String
                    }
                    changed = true
                }
                if changed { messages = newMessages }
            }
        case "DM_SETTINGS_UPDATE":
            // A DM's disappearing-messages timer changed (on any device, by
            // either side). Payload is camelCase: { channelId,
            // ttlSecondsAfterRead } — null = off. Every DM, not just the open
            // one: the map feeds each DM's header badge.
            if let d = jsonDict(data), let cid = d["channelId"] as? String {
                setDmTimer(cid, d["ttlSecondsAfterRead"] as? Int)
            }
        case "MESSAGE_EXPIRY":
            // Disappearing messages started counting down: a read ack stamped
            // their deadlines. Payload is snake_case: { channel_id,
            // expiries: [{ id, expires_at }], server_now }. Reaches the reader's
            // own devices, and the author's when the reader has read receipts
            // on. Deadlines stay in server time; server_now gives the offset
            // to this device's clock (see serverClockOffset).
            if let d = jsonDict(data), let list = d["expiries"] as? [[String: Any]] {
                if let nowIso = d["server_now"] as? String, let serverNow = parseServerTime(nowIso) {
                    serverClockOffset = serverNow.timeIntervalSince(Date())
                }
                var learned = false
                for e in list {
                    guard let id = e["id"] as? String,
                          let iso = e["expires_at"] as? String,
                          let at = parseServerTime(iso) else { continue }
                    if expiryDeadlines[id] != at {
                        expiryDeadlines[id] = at
                        learned = true
                    }
                }
                // Hides anything already due (a long-backgrounded event) and
                // re-arms the one timer for the earliest deadline.
                if learned { pruneExpired() }
            }
        case "FAMILY_REQUEST_CREATE", "FAMILY_FLAG_CREATE":
            // Parental-controls activity: refresh the summary if it's loaded
            // so badges/requests appear without reopening the Family screen.
            if family != nil { Task { await loadFamily() } }
        case "FAMILY_SUPERVISION_UPDATE":
            // OUR OWN supervision changed (a guardian edited restrictions, a
            // link was accepted or ended, a server was blocked/unblocked, the
            // 18+ sweep released us). This event is addressed to the subject
            // alone, so receiving it means every local supervision gate is
            // stale. Unlike the two above, this is NOT conditioned on `family`
            // already being loaded: the gates it feeds (DM/messaging policy,
            // the share-sheet donation wipe at the end of loadFamily) must
            // tighten even if the Family screen was never opened and the
            // startup load failed.
            //
            // The frame carries the new effective restrictions, but `family` is
            // a FamilySummary — it also holds the guardian list and grace
            // fields this payload deliberately omits — so re-read /family/me
            // instead of splicing a partial shape in. loadFamily() keeps the
            // last good snapshot if that fetch fails.
            Task { await loadFamily() }
            // (An account under supervision has no encrypted chats.)
            encryptionIsNews()
            // A restriction applied or lifted also opens or closes the open
            // DM's pet actions (GET's canAct), which no pet event covers. A DM
            // that isn't open re-reads its pet when it opens.
            if zekkPetEnabled, let c = selectedChannel, c.type == "dm", dmPets[c.id] != nil {
                Task { await loadDmPet(c.id) }
            }
        default:
            break
        }
    }

    /// Parse a gateway `d` payload into a JSON dictionary for snake_case-shaped
    /// events that aren't full model DTOs.
    private func jsonDict(_ data: Data) -> [String: Any]? {
        try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    /// Somebody's name, picture, banner, bio or status has changed. There is no
    /// one place for people here: everyone who is on screen somewhere has a
    /// snapshot of their own there, and each is brought up to date. A list is
    /// published once, and only if it is different: every view of it redraws.
    private func followProfile(_ change: ProfileChange) {
        let uid = change.userId
        var newMessages = messages
        var changed = false
        for i in newMessages.indices where newMessages[i].authorId == uid {
            guard var author = newMessages[i].author, change.apply(to: &author) else { continue }
            newMessages[i].author = author
            changed = true
        }
        if changed { messages = newMessages }
        if var member = members[uid], change.apply(to: &member.user) { members[uid] = member }
        var newDms = dms
        changed = false
        for i in newDms.indices {
            guard let dm = followed(change, in: newDms[i]) else { continue }
            newDms[i] = dm
            changed = true
        }
        if changed { dms = newDms }
        if let open = selectedChannel, let dm = followed(change, in: open) { selectedChannel = dm }
        if let i = relationships.firstIndex(where: { $0.user.id == uid }) {
            var friend = relationships[i]
            if change.apply(to: &friend.user) { relationships[i] = friend }
        }
        if uid == currentUserId, var me = currentUser, change.applyToOurselves(&me) { currentUser = me }
        if uid == currentUserId { applySelfProfile?(change) }
    }

    /// The DM with the changed person in it; nil if nothing in it changes.
    private func followed(_ change: ProfileChange, in channel: Channel) -> Channel? {
        guard let i = channel.recipients?.firstIndex(where: { $0.id == change.userId }),
              var person = channel.recipients?[i], change.apply(to: &person) else { return nil }
        var channel = channel
        channel.recipients?[i] = person
        return channel
    }

    /// Insert a message keeping the list sorted, replacing any existing row
    /// with the same id (prevents duplicate REST + gateway echoes).
    /// Carry this device's per-self message state (poll votes, reaction `me`
    /// flags) from a row we already hold onto an incoming DTO that lacks it.
    ///
    /// Server DTOs that fan out to every channel member carry no per-recipient
    /// state: `poll.myVotes` arrives empty and `reactions[].me` arrives false for
    /// everyone. REST loads, reaction events and `togglePollVote` are the
    /// per-self truth, so preserve what we know.
    private func preservingSelfState(_ incoming: Message, from prev: Message) -> Message {
        var out = incoming
        if var p = out.poll, let oldP = prev.poll, p.id == oldP.id, !oldP.myVotes.isEmpty {
            p.myVotes = oldP.myVotes
            out.poll = p
        }
        if var rs = out.reactions, let oldRs = prev.reactions {
            let mine = Set(oldRs.filter { $0.me }.map { $0.emoji })
            if !mine.isEmpty {
                for i in rs.indices where mine.contains(rs[i].emoji) { rs[i].me = true }
                out.reactions = rs
            }
        }
        // Disappearing messages: broadcasts (MESSAGE_UPDATE, an edit reply)
        // never carry expiresAt, and an older server sends no timer at all.
        // Neither is ever cleared server-side, so keep what we know.
        if out.expiresAt == nil { out.expiresAt = prev.expiresAt }
        if out.expireAfterSeconds == nil { out.expireAfterSeconds = prev.expireAfterSeconds }
        // Nor the nonce, by which a send of ours is known (arrived).
        if out.nonce == nil { out.nonce = prev.nonce }
        return out
    }

    /// The open conversation already has a row this message stands for: its
    /// own id (a REST reply landed first), or the optimistic placeholder whose
    /// nonce it echoes. Such a message is applied even to a gapped window —
    /// it is OUR send reconciling, not something new past the gap.
    private func holdsRow(for message: Message) -> Bool {
        if messagesById[message.id] != nil { return true }
        guard let nonce = message.nonce, isOwnPlaceholderEcho(message) else { return false }
        return messages.contains { $0.id == nonce && $0.sendState != nil }
    }

    /// A message as it comes in: the nonce and attemptId mean something only
    /// on our own (every member gets them, and anyone can send any nonce), so
    /// anyone else's loses them, and no row of theirs — the open conversation,
    /// the cache, uploadPlaceholders — can be taken for one of our sends.
    private func ownSendIdsOnly(_ message: Message) -> Message {
        guard let me = currentUserId, (message.authorId ?? message.author?.id) != me else { return message }
        var theirs = message
        theirs.nonce = nil
        theirs.attemptId = nil
        return theirs
    }

    /// A message that may stand for one of our placeholders: ours. Every
    /// member of the channel gets a send's nonce, and anyone can send any
    /// nonce, so someone else's message never replaces our row. (Before we
    /// know who we are, our placeholders carry no author either: as before.)
    private func isOwnPlaceholderEcho(_ message: Message) -> Bool {
        guard let me = currentUserId else { return true }
        return (message.authorId ?? message.author?.id) == me
    }

    /// The server's message takes the place of a bubble of ours: its photos
    /// are drawn from what the bubble showed, not only once the server's
    /// copies have loaded. By position: attachments come back in the order of
    /// the files.
    private func keepPictures(of job: UploadJob?, in message: Message) {
        guard let job, let sent = message.attachments, sent.count == job.previews.count else { return }
        let unlocked = dms.first { $0.id == message.channelId }.map { e2eeKey(for: $0) != nil } ?? false
        for case let (attachment, picture?) in zip(sent, job.previews) {
            if attachment.filename?.hasSuffix(".zke") == true {
                guard unlocked else { continue }
                EncryptedThumbCache.store(picture, attachment.id, 400)
                EncryptedThumbCache.store(picture, attachment.id, 720)
            } else if let thumbnail = assetURL(attachment.thumbnailUrl) {
                DecodedImageCache.store(picture, for: thumbnail)
            }
        }
    }

    private func upsert(_ message: Message) {
        // Disappearing messages: never (re-)insert a row whose deadline has
        // passed — the 3 s poll or a refetch racing the server's sweep would
        // bring it back — and drop a copy we still hold.
        if harvestDeadlines([message]) { scheduleExpiryTimer() }
        if isExpiredLocally(message.id) {
            if messagesById[message.id] != nil { removeMessage(id: message.id) }
            if replyingTo?.id == message.id { replyingTo = nil }
            return
        }
        takeBackIfCancelled(message)
        // If this confirmed message echoes the nonce of an optimistic
        // placeholder, replace the placeholder in place (its id == the nonce).
        if let nonce = message.nonce, isOwnPlaceholderEcho(message),
           let phIdx = messages.firstIndex(where: { $0.id == nonce && $0.sendState != nil }) {
            // The placeholder's plaintext copy, keyed by the nonce, which no
            // row has once it is replaced: left, nothing would ever clear it —
            // a relock clears only the loaded rows' ids.
            decrypted[nonce] = nil
            keepPictures(of: uploadJobs[nonce], in: message)
            var confirmed = message
            // A racing REST reconcile may ALREADY have appended this same server
            // message: from a server of before 2026-12-26 the GET-list DTO
            // carries no `nonce` (only the POST reply and the gateway fan-out
            // do), so it missed the arm above and fell through to `append`.
            // Two rows would now share `message.id`, and the
            // list renders `ForEach(…, id: \.element.id)` — duplicate ids there
            // misrender and log "ID … occurs multiple times". The 3s open-channel
            // poll makes this race routine, so evict the twin — but carry over any
            // per-self state it accumulated first (a reaction can land inside the
            // window), since `message` is the creation-time DTO and has none.
            //
            // Where it goes is ConfirmedLanding's call: usually the
            // placeholder's slot, but a repeated nonce (a resend:
            // ComposerResend) can be answered with a message stored long
            // before, above everything that came after it — in the
            // placeholder's slot, at the bottom, it would read as the newest
            // and carry the receipt. Placed among confirmed rows only: other
            // sends still on their way keep their slots.
            switch ConfirmedLanding.of(
                id: message.id, createdAt: message.createdAt, placeholderAt: phIdx,
                in: messages.map { (id: $0.id, createdAt: $0.createdAt) }, hasMoreOlder: hasMoreMessages
            ) {
            case .twin(let dupIdx):
                confirmed = preservingSelfState(confirmed, from: messages[dupIdx])
                messages[dupIdx] = confirmed
                messages.remove(at: phIdx)
            case .placeholder(let twinIdx):
                if let twinIdx { confirmed = preservingSelfState(confirmed, from: messages[twinIdx]) }
                messages[phIdx] = confirmed
                if let twinIdx { messages.remove(at: twinIdx) }
            case .move(let to):
                messages.remove(at: phIdx)
                messages.insert(confirmed, at: to)
            case .drop:
                messages.remove(at: phIdx)
                return
            }
            decryptOne(confirmed)
            return
        }
        if let idx = messages.firstIndex(where: { $0.id == message.id }) {
            // An edit changes the stored ciphertext; the id-keyed plaintext (and any
            // link previews unfurled from the OLD plaintext) are now stale. Drop them
            // so decryptOne re-derives instead of early-returning on decrypted[id] != nil.
            // No-op for plain-text channels (decrypted[id] is nil) and for non-content
            // MESSAGE_UPDATEs like pins/reaction tallies (identical text ⇒ preserved).
            if messages[idx].text != message.text {
                decrypted[message.id] = nil
                e2eeEmbeds[message.id] = nil
                e2eeEmbedResolving.remove(message.id)
            }
            let incoming = preservingSelfState(message, from: messages[idx])
            // (A catch-up brings fifty rows, nearly all as they are.)
            if incoming != messages[idx] { mutateMessage(at: idx) { $0 = incoming } }
        } else {
            messages.append(message)
            messages.sort(by: Message.olderFirst)
        }
        decryptOne(message)
    }

    // MARK: E2EE

    enum MessageDisplay: Equatable {
        case text(String)
        case locked        // encrypted, no key on this device
        case undecryptable // key present but couldn't decrypt (legacy/wrong key)
    }

    /// How to render a message's content, applying DM decryption.
    func display(for message: Message, in channel: Channel) -> MessageDisplay {
        // `e2eeUnlockVersion` is read so SwiftUI re-evaluates after an unlock.
        _ = e2eeUnlockVersion
        let content = message.text
        guard E2EE.isEncrypted(content) else { return .text(content) }
        guard e2eeKey(for: channel) != nil else { return .locked }
        if let pt = decrypted[message.id] { return .text(pt) }
        return .undecryptable
    }

    /// Cached/stored key for a channel, or nil if locked on this device.
    func e2eeKey(for channelId: String) -> Data? {
        if let k = e2eeKeyCache[channelId] { return k }
        guard let b64 = e2eeKeychainGet(e2eeKeychainKey(channelId)),
              let bytes = Data(base64Encoded: b64), bytes.count == E2EE.keyBytes else { return nil }
        e2eeKeyCache[channelId] = bytes
        return bytes
    }

    func hasE2EEKey(for channelId: String) -> Bool { e2eeKey(for: channelId) != nil }

    /// The key for `channel`, but only when it still matches the channel's
    /// current verifier. A stale key — from an old password, a re-keyed DM, or
    /// a different salt — returns nil so the conversation re-prompts for the
    /// password instead of silently failing to decrypt. Mirrors the web client,
    /// which always re-checks the cached key against `channel.e2eeVerifier`.
    func e2eeKey(for channel: Channel) -> Data? {
        guard let key = e2eeKey(for: channel.id) else { return nil }
        if let expected = channel.e2eeVerifier, verifier(forKey: key) != expected {
            return nil
        }
        return key
    }

    /// E2EE.verifier is a SHA-256 + base64 of the key, and display(for:) runs
    /// it through e2eeKey(for:) for EVERY encrypted row on EVERY render of the
    /// message list. It is a pure function of the key bytes, so remember it.
    /// Cleared with the keys themselves (relockE2EE, sign-out).
    private func verifier(forKey key: Data) -> String {
        if let known = verifierMemo[key] { return known }
        let v = E2EE.verifier(forKey: key)
        if verifierMemo.count >= 32 { verifierMemo.removeAll() }
        verifierMemo[key] = v
        return v
    }
    private var verifierMemo: [Data: String] = [:]

    func hasE2EEKey(for channel: Channel) -> Bool { e2eeKey(for: channel) != nil }

    /// Forget a cached key that no longer matches the channel's verifier (e.g.
    /// the DM was disabled + re-enabled with a new password), or that a DM no
    /// longer encrypted still holds. Safe to call from actions; bumps the
    /// unlock version so the UI re-evaluates the lock state.
    func purgeStaleE2EEKey(_ channel: Channel) {
        // Encryption turned off while this device missed the CHANNEL_UPDATE:
        // the server purged that history, so the key goes. Decided from the
        // live copy, not `channel`: openChannel passes the route's snapshot,
        // which can predate turning encryption on and so drop a key the user
        // just unlocked. A DM shown unencrypted only because it's supervised
        // keeps its key: its encrypted history is still there.
        if channel.isDM {
            let live = liveCopy(of: channel)
            if !live.isE2EE {
                if live.e2eeSuppressed != true, e2eeKey(for: channel.id) != nil {
                    relockE2EE(channel.id)
                }
                return
            }
        }
        guard channel.isE2EE, let key = e2eeKey(for: channel.id),
              let expected = channel.e2eeVerifier,
              E2EE.verifier(forKey: key) != expected else { return }
        relockE2EE(channel.id)
    }

    /// Derive + verify + store a key from the user's password. Returns false
    /// (and sets `e2eeError`) when the password doesn't match the verifier.
    @discardableResult
    func unlockE2EE(_ channel: Channel, password: String) async -> Bool {
        e2eeError = nil
        guard let salt = channel.e2eeSalt else {
            e2eeError = "This conversation isn't set up for encryption."
            return false
        }
        // PBKDF2 at 250k iterations takes ~100-500ms — run it off the main
        // actor (AppStore is @MainActor) or the whole UI janks for the
        // duration on older devices. deriveKey is a pure static function,
        // safe to hop.
        guard let key = await Self.deriveKeyOffMain(password: password, saltBase64: salt) else {
            e2eeError = "Couldn't derive a key."
            return false
        }
        if let expected = channel.e2eeVerifier, E2EE.verifier(forKey: key) != expected {
            e2eeError = "Incorrect password."
            return false
        }
        storeKey(key, for: channel.id)
        decryptVisible()
        registerE2EEPurgeProofIfNeeded(channel)
        // The watch encrypts with keys relayed from here, and its Siri refuses
        // an encrypted DM it has no key for; send this one now rather than at
        // the next DM load.
        syncWatch()
        // Now the messages are readable: send the read held back while the
        // unlock panel covered them (disappearing timers start from it).
        if channel.id == selectedChannel?.id { replayHeldAck() }
        return true
    }

    /// A DM encrypted before purge proofs existed (or by an older client) has
    /// none on the server (`e2eePurgeProofSet == false`), and until one is
    /// registered the server still purges it on the public verifier alone.
    /// Register ours (first registration wins) as soon as we hold the CURRENT
    /// key: on DM select, unlock, every DM list load and a CHANNEL_UPDATE of
    /// the open DM. Once per channel+verifier per session: a refusal (409, a different
    /// proof already registered) is final, and a network error is retried
    /// next launch. The server's CHANNEL_UPDATE flips the flag on success.
    func registerE2EEPurgeProofIfNeeded(_ channel: Channel) {
        guard channel.isE2EE, channel.e2eePurgeProofSet == false,
              let verifier = channel.e2eeVerifier,
              let key = e2eeKey(for: channel) else { return }
        guard purgeProofAttempts.insert("\(channel.id):\(verifier)").inserted else { return }
        let proof = E2EE.purgeProof(forKey: key)
        let channelId = channel.id
        Task {
            try? await api.registerDmE2EEPurgeProof(channelId: channelId, verifier: verifier, purgeProof: proof)
        }
    }
    private var purgeProofAttempts: Set<String> = []

    /// PBKDF2 on a background task — see unlockE2EE.
    nonisolated private static func deriveKeyOffMain(
        password: String, saltBase64: String
    ) async -> Data? {
        await Task.detached(priority: .userInitiated) {
            E2EE.deriveKey(password: password, saltBase64: saltBase64)
        }.value
    }

    /// Turn on E2EE for a DM: generate salt, derive key, upload salt+verifier,
    /// store the key locally, and flip the channel's local state.
    func enableE2EE(_ channel: Channel, password: String) async -> Bool {
        e2eeError = nil
        let salt = E2EE.generateSalt()
        guard let key = await Self.deriveKeyOffMain(password: password, saltBase64: salt) else {
            e2eeError = "Couldn't derive a key."
            return false
        }
        let verifier = E2EE.verifier(forKey: key)
        let purgeProof = E2EE.purgeProof(forKey: key)
        do {
            try await api.enableDmE2EE(channelId: channel.id, salt: salt, verifier: verifier, purgeProof: purgeProof)
            storeKey(key, for: channel.id)
            applyE2EEState(channelId: channel.id, enabled: true, salt: salt, verifier: verifier)
            // After the state, which is what makes watchTargets relay the key
            // (see unlockE2EE).
            syncWatch()
            return true
        } catch {
            e2eeError = (error as? APIError)?.message ?? error.localizedDescription
            return false
        }
    }

    /// Turn E2EE off for a DM. The server purges the encrypted history and
    /// broadcasts CHANNEL_UPDATE; we drop the local key and clear decrypted
    /// plaintext immediately so nothing lingers in memory.
    ///
    /// The server requires proof we hold the key: we send the verifier and
    /// the purge proof derived from the cached key (the verifier alone is
    /// public, so the proof is what counts). If this device is locked (no
    /// key), we can't prove it — abort and surface an error so the user
    /// unlocks first rather than silently failing.
    func disableE2EE(_ channel: Channel) async {
        guard let key = e2eeKey(for: channel.id) else {
            e2eeError = "Unlock this conversation first to turn off encryption."
            return
        }
        e2eeError = nil
        do {
            try await api.disableDmE2EE(
                channelId: channel.id,
                verifier: E2EE.verifier(forKey: key),
                purgeProof: E2EE.purgeProof(forKey: key)
            )
        } catch {
            e2eeError = (error as? APIError)?.message ?? "Could not disable encryption."
            return
        }
        relockE2EE(channel.id)
        applyE2EEState(channelId: channel.id, enabled: false, salt: nil, verifier: nil)
        if selectedChannel?.id == channel.id {
            await loadMessages(channel, replacing: true)
        }
    }

    /// Forget the local key (re-locks this device).
    func relockE2EE(_ channelId: String) {
        e2eeKeyCache.removeValue(forKey: channelId)
        // Decrypted copies of this chat's opened files must not outlive its
        // lock. Only this chat's: a CHANNEL_UPDATE relocks a DM that may not
        // be the open one, and the open chat's file may be in Quick Look.
        OpenedFileCopies.sweep(channelId: channelId)
        // The verifier memo is keyed by raw key bytes; relocking must not leave
        // them behind in memory. (It's tiny and cheap to rebuild.)
        verifierMemo = [:]
        e2eeKeychainDelete(e2eeKeychainKey(channelId))
        for m in messages where m.channelId == channelId {
            decrypted.removeValue(forKey: m.id)
        }
        // And the originals kept for quotes (decryptVisible decrypts them
        // again on unlock).
        for (id, m) in replyOriginals where m.channelId == channelId {
            decrypted.removeValue(forKey: id)
        }
        // Keep the open chat's link previews when another DM is relocked: they
        // are resolved only when a message is first decrypted, and its
        // `decrypted` entries survive, so they would not come back until reopen.
        let keptIds = Set(messages.lazy.filter { $0.channelId != channelId }.map(\.id))
        let keptEmbeds = e2eeEmbeds.filter { keptIds.contains($0.key) }
        // Drop any decrypted attachment plaintext too — relocking must not leave
        // viewable media behind. (Clear all: the cache is keyed by attachment id,
        // not channel, and decrypted bytes are cheap to re-derive while unlocked.)
        clearDecryptedMedia()
        e2eeEmbeds = keptEmbeds
        e2eeUnlockVersion += 1
    }

    private func storeKey(_ key: Data, for channelId: String) {
        e2eeKeyCache[channelId] = key
        e2eeKeychainSet(key.base64EncodedString(), for: e2eeKeychainKey(channelId))
        e2eeUnlockVersion += 1
    }

    /// Keychain key for a channel's E2EE key, scoped by account so a key
    /// derived under one login is never visible to a different account that
    /// later signs in on the same device.
    private func e2eeKeychainKey(_ channelId: String) -> String {
        "e2ee.\(currentUserId ?? "anon").\(channelId)"
    }

    // MARK: App-group keychain routing (for the Notification Service Extension)
    //
    // E2EE keys live in the shared app-group keychain so the NSE can read them
    // to decrypt message previews. These helpers prefer the app-group store and
    // fall back to the legacy default-group store so neither an app update nor
    // an unprovisioned App Group entitlement ever loses access to existing keys.

    /// Read a key's base64, falling back to the legacy group (and migrating the
    /// hit forward so the NSE can see it next time).
    private func e2eeKeychainGet(_ account: String) -> String? {
        if let v = e2eeKeychain.get(account) { return v }
        guard let legacy = keychain.get(account) else { return nil }
        _ = e2eeKeychain.set(legacy, for: account) // best-effort forward-migrate
        return legacy
    }

    /// Write a key into the app-group store (NSE-visible). If the App Group
    /// isn't provisioned, `set` returns an error and we keep it in the legacy
    /// group so the app still works — only previews are degraded.
    private func e2eeKeychainSet(_ value: String, for account: String) {
        // First: it takes the account out of the app group as well.
        keychain.delete(account)
        if e2eeKeychain.set(value, for: account) != errSecSuccess {
            keychain.set(value, for: account)
        }
    }

    private func e2eeKeychainDelete(_ account: String) {
        e2eeKeychain.delete(account)
        keychain.delete(account)
    }

    /// Channels this account holds a key for: the session cache plus both
    /// stores, one query each rather than a lookup per channel (a DM list
    /// load checks every DM).
    private func e2eeKeyedChannelIds() -> Set<String> {
        let prefix = e2eeKeychainKey("")
        var ids = Set(e2eeKeyCache.keys)
        for (account, _) in e2eeKeychain.allValues(prefix: prefix) + keychain.allValues(prefix: prefix) {
            ids.insert(String(account.dropFirst(prefix.count)))
        }
        return ids
    }

    /// One-time sweep copying legacy default-group E2EE keys into the app-group
    /// keychain, so the NSE can decrypt previews for conversations unlocked
    /// before this build. Idempotent; only marks itself done once the app-group
    /// write succeeds (entitlement provisioned), so it retries on a later launch
    /// if the user provisions the App Group afterwards.
    private func migrateE2EEKeysToAppGroupIfNeeded() {
        let flag = "e2eeKeysMigratedToAppGroup.v1"
        let defaults = UserDefaults.standard
        guard !defaults.bool(forKey: flag) else { return }
        let legacy = keychain.allValues(prefix: "e2ee.")
        if legacy.isEmpty { defaults.set(true, forKey: flag); return }
        var allOK = true
        for (account, value) in legacy where e2eeKeychain.get(account) == nil {
            if e2eeKeychain.set(value, for: account) != errSecSuccess { allOK = false }
        }
        if allOK { defaults.set(true, forKey: flag) }
    }

    // E2EE key backup/restore (exportE2EEKeysJSON / importE2EEKeysJSON +
    // E2EE.encodeKeyBackup/decodeKeyBackup) was removed — the shared password
    // is the only unlock path now, so a key-file bundle is dead weight.

    private func decryptVisible() {
        // The live copy: a reconnect refreshes `dms` but never selectedChannel,
        // so after a re-key while suspended its verifier is stale (see liveCopy).
        guard let selected = selectedChannel else { return }
        let ch = liveCopy(of: selected)
        guard let key = e2eeKey(for: ch) else { return }
        let channelId = ch.id
        // Snapshot the not-yet-decrypted messages, with the originals kept
        // for quotes (replyOriginals: after a relock, unlocking shows their
        // quotes again). (id, ciphertext) pairs are value types, safe to hand
        // to a detached task.
        let quoted = replyOriginals.values.filter { $0.channelId == channelId }
        let inputs: [(String, String)] = (messages + quoted)
            .filter { E2EE.isDecryptable($0.text) && decrypted[$0.id] == nil }
            .map { ($0.id, $0.text) }
        guard !inputs.isEmpty else { return }
        // A page-sized batch decrypts RIGHT HERE, in the same main-actor turn
        // that put the rows on screen, so the list's first layout already has
        // the plaintext. Done off-main, every seeded row was first laid out as
        // a one-line "Couldn't decrypt" (display(for:) can't tell "not yet"
        // from "failed") and then EVERY row changed height in one publish, a
        // few ms later — a visible error flash on each E2EE open, and a
        // whole-list resize landing right while the open was scrolling to the
        // bottom (the trigger that made E2EE chats the ones that opened black).
        // AES-GCM is hardware-accelerated: a 50-message page of text is well
        // under the cost of one frame.
        if inputs.count <= Self.syncDecryptLimit {
            publishDecrypted(inputs.compactMap { id, text in
                E2EE.decrypt(text, key: key).map { (id, $0) }
            })
            return
        }
        Task {
            // A large backlog (e.g. unlocking a long, already-paged chat): run
            // it off the main actor so the UI thread doesn't spike.
            let results: [(String, String)] = await Task.detached(priority: .userInitiated) {
                inputs.compactMap { id, text in E2EE.decrypt(text, key: key).map { (id, $0) } }
            }.value
            // Drop if we navigated away or the key was relocked/rotated while we
            // were off-main (never cache stale plaintext). Re-validate against
            // the CURRENT selected channel + its current key.
            guard let cur = selectedChannel, cur.id == channelId, e2eeKey(for: cur) != nil else { return }
            publishDecrypted(results)
        }
    }

    /// Most messages `decryptVisible` will decrypt synchronously. Two pages, so
    /// the open window, a reload and one prepended page never wait.
    private static let syncDecryptLimit = 120

    /// Publish decrypts in ONE @Published write — one objectWillChange per
    /// batch, not per message (per-message writes re-rendered the list up to N
    /// times per open, the old "choppiest for E2EE"). Skips the write entirely
    /// when the batch adds nothing new: a cached open and the server reload
    /// both decrypt the same page, and an empty second publish used to
    /// re-render every row for nothing.
    ///
    /// Only for rows still loaded, or kept for a quote: a large batch comes
    /// back from off-main, and a row trimmed meanwhile (trimOpenHistory)
    /// must not get plaintext that a relock wouldn't clear. A quote's
    /// original gets no link previews — a quote shows none.
    private func publishDecrypted(_ results: [(String, String)]) {
        var next = decrypted
        var added: [(String, String)] = []
        for (id, pt) in results where next[id] == nil
            && (messagesById[id] != nil || replyOriginals[id] != nil) {
            next[id] = pt
            added.append((id, pt))
        }
        guard !added.isEmpty else { return }
        decrypted = next
        for (id, pt) in added where messagesById[id] != nil { resolveE2EEEmbeds(id, pt) }
    }

    private func decryptOne(_ message: Message) {
        guard E2EE.isDecryptable(message.text), decrypted[message.id] == nil else { return }
        // Same order as liveCopy: `dms` first, which a reconnect refreshes.
        let channel = dms.first(where: { $0.id == message.channelId })
            ?? (selectedChannel?.id == message.channelId ? selectedChannel : nil)
        guard let channel, let key = e2eeKey(for: channel) else { return }
        if let pt = E2EE.decrypt(message.text, key: key) {
            decrypted[message.id] = pt
            resolveE2EEEmbeds(message.id, pt)
        }
    }

    // MARK: E2EE link previews (client-side unfurl)
    //
    // The server can't unfurl E2EE content (it only holds ciphertext), so an
    // E2EE message always arrives with `embeds: []`. OFF BY DEFAULT: resolving
    // a preview means sending the URL from the decrypted message to the
    // server (GET /unfurl), which then knows which links are shared in this
    // "end-to-end encrypted" chat, by whom and when. Only with the device-local
    // "Link previews in encrypted chats" setting on do we extract URLs from the
    // plaintext and unfurl them, caching by message id for the view to render.
    // The rest of the message never leaves the device — only the link does.

    /// UserDefaults key of that setting (Settings → Security binds the same
    /// key with @AppStorage). Absent = off.
    static let e2eeLinkPreviewsKey = "zk.e2eeLinkPreviews"
    private var e2eeLinkPreviewsEnabled: Bool {
        UserDefaults.standard.bool(forKey: Self.e2eeLinkPreviewsKey)
    }

    /// The setting changed. Off: drop the previews already fetched so nothing
    /// unfurled under the old choice keeps showing. On: unfurl the open
    /// conversation's already-decrypted messages (later ones resolve as they
    /// decrypt).
    func e2eeLinkPreviewsChanged() {
        guard e2eeLinkPreviewsEnabled else {
            e2eeEmbeds = [:]
            return
        }
        for m in messages { if let pt = decrypted[m.id] { resolveE2EEEmbeds(m.id, pt) } }
    }

    /// messageId → client-resolved link previews (empty array = "resolved, none").
    @Published var e2eeEmbeds: [String: [MessageEmbed]] = [:]
    /// In-flight guard so a message is only unfurled once.
    private var e2eeEmbedResolving: Set<String> = []

    /// Previews to render for an E2EE message (nil when there are none).
    func localEmbeds(for messageId: String) -> [MessageEmbed]? {
        guard let e = e2eeEmbeds[messageId], !e.isEmpty else { return nil }
        return e
    }

    private func resolveE2EEEmbeds(_ messageId: String, _ plaintext: String) {
        // Never send a decrypted link to the server unless the user opted in.
        guard e2eeLinkPreviewsEnabled else { return }
        guard e2eeEmbeds[messageId] == nil, !e2eeEmbedResolving.contains(messageId) else { return }
        let urls = Self.extractURLs(from: HiddenText.without(plaintext))
        guard !urls.isEmpty else { return }
        e2eeEmbedResolving.insert(messageId)
        let targets = Array(urls.prefix(5))
        Task { @MainActor in
            // Fan the independent GET /unfurl calls out concurrently, then
            // reassemble in URL order so preview order is unchanged (a plain
            // task group would collect in completion order).
            let unfurl = self.api
            let slots: [MessageEmbed?] = await withTaskGroup(of: (Int, MessageEmbed?).self) { group in
                for (i, u) in targets.enumerated() {
                    group.addTask { (i, try? await unfurl.unfurl(url: u)) }
                }
                var acc = [MessageEmbed?](repeating: nil, count: targets.count)
                for await (i, e) in group { acc[i] = e }
                return acc
            }
            let found = slots.compactMap { $0 }
            e2eeEmbedResolving.remove(messageId)
            // Turned off while these were in flight: don't show them.
            guard e2eeLinkPreviewsEnabled else { return }
            // Record the result even when empty so we don't re-fetch on every
            // re-decrypt / re-render.
            e2eeEmbeds[messageId] = found
        }
    }

    /// Extract http(s) URLs from text via the system link detector (handles
    /// trailing punctuation, etc.), deduped and in order.
    private static func extractURLs(from text: String) -> [String] {
        guard let detector = try? NSDataDetector(
            types: NSTextCheckingResult.CheckingType.link.rawValue) else { return [] }
        let range = NSRange(text.startIndex..., in: text)
        var out: [String] = []
        var seen = Set<String>()
        for match in detector.matches(in: text, options: [], range: range) {
            guard let url = match.url, url.scheme == "http" || url.scheme == "https" else { continue }
            let s = url.absoluteString
            if seen.insert(s).inserted { out.append(s) }
        }
        return out
    }

    /// Bumped by every live E2EE change to a DM. performLoadDMs replaces `dms`
    /// wholesale with a REST response, and liveCopy reads `dms` first: a
    /// response read by the server BEFORE a CHANNEL_UPDATE that turned
    /// encryption on, but applied after it, would otherwise put "not encrypted"
    /// back for the rest of the session — no lock gate, plaintext sends.
    private var e2eeChangeSeq = 0
    private var e2eeChangedAt: [String: Int] = [:]

    private func noteE2EEChange(_ channelId: String) {
        e2eeChangedAt[channelId] = e2eeChangeSeq
        e2eeChangeSeq += 1
    }

    private func applyE2EEState(channelId: String, enabled: Bool, salt: String?, verifier: String?) {
        noteE2EEChange(channelId)
        if selectedChannel?.id == channelId {
            selectedChannel?.e2eeEnabled = enabled
            selectedChannel?.e2eeSalt = salt
            selectedChannel?.e2eeVerifier = verifier
        }
        if let i = dms.firstIndex(where: { $0.id == channelId }) {
            dms[i].e2eeEnabled = enabled
            dms[i].e2eeSalt = salt
            dms[i].e2eeVerifier = verifier
        }
    }
}
