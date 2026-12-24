import SwiftUI
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import AVKit
import AVFoundation
import ImageIO
import QuickLook

/// Profanity mask for the parental "blur swear words" filter. When a supervised
/// child's effective restrictions have `filterProfanity` on, message bodies are
/// run through `mask`, which masks each whole-word profanity match to its first
/// letter + bullets (e.g. `fucking` → `f••••••`). The word set is ported from
/// the server's WATCH + BLOCKED presets; whole-word, case-insensitive, matching
/// the server's automod semantics. Client-side render only.
enum ProfanityFilter {
    // BLOCKED (slurs) + WATCH (general profanity + sexual/explicit).
    private static let words: [String] = [
        "nigger", "niggers", "nigga", "niggas", "chink", "chinks", "gook",
        "spic", "spics", "wetback", "wetbacks", "kike", "kikes", "beaner",
        "beaners", "raghead", "towelhead", "faggot", "faggots", "fag", "fags",
        "dyke", "dykes", "tranny", "trannies", "retard", "retards", "retarded",
        "fuck", "fucks", "fucked", "fucker", "fuckers", "fucking", "motherfucker",
        "motherfuckers", "motherfucking", "shit", "shits", "shitty", "bullshit",
        "shithead", "dumbass", "jackass", "asshole", "assholes", "arsehole",
        "bastard", "bastards", "bitch", "bitches", "bitchy", "son of a bitch",
        "goddamn", "goddammit", "piss off", "pissed off",
        "cock", "cocks", "cocksucker", "dick", "dicks", "dickhead", "pussy",
        "pussies", "cunt", "cunts", "twat", "wank", "wanker", "jerkoff",
        "jerk off", "blowjob", "blow job", "handjob", "hand job", "cum",
        "jizz", "tits", "titties", "boobs", "dildo", "porn", "porno",
        "pornography", "slut", "sluts", "slutty", "whore", "whores", "hoe",
        "hoes", "skank",
    ]

    // Longer phrases first so they win over their substrings.
    private static let regex: NSRegularExpression? = {
        let alt = words
            .sorted { $0.count > $1.count }
            .map { NSRegularExpression.escapedPattern(for: $0) }
            .joined(separator: "|")
        return try? NSRegularExpression(pattern: "\\b(\(alt))\\b", options: [.caseInsensitive])
    }()

    // Custom-emoji shortcodes (:name:) and mention/channel tokens (<…>) must NOT
    // be masked — rewriting their inner text (e.g. :cum: → :c••:) corrupts the
    // token so it no longer resolves. Skip any profanity match overlapping one.
    private static let protectedRegex = try? NSRegularExpression(pattern: ":[A-Za-z0-9_]+:|<[^>]+>")

    static func mask(_ text: String) -> String {
        guard !text.isEmpty, let re = regex else { return text }
        let ns = text as NSString
        let full = NSRange(location: 0, length: ns.length)
        let protectedRanges = protectedRegex?.matches(in: text, range: full).map { $0.range } ?? []
        let matches = re.matches(in: text, range: full).filter { m in
            !protectedRanges.contains { NSIntersectionRange($0, m.range).length > 0 }
        }
        guard !matches.isEmpty else { return text }
        var result = text
        // Masking is length-preserving (letter→letter/•, others unchanged), so
        // replacing back-to-front keeps every range valid.
        for m in matches.reversed() {
            guard let r = Range(m.range, in: result) else { continue }
            result.replaceSubrange(r, with: maskWord(ns.substring(with: m.range)))
        }
        return result
    }

    private static func maskWord(_ word: String) -> String {
        var seenFirst = false
        var out = ""
        for ch in word {
            if ch.isLetter || ch.isNumber {
                if seenFirst { out.append("•") } else { seenFirst = true; out.append(ch) }
            } else {
                out.append(ch)
            }
        }
        return out
    }
}

/// A channel's message timeline plus the composer. Auto-scrolls to the newest
/// message and keeps the composer pinned above the keyboard.
struct MessageListView: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var session: Session
    /// The channel as it was when the route was pushed. Nothing refreshes a
    /// route's copy, so read `channel` below instead.
    private let routeChannel: Channel

    init(channel: Channel) {
        self.routeChannel = channel
    }

    /// The route's channel with the conversation's CURRENT encryption state
    /// (store.liveCopy). Encryption turned on, off or re-keyed while this chat
    /// is open — here, by the other person, or while suspended — changes how
    /// every row draws and decrypts: from the route's snapshot, encrypted
    /// photos, files and voice notes showed as broken `.zke` files until the
    /// chat was reopened. Only the E2EE fields are taken from the live copy,
    /// so rows don't re-render on unrelated updates (a lastMessageId move).
    private var channel: Channel {
        let live = store.liveCopy(of: routeChannel)
        guard live.id == routeChannel.id else { return routeChannel }
        var c = routeChannel
        c.e2eeEnabled = live.e2eeEnabled
        c.e2eeSalt = live.e2eeSalt
        c.e2eeVerifier = live.e2eeVerifier
        c.e2eePurgeProofSet = live.e2eePurgeProofSet
        return c
    }

    @State private var draft = ""

    /// Per-channel draft persistence.
    ///
    /// `draft` is view state, so it died with the view: closing the app — or just
    /// backing out of a chat — threw away whatever was half-typed. Drafts are
    /// saved per channel and restored on open, the way every messaging app
    /// behaves.
    ///
    /// UserDefaults rather than the keychain or a file: a draft is small, local,
    /// and not a secret the app is responsible for beyond the device. Note this
    /// means a draft in an E2EE channel is stored in plaintext on-device, which
    /// is the same exposure as the keyboard's own autocorrect history — but say
    /// it out loud rather than let it be discovered later.
    private static let draftStoreKey = "zk.drafts.v1"

    private static func loadDraft(_ channelId: String) -> String {
        (UserDefaults.standard.dictionary(forKey: draftStoreKey)?[channelId] as? String) ?? ""
    }

    /// Saving an EMPTY draft removes the entry rather than storing "", so the
    /// dictionary can't grow one dead key per channel ever visited.
    private static func saveDraft(_ text: String, for channelId: String) {
        var all = UserDefaults.standard.dictionary(forKey: draftStoreKey) as? [String: String] ?? [:]
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { all.removeValue(forKey: channelId) } else { all[channelId] = text }
        UserDefaults.standard.set(all, forKey: draftStoreKey)
    }
    // Plain @State (not @FocusState) because the composer is now a UITextView
    // representable (ComposerTextView) that bridges focus through this binding
    // — see its Coordinator. Image paste needs the UITextView; @FocusState
    // only binds to native SwiftUI fields.
    @State private var composerFocused = false
    @State private var showEnableSheet = false
    @State private var showDmSettings = false
    /// The Zekk Pet card (1:1 DMs; the header pet opens it).
    @State private var showPetCard = false
    /// The header is narrower than `narrowHeaderWidth` (see headerShowsSearch).
    @State private var narrowHeader = false
    @State private var showPokePopover = false
    @State private var pokeHistory: [PokeHistoryEntry] = []
    @State private var pokeHistoryLoading = false
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var showPhotoPicker = false
    /// The attach menu's "File" entry (any document, via the system Files
    /// picker). See addPickedFiles.
    @State private var showFileImporter = false
    @State private var showCamera = false
    @State private var pendingAttachments: [PendingAttachment] = []
    /// A send that may already be on the server, which Send repeats with its
    /// nonce while the composer holds it unchanged: a share the share sheet
    /// couldn't finish, or the picks a failed attachment send put back.
    @State private var resend: ComposerResend?
    @State private var showPollSheet = false
    @State private var showStickers = false
    @State private var showSchedule = false
    @State private var showEmojiPicker = false
    @StateObject private var recorder = VoiceRecorder()
    @State private var showSearch = false
    @State private var showPins = false
    @State private var lastTypingSent = Date.distantPast
    /// The channel whose initial landing has already been performed.
    ///
    /// THE LANDING IS KEYED ON CHANNEL IDENTITY, not on `store.messages.count`.
    /// The count-keyed trigger this replaces could not fire on the case that
    /// matters most: re-opening a conversation you have already visited this
    /// session seeds 50 rows from the message cache and then *replaces* them
    /// with a fresh 50-row latest window, so the count goes 50 → 50 even when
    /// the tail changed. `onChange(of:count)` never ran, the initial landing
    /// never happened, and a freshly-created ScrollView renders at offset 0 —
    /// the OLDEST of the loaded 50. Web keys the same reset on channel
    /// identity (`apps/web/src/app/MessageView.tsx`, `channelId !==
    /// prevChannelRef.current`).
    @State private var landedChannelId: String?
    /// Where THIS open landed. Re-applied while the settle window is active so
    /// late-sizing content (embeds, photos, E2EE decrypts) and the cache →
    /// server row swap can't leave the chosen row off screen. `nil` once a
    /// jump anchor owns the position.
    @State private var landing: Landing?
    /// Set shortly after the initial scroll-to-bottom so the load-older trigger
    /// can't fire during first layout (which would yank the user into history).
    @State private var didInitialScroll = false
    /// True for a short settle window after opening a channel. While set, the
    /// list re-pins to the bottom whenever its content GROWS — webhook embeds,
    /// async-loading photos/attachments, and E2EE messages all finish sizing
    /// AFTER the initial scroll, pushing the newest content below the fold. The
    /// window is bounded so it can't fight a user who scrolls up later.
    @State private var stickToBottomOnGrow = false
    /// The settle window, until the reader moves the list
    /// (ScrollClock.readerMovedList): from then on where the list is is
    /// theirs. Without this, a reader who flicked up and let go within the
    /// first 1.5s was put back at the landing by the next row to size or
    /// message to arrive — "it pushes me back down".
    private var settlingAfterOpen: Bool { stickToBottomOnGrow && !scrollClock.readerMovedList }
    /// Near-bottom gate for the incoming-message auto-scroll (web parity).
    /// While it is open, incoming messages may pull the list down; once the
    /// user scrolls up into history it closes, so an incoming message can't
    /// yank them (the unread divider already handles catch-up). The user's OWN
    /// sends always scroll. Written from measured geometry, through
    /// `setNearBottom`: NearBottomGeometry on iOS 18+ (opens and closes it;
    /// closing waits for the list to settle unless the reader moved it, see
    /// scrollLeftBottom), the content-container reading
    /// (`nearBottomFallback`) on iOS 17. A jump
    /// closes it by hand (restoreAnchor, landInitial's divider landing); on
    /// iOS 18+ the content reading may only REOPEN it, and only when the
    /// UIScrollView's own distance agrees (reopenGateIfAtBottom).
    @State private var isNearBottom = true
    /// A jump has just closed the gate by hand (restoreAnchor, the divider
    /// landing) and hasn't settled: its scroll is applied over the next turn
    /// or two, then reopenGateIfAtBottom looks. The jump button stays out of
    /// the hierarchy meanwhile, so a jump that ends at the bottom — a quote
    /// tapped while its reply is the newest message — never puts it, even for
    /// a frame, over the newest message's receipt. One that lands up in
    /// history shows it as soon as that check has run. Set only when the
    /// button was hidden as the jump began: one already showing (the reader
    /// was up in history) stays on screen rather than blinking off and on.
    @State private var jumpSettling = false
    /// True while the top of the loaded history is within the older-page
    /// lookahead (`olderLookaheadMin` / `olderLookaheadScreens`) of the top of
    /// the viewport. `maybeLoadOlder()` reads it, and is the only thing that
    /// pages older history in.
    @State private var nearTop = false
    /// How many rows were laid out when `nearTop` was measured. Geometry is
    /// reported AFTER layout, so for one update after the rows change (the
    /// first page arriving on a cold open, a prepend) `nearTop` still describes
    /// the OLD content — on a cold open, a loading spinner, which is "at the
    /// top". Paging only trusts a reading taken against the current rows.
    @State private var nearTopRows = -1
    /// The first row of the eager part of the list (see `eagerRowCount`).
    /// Pinned to a message rather than computed from the count, so a live
    /// append doesn't push the oldest eager row into the lazy stack (tearing it
    /// down mid-read, stopping a voice note), and a prepended page goes into
    /// the lazy stack whole.
    @State private var eagerAnchor: EagerAnchor?
    /// Diagnostics and the event timeline behind the overlay. A class box on
    /// purpose: row callbacks and geometry actions write to it constantly, and
    /// that must not re-render the list it describes.
    @State private var renderProbe = RenderProbe()
    /// Bookkeeping the scroll code needs without re-rendering (see ScrollClock).
    @State private var scrollClock = ScrollClock()
    /// Messages from others that arrived below the reader while they were
    /// scrolled up — the count on the jump button (web's "New messages" pill,
    /// iOS-style). Cleared whenever the reader is back at the bottom.
    @State private var newBelowCount = 0
    /// The per-pass row bookkeeping, kept across renders (see RowMemo).
    @State private var rowMemo = RowMemo()
    /// Staff-only diagnostics overlay (Admin → Overview → "Chat diagnostics").
    /// A device-local switch, off by default; see ChatDiagnosticsHUD.
    @AppStorage("zk.chatDiagnostics") private var chatDiagnostics = false
    /// Staff-only switch (Admin → Overview): the list as it was before
    /// ChatList, with every row in a lazy stack. A way back for one release,
    /// device-local and off by default; everything here that only the old
    /// list uses goes with it.
    @AppStorage("zk.chatOldList") private var oldMessageList = false
    private let forceLazyList = true
    /// Where the reader is in the list (ChatList), and the page's hand on it.
    @State private var listPlace = ChatListPlace()
    @State private var listHandle = ChatListHandle()
    /// Bumped by the overlay's "Rebuild" button: recreates the whole scroll view.
    @State private var listNonce = 0
    /// The overlay's "Tint" probe: paints the content container, which shows
    /// at a glance whether the content layer is on screen at all.
    @State private var tintContent = false

    /// How many of the NEWEST rows are built eagerly, in a plain VStack, instead
    /// of in the lazy stack. This is the fix for "a chat opens black until I
    /// swipe".
    ///
    /// That bug was a LazyVStack failure, not a scroll-position one. Opening a
    /// conversation taller than the screen positions the list at its bottom
    /// programmatically (`.defaultScrollAnchor(.bottom)` plus the landing's
    /// `scrollTo`). A lazy stack only knows the heights of rows it has built and
    /// guesses the rest, and after that jump it could settle on a visible range
    /// with no rows in it. The scroll view's own geometry then looked perfectly
    /// healthy (device readouts: offset inside the content, viewport 754pt) while
    /// not one row existed, and nothing rebuilt them until a finger scroll.
    /// Every programmatic remedy (scrollTo a row, a relayout, rebuilding the
    /// whole scroll view, a UIKit offset nudge) re-ran the same lazy bookkeeping
    /// and stayed black. It is a long-standing SwiftUI bug (Apple Developer
    /// Forums 741406; on iOS 27, 848608 adds that scrollTo no longer reaches
    /// rows a lazy stack hasn't built), and every report says a plain VStack
    /// does not have it. E2EE chats hit it far more often because every row
    /// used to change height (the "Couldn't decrypt" placeholder → plaintext)
    /// right while the landing scroll was running.
    ///
    /// So the window every open lands in is not lazy at all: an open's page is
    /// 50 rows, and the open, the unread divider (≤15 rows back) and deep-link
    /// "around" windows all fall inside the newest 80, which are pinned as
    /// eager when the open lands (`eagerAnchor`); live appends (and a gapped
    /// window's newer pages) join them. Only history the reader pages in by
    /// scrolling up (100-row pages) goes into the lazy stack above. A finger
    /// scroll is what drives that part, and it does not need a programmatic
    /// landing. Rows near the viewport still decide when their media loads
    /// (RowProximity / `chatMediaNear`), so building them eagerly does not
    /// download every photo in the window at once.
    private static let eagerRowCount = 80
    /// How many rows the eager part may hold to keep an unconfirmed send of
    /// ours in it (pinEagerToNewest). Past that it goes lazy, and history
    /// isn't dropped until it is sent or discarded.
    private static let eagerRowsKeepingUnsent = 3 * eagerRowCount

    /// How close the top of the loaded history must come to the top of the
    /// viewport before the next older page goes in: three screens, and never
    /// less than 1500pt. It was 600pt — less than one screen on a Pro Max
    /// (~790pt) — so a fast flick reached the spinner before the page had
    /// even been asked for. With 100-row pages and the next page prefetched
    /// (AppStore.loadOlderMessages) the reader should never see it.
    private static let olderLookaheadMin: CGFloat = 1500
    private static let olderLookaheadScreens: CGFloat = 3

    /// Coordinate space the list measures its rows and content against. From
    /// the route's channel: `channel` re-resolves the live copy (a scan of the
    /// DM list) and this is read once per row per render.
    private var chatScrollSpace: String { "chatScroll-\(routeChannel.id)" }

    /// How far the content's bottom edge may sit below the viewport before we
    /// stop calling it "at the bottom".
    ///
    /// Deliberately small: the button should appear as soon as you start
    /// scrolling up, not after a screenful. Not zero, so that a sub-pixel
    /// overhang can't flicker the button on and off while the list is
    /// stationary (a programmatic scroll to the bottom measures 0pt — see
    /// bottomSentinelHeight).
    ///
    /// 18, not smaller, because of the newest message's "Sent" / "Delivered"
    /// / "Read …" line. It sits in the jump button's column, lowered toward
    /// the composer (receiptDrop): its lettering reaches 15.7pt above the
    /// composer's top hairline, and the button's disc starts 2pt above it.
    /// Scrolling up carries the line DOWN, under the composer, so by the time
    /// the reader is 18pt up — the button's cue to appear — the line has gone
    /// under it entirely: the two are never on screen together. At 8, the
    /// disc appeared over the line's top half.
    ///
    /// That cue is exact on every version: the content container's reading
    /// drives the gate on iOS 17, and on iOS 18+ NearBottomGeometry measures
    /// the backing UIScrollView's own distance. (Until build 12 it took the
    /// scroll geometry's numbers, which on iOS 26.5 put the cue ~110pt up.)
    private static let nearBottomSlop: CGFloat = 18

    /// How far from the bottom the shrink re-pin's check (visibleAreaShrank)
    /// must find the reader to take the re-pin as dropped and close the gate.
    /// 24pt was 3 × the old 8pt slop; it is its own number since the slop
    /// went to 18 for the receipt, which would have widened the check to
    /// 54pt — a dropped re-pin of a reply bar's size left the gate open.
    private static let shrinkCheckTolerance: CGFloat = 24

    /// The bottom sentinel's height: the 1pt scroll target plus the 8pt the
    /// content's bottom padding used to add, plus 4pt of room for the typing
    /// pill (see typingPill), which rises 12–13pt above the composer: with
    /// the row spacing above it, the newest row ends 15pt above the composer,
    /// so the pill clears it by 2–3pt. Inside the sentinel, a scroll to it
    /// reaches the TRUE end of the content (see nearBottomSlop). Under our own
    /// newest message it is `receiptDrop` shorter: that row's last line is
    /// then its receipt, at the trailing edge, which the pill stops short of
    /// (typingPillTrailingRoom) — or, while a text send is in flight, its
    /// "Sending…" (see receiptDrop).
    private static let bottomSentinelHeight: CGFloat = 13

    /// How much lower our own newest message sits when it ENDS the list
    /// (ownMessageEndsList), so its "Sent" / "Delivered" / "Read …" line sits
    /// close to the composer: the sentinel under it is this much shorter, the
    /// row ends 6pt above the composer's top hairline instead of 15, and the
    /// line's lettering sits 8–15.7pt up instead of the 17–24.7 measured in
    /// the simulator. 8pt of air under it is what the composer leaves between
    /// the hairline and its text box (its 8pt top padding), so the line reads
    /// as the message's last line, not as part of the composer.
    ///
    /// The whole row moves, so the line stays under its message, and the
    /// sentinel carries the change, so no row's Equatable data changes. The
    /// drop also applies while a TEXT send is in flight: "Sending…" turns
    /// into "Sent" with no more movement than before (that line is ~8pt
    /// taller than the receipt), where dropping only once it is sent would
    /// make the message hop ~17pt down as it confirms. The price: "Sending…"
    /// sits at the LEADING edge, where the typing pill rises, so if they are
    /// typing just then the pill covers its bottom ~3pt (the spinner's foot,
    /// the "g") until the send lands, usually a moment. Not under an upload:
    /// its status line ("Uploading 42% · …") can stay for minutes, so it
    /// keeps the full band, clear of the pill, and drops once the message is
    /// sent. Any other newest row (theirs, a notice, a failed send) keeps the
    /// full band.
    ///
    /// The line shares the jump button's column: nearBottomSlop keeps the two
    /// apart, and the typing pill stops short of it (typingPillTrailingRoom).
    /// At most 12, which leaves the sentinel its 1pt scroll target.
    private static let receiptDrop: CGFloat = 9

    /// How long a jump-button tap holds the list to the bottom (re-issued
    /// scrolls, the content-resize hold, older pages that land meanwhile
    /// dropped). Ends early as soon as the reader drags the list.
    private static let jumpPinDuration: TimeInterval = 1.2

    /// How long a jump holds its row where it landed while the rows around it
    /// size (ScrollClock.heldJump). An encrypted chat's photos are fetched and
    /// decrypted after the rows show, and an old one sent without its size
    /// only takes its height then; this covers a slow connection's few
    /// seconds. The reader moving the list ends the hold at once.
    private static let heldJumpDuration: TimeInterval = 5

    /// A shrink of the visible area at least this big is the keyboard (or a
    /// tall attachment row), re-pinned with an animation alongside it; a
    /// composer line, the reply bar or a chip row re-pins instantly.
    private static let keyboardSizedShrink: CGFloat = 80

    /// The single expression of "where does this open land". Everything that
    /// positions the list on open goes through it, so there is exactly one
    /// target and it can be re-applied verbatim while the open settles.
    private enum Landing: Equatable {
        /// The newest message: DMs always, and any channel with nothing unread.
        case bottom
        /// A guild channel with unread history lands on the "New messages"
        /// divider. Carries the FROZEN BOUNDARY id, not the target row: the row
        /// is re-resolved at every apply (see `unreadLandingId`), because the
        /// cache-seeded rows this landing was chosen against get replaced by the
        /// fresh latest window a moment later — and `scrollTo` a row that is no
        /// longer in the list is a silent no-op.
        case unread(String)
    }

    /// What the message list looks like from the landing logic's point of
    /// view. Observing (count, newest id) rather than count alone is the whole
    /// point: a cached re-open swaps 50 rows for a different 50 rows, and a
    /// count-only key is blind to it.
    private struct ListKey: Equatable {
        let count: Int
        let lastId: String?
    }

    /// How far back from the newest message the unread-divider landing may
    /// put you — roughly a screenful of rows.
    private static let unreadLandingMaxRowsBack = 15

    var body: some View {
        VStack(spacing: 0) {
            header
            // Their poke, waiting for an answer (PokeViews.swift). Above the
            // pet bar: it's the one that wants a reply.
            if channel.type == "dm", let poke = store.pendingPoke(for: channel.id) {
                PokePendingBar(channel: channel, poke: poke)
            }
            if let banner = petBanner {
                ZekkPetBanner(channelId: channel.id, banner: banner)
            }

            if isLocked {
                // The live copy: it has the salt and verifier to unlock with,
                // which the route's snapshot lacks after a peer enables E2EE.
                UnlockPanel(channel: store.liveCopy(of: channel))
            } else if !oldMessageList {
                messageList
                    .background(Theme.bg1.opacity(0.9))
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        // One snapshot of the rows for this pass. Every per-row
                        // helper indexes THIS array, so a lazily-built row can
                        // never work out its header or dividers against a newer
                        // `store.messages` whose indices have since shifted.
                        let rows = store.messages
                        // Resolved ONCE per pass: `channel` re-reads the live
                        // copy (a linear scan of the DM list), and every row's
                        // data needs it.
                        let ch = channel
                        // Header / divider flags for every row in ONE forward
                        // pass (the old per-row backward walk was O(n·run), and
                        // the eager rows run it on every render), the receipt
                        // anchors and the indexed rows — memoized on the
                        // messages themselves (RowMemo): this view re-renders on
                        // ANY change to the store, a typing burst or a presence
                        // flush included, and none of those move a header.
                        let memo = resolvedRows(rows, channel: ch)
                        let indexed = memo.indexed
                        let split = lazySplitIndex(in: rows)
                        // The row the eager part starts with, for the height
                        // measured below (trimAtBottom).
                        let firstEagerId = split < rows.count ? rows[split].id : nil
                        let flags = memo.flags
                        let receiptAnchors = memo.anchors
                        // Plain values for the @Sendable geometry transforms below.
                        let space = chatScrollSpace
                        let lookaheadMin = Self.olderLookaheadMin
                        let lookaheadScreens = Self.olderLookaheadScreens
                        let slop = Self.nearBottomSlop
                        let rowCount = rows.count
                        // Our own message ends the list: the bottom band
                        // shrinks under it (receiptDrop).
                        let ownMessageLast = ownMessageEndsList(rows, channel: ch)
                        VStack(alignment: .leading, spacing: 2) {
                            if store.loadingMessages && rows.isEmpty {
                                ProgressView().tint(Theme.accent)
                                    .frame(maxWidth: .infinity)
                                    .padding(.top, 24)
                            } else if rows.isEmpty {
                                emptyState
                            }

                            // More history exists above. Only a visual: paging is
                            // driven by `maybeLoadOlder()` from measured geometry.
                            // An onAppear here can't do it — in a non-lazy stack a
                            // view "appears" the moment it is inserted, scrolled to
                            // or not.
                            if store.hasMoreMessages && !rows.isEmpty {
                                ProgressView().tint(Theme.accent)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 8)
                            }

                            // History paged in by scrolling up: LAZY. Only a finger
                            // scroll reaches it, and laziness keeps a long session
                            // from holding every older row (and its images) in
                            // memory. See `eagerRowCount`. Dropped again once the
                            // reader is back at the bottom (trimPagedHistory).
                            if split > 0 {
                                LazyVStack(alignment: .leading, spacing: 2) {
                                    ForEach(indexed[..<split], id: \.element.id) { index, message in
                                        messageElement(message, flags: flags[index], anchors: receiptAnchors, channel: ch)
                                    }
                                }
                            }

                            // The newest rows: EAGER. Every open, landing, unread
                            // divider and jump target lives here, so whatever
                            // positions the list, the rows under the viewport exist.
                            // With the bottom sentinel, in a stack of their own —
                            // the same alignment and spacing as the list's, so
                            // nothing moves — whose height is measured: what
                            // lies below the older rows (ScrollClock.eagerTail).
                            VStack(alignment: .leading, spacing: 2) {
                            ForEach(indexed[split...], id: \.element.id) { index, message in
                                messageElement(message, flags: flags[index], anchors: receiptAnchors, channel: ch)
                            }

                            // Bottom sentinel: the landing's scroll target. Purely a
                            // target — the near-bottom gate is measured, not read
                            // off this view appearing. It ENDS the content (the
                            // container has no bottom padding — see
                            // bottomSentinelHeight), so a scroll to it is a scroll
                            // to the true bottom, at either height (receiptDrop).
                            Color.clear
                                .frame(height: Self.bottomSentinelHeight
                                       - (ownMessageLast ? Self.receiptDrop : 0))
                                .id(bottomAnchor)
                            }
                            .onGeometryChange(for: CGFloat.self) { @Sendable geo in
                                geo.size.height.rounded()
                            } action: { height in
                                scrollClock.eagerTail = height
                                scrollClock.eagerTailFirstId = firstEagerId
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 8)
                        .background(tintContent ? Color.red.opacity(0.25) : Color.clear)
                        // These three measurements replace three PreferenceKeys
                        // that never delivered a value on any device: each reduced
                        // with `value = nextValue()`, so the implicit default from a
                        // sibling that sets nothing overwrote the real reading, and
                        // every onPreferenceChange fired once with 0 / 0 / ∞ (the
                        // `content:0 vp:0 sentinel:∞ calls 1/1/1` in every readout).
                        // That silently disabled the settle-window re-pin and the
                        // whole iOS 17 near-bottom gate. onGeometryChange (iOS 16+)
                        // has no reducer to get wrong, and it reports its initial
                        // value.
                        //
                        // 1. Laid-out content height → re-pin the landing as
                        //    late-sizing content settles.
                        .onGeometryChange(for: CGFloat.self) { @Sendable geo in
                            geo.size.height.rounded()
                        } action: { height in
                            contentHeightChanged(height, proxy)
                        }
                        // 2. The top of the loaded history is within reach of the
                        //    viewport → page the next older batch in. Changes only
                        //    on a crossing (or when the row count does), not on
                        //    every scrolled frame. The row count rides along so
                        //    paging can tell a reading of THESE rows from one of
                        //    the content before them (see `nearTopRows`), and
                        //    "within one screen" so a page held back while a
                        //    fling decelerates goes in before the reader can
                        //    reach the top (see maybeLoadOlder).
                        .onGeometryChange(for: NearTopReading.self) { @Sendable geo in
                            let top = geo.frame(in: .named(space)).minY
                            let viewport = geo.bounds(of: .named(space))?.height ?? 0
                            return NearTopReading(
                                near: top > -max(lookaheadMin, lookaheadScreens * viewport),
                                withinScreen: viewport <= 0 || top > -viewport,
                                rows: rowCount)
                        } action: { reading in
                            nearTopChanged(reading)
                        }
                        // 3. The content's bottom edge sits at (or within the slop
                        //    of) the viewport's → "at the bottom". The near-bottom
                        //    gate on iOS 17; on iOS 18+ NearBottomGeometry owns it
                        //    and this may only reopen it (nearBottomFallback).
                        .onGeometryChange(for: Bool.self) { @Sendable geo in
                            let viewport = geo.bounds(of: .named(space))?.height ?? 0
                            guard viewport > 0 else { return true }
                            return geo.frame(in: .named(space)).maxY <= viewport + slop
                        } action: { near in
                            nearBottomFallback(near, proxy)
                        }
                    }
                    // A conversation is read from the bottom up. Without this,
                    // content shorter than the viewport renders TOP-aligned —
                    // a three-message DM sits at the top of the screen with a
                    // large gap above the composer, and no `scrollTo` can fix
                    // it because there is nothing to scroll. It also means a
                    // freshly-created ScrollView starts at the newest row
                    // rather than at offset 0 (the oldest of the loaded 50),
                    // and that content growing (a photo loading, a page of
                    // history arriving above) keeps the reader's place measured
                    // from the bottom. Safe because the rows it lands on are
                    // eager — see `eagerRowCount`.
                    .defaultScrollAnchor(.bottom)
                    // Hosts the overlay's "Drag" probe (a real UIKit scroll),
                    // and hands the scroll code the backing UIScrollView for
                    // what SwiftUI can't do: stop a fling, and hold the
                    // reader's place across a page going in (see ScrollClock).
                    .background(ScrollViewNudger(
                        probe: renderProbe, clock: scrollClock,
                        // Out of the UIKit pass the scroll view reported from.
                        onDeepAmongNewest: { mark in DispatchQueue.main.async { trimAbove(mark, proxy) } },
                        onPagingReleased: { DispatchQueue.main.async { maybeLoadOlder() } }))
                    // Named space the rows and the content container measure
                    // themselves against.
                    .coordinateSpace(name: chatScrollSpace)
                    // Viewport height: the diagnostics overlay, and on iOS 17
                    // the shrink re-pin (see viewportResized). The old/new
                    // form of onGeometryChange is iOS 18+, so the previous
                    // height is kept by hand.
                    .onGeometryChange(for: CGFloat.self) { @Sendable geo in
                        geo.size.height.rounded()
                    } action: { height in
                        let previous = scrollClock.viewportHeight
                        scrollClock.viewportHeight = height
                        renderProbe.viewportHeight = height
                        viewportResized(from: previous, to: height, proxy)
                    }
                    // PRIMARY driver of the near-bottom gate on iOS 18+.
                    //
                    // onScrollGeometryChange runs on every change of the scroll
                    // geometry, the live offset included while the scroll is
                    // moving, and each time it measures how far the backing
                    // UIScrollView is from its bottom (see NearBottomGeometry for
                    // why not by the geometry's own numbers). On iOS 17 it is a
                    // no-op and the content-container reading above drives the
                    // gate instead. It also sees the visible
                    // area SHRINK while the reader is at the bottom — the
                    // keyboard, the composer growing a line, the reply bar,
                    // attachment chips, the recorder, the pet banner — with
                    // the reading from just before it, and re-pins.
                    .modifier(NearBottomGeometry(
                        slop: Self.nearBottomSlop,
                        uikitDistance: { scrollClock.distanceFromBottom() },
                        uikitOffset: { scrollClock.scrollMetrics()?.offset },
                        onChange: { near, movedDown in nearBottomReading(near, movedDown: movedDown, proxy) },
                        onShrinkAtBottom: { delta in visibleAreaShrank(by: delta, proxy) }))
                    // iOS 18+: whether a fling is decelerating (older pages wait
                    // for it to settle) or the reader has taken hold of the list
                    // (a jump-button pin gives way), and when it comes to rest.
                    .modifier(ScrollPhaseTracker(
                        clock: scrollClock,
                        onSettled: { maybeLoadOlder() },
                        // A turn later: UIKit's own flags (readerScrolling)
                        // can still be set when the phase reports it.
                        onRest: { DispatchQueue.main.async { listCameToRest(proxy) } }))
                    .modifier(DiagnosticsGeometry(probe: renderProbe))
                    .onChange(of: ListKey(count: store.messages.count,
                                         lastId: store.messages.last?.id)) { old, new in
                        let tail = old.lastId == new.lastId ? "" : " new tail"
                        renderProbe.log("rows \(old.count)→\(new.count)\(tail)")
                        // The eager part's first row is gone — the cache seed was
                        // replaced by the server window, a jump loaded an
                        // "around" window, or it was deleted. Re-pin the anchor
                        // to the row that now starts the eager part, so the split
                        // stays where it is instead of jumping — never on a send
                        // of ours that isn't confirmed (see pinEagerToNewest).
                        if let anchor = eagerAnchor,
                           !store.messages.contains(where: { $0.id == anchor.id }) {
                            pinEagerAnchor(at: Self.seamKeepingUnsent(
                                lazySplitIndex(in: store.messages), in: store.messages))
                        }
                        // 1. This open hasn't landed yet — a cold open, where the
                        //    rows arrive after onAppear. Land now.
                        if landedChannelId != channel.id {
                            landInitial(proxy)
                            return
                        }
                        // A page of NEWER history went in below a gapped
                        // window's bottom (pageNewerIn holds the reader's place
                        // across it). Not an arrival: nothing to follow, count
                        // or treat as our own send.
                        if scrollClock.pagingNewer { return }
                        // An APPEND grows the list AND moves the tail. Requiring
                        // both is what keeps a PREPEND (older page paged in:
                        // count grows, newest id unchanged) from being followed
                        // to the bottom — that case is owned by the anchor
                        // restore below.
                        let appended = new.count > old.count && new.lastId != old.lastId
                        // A long session's live appends grow the eager part.
                        if appended { boundEagerPart() }
                        let ownSend = appended && store.messages.last.map(sentJustNow) == true
                        // 2. The user's own send always lands on what they just
                        //    sent, and it ENDS a divider landing — they've engaged
                        //    with the bottom of the conversation.
                        if ownSend {
                            landing = .bottom
                            scrollToBottom(proxy, farUp: viewportAboveNewestRows(), reason: "own send")
                            return
                        }
                        // 3. Still inside the open settle window. The cache-seeded
                        //    rows were just REPLACED by the fresh latest window —
                        //    often the same count with a different tail, which the
                        //    old count-only key could not see at all — so the
                        //    current offset is meaningless. Re-apply the landing
                        //    rather than treating the swap as an append. (Yields
                        //    to a jump/prepend anchor, which owns the position —
                        //    same guard the height-growth re-pin uses.)
                        //    Not for a reader who has scrolled away from it since
                        //    (settlingAfterOpen): a message arriving in the first
                        //    1.5s took them back down. One still at the bottom of
                        //    a BOTTOM landing keeps it; one who left the divider
                        //    for the bottom is followed (4), not taken back up to
                        //    the divider.
                        if settlingAfterOpen || (stickToBottomOnGrow && isNearBottom && landing == .bottom),
                           store.pendingScrollAnchorId == nil {
                            applyLanding(proxy, reason: "window swap")
                            return
                        }
                        // 4. Steady state: follow an APPEND only while the user is
                        //    near the bottom. If they've scrolled up to read
                        //    history, do NOTHING — an incoming message must not
                        //    yank them down (the unread divider handles catch-up),
                        //    and a deletion (count shrink) never scrolls. What
                        //    arrived is counted on the jump button instead.
                        if appended, isNearBottom {
                            // Off a row a jump left at the bottom: no hold may
                            // bring the list back up to it.
                            scrollClock.endJumpHold()
                            scrollClock.noteAnimatedScroll()
                            renderProbe.log("scrollTo bottom (follow append, animated)")
                            withAnimation(.easeOut(duration: 0.2)) {
                                proxy.scrollTo(bottomAnchor, anchor: .bottom)
                            }
                        } else if appended {
                            newBelowCount += incomingCount(after: old.lastId)
                        }
                    }
                    // The open window was REPLACED by the conversation's latest
                    // page (Jump to present, a send from a gapped window, a
                    // catch-up that couldn't merge): the old offset means
                    // nothing against the new rows. Land at the bottom.
                    .onChange(of: store.presentWindowToken) { _, _ in
                        landAtPresent(proxy)
                    }
                    .onChange(of: store.pendingScrollAnchorId) { _, anchor in
                        // Cleared: the restore below has finished, which is one of
                        // the moments a still-near-top list may page again — and a
                        // jump that landed at a gapped window's bottom may page
                        // newer rows in.
                        guard let anchor else {
                            maybeLoadOlder()
                            if isNearBottom { pageNewerIn() }
                            return
                        }
                        restoreAnchor(anchor, proxy)
                    }
                    // Paging is state-driven, not edge-driven: re-check whenever
                    // something that could have blocked the last attempt changes.
                    // (An edge-only trigger could swallow its one crossing while,
                    // say, the first 0.6s guard was still up, and never fire again
                    // in a chat too short to scroll away from the top.)
                    .onChange(of: didInitialScroll) { _, _ in
                        maybeLoadOlder()
                        if isNearBottom { pageNewerIn() }
                    }
                    .onChange(of: store.loadingMessages) { _, _ in
                        maybeLoadOlder()
                        if isNearBottom { pageNewerIn() }
                    }
                    .onChange(of: store.loadingOlder) { _, loading in
                        if !loading, let from = scrollClock.prependFromId {
                            olderRequestBroughtNothing(from: from)
                        }
                        maybeLoadOlder()
                    }
                    .onChange(of: chatDiagnostics, initial: true) { _, on in
                        renderProbe.enabled = on
                    }
                    .onAppear {
                        // A fresh open: nothing has landed for this channel yet.
                        // (Both hosts key the page on the route — MainView
                        // `.id(routeKey)` — so this fires once per channel open,
                        // and again only when the overlay's Rebuild recreates
                        // the scroll view.)
                        landedChannelId = nil
                        landing = nil
                        renderProbe.markOpened()
                        renderProbe.log("appear msgs:\(store.messages.count) nonce:\(listNonce)"
                                        + (forceLazyList ? " lazy-only" : ""))
                        // A fresh open lands at, or a screenful above, the bottom,
                        // so seed the gate open; the geometry pass closes it as soon
                        // as the user scrolls up into history.
                        isNearBottom = true
                        newBelowCount = 0
                        scrollClock.resetForOpen()
                        // Re-apply the landing as late-sizing content settles
                        // (see stickToBottomOnGrow + contentHeightChanged).
                        stickToBottomOnGrow = true
                        // Rows are usually ALREADY present here: openChannel seeds
                        // them synchronously from the message cache. Land on the
                        // next runloop turn, once that seed has happened and the
                        // rows have laid out. If the cache was empty this is a
                        // no-op and the ListKey change above lands it.
                        //
                        // First, an anchor that was set while this list was NOT
                        // on screen. selectedChannel outlives its list (Mentions
                        // keeps it, on both layouts), so an older page can land,
                        // or a notification into the selected channel can set a
                        // jump, with no list to restore it. onChange only sees
                        // changes made while the view exists, so it never fires
                        // for such an anchor, and it would sit there blocking
                        // paging and every re-landing for the whole open. Only
                        // one still unchanged a turn later is taken over here
                        // (an anchor from another channel is cleared by
                        // openChannel; a new one goes through onChange).
                        let anchorAtAppear = store.pendingScrollAnchorId
                        DispatchQueue.main.async {
                            if let anchor = anchorAtAppear, store.pendingScrollAnchorId == anchor {
                                if store.messages.contains(where: { $0.id == anchor }) {
                                    restoreAnchor(anchor, proxy)
                                } else {
                                    // Nothing to scroll to: land as usual.
                                    store.pendingScrollAnchorId = nil
                                }
                            }
                            landInitial(proxy)
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
                            didInitialScroll = true
                        }
                        // Close the stick-to-bottom window. Long enough to cover
                        // an embed/E2EE decrypt and a typical photo load, short
                        // enough not to fight deliberate scrolling.
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                            stickToBottomOnGrow = false
                            // A divider landing that turned out to be at the
                            // bottom — on the last screen, so the list never
                            // moved — closed the gate for nothing (landInitial).
                            reopenGateIfAtBottom("open settled")
                        }
                    }
                    // (The keyboard re-pin that used to live here, on
                    // keyboardWillShow, is now one case of the visible-area
                    // shrink re-pin — see visibleAreaShrank. It covered only
                    // the keyboard, and keyed on `composerFocused`, which the
                    // text view bridge sets a runloop turn late.)
                    //
                    // Jump-to-newest, pinned to the bottom-right of the message
                    // list. LAST in the chain on purpose, after every measurement
                    // above, so nothing it draws is counted as list content.
                    //
                    // Anchoring it to the ScrollView (rather than to the
                    // composer's safeAreaInset) is what makes it track the
                    // composer for free: a reply bar, attachment chips or the
                    // keyboard all grow the bottom inset, the list shrinks, and
                    // the button rides up with it — no height measurement.
                    .overlay(alignment: .bottomTrailing) {
                        // REUSES the near-bottom gate the incoming-message
                        // auto-scroll already owns (`isNearBottom`) instead of
                        // adding a second threshold that could disagree with it:
                        // "new messages won't pull the list down" and "show the
                        // jump button" are the same state, and they must never be
                        // true separately.
                        //
                        // A plain `if` — no opacity fade, no `.transition`. At
                        // the bottom the button must be ABSENT from the
                        // hierarchy, not invisible: a faded-out/transitioning
                        // view can linger as a hit-test region, and this one
                        // hovers 2pt above the send button.
                        //
                        // A gapped window (one around an older message) keeps
                        // it even at its bottom, as "Jump to present": that
                        // bottom isn't the conversation's.
                        //
                        // Not while a jump settles (jumpSettling): the gate is
                        // shut by hand then, wherever the jump ends.
                        if awayFromEnd || store.openWindowIsGapped {
                            jumpToLatestButton { jumpToLatest(proxy) }
                        }
                    }
                    .overlay(alignment: .topLeading) {
                        if chatDiagnostics {
                            ChatDiagnosticsHUD(
                                snapshot: { diagnosticsSnapshot(fullLog: false) },
                                copyText: { diagnosticsSnapshot(fullLog: true) },
                                probes: [
                                    ("Drag", {
                                        // A REAL multi-frame scroll: up 120pt with
                                        // UIKit's own animation, then back 0.6s
                                        // later. The old probe moved 1pt and back in
                                        // the same pass, which nothing ever saw.
                                        renderProbe.lastProbe = "drag " + (renderProbe.dragUIKit?() ?? "no hook")
                                        renderProbe.log(renderProbe.lastProbe)
                                    }),
                                    ("Bottom", {
                                        renderProbe.lastProbe = "bottom"
                                        renderProbe.log("probe: scrollTo bottom")
                                        proxy.scrollTo(bottomAnchor, anchor: .bottom)
                                    }),
                                    ("Tint", {
                                        tintContent.toggle()
                                        renderProbe.lastProbe = tintContent ? "tint on" : "tint off"
                                        renderProbe.log("probe: " + renderProbe.lastProbe)
                                    }),
                                    ("Rebuild", {
                                        renderProbe.lastProbe = "rebuild"
                                        renderProbe.log("probe: rebuild → nonce \(listNonce + 1)")
                                        listNonce += 1
                                    }),
                                ]
                            )
                        }
                    }
                    .id(listNonce)
                }
                .background(Theme.bg1.opacity(0.9))
            }
        }
        .background(Theme.bg1.opacity(0.9))
        .onAppear {
            store.openChannel(channel)
            // Restore whatever was half-typed here. Only when the composer is
            // empty, so a draft can't clobber text the user is already entering
            // (this fires again on returning from a sheet).
            if draft.isEmpty { draft = Self.loadDraft(channel.id) }
            takePendingShare()
        }
        // A share can arrive while this conversation is already open.
        .onChange(of: store.pendingShare?.id) { _, _ in takePendingShare() }
        // …or while a rail page covers it (compact): openFromPush uncovers the
        // list after the share was set, and the cover's dismissal isn't
        // guaranteed to fire onAppear here again.
        .onChange(of: store.railPage) { _, page in
            if page == nil { takePendingShare() }
        }
        // Persist on every keystroke rather than on disappear: the app can be
        // killed from the switcher without any teardown callback running, which
        // is exactly the "closed the app" case this is meant to survive.
        .onChange(of: draft) { _, text in Self.saveDraft(text, for: channel.id) }
        // Swipe-back is handled at the navigation container (MainView.compactNav)
        // so the page can follow the finger and reveal the screen behind it.
        // `spacing: 0` is load-bearing, not tidying. Without it SwiftUI
        // inserts its DEFAULT 8pt between the ScrollView and the inset, so
        // the list's bottom edge stops 8pt short of the composer's top
        // hairline — dead band nobody drew, and it silently turned the
        // jump-to-newest button's 2pt gap into a measured 10pt.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !isLocked { composer }
        }
        .sheet(isPresented: $showEnableSheet) {
            EnableE2EESheet(channel: channel)
        }
        .sheet(isPresented: $showDmSettings) {
            DmSettingsSheet(channel: channel)
        }
        .sheet(isPresented: $showPetCard) {
            ZekkPetCardSheet(channel: channel)
        }
    }

    /// The Zekk Pet bar under a 1:1 DM's header (adopt / waiting / invited),
    /// unless dismissed for this session.
    private var petBanner: ZekkPet.Banner? {
        guard let banner = ZekkPet.banner(store.petState(for: channel), selfId: store.currentUserId,
                                          peerName: store.dmDisplayTitle(channel)),
              !store.isPetBannerDismissed(channel.id, banner.kind) else { return nil }
        return banner
    }

    // MARK: The list

    /// The chat's messages. ChatList measures every row before it gets its
    /// place, so nothing that loads, arrives, grows or goes moves what the
    /// reader is looking at.
    private var messageList: some View {
        let ch = channel
        // The page is drawn once before openChannel makes this the open chat
        // (it runs as the page appears), and again while it leaves and another
        // one is open: the store's rows are that chat's then.
        let open = store.selectedChannel?.id
        let ours = store.messages.first.map { $0.channelId == ch.id } ?? (open == nil || open == ch.id)
        let rows = ours ? store.messages : []
        let memo = resolvedRows(rows, channel: ch)
        let state = ChatListState(
            items: memo.items,
            opensAt: ch.isDM ? nil : store.unreadBoundaryId.flatMap(unreadLandingId),
            spot: store.spotToShow,
            remembered: !store.openFromServer,
            gapped: store.openWindowIsGapped,
            present: store.presentWindowToken,
            jump: store.pendingScrollAnchorId.map {
                ChatListJump(id: $0, centered: store.pendingScrollAnchorCentered)
            },
            hasOlder: store.hasMoreMessages,
            loading: store.loadingMessages || store.loadingOlder || store.loadingNewer,
            // Our own message ends the list: closer to the composer
            // (receiptDrop). The band the numbers there are measured with has
            // the rows' spacing above it.
            roomBelow: Self.bottomSentinelHeight + ChatColumn.gap
                - (ownMessageEndsList(rows, channel: ch) ? Self.receiptDrop : 0))
        let calls = ChatListCalls(
            place: { listPlace = $0 },
            jumped: { store.finishJump(to: $0.id) },
            stands: { store.noteSpot($0, in: ch.id) },
            older: { await store.pageOlder(in: ch.id) },
            newer: { await store.pageNewer(in: ch.id) })
        listHandle.log = chatDiagnostics ? { [renderProbe] in renderProbe.log($0) } : nil
        return ChatList(state: ours ? state : nil, calls: calls,
                        handle: listHandle, tint: Theme.accent) { n in
            let flags = memo.flags[n]
            return ChatRow(
                above: ChatRow.Above(
                    date: flags.dateDivider ? dateDividerLabel(rows[n].createdAt) : nil,
                    unread: flags.unreadDivider,
                    header: flags.header),
                data: rowData(for: rows[n], showHeader: flags.header, anchors: memo.anchors, channel: ch),
                store: store,
                session: session)
        }
        .overlay(alignment: store.openFromServer ? .bottom : .top) {
            if open == ch.id, rows.isEmpty {
                if store.openFromServer {
                    emptyState.padding(.horizontal, 16).padding(.bottom, Self.bottomSentinelHeight)
                } else {
                    ProgressView().tint(Theme.accent).padding(.top, 32)
                }
            }
        }
        // The jump button rides on the list's lower edge, which is the
        // composer's upper one: a reply bar, attachment chips or the keyboard
        // carry it along. A plain `if`, without a transition: at the end it has
        // to be gone from the hierarchy, not invisible, for it hovers 2pt
        // above the send button and would take its taps.
        .overlay(alignment: .bottomTrailing) {
            if awayFromEnd || store.openWindowIsGapped {
                jumpToLatestButton {
                    // (The end of a window that stops short isn't the chat's:
                    // the newest rows come in instead.)
                    let gapped = store.openWindowIsGapped
                    store.headForPresent()
                    if !gapped { listHandle.goToEnd() }
                }
            }
        }
        .overlay(alignment: .topLeading) {
            if chatDiagnostics {
                ChatDiagnosticsHUD(
                    snapshot: { listDiagnostics(fullLog: false) },
                    copyText: { listDiagnostics(fullLog: true) },
                    probes: [
                        ("Bottom", { listHandle.goToEnd() }),
                        ("Rebuild", { listNonce += 1 }),
                    ])
            }
        }
        .onChange(of: chatDiagnostics, initial: true) { _, on in
            renderProbe.enabled = on
            renderProbe.markOpened()
        }
        .id(listNonce)
    }

    /// The reader is up in the history: the jump button shows.
    private var awayFromEnd: Bool {
        oldMessageList ? !isNearBottom && !jumpSettling : !listPlace.atEnd
    }

    /// What the rows share, worked out again only when the messages change.
    private func resolvedRows(_ rows: [Message], channel ch: Channel) -> RowMemo.Pass {
        rowMemo.resolve(
            RowMemo.Key(version: store.messagesVersion, count: rows.count,
                        lastId: rows.last?.id,
                        unreadBoundary: store.unreadBoundaryId,
                        selfId: store.currentUserId,
                        // No receipt in a gapped window (dmReceiptAnchors).
                        receipts: ch.type == "dm" && !store.openWindowIsGapped,
                        minute: Int(Date().timeIntervalSince1970 / 60)),
            rows: rows,
            items: {
                rows.map {
                    ChatListItem(id: $0.id, placeholder: $0.nonce,
                                 incoming: isIncoming($0), sentHere: sentJustNow($0))
                }
            },
            flags: { rowFlags(for: rows) },
            anchors: { dmReceiptAnchors(in: rows, channel: ch) })
    }

    /// The diagnostics overlay's text.
    private func listDiagnostics(fullLog: Bool) -> String {
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"
        let events = fullLog ? renderProbe.events : Array(renderProbe.events.suffix(8))
        return """
        iOS \(UIDevice.current.systemVersion) · \(Self.deviceModel) · build \(build) · new list
        ch …\(channel.id.suffix(4)) \(channel.isDM ? "dm" : "guild") e2ee:\(channel.isE2EE) locked:\(isLocked)
        \(listHandle.state())
        t+\(String(format: "%.1f", Date().timeIntervalSince(renderProbe.openedAt)))s
        \(events.joined(separator: "\n"))
        """
    }

    // MARK: Open landing

    /// Choose and perform this channel's initial landing — ONCE per open,
    /// keyed on channel identity.
    ///
    /// Safe to call from every trigger; the `landedChannelId` guard makes the
    /// extra calls free. That is what lets one routine cover both a
    /// cache-seeded open (rows already resident at `onAppear`) and a cold open
    /// (rows arrive later, via the ListKey change) without either path needing
    /// its own speculative scroll.
    private func landInitial(_ proxy: ScrollViewProxy) {
        guard landedChannelId != channel.id else { return }
        // A deep link / jump anchor owns the position. Mark the open as landed
        // so nothing later fights it, and leave `landing` nil so the settle
        // window is a no-op.
        if store.pendingScrollAnchorId != nil {
            landedChannelId = channel.id
            landing = nil
            pinEagerToNewest()
            renderProbe.log("land: a jump anchor owns the position")
            return
        }
        // Nothing to land on yet — a later trigger will call back.
        guard !store.messages.isEmpty else { return }

        landedChannelId = channel.id
        // The rows this open lands in are the eager part (see eagerRowCount).
        pinEagerToNewest()
        if !channel.isDM, let boundary = store.unreadBoundaryId,
           unreadLandingId(boundary) != nil {
            // Guild channels with unread → land on the divider. DMs always land
            // at the very bottom (iMessage-style: the newest message is what you
            // want to see on open).
            //
            // Landing mid-history: close the near-bottom gate — if the divider is
            // in fact close to the bottom, the geometry pass reopens it (or, if
            // the list never moved, the check once the landing has been
            // applied, and again as the open settles — reopenGateIfAtBottom).
            if isNearBottom { jumpSettling = true }
            isNearBottom = false
            landing = .unread(boundary)
            // After applyLanding's second pass (next turn) has been applied.
            DispatchQueue.main.async {
                DispatchQueue.main.async {
                    reopenGateIfAtBottom("divider landing")
                    jumpSettling = false
                }
            }
        } else {
            landing = .bottom
        }
        renderProbe.log("land \(landing == .bottom ? "bottom" : "unread") msgs:\(store.messages.count)")
        applyLanding(proxy, reason: "open")
    }

    /// Scroll to `store.pendingScrollAnchorId` and consume it: a jump target
    /// (mention, notification, reply quote) or the row that was at the top
    /// before an older page was prepended.
    private func restoreAnchor(_ anchor: String, _ proxy: ScrollViewProxy) {
        // An older page this view asked for has gone in above the reader.
        if anchor == scrollClock.prependFromId {
            scrollClock.prependFromId = nil
            holdPlaceForPrepend(proxy)
            return
        }
        // A jump that comes in mid-fling (the reader flicked while the window
        // around the row was fetched, or tapped a notification into this
        // chat): stop the fling first. SwiftUI ignores a programmatic scroll
        // while the list decelerates, so neither restore took, the fling's
        // next frame let go of the row's hold, and the reader was left
        // mid-fling, never taken to the row. Before the holds below, so the
        // stop's own frame, which can still read as the fling's, can't end
        // this jump's; the restore on the next turn lands once the stop has
        // taken, as the jump button's scroll does (jumpToLatest).
        scrollClock.stopDeceleration()
        // Anchored jumps (deep links, reply quotes) land mid-history — close
        // the near-bottom gate so an incoming message can't yank the user off
        // the anchor. If the anchor is in fact near the bottom, the geometry
        // pass reopens the gate on the next frame — and when the jump doesn't
        // move the list at all, which that pass can't see, the check once it
        // has settled does (reopenGateIfAtBottom). The jump button, if hidden
        // as the jump begins, waits for that check (jumpSettling); one already
        // showing stays.
        if isNearBottom { jumpSettling = true }
        isNearBottom = false
        // No older page goes in above the row until the reader scrolls up
        // to it (ScrollClock.pagingHeldForJump).
        if !scrollClock.pagingHeldForJump {
            renderProbe.log("older paging held until the reader scrolls up (jump)")
        }
        scrollClock.holdPagingForJump()
        // This jump's hold, told apart from a later jump's
        // (pageAgainAfterJumpAtTop).
        let jump = scrollClock.jumpGeneration
        // The anchor now owns the position: retire this open's
        // landing so the settle window can't drag the user back
        // off the message they jumped to once the anchor clears,
        // and end a jump-button pin that would.
        landing = nil
        scrollClock.cancelPin()
        landedChannelId = channel.id
        // When this jump is the open's landing (its target set before the
        // list showed, so landInitial won't run): the seam is pinned as any
        // landing's is. Left floating, it moves a row with every arrival,
        // and a move that leaves the eager part's height as it was is never
        // measured (eagerTailFirstId), holding every drop of history back.
        if eagerAnchor == nil { pinEagerToNewest() }
        // A reply quote lands its original CENTRED, with context on both
        // sides (and the highlight); mentions and notifications land theirs
        // at the top.
        let centered = store.pendingScrollAnchorCentered
        let point: UnitPoint = centered ? .center : .top
        // And held there while the rows around it size (ScrollClock.heldJump)
        // — not for VoiceOver or Switch Control (assistiveScrolling): nothing
        // sees their scroll away from the row, so each row that sized in the
        // hold's 5s pulled them back to it. A held row before this one's is
        // let go: it isn't where this jump put the reader.
        if assistiveScrolling {
            scrollClock.endJumpHold()
        } else {
            scrollClock.holdJumpTarget(anchor, at: point, for: Self.heldJumpDuration)
        }
        // A jump target older than the eager part — an "around"
        // window loaded in FRONT of the rows already here (a
        // mention, a notification into older history), or a loaded
        // reply original up in the paged-in history — would
        // sit in the lazy stack, where a programmatic scroll can
        // land on rows that were never built: the black-chat
        // failure the eager part exists to avoid. Pull the eager
        // part back to take it in, with some context above, and
        // scroll only once that render has happened.
        var targetMadeEager = false
        if !forceLazyList,
           let target = store.messages.firstIndex(where: { $0.id == anchor }),
           target < lazySplitIndex(in: store.messages) {
            pinEagerAnchor(at: target - Self.unreadLandingMaxRowsBack)
            targetMadeEager = true
        }
        renderProbe.log("scrollTo …\(anchor.suffix(4)) \(centered ? "centre" : "top") (jump)"
                        + (targetMadeEager ? " after making it eager" : ""))
        let restore = { withAnimation(.none) { proxy.scrollTo(anchor, anchor: point) } }
        let consume = {
            store.pendingScrollAnchorCentered = false
            store.pendingScrollAnchorId = nil
            // Once the last restore has been applied (the next turn): a jump
            // that ended at the bottom — often one that didn't move the list —
            // reopens the gate, and the button, held back until now, stays
            // away; one that ended up in history shows it from here on.
            DispatchQueue.main.async {
                reopenGateIfAtBottom("jump settled")
                jumpSettling = false
                scrollClock.noteJumpSettled()
                pageAgainAfterJumpAtTop(jump)
            }
        }
        // Two-phase restore: once synchronously (limits the
        // visible flash), then again on the next runloop turn
        // AFTER the freshly-inserted rows have actually laid
        // out — scrolling only in the same transaction that
        // inserted them targets unmeasured rows and produced the
        // exact lurch this exists to prevent. When the target was
        // just moved into the eager part, it doesn't exist as an
        // eager row until the next render, so both passes wait.
        if !targetMadeEager { restore() }
        DispatchQueue.main.async {
            restore()
            if targetMadeEager {
                DispatchQueue.main.async {
                    restore()
                    consume()
                }
            } else {
                consume()
            }
        }
    }

    /// VoiceOver or Switch Control is running. Their scrolls set none of
    /// UIKit's tracking, dragging or decelerating flags (and iOS 17 has no
    /// scroll phase), so nothing here can tell such a scroll is the reader's.
    /// Voice Control's scrolls are the same, but it has no public flag that
    /// says it is running, so it can't be asked about.
    private var assistiveScrolling: Bool {
        UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning
    }

    /// A jump that settled at the top of the loaded rows, or within a turn
    /// (ScrollClock.turnBackUp) of it, with VoiceOver or Switch Control on:
    /// nothing they can do lets go of the older paging held for it. Every
    /// scroll up that lets it go but a finger's pull needs the list taken a
    /// turn above where the jump settled, and nothing goes above the top: the
    /// spinner stayed there and no page came until they went back to the
    /// bottom. Once the row has had the hold's time on screen, this jump's
    /// hold goes (a later jump's stays). A page is asked for only while this
    /// list is on screen: the check can outlive the chat, and paging asks
    /// for whichever conversation is open.
    private func pageAgainAfterJumpAtTop(_ jump: Int) {
        guard assistiveScrolling, scrollClock.jumpGeneration == jump, scrollClock.pagingHeldForJump,
              let fromTop = scrollClock.distanceFromTop(), fromTop <= ScrollClock.turnBackUp else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.heldJumpDuration) {
            guard scrollClock.jumpGeneration == jump, scrollClock.releaseJumpPagingHold() else { return }
            renderProbe.log("paging goes again (jump settled at the top, assistive)")
            if scrollClock.distanceFromTop() != nil { maybeLoadOlder() }
        }
    }

    /// An older page this view asked for has just gone in above the reader
    /// (this runs in the update that inserted it, before its layout).
    ///
    /// No `scrollTo` at all. The old restore scrolled the previous top row to
    /// the TOP of the screen — but paging starts while that row is still up
    /// to a lookahead above the screen, so every page yanked the reader up
    /// by as much (600pt then), and a programmatic scroll stops a fling dead:
    /// the "lag spike" every page while flicking up. `.defaultScrollAnchor
    /// (.bottom)` already keeps the visible rows where they are when content
    /// grows above them. Where it doesn't (iOS 27 is reported to snap on a
    /// prepend), the shift is measured on the backing UIScrollView and only
    /// that is corrected, through its contentOffset — which a decelerating
    /// fling carries on from.
    private func holdPlaceForPrepend(_ proxy: ScrollViewProxy) {
        // `landing` and the near-bottom gate are left alone (the old restore
        // cleared both). A bottom landing is what holds the bottom once the
        // reader comes back down to it — cleared, content that sized at the
        // bottom afterwards no longer re-pinned, for the rest of the open. A
        // divider landing only acts inside the open's settle window, where a
        // page can now go in on its own (the lookahead reaches the top of a
        // 50-row window), and must keep the divider in place there.
        //
        // At, or heading for, the bottom: a short conversation whose top was
        // already in reach, or a page that landed after a jump-button tap.
        // Nothing to hold but the bottom.
        if isNearBottom || scrollClock.pinActive() {
            let pinned = !isNearBottom
            renderProbe.log(pinned ? "older page arrived during a jump to the bottom; dropped"
                                   : "older page arrived; kept the bottom")
            // Built with the newest rows rather than estimated above them
            // (the newest rows were short enough for the page to be asked for
            // from the bottom). Unbuilt rows above a reader at the bottom eat
            // their first flick up: SwiftUI re-makes the estimate as those
            // rows are built, by about as far as the list moves — measured,
            // −3,316pt during a fling up, which ended back at the bottom.
            // Within two pages of rows: boundEagerPart's own limit.
            let madeEager = !pinned && store.messages.count <= 2 * Self.eagerRowCount
            if madeEager { pinEagerAnchor(at: 0) }
            DispatchQueue.main.async {
                store.pendingScrollAnchorId = nil
                // Content grew while the anchor was pending, which the resize
                // hold skips: finish the trip to the bottom.
                if pinned, landing == .bottom { applyLanding(proxy, reason: "older page landed while pinned") }
                // Left lazy above the newest rows instead (more of them): the
                // drop the rest at the bottom would make. Its retries may have
                // run out while the page was on its way (a slow fetch after
                // the jump button), and a page going in brings no rest.
                if !madeEager { trimAtBottom(proxy, waitFirst: pinned) }
            }
            return
        }
        let before = scrollClock.scrollMetrics()
        DispatchQueue.main.async {
            store.pendingScrollAnchorId = nil
            holdPlace(above: before)
        }
    }

    /// Correct what a page going in ABOVE the reader moved them by, once it
    /// has laid out: the visible rows should sit `grown` further down the
    /// content than before. `before` was read on the UIScrollView before the
    /// insert's layout, so its content size is the old one; if it wasn't (the
    /// layout had already run), `grown` reads 0 and nothing is touched — a
    /// missed correction, never a doubled one.
    private func holdPlace(above before: ScrollClock.Metrics?) {
        guard let before, let after = scrollClock.scrollMetrics() else {
            renderProbe.log("older page in; no scroll view to measure")
            return
        }
        let grown = after.contentHeight - before.contentHeight
        guard grown > 1 else {
            renderProbe.log("older page in; no growth measured (\(Int(grown))pt)")
            return
        }
        let target = before.offset + grown
        // Held: off by at most the fling's motion between the two readings.
        // Not held: off by about `grown`.
        let drift = after.offset - target
        if abs(drift) <= max(24, grown * 0.25) {
            renderProbe.log("older page in (+\(Int(grown))pt); place held")
            return
        }
        scrollClock.setOffset(target)
        renderProbe.log("older page in (+\(Int(grown))pt); corrected \(Int(-drift))pt")
    }

    /// The same for a page going in BELOW the reader (a gapped window's next
    /// newer page): the rows above the old end didn't move, so the offset
    /// should be what it was — unless the bottom anchor carried a reader who
    /// sat at the window's bottom down to the new bottom, through the whole
    /// page: the "forever scrolling" a gapped window used to do on its own.
    private func holdPlace(below before: ScrollClock.Metrics?) {
        guard let before, let after = scrollClock.scrollMetrics() else { return }
        let grown = after.contentHeight - before.contentHeight
        guard grown > 1 else { return }
        let drift = after.offset - before.offset
        if abs(drift) <= max(24, grown * 0.25) {
            renderProbe.log("newer page in (+\(Int(grown))pt); place held")
            return
        }
        scrollClock.setOffset(before.offset)
        renderProbe.log("newer page in (+\(Int(grown))pt); corrected \(Int(-drift))pt")
    }

    /// Re-apply this open's chosen landing. No-op before a landing has been
    /// chosen, and after a jump anchor has taken ownership of the position.
    /// `reason` only labels the diagnostics timeline.
    private func applyLanding(_ proxy: ScrollViewProxy, reason: String) {
        switch landing {
        case .bottom:
            renderProbe.log("scrollTo bottom (\(reason))")
            // No animation: animating here reads as the view "scrolling down to"
            // the newest message on every open, which is what we don't want.
            proxy.scrollTo(bottomAnchor, anchor: .bottom)
            // And again on the next runloop turn, once rows inserted in this
            // same transaction have been measured. The repeat is a no-op
            // whenever the first pass was already right, and it is the same
            // two-phase shape the prepend-anchor restore uses.
            DispatchQueue.main.async {
                guard landing == .bottom else { return }
                proxy.scrollTo(bottomAnchor, anchor: .bottom)
            }
        case .unread(let boundary):
            // Re-resolved against the CURRENT rows every time — see Landing.
            if let target = unreadLandingId(boundary) {
                renderProbe.log("scrollTo …\(target.suffix(4)) top (unread, \(reason))")
                proxy.scrollTo(target, anchor: .top)
            }
            DispatchQueue.main.async {
                guard case .unread(let b)? = landing, let target = unreadLandingId(b) else { return }
                proxy.scrollTo(target, anchor: .top)
            }
        case nil:
            break
        }
    }

    /// The content's laid-out height changed. Late-sizing content — webhook
    /// embeds, photos and attachments loading, client-side E2EE link previews —
    /// grows rows AFTER the landing and can push the chosen row off screen, so
    /// re-apply THE SAME landing on each change, in two cases:
    ///
    /// 1. `stickToBottomOnGrow`: the bounded window after an open. It covers a
    ///    DIVIDER landing too, where the divider, not the bottom, is the
    ///    position to hold.
    /// 2. Any time this open landed at the BOTTOM and the reader is still
    ///    there — or is being carried there by the jump button (its pin):
    ///    a row that sizes mid-trip moves the bottom the animation set out
    ///    for, and "only while already at the bottom" let it stop short and
    ///    stay there. Not time-bounded on purpose: a photo or an embed can
    ///    finish sizing well after the 1.5s window, and `isNearBottom` (not a
    ///    longer timer) is what proves the reader hasn't scrolled away.
    ///
    /// Both paths were written long ago but never ran: their input was a
    /// PreferenceKey that only ever delivered its default (see the measurements
    /// on the content container).
    private func contentHeightChanged(_ height: CGFloat, _ proxy: ScrollViewProxy) {
        let previous = renderProbe.contentHeight
        renderProbe.contentHeight = height
        renderProbe.log("content \(Int(previous))→\(Int(height))")
        // Content resizing under a moving reader — wherever they are — is
        // what listCameToRest looks at once they let go (iOS 17 has no scroll
        // phase to say when).
        if scrollClock.readerScrolling() { settleWhenReaderStops(proxy) }
        // A jump's row, held where the jump put it (ScrollClock.heldJump):
        // rows above it that size after the jump — an encrypted chat's
        // photos, as they decrypt — push it down, out of sight. Once the
        // jump's own restore is done (the anchor cleared), and only while
        // the gate is shut: a row the jump left at the bottom is the gate's
        // to keep, and the bottom anchor keeps it there.
        if landing == nil, !isNearBottom, store.pendingScrollAnchorId == nil,
           scrollClock.heldJump != nil {
            if scrollClock.readerMovesList() {
                // Theirs now (offsetChanged ends the hold on their first step;
                // this is for a resize that comes before it).
                scrollClock.endJumpHold()
            } else if !scrollClock.isAnimatingScroll, let held = scrollClock.jumpTargetToReapply() {
                renderProbe.log("scrollTo …\(held.id.suffix(4)) \(held.point == .center ? "centre" : "top") (jump row held)")
                // On the next turn: a scrollTo asked for from inside this
                // geometry callback can be kept back until the reader's next
                // touch, and would then pull them back to the row as they
                // scroll away from it (see visibleAreaShrank).
                DispatchQueue.main.async {
                    guard scrollClock.heldJump?.id == held.id, !scrollClock.readerMovesList(),
                          store.pendingScrollAnchorId == nil else { return }
                    scrollClock.ownOffsetWrite {
                        withAnimation(.none) { proxy.scrollTo(held.id, anchor: held.point) }
                    }
                }
            }
            return
        }
        let holdingBottom = landing == .bottom && (isNearBottom || scrollClock.pinActive())
        guard settlingAfterOpen || holdingBottom,
              store.pendingScrollAnchorId == nil else { return }
        // The READER is moving the list — a finger on it, or their fling. A
        // re-pin now would take the list out from under them, and the list's
        // height changes far more often than its rows do: rows paged in above
        // and not built since are only an estimate (the lazy stack), which
        // SwiftUI re-makes on any re-render of this view, 20–50pt at a time in
        // an encrypted DM full of photos. The gate's own flip as the reader
        // left the bottom is such a re-render, so every drag up from the
        // bottom re-pinned the list on its first frames, and the drag started
        // over from the bottom: "jumped to the bottom, now I can't scroll up".
        // Checked again once the list comes to rest (listCameToRest).
        if scrollClock.readerScrolling() {
            // A reader holding the list AT the bottom (the gate open, and the
            // scroll view — which doesn't have this resize yet — within the
            // slop): remember where, so the re-pin still goes ahead if they let
            // go there, even once this resize has taken the bottom away from
            // under them and the gate has shut.
            if landing == .bottom, isNearBottom, scrollClock.deferredAtBottom == nil,
               (scrollClock.distanceFromBottom() ?? .infinity) <= Self.nearBottomSlop {
                scrollClock.deferredAtBottom = scrollClock.scrollMetrics()
            }
            if !scrollClock.repinAfterReader {
                renderProbe.log("content resized while the reader scrolls; re-pin waits")
            }
            scrollClock.repinAfterReader = true
            settleWhenReaderStops(proxy)
            return
        }
        // An append, own send, shrink re-pin or jump-button tap has an
        // ANIMATED scroll to the bottom in flight, and its own new row is what
        // grew the content. A non-animated re-pin now would cut that animation
        // short and snap; it is already headed to the same place — but to
        // where the bottom WAS, so check once it has finished.
        guard !scrollClock.isAnimatingScroll else {
            repinWhenAnimationEnds(proxy)
            return
        }
        applyLanding(proxy, reason: "content resized")
    }

    /// One re-pin after the animated scroll in flight ends, for content that
    /// resized during it (see contentHeightChanged). Coalesced: however many
    /// resizes land mid-animation, one check follows it.
    private func repinWhenAnimationEnds(_ proxy: ScrollViewProxy) {
        guard !scrollClock.repinScheduled else { return }
        scrollClock.repinScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + scrollClock.animationRemaining + 0.02) {
            scrollClock.repinScheduled = false
            guard landing == .bottom || settlingAfterOpen,
                  isNearBottom || scrollClock.pinActive() || settlingAfterOpen,
                  store.pendingScrollAnchorId == nil,
                  !scrollClock.isAnimatingScroll else { return }
            // The reader took hold of the list as the animation ended: theirs
            // now (see contentHeightChanged) — re-pinned once they let go,
            // where they took hold (still at the bottom by the gate).
            if scrollClock.readerScrolling() {
                if landing == .bottom, isNearBottom, scrollClock.deferredAtBottom == nil {
                    scrollClock.deferredAtBottom = scrollClock.scrollMetrics()
                }
                scrollClock.repinAfterReader = true
                settleWhenReaderStops(proxy)
                return
            }
            applyLanding(proxy, reason: "content resized during a scroll")
        }
    }

    /// The list has come to rest after the reader moved it (or after any
    /// animated scroll): what was held back while it moved, settled now.
    /// Called when the scroll phase goes idle (iOS 18+) and by
    /// settleWhenReaderStops; idempotent, so both may.
    ///
    /// 1. The gate. While the reader moves the list, a reading of "at the
    ///    bottom" that the CONTENT caused (a row above them shrank) doesn't
    ///    open it (see nearBottomReading). If they did end up at the bottom,
    ///    it opens here.
    /// 2. The eager part's trim, held back while they moved it (boundEagerPart).
    /// 3. A resize re-pin passed over while they moved it (contentHeightChanged)
    ///    — for a reader who came to rest AT the bottom: the gate open, or let
    ///    go where they held the list at the bottom when it was passed over
    ///    (deferredAtBottom). That resize can take the bottom away from under
    ///    a finger resting there — the newest row growing by a reaction, a
    ///    link preview, a photo decrypting — and shut the gate, the reader not
    ///    having moved. One who let go up in history stays where they let go,
    ///    the open's settle window or not.
    /// 4. Back at the bottom with history paged in above: dropped
    ///    (trimAtBottom). And paging, held while a reader the history was
    ///    dropped above moved on (trimAbove), goes again.
    private func listCameToRest(_ proxy: ScrollViewProxy) {
        // A phase can report rest before UIKit's own flags clear (from inside
        // its end-of-drag callback), and the reader can take hold again: asked
        // once they have let go.
        if scrollClock.readerScrolling() {
            settleWhenReaderStops(proxy)
            return
        }
        if store.pendingScrollAnchorId == nil { reopenGateIfAtBottom("settled") }
        // The system scrolled the list up for the reader (an animated scroll
        // the scroll phase reported): older paging held for a jump is theirs
        // again.
        if scrollClock.systemScrollEnded() {
            renderProbe.log("paging goes again (scrolled up after a jump)")
            maybeLoadOlder()
        }
        let seamMoved = boundEagerPart()
        let mark = scrollClock.deferredAtBottom
        scrollClock.deferredAtBottom = nil
        var repinned = false
        if scrollClock.repinAfterReader {
            scrollClock.repinAfterReader = false
            // And still within a screen of the bottom: more than that coming
            // in below while they held on is the jump button's to offer.
            let withinScreen = scrollClock.distanceFromBottom().map {
                $0 <= scrollClock.viewportHeight
            } ?? false
            let stayed = withinScreen && (mark.flatMap { scrollClock.readerTravel(since: $0) }
                .map { $0 >= -Self.nearBottomSlop } ?? false)
            if landing == .bottom, isNearBottom || stayed,
               store.pendingScrollAnchorId == nil, !scrollClock.isAnimatingScroll {
                applyLanding(proxy, reason: "content resized while the reader scrolled")
                repinned = true
            }
        }
        // The seam just moved: the newest rows' height is measured again once
        // they have laid out, so the drop is asked after that.
        if isNearBottom || repinned { trimAtBottom(proxy, waitFirst: seamMoved) }
        if scrollClock.pagingHeldUntilRest {
            scrollClock.pagingHeldUntilRest = false
            renderProbe.log("paging goes again (at rest)")
            maybeLoadOlder()
        }
    }

    /// At rest at the bottom with history paged in above the newest rows:
    /// drop it (trimPagedHistory). Only while those rows reach past the
    /// paging lookahead: with the top in reach at once, a page would go
    /// straight back in, and the next rest would drop it again.
    ///
    /// Held up by something on its way — an animated scroll (the jump
    /// button's lands, and its rest comes, before its slack runs out), an
    /// older page, the eager part's seam just moved (`waitFirst`, or the
    /// newest rows' height not yet measured for the seam where it is now) —
    /// it is asked again once that should be done, a few times at most.
    /// Nothing else would ask: the list is at rest. One retry at a time: a
    /// new wait while one is pending gives it the larger of the two budgets.
    private func trimAtBottom(_ proxy: ScrollViewProxy, waitFirst: Bool = false, tries: Int = 4) {
        func again() {
            scrollClock.trimRetriesLeft = max(scrollClock.trimRetriesLeft, tries)
            guard scrollClock.trimRetriesLeft > 0, !scrollClock.trimRetryScheduled else { return }
            scrollClock.trimRetryScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + max(scrollClock.animationRemaining, 0.25) + 0.05) {
                scrollClock.trimRetryScheduled = false
                let left = scrollClock.trimRetriesLeft - 1
                scrollClock.trimRetriesLeft = 0
                // Moving the list again: their rest asks.
                guard left >= 0, !scrollClock.readerScrolling() else { return }
                if isNearBottom {
                    trimAtBottom(proxy, tries: left)
                } else if scrollClock.pinActive() {
                    // The jump button's trip, re-issued: not there yet.
                    trimAtBottom(proxy, waitFirst: true, tries: left)
                }
            }
        }
        // The newest rows' height is read for the seam as it is: moved since
        // their last layout (boundEagerPart, also from inside the gate's
        // reopening), it describes rows that aren't all eager any more.
        let rows = store.messages
        let split = lazySplitIndex(in: rows)
        let firstEager = split < rows.count ? rows[split].id : nil
        if waitFirst || scrollClock.eagerTailFirstId != firstEager {
            again()
            return
        }
        let lookahead = max(Self.olderLookaheadMin, Self.olderLookaheadScreens * scrollClock.viewportHeight)
        guard let eager = scrollClock.eagerTail,
              eager - scrollClock.viewportHeight > lookahead + Self.trimLookaheadMargin else { return }
        if trimPagedHistory(proxy, reason: "back at the bottom") { return }
        if scrollClock.isAnimatingScroll || olderPageOnItsWay || store.loadingOlder
            || store.pendingScrollAnchorId != nil {
            again()
        }
    }

    /// An older page this view asked for is still on its way: no history may
    /// be dropped until it has gone in — its restore has to find the rows it
    /// was fetched for, or it is taken for a jump (and the landing goes). One
    /// whose rows were replaced meanwhile can't land (the store drops it), so
    /// doesn't count, nor holds a drop back for the rest of the open.
    private var olderPageOnItsWay: Bool {
        guard let from = scrollClock.prependFromId else { return false }
        return store.loadingOlder || store.messages.first?.id == from
    }

    /// listCameToRest once the reader has let go of the list, polled on the
    /// backing scroll view's own flags: so it comes on iOS 17 too, which has
    /// no scroll phase, after a touch that never became a scroll, and
    /// whatever order the phase and UIKit's flags arrive in. Coalesced — one
    /// check at a time, which listCameToRest re-arms while the reader still
    /// holds the list.
    private func settleWhenReaderStops(_ proxy: ScrollViewProxy) {
        guard !scrollClock.restCheckScheduled else { return }
        scrollClock.restCheckScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            scrollClock.restCheckScheduled = false
            listCameToRest(proxy)
        }
    }

    /// How far past the paging lookahead the newest rows must reach for the
    /// rest at the bottom to drop the history above them (trimAtBottom).
    private static let trimLookaheadMargin: CGFloat = 400

    /// Drop the history paged in above the newest rows, keeping just those
    /// (the eager part), and land at the bottom: once the reader is back there
    /// at rest (trimAtBottom), or is taken there from far up in it
    /// (scrollToBottom: the jump button, their own send). Scrolling up pages
    /// it back in, the first page already on its way
    /// (AppStore.trimOpenHistory). Returns whether it did.
    ///
    /// Why: the older rows are a lazy stack, and with the list down among the
    /// newest rows below it SwiftUI re-estimates the ones it hasn't built
    /// since, by thousands of points at once in a DM full of photos, in step
    /// with the list's own movement: measured, the content end kept the same
    /// distance below a reader flinging toward it (~5,000pt more content per
    /// re-estimate), and above one dragging up from the bottom — neither got
    /// anywhere. Anything that moved the offset to follow it fed it more: the
    /// re-pin at the bottom, "jumped to the bottom, now I can't scroll up".
    /// With no lazy rows the list is all real heights.
    @discardableResult
    private func trimPagedHistory(_ proxy: ScrollViewProxy, reason: String) -> Bool {
        if case .unread? = landing { return false }
        let rows = store.messages
        let split = lazySplitIndex(in: rows)
        guard !forceLazyList, split > 0, split < rows.count,
              landedChannelId == channel.id,
              store.pendingScrollAnchorId == nil, !scrollClock.pagingNewer,
              !olderPageOnItsWay,
              !scrollClock.isAnimatingScroll, !scrollClock.readerScrolling(),
              // Removing a row rebuilds nothing else, but stops its clip.
              VoiceClipPlayer.playingCount == 0,
              store.trimOpenHistory(keepingFrom: rows[split].id, in: channel.id) else { return false }
        renderProbe.log("history above the newest \(rows.count - split) rows dropped (\(reason))")
        // In the update that renders the rows without it: the list never
        // draws the offset it had against content that is gone.
        renderProbe.log("scrollTo bottom (history dropped)")
        proxy.scrollTo(bottomAnchor, anchor: .bottom)
        DispatchQueue.main.async {
            guard !scrollClock.readerScrolling() else { return }
            proxy.scrollTo(bottomAnchor, anchor: .bottom)
        }
        return true
    }

    /// Drop the history paged in above the newest rows from above a reader
    /// moving down among them, a screen or more below it (ScrollClock's
    /// offsetChanged hands over `mark`, where they were then). Measured: once
    /// the older rows are behind such a reader, the next re-render re-makes
    /// their estimate — thousands of points at once, the offset left where it
    /// was — and the list jumps back up by about the distance the last fling
    /// covered, so a fling down never got anywhere. Gone before that can
    /// happen, nothing is left to re-estimate.
    ///
    /// Their place is held from `mark` (ScrollClock.trimHold): the backing
    /// scroll view gets it in the very pass that hands it the shorter
    /// content, so no frame is drawn against content that is gone, and a
    /// fling carries on from there. Paging waits until the list comes to rest
    /// (listCameToRest), or their finger takes it back up (ScrollClock's
    /// offsetChanged): the top of the rows left is close above them, and a
    /// page put back while they still move down would be behind them again.
    private func trimAbove(_ mark: ScrollClock.TrimMark, _ proxy: ScrollViewProxy) {
        let rows = store.messages
        let split = lazySplitIndex(in: rows)
        guard !forceLazyList, split > 0, split < rows.count,
              landedChannelId == channel.id,
              store.pendingScrollAnchorId == nil, !scrollClock.pagingNewer,
              !olderPageOnItsWay, !store.loadingOlder,
              !scrollClock.isAnimatingScroll, !scrollClock.pinActive(),
              // Still moving: the place is held for a moving reader only — at
              // rest SwiftUI holds it itself, and both would move it. One who
              // stopped since is left as they are; moving down again asks
              // again.
              scrollClock.readerScrolling(),
              // Removing a row rebuilds nothing else, but stops its clip.
              VoiceClipPlayer.playingCount == 0,
              let content = scrollClock.scrollMetrics()?.contentHeight,
              // The height being dropped is the content above these rows:
              // measured for the seam where it is (else the next step asks).
              scrollClock.eagerTailFirstId == rows[split].id,
              let eager = scrollClock.eagerTail else { return }
        scrollClock.armTrimHold(dropping: content - eager, from: mark)
        guard store.trimOpenHistory(keepingFrom: rows[split].id, in: channel.id) else {
            scrollClock.trimHold = nil
            return
        }
        renderProbe.log("history above the newest \(rows.count - split) rows dropped above the reader")
        scrollClock.pagingHeldUntilRest = true
        settleWhenReaderStops(proxy)
    }

    /// The visible area shrank from the bottom while the reader was AT the
    /// bottom: the keyboard, the composer growing a line, the reply bar,
    /// attachment chips, the voice recorder, the pet banner. SwiftUI keeps
    /// the offset, so the newest rows slid under the composer — and with
    /// them out of sight the gate closed, so the next incoming message
    /// landed out of sight too. Only the keyboard used to re-pin. Returns
    /// whether it did (NearBottomGeometry keeps the gate open if so).
    ///
    /// "Was at the bottom" is the reading from just BEFORE the shrink, which
    /// also keeps the old rule: replying to a message up in history (the
    /// reply bar plus the keyboard) leaves the reader where they are.
    @discardableResult
    private func visibleAreaShrank(by delta: CGFloat, _ proxy: ScrollViewProxy) -> Bool {
        guard landedChannelId == channel.id, store.pendingScrollAnchorId == nil else { return false }
        // Engaging with the bottom, like a send: retire a divider landing.
        landing = .bottom
        // The keyboard: travel with it rather than jump ahead of it.
        let animated = delta >= Self.keyboardSizedShrink
        if animated { scrollClock.noteAnimatedScroll(duration: 0.25) }
        renderProbe.log("viewport −\(Int(delta)); re-pin" + (animated ? " (animated)" : ""))
        // On the next turn, NOT from in here. This runs inside the scroll
        // geometry's own callback, after the frame's layout, and SwiftUI
        // doesn't perform a scrollTo asked for there: it keeps it, and
        // performs it the next time the scroll view updates — with nothing
        // else changing, the reader's next touch. Measured in the simulator
        // (iOS 26.5): the keyboard rose, the list stayed 311pt up with the
        // newest rows under the keyboard, and the reader's next drag UP began
        // by snapping the list to the bottom (0pt, no scroll of ours logged) —
        // "when I'm messaging and scroll up, it pushes me back down". The
        // keyboard re-pin this replaced (keyboardWillShow) was async too.
        let mark = scrollClock.scrollMetrics()
        DispatchQueue.main.async { repinAfterShrink(animated: animated, proxy) }
        checkShrinkRepin(since: mark, retry: true, proxy)
        return true
    }

    /// The shrink re-pin's scroll (visibleAreaShrank): not once the reader
    /// has taken hold of the list, nor over a jump that came meanwhile.
    private func repinAfterShrink(animated: Bool, _ proxy: ScrollViewProxy) {
        guard landing == .bottom, store.pendingScrollAnchorId == nil,
              !scrollClock.readerScrolling() else { return }
        if animated {
            withAnimation(.easeOut(duration: 0.25)) {
                proxy.scrollTo(bottomAnchor, anchor: .bottom)
            }
        } else {
            proxy.scrollTo(bottomAnchor, anchor: .bottom)
        }
    }

    /// The gate was kept open across the shrink on the strength of its
    /// re-pin (visibleAreaShrank). Should it not have arrived, the readings
    /// since then all said "not at the bottom" — no change for the gate to
    /// react to — and it would stay open while the reader scrolls away,
    /// letting the next message yank them. So check once the re-pin has had
    /// its time. Not there, and the list hasn't moved up since the shrink
    /// (`mark`: the reader hasn't taken it anywhere): once more, the keyboard
    /// settled by now. A scroll SwiftUI kept back is replaced by this one, so
    /// it can't go off at the reader's next touch. Still not there: the gate
    /// closes. The retry starts at the gate's own slop, not the tolerance: a
    /// small shrink (the composer's second line) whose re-pin was dropped
    /// leaves the list 19–24pt up, where it would stay, gate open.
    private func checkShrinkRepin(since mark: ScrollClock.Metrics?, retry: Bool, _ proxy: ScrollViewProxy) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            guard isNearBottom, !scrollClock.isAnimatingScroll,
                  let distance = scrollClock.distanceFromBottom(),
                  distance > Self.nearBottomSlop else { return }
            if retry, landing == .bottom, store.pendingScrollAnchorId == nil,
               !scrollClock.readerScrolling(),
               let mark, let travel = scrollClock.readerTravel(since: mark), travel >= -1 {
                renderProbe.log("re-pin didn't arrive (\(Int(distance.rounded()))pt up); again")
                scrollClock.noteAnimatedScroll()
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo(bottomAnchor, anchor: .bottom)
                }
                checkShrinkRepin(since: mark, retry: false, proxy)
                return
            }
            guard distance > Self.shrinkCheckTolerance else { return }
            setNearBottom(false, source: "shrink check")
        }
    }

    /// iOS 17's shrink re-pin, from the viewport's measured height (no scroll
    /// geometry there). The near-bottom reading may already have closed for
    /// the shrink itself by the time this runs — the order of the two
    /// geometry actions isn't defined — so "at the bottom" also counts if it
    /// was true a moment ago.
    private func viewportResized(from old: CGFloat, to new: CGFloat, _ proxy: ScrollViewProxy) {
        if #available(iOS 18.0, *) { return }
        guard old > 0, new < old - 0.5,
              isNearBottom || scrollClock.wasNearBottom(within: 0.25) else { return }
        visibleAreaShrank(by: old - new, proxy)
    }

    /// How many rows after `lastId` (the tail before an append) are someone
    /// else's message, or a webhook's (posted under its creator's name) —
    /// what an append adds to the jump button's count. 0 when `lastId` is
    /// gone: the rows were replaced, not appended to.
    private func incomingCount(after lastId: String?) -> Int {
        let rows = store.messages
        guard let lastId, let i = rows.lastIndex(where: { $0.id == lastId }) else { return 0 }
        return rows[(i + 1)...].reduce(0) { $0 + (isIncoming($1) ? 1 : 0) }
    }

    /// Someone else's message, or a webhook's. Quiet notices don't announce
    /// themselves anywhere else either.
    private func isIncoming(_ m: Message) -> Bool {
        guard let author = m.authorId ?? m.author?.id,
              !DisappearingTimer.isNotice(m), !ZekkPet.isNotice(m) else { return false }
        return author != store.currentUserId || m.webhookId != nil
    }

    /// Ours, and sent from this device: our placeholder, or a send echoing
    /// its nonce (a sticker, voice note or poll has no placeholder; fetched
    /// before its own answer it has no nonce either, so any row of ours counts
    /// while one is on its way). What we send from another device, a webhook's
    /// post and a scheduled message come under our name too, but nobody sent
    /// them here: they arrive like anyone's, and don't take a reader who is up
    /// in the history down with them.
    ///
    /// A Zekk Pet notice is its actor's, not its author's (web:
    /// appendScrollKind): the server's daily check posts 'asleep' / 'ran_away'
    /// under user A with no actor, which must not pull A down from history.
    private func sentJustNow(_ m: Message) -> Bool {
        guard let me = store.currentUserId else { return false }
        if ZekkPet.isNotice(m) { return m.metadata?.actorId == me }
        return (m.authorId ?? m.author?.id) == me && m.webhookId == nil
            && (m.sendState != nil
                || m.nonce.map(store.sentHere.contains) ?? (store.sendsWithoutPlaceholder > 0))
    }

    /// Land at the bottom of a window that just REPLACED the rows (see
    /// AppStore.presentWindowToken), and hold it there while it settles,
    /// as the jump button does. A jump anchor set in the same turn (a push
    /// tap for a message in the new window) owns the position instead.
    private func landAtPresent(_ proxy: ScrollViewProxy) {
        guard store.pendingScrollAnchorId == nil else { return }
        renderProbe.log("latest window in place of the rows; landing at the bottom")
        landing = .bottom
        newBelowCount = 0
        landedChannelId = channel.id
        pinEagerToNewest()
        pinToBottom(proxy)
        applyLanding(proxy, reason: "present")
    }

    /// Hold the list to the bottom for `jumpPinDuration` (see pinActive):
    /// while it holds, scroll there again at 0.3s and 0.7s if it isn't — one
    /// programmatic scroll is planned against a layout that is still partly
    /// estimated, rows that size during it move the target, and SwiftUI
    /// drops a programmatic scroll outright while a gesture owns the list
    /// (Apple DTS, forum 838588). When it ends, paging gets its turn: a
    /// near-top crossing that came while it held was refused (maybeLoadOlder)
    /// and won't come again on its own.
    private func pinToBottom(_ proxy: ScrollViewProxy) {
        scrollClock.pin(for: Self.jumpPinDuration)
        for delay in [0.3, 0.7] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                // Arrived — or was there all along, with the gate shut by
                // hand (see reopenGateIfAtBottom): a scroll to where the list
                // already is changes no reading, so nothing else would hide
                // the button.
                reopenGateIfAtBottom("jump button")
                guard landing == .bottom, scrollClock.pinActive(), !isNearBottom,
                      store.pendingScrollAnchorId == nil else { return }
                renderProbe.log("scrollTo bottom (pin re-issue +\(delay)s)")
                proxy.scrollTo(bottomAnchor, anchor: .bottom)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.jumpPinDuration + 0.05) {
            reopenGateIfAtBottom("jump button")
            maybeLoadOlder()
        }
    }

    /// Page the next NEWER batch into a gapped window, now that the reader
    /// has reached its bottom, holding their place while it goes in (see
    /// holdPlace(below:)). Without the hold, `.defaultScrollAnchor(.bottom)`
    /// can carry a reader sitting at the bottom along to the new bottom —
    /// and from there into the next page, and the next.
    private func pageNewerIn() {
        guard store.openWindowIsGapped, !store.loadingNewer, !store.loadingMessages,
              !scrollClock.pagingNewer, store.pendingScrollAnchorId == nil,
              landedChannelId == channel.id, didInitialScroll else { return }
        renderProbe.log("load newer (gapped window)")
        // The reader is at this window's bottom: a jump's row held above it
        // is behind them (holdPlace(below:) keeps their place now).
        scrollClock.endJumpHold()
        scrollClock.pagingNewer = true
        Task {
            guard await store.loadNewerMessages() else {
                scrollClock.pagingNewer = false
                return
            }
            // The rows went in during this same main-actor turn (the store's
            // load returns without another suspension), so the scroll view
            // still has the layout from before them.
            let before = scrollClock.scrollMetrics()
            DispatchQueue.main.async {
                // After the update that rendered them, whose ListKey change
                // read `pagingNewer` to skip treating them as arrivals.
                scrollClock.pagingNewer = false
                holdPlace(below: before)
            }
        }
    }

    /// Where the lazy part of the list ends and the eager part begins: rows
    /// before this index are lazy, rows from it on are built eagerly. See
    /// `eagerRowCount`. The staff A/B switch puts everything back in the lazy
    /// stack.
    private func lazySplitIndex(in rows: [Message]) -> Int {
        if forceLazyList { return rows.count }
        let byCount = max(0, rows.count - Self.eagerRowCount)
        guard let anchor = eagerAnchor else { return byCount }
        if let i = rows.firstIndex(where: { $0.id == anchor.id }) { return i }
        // The anchor row itself is gone (until the next row-count change
        // re-pins it): keep everything from its time on eager.
        return rows.firstIndex(where: { $0.createdAt >= anchor.createdAt }) ?? byCount
    }

    /// Pin the eager part to the newest `eagerRowCount` rows — or from the
    /// row before a send of ours that isn't confirmed (a failed one waiting
    /// for Retry, an upload) first among them or above them, while that keeps
    /// it within `eagerRowsKeepingUnsent` rows: a drop of history keeps from
    /// the seam and never goes past such a send, the row kept first included
    /// (AppStore.trimOpenHistory), so one there or among the lazy rows would
    /// turn every drop off for the rest of the open. Returns how many rows
    /// are eager now if the seam moved, nil if it stayed.
    @discardableResult
    private func pinEagerToNewest() -> Int? {
        let rows = store.messages
        let index = Self.seamKeepingUnsent(max(0, rows.count - Self.eagerRowCount), in: rows)
        let moved = !rows.isEmpty && index != lazySplitIndex(in: rows)
        pinEagerAnchor(at: index)
        return moved ? rows.count - index : nil
    }

    /// `index` as the eager part's first row — or the row before the first
    /// send of ours that isn't confirmed at or above it, while that keeps the
    /// eager part within `eagerRowsKeepingUnsent` rows (see pinEagerToNewest).
    private static func seamKeepingUnsent(_ index: Int, in rows: [Message]) -> Int {
        guard let unsent = rows.prefix(index + 1).firstIndex(where: { $0.sendState != nil }) else {
            return index
        }
        let from = max(0, unsent - 1)
        return rows.count - from <= eagerRowsKeepingUnsent ? from : index
    }

    /// Pin the eager part to start at `index` in the current rows.
    private func pinEagerAnchor(at index: Int) {
        let rows = store.messages
        guard !rows.isEmpty else {
            eagerAnchor = nil
            return
        }
        let row = rows[min(max(0, index), rows.count - 1)]
        eagerAnchor = EagerAnchor(id: row.id, createdAt: row.createdAt)
    }

    private func nearTopChanged(_ reading: NearTopReading) {
        nearTop = reading.near
        nearTopRows = reading.rows
        // In the class box: only paging reads it, and it must not re-render.
        scrollClock.topWithinScreen = reading.withinScreen
        // Scrolled away from the top: a page that came back empty last time may
        // be tried again the next time the top comes into reach.
        if !reading.near { scrollClock.stalledAtId = nil }
        maybeLoadOlder()
    }

    /// Page the next older batch in, when the top of the loaded history is
    /// within reach and nothing else owns the list right now.
    ///
    /// The only trigger for paging. It used to be two onAppear hooks — the
    /// top spinner, and every row within 10 of the oldest — and neither works
    /// for rows that are built eagerly: they "appear" the moment they are
    /// inserted, scrolled to or not. That would page on open (the first-0.6s
    /// guard aside), run away down every freshly prepended page, and fire
    /// again for the rows of a fresh server window landing after 0.6s.
    ///
    /// Called from every state change that can unblock it (see the onChange
    /// hooks next to the list), so a crossing swallowed by a guard is retried
    /// instead of lost.
    private func maybeLoadOlder() {
        if scrollClock.assistiveScrollUpReleasesJumpHold() {
            renderProbe.log("paging goes again (scrolled up after a jump, assistive)")
        }
        // `nearTopRows == count`: the reading must describe THESE rows. On a
        // slow cold open the first page arrives in the same update as
        // loadingMessages turning false, while `nearTop` is still the reading
        // of the loading spinner — which is at the top. Acting on it paged
        // history in right after landing at the bottom, and for a guild
        // channel's unread landing the prepend restore then dragged the reader
        // 35-50 rows up, off the "New messages" divider. The post-layout
        // reading of the new rows re-runs this with the true value.
        guard nearTop, nearTopRows == store.messages.count,
              landedChannelId == channel.id, didInitialScroll,
              store.hasMoreMessages,
              !store.loadingOlder, !store.loadingMessages,
              store.pendingScrollAnchorId == nil,
              // Asked already, its task not yet run (loadingOlder goes true
              // inside it): a second ask would take the page after it too,
              // which then lands as a jump.
              !olderPageOnItsWay,
              // Headed for the bottom (the jump button): a page going in now
              // would only move the bottom the trip is aiming for.
              !scrollClock.pinActive(),
              // History just dropped from above a reader moving down
              // (trimAbove): until they let go.
              !scrollClock.pagingHeldUntilRest,
              // A jump just landed: until the reader scrolls up (or is back
              // at the bottom). See ScrollClock.pagingHeldForJump.
              !scrollClock.pagingHeldForJump,
              let oldest = store.messages.first?.id,
              oldest != scrollClock.stalledAtId else { return }
        // The reading can be the one an older page's own layout left: taken
        // before the page's place was held (holdPlaceForPrepend moves the
        // offset down by the page on the next turn), it still says the top
        // is near, and the anchor clearing after the hold asks here before
        // the next reading comes. That took a second page at once on top of
        // every page that went in above a reader. The scroll view's offset
        // is current: past the lookahead and a screen more, the reading is
        // out of date, and the one the hold's move brings is on its way.
        if scrollClock.viewportHeight > 0, let fromTop = scrollClock.distanceFromTop(),
           fromTop > max(Self.olderLookaheadMin, Self.olderLookaheadScreens * scrollClock.viewportHeight)
                + scrollClock.viewportHeight {
            renderProbe.log("near-top reading out of date (\(Int(fromTop))pt from the top); no page")
            return
        }
        // A fling still decelerating with the top more than a screen away
        // (iOS 18+, where the phase is known): have the page fetched, but hold
        // the insert until the list settles, or the top comes within a
        // screen — whichever is first re-runs this. A page going in under a
        // moving list is the size change most likely to hitch it.
        if scrollClock.isDecelerating, !scrollClock.topWithinScreen {
            store.prefetchOlderMessages()
            return
        }
        // Remembered so the anchor restore can tell this prepend from a jump.
        scrollClock.prependFromId = oldest
        renderProbe.log("load older (before …\(oldest.suffix(4)))")
        Task {
            // Asked here as well as on loadingOlder's change: a page already
            // fetched is taken in the same main-actor turn, and when it
            // brings nothing SwiftUI never sees loadingOlder change.
            switch await store.loadOlderMessages() {
            case true?: break
            case false?: olderRequestBroughtNothing(from: oldest)
            case nil:
                // Not asked (a window loading, say). With another page on its
                // way, that one lands for this marker; with none, none will.
                if !store.loadingOlder { olderRequestBroughtNothing(from: oldest, stall: false) }
            }
        }
    }

    /// The older page asked for from `from` brought nothing new (a network
    /// error, a page of duplicates, the start of the conversation): it is no
    /// longer on its way — left, it would hold every drop of history back
    /// (olderPageOnItsWay) for the rest of the open. And don't ask again in a
    /// loop while the top stays in reach: wait for the reader to scroll away
    /// from it and come back. Only while it IS still in reach: if they
    /// already scrolled away during the request, the crossing that clears a
    /// stall has passed, and their next return to the top should simply try
    /// again. `stall: false` for one that was never asked.
    private func olderRequestBroughtNothing(from: String, stall: Bool = true) {
        guard scrollClock.prependFromId == from, store.messages.first?.id == from else { return }
        scrollClock.prependFromId = nil
        if stall, nearTop {
            scrollClock.stalledAtId = from
            renderProbe.log("older page brought nothing; waiting for a scroll")
        }
    }

    /// The ONE writer of `isNearBottom` from measured geometry. (The landing
    /// and the anchor restore seed it; this corrects it from the next reading.)
    private func setNearBottom(_ near: Bool, source: String) {
        guard near != isNearBottom else { return }
        isNearBottom = near
        renderProbe.nearSource = source
        // With the backing scroll view's distance from the bottom at the flip:
        // where the jump button appears and goes, in points.
        let at = scrollClock.distanceFromBottom().map { " at \(Int($0.rounded()))pt" } ?? ""
        renderProbe.log("near-bottom \(near) (\(source))\(at)")
        if near {
            // Caught up: whatever arrived below while scrolled up is in view.
            newBelowCount = 0
            // Back at the bottom after reading far up (e.g. after a jump made a
            // long stretch eager): a good moment to trim.
            boundEagerPart()
            // The bottom of a window around an older message: page on.
            pageNewerIn()
            // Older paging held for a jump is the bottom's again: a page that
            // comes now keeps the bottom (holdPlaceForPrepend), as before
            // the jump. Asked here, as nothing else may: the reading that
            // could have asked came while it was held.
            if scrollClock.releaseJumpPagingHold() {
                renderProbe.log("paging goes again (at the bottom)")
                maybeLoadOlder()
            }
        } else {
            // For iOS 17's shrink re-pin (see viewportResized).
            scrollClock.nearBottomLostAt = Date()
        }
    }

    /// The scroll geometry's "at the bottom" reading changed (iOS 18+,
    /// NearBottomGeometry). `movedDown`: the list's offset moved toward the
    /// bottom in that same reading.
    ///
    /// Reaching the bottom opens the gate — unless the reader is moving the
    /// list and it wasn't their motion that got there. A reading can turn
    /// "at the bottom" under a reader dragging UP: the rows paged in above
    /// them are partly an estimate (the lazy stack), which SwiftUI re-makes on
    /// every re-render of this view, and in an encrypted DM full of photos it
    /// comes out 20–50pt shorter each time. Nothing holds the reader's place
    /// across that while they drag, so the bottom comes up to meet them. The
    /// gate's own flip as they left the bottom is such a re-render: opening
    /// again on it re-rendered, shrank, closed, re-rendered… and, with the
    /// resize re-pin, kept the list at the bottom whatever the finger did.
    /// Once the list is at rest the gate opens if it is at the bottom after
    /// all (listCameToRest).
    private func nearBottomReading(_ near: Bool, movedDown: Bool, _ proxy: ScrollViewProxy) {
        // What a reading under a moving reader leaves undone — the gate kept
        // shut below, the trim boundEagerPart holds back — is settled once
        // they let go (listCameToRest).
        if scrollClock.readerScrolling() { settleWhenReaderStops(proxy) }
        guard near else {
            scrollLeftBottom()
            return
        }
        if scrollClock.readerScrolling() && !movedDown {
            renderProbe.log("at the bottom by a resize while the reader scrolls; gate stays shut")
            return
        }
        setNearBottom(true, source: "scroll")
    }

    /// The scroll geometry's reading went from "at the bottom" to not (iOS
    /// 18+, NearBottomGeometry).
    ///
    /// The reader took the list up — a finger on it, or their fling: that is
    /// the jump button's cue (nearBottomSlop), so the gate closes at once.
    /// Otherwise the BOTTOM moved, not the reader: a message arrived, or the
    /// newest row grew (a reaction, an embed, a photo sizing), and the follow
    /// or re-pin that takes the list back down is already on its way — an
    /// animated follow starts on the same turn, a re-pin lands by the next
    /// frame. Closed then, the gate reopened a frame later, the jump button
    /// on screen for that frame over the composer (a plain `if`, no fade) on
    /// every incoming message; measured on iOS 26.5, a one-line row arriving
    /// read 20pt, then 15pt as the follow began. (Until build 12 the gate took
    /// the scroll geometry's numbers, ~92pt generous, and no step that small
    /// closed it.) So it stays open, and is closed once the list has settled
    /// if the list is still away from the bottom: a row that grew in place
    /// with nothing to re-pin it.
    private func scrollLeftBottom() {
        if scrollClock.readerScrolling() {
            setNearBottom(false, source: "scroll")
            return
        }
        confirmLeftBottomWhenSettled()
    }

    /// The check scrollLeftBottom leaves: one at a time, after the animated
    /// scroll in flight (and put off again while another one runs).
    private func confirmLeftBottomWhenSettled() {
        guard isNearBottom, !scrollClock.bottomCheckScheduled else { return }
        scrollClock.bottomCheckScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + scrollClock.animationRemaining + 0.15) {
            scrollClock.bottomCheckScheduled = false
            guard isNearBottom else { return }
            if scrollClock.isAnimatingScroll {
                confirmLeftBottomWhenSettled()
                return
            }
            guard (scrollClock.distanceFromBottom() ?? .infinity) > Self.nearBottomSlop else { return }
            setNearBottom(false, source: "scroll, settled")
        }
    }

    /// Re-open the near-bottom gate if the list is in fact at the bottom.
    ///
    /// A jump closes the gate by hand as it scrolls — a reply quote, a
    /// mention, a notification (restoreAnchor) or a guild channel's "New
    /// messages" divider (landInitial) — so an incoming message can't pull
    /// the reader off the message they jumped to. Each counted on the
    /// geometry pass to reopen it should the jump end at the bottom after
    /// all. But that pass acts only on a CHANGE of its reading, and a jump
    /// that ends where the list already was — tapping the quote in a reply
    /// whose original is on screen just above it — changes nothing. The gate
    /// stayed shut at the bottom: the jump button on screen over the newest
    /// message's receipt, and tapping it, one more scroll to where the list
    /// already was, changed nothing either. So each of those asks again here
    /// once it has settled, and the content container's reading can reopen
    /// the gate whenever it sees the reader reach the bottom (see
    /// nearBottomFallback).
    ///
    /// Open-only: closing stays with the geometry pass. Both readings that
    /// are to hand must agree — the content container's and the backing
    /// UIScrollView's own — so a reading taken before a jump's scroll had
    /// landed can't reopen the gate under a reader it just carried up.
    ///
    /// Not while the reader is moving the list: the content container reads
    /// "at the bottom" just as readily when the rows above shrink under a
    /// drag up (see nearBottomReading). The scroll geometry, which knows which
    /// way the list moved, opens it for a reader who scrolls down to the
    /// bottom; this asks again once the list is at rest (listCameToRest).
    private func reopenGateIfAtBottom(_ source: String) {
        guard !isNearBottom, scrollClock.contentAtBottom == true,
              !scrollClock.readerScrolling(),
              (scrollClock.distanceFromBottom() ?? 0) <= Self.nearBottomSlop else { return }
        setNearBottom(true, source: source)
    }

    /// Keep the eager part bounded. Live appends over a long session, or a
    /// jump that made everything from an old message down eager, can leave
    /// hundreds of rows built and measured on every render and scroll frame.
    /// Past two pages of them — while the reader is at the bottom and nothing
    /// owns the position — move the seam up to the newest `eagerRowCount`.
    /// The rows that go lazy are screens above the reader. Skipped while any
    /// voice note is playing: moving a row between the stacks rebuilds it,
    /// which would stop its clip. Returns whether it moved the seam.
    @discardableResult
    private func boundEagerPart() -> Bool {
        guard !forceLazyList, isNearBottom, store.pendingScrollAnchorId == nil,
              VoiceClipPlayer.playingCount == 0,
              // Not under a moving reader: rows moved into the lazy stack
              // become an estimate there, the content above them changes by
              // the difference, and nothing holds their place while the list
              // moves — a reader scrolling back down to the bottom was thrown
              // off it. Done once they let go (listCameToRest).
              !scrollClock.readerScrolling() else { return false }
        let rows = store.messages
        guard rows.count - lazySplitIndex(in: rows) > 2 * Self.eagerRowCount,
              let eager = pinEagerToNewest() else { return false }
        renderProbe.log("eager part trimmed to the newest \(eager)")
        return true
    }

    /// The content container's own "at the bottom" reading. It drives the gate
    /// on iOS 17, where onScrollGeometryChange does not exist. On iOS 18+
    /// NearBottomGeometry owns the gate — two writers measuring differently is
    /// how the gate and the jump button drifted apart before — so there this
    /// only records itself (scrollClock.contentAtBottom, the diagnostics
    /// overlay) and may REOPEN a gate a jump shut, never close it
    /// (reopenGateIfAtBottom).
    private func nearBottomFallback(_ near: Bool, _ proxy: ScrollViewProxy) {
        renderProbe.nearBottomMeasured = near
        scrollClock.contentAtBottom = near
        // Whatever this reading can't do under a moving reader is asked again
        // once they let go (listCameToRest).
        if scrollClock.readerScrolling() { settleWhenReaderStops(proxy) }
        if #available(iOS 18.0, *) {
            // The scroll geometry drives the gate (NearBottomGeometry). This
            // reading may still OPEN it, once a jump has closed it by hand:
            // the scroll geometry can read "at the bottom" all through such a
            // jump and the reader's way back down — nothing for it to act on —
            // where this one sees them arrive. See reopenGateIfAtBottom.
            if near { reopenGateIfAtBottom("content") }
            return
        }
        // iOS 17: this reading drives the gate. It is taken on a SwiftUI
        // layout — one the scroll view may never get — so under a moving
        // reader it can read "at the bottom" for the bottom coming up to meet
        // them (rows above shrinking), and an open gate has an arrival's
        // follow pull them down (see nearBottomReading for iOS 18+). The
        // scroll view's own distance is right either way: unless it agrees,
        // the gate waits for the reader to let go.
        if near, scrollClock.readerScrolling(),
           (scrollClock.distanceFromBottom() ?? 0) > Self.nearBottomSlop {
            renderProbe.log("at the bottom by a resize while the reader scrolls; gate stays shut")
            return
        }
        setNearBottom(near, source: "content")
    }

    /// Hardware model identifier (e.g. "iPhone18,2") for the diagnostics overlay.
    private static let deviceModel: String = {
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { raw in
            String(decoding: raw.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
    }()

    /// One text block describing the list's state right now, for the staff-only
    /// diagnostics overlay: which build and OS, how the rows are split between
    /// the eager and lazy stacks, whether rows exist and which are on screen,
    /// what is measured, and a timeline of every scroll the code issued.
    /// `fullLog` is the Copy version, with the whole timeline.
    private func diagnosticsSnapshot(fullLog: Bool) -> String {
        let p = renderProbe
        let rows = store.messages
        let split = lazySplitIndex(in: rows)
        let landingText: String
        switch landing {
        case .bottom: landingText = "bottom"
        case .unread: landingText = "unread"
        case nil: landingText = "nil"
        }
        let visible = rows.indices.filter { p.visibleIds.contains(rows[$0].id) }
        let visibleRange: String
        if let first = visible.first, let last = visible.last {
            visibleRange = "\(first)–\(last)"
        } else {
            visibleRange = "none"
        }
        let measured = p.nearBottomMeasured.map { $0 ? "true" : "false" } ?? "–"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"
        let stackMode = forceLazyList ? "lazy-only" : "eager \(Self.eagerRowCount)"
        let events = fullLog ? p.events : Array(p.events.suffix(8))
        // The scroll geometry's two measures (NearBottomGeometry's fallback takes
        // the smaller), the backing UIScrollView's own (the gate's on iOS 18+),
        // and the content container's reading (iOS 17's gate, and
        // reopenGateIfAtBottom).
        let uikitDistance = scrollClock.distanceFromBottom().map { String(Int($0.rounded())) } ?? "–"
        let contentAtBottom = scrollClock.contentAtBottom.map { $0 ? "true" : "false" } ?? "–"
        return """
        iOS \(UIDevice.current.systemVersion) · \(Self.deviceModel) · build \(build) · \(stackMode)
        ch …\(channel.id.suffix(4)) \(channel.isDM ? "dm" : "guild") e2ee:\(channel.isE2EE) locked:\(isLocked)
        msgs:\(rows.count) eager:\(rows.count - split) lazy:\(split) more:\(store.hasMoreMessages) loading:\(store.loadingMessages) older:\(store.loadingOlder) pending:\(store.pendingScrollAnchorId != nil)
        landed:\(landedChannelId == channel.id) landing:\(landingText) initScroll:\(didInitialScroll) settle:\(stickToBottomOnGrow)\(stickToBottomOnGrow && scrollClock.readerMovedList ? "(reader moved)" : "")
        jumpRow:\(scrollClock.heldJumpLabel) olderHeld:\(scrollClock.pagingHeldForJump ? "jump" : scrollClock.pagingHeldUntilRest ? "rest" : "–")
        near:\(isNearBottom) by:\(p.nearSource) measured:\(measured) top:\(nearTop) pin:\(scrollClock.pinActive()) decel:\(scrollClock.isDecelerating) reader:\(scrollClock.readerScrolling())
        gap:\(store.openWindowIsGapped) held:\(store.openWindowNewerCount) newer:\(store.loadingNewer) below:\(newBelowCount)
        rows live:\(p.liveRows) appeared:\(p.appearedRows) visible:\(visible.count) [\(visibleRange)]
        content:\(Int(p.contentHeight)) vp:\(Int(p.viewportHeight))
        geo off:\(Int(p.geoOffset)) content:\(Int(p.geoContent)) h:\(Int(p.geoContainer)) inset:\(Int(p.geoInsetTop))/\(Int(p.geoInsetBottom))
        to bottom: byInsets:\(Int(p.geoContent + p.geoInsetBottom - p.geoOffset - p.geoContainer)) byVisible:\(Int(p.geoContent - p.geoVisibleMaxY)) uikit:\(uikitDistance) content:\(contentAtBottom)
        t+\(String(format: "%.1f", Date().timeIntervalSince(p.openedAt)))s nonce:\(listNonce) probe:\(p.lastProbe)
        \(events.joined(separator: "\n"))
        """
    }

    /// What a tap does. Extracted so the high-priority gesture and the
    /// accessibility action invoke exactly the same thing.
    ///
    /// It used to be ONE animated scrollTo, planned against a layout that is
    /// partly estimated, never checked, and accepted mid-fling — when SwiftUI
    /// drops a programmatic scroll outright. Hence the four ways it stopped
    /// short or bounced back: an older page landing after the tap and its
    /// restore dragging the reader back up; a window around an older message
    /// whose "bottom" isn't the conversation's; rows sizing during the
    /// animation moving the target; and a bottom 8pt short of the slop.
    private func jumpToLatest(_ proxy: ScrollViewProxy) {
        // Tapping is engagement with the bottom of the conversation, the
        // same as sending: retire a "New messages" divider landing so the
        // open settle window can't drag the user back up to it.
        landing = .bottom
        newBelowCount = 0
        // A window around an older message: its bottom isn't the
        // conversation's. Bring the latest page in instead (its arrival
        // bumps presentWindowToken, and landAtPresent lands on it).
        if store.openWindowIsGapped {
            // (Already on its way: a second tap adds nothing.)
            guard !store.loadingMessages else { return }
            renderProbe.log("jump button: loading the present")
            Task { await store.loadLatestWindow() }
            return
        }
        // Hold the list to the bottom while it gets there: older pages that
        // land meanwhile are dropped (holdPlaceForPrepend), content that sizes
        // meanwhile re-pins (contentHeightChanged), and the scroll is
        // re-issued if it falls short. A drag ends the hold.
        pinToBottom(proxy)
        // Stop a fling first: SwiftUI ignores a programmatic scroll while the
        // list is decelerating under UIKit's own momentum.
        scrollClock.stopDeceleration()
        // Up in the history paged in above the newest rows? (scrollToBottom)
        let farUp = viewportAboveNewestRows()
        // On the next turn, once the stop has taken.
        DispatchQueue.main.async {
            guard landing == .bottom else { return }
            scrollToBottom(proxy, farUp: farUp, reason: "jump button")
        }
        // `isNearBottom` is NOT set here. Measured geometry owns it and updates
        // as the list settles; writing it from two places is how the gate and
        // the button drift apart.
    }

    /// Take the reader to the bottom, for the jump button and their own
    /// send. From up in the history paged in above the newest rows (`farUp`)
    /// that history is dropped and the list lands at once, as Jump to present
    /// does for a window around an older message: a trip down through the
    /// lazy stack is where its estimate swings most (trimPagedHistory).
    /// Otherwise — or with the drop held up, a page on its way — the animated
    /// scroll, and from far up the drop once that trip is over (trimAtBottom;
    /// iOS 17 has no scroll phase to report that rest).
    private func scrollToBottom(_ proxy: ScrollViewProxy, farUp: Bool, reason: String) {
        if farUp, trimPagedHistory(proxy, reason: reason) { return }
        renderProbe.log("scrollTo bottom (\(reason), animated)")
        scrollClock.noteAnimatedScroll()
        withAnimation(.easeOut(duration: 0.2)) {
            proxy.scrollTo(bottomAnchor, anchor: .bottom)
        }
        if farUp { trimAtBottom(proxy, waitFirst: true) }
    }

    /// Whether the top of the viewport is up in the history paged in above
    /// the newest rows (the eager part). False until both are measured.
    private func viewportAboveNewestRows() -> Bool {
        guard let eager = scrollClock.eagerTail,
              let top = scrollClock.viewportTopFromEnd() else { return false }
        return top > eager
    }

    /// "You are scrolled up" → tap to come back to the newest message.
    ///
    /// Deliberately distinct from web's bottom-CENTRE "New messages" pill,
    /// which reports that new messages ARRIVED. This one reports where you
    /// are, so it lives at the trailing edge and the two never collide — and
    /// it carries the count of what arrived below meanwhile as a badge, the
    /// iOS take on that pill (web and Android mirror it).
    ///
    /// Geometry (iOS is the design source of truth here — web and Android
    /// mirror these numbers): a 36pt disc, `Theme.bg2` fill with the same 1pt
    /// `Theme.line` border the composer box uses, inside a 44pt tap target.
    /// The target grows UP and LEFT only (`alignment: .bottomTrailing`), so
    /// the disc — not the padding — is what sits on the trailing inset and
    /// 2pt above the composer's top hairline. That is what keeps the
    /// touchable area off the send button, which the disc is centred over.
    /// The newest message's "Sent" / "Delivered" / "Read …" line sits in the
    /// same column at the bottom of a conversation, where the button never
    /// shows: it appears only once that line has scrolled under the composer
    /// (nearBottomSlop, receiptDrop).
    /// In a gapped window the disc widens into a "Jump to present" capsule
    /// with the same height, fill, border, shadow and trailing edge.
    private func jumpToLatestButton(_ jump: @escaping () -> Void) -> some View {
        let gapped = store.openWindowIsGapped
        // Arrivals below: appended while scrolled up, plus (gapped) the live
        // messages held back past the window's gap.
        let count = (oldMessageList ? newBelowCount : listPlace.below)
            + (gapped ? store.openWindowNewerCount : 0)
        let label = gapped ? "Jump to present" : "Jump to newest messages"
        // NOT a `Button`. A Button's tap is an ordinary gesture, so while the
        // list is still decelerating UIKit spends the first tap stopping the
        // scroll and the press is swallowed — you have to wait for the list to
        // settle, then tap again. A `.highPriorityGesture` tap wins that race,
        // so the button works mid-flick, scrolling up or down.
        //
        // Accessibility is restored explicitly below (a plain view carries
        // none of Button's semantics for free).
        return Group {
            Group {
                if gapped {
                    HStack(spacing: 6) {
                        Text("Jump to present")
                            .font(.zkSans(13, weight: .semibold))
                        // The latest page is on its way (a tap, or a send):
                        // say so, on a slow network it can take a moment.
                        if store.loadingMessages {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(Theme.ink2)
                        } else {
                            Image(systemName: "chevron.down")
                                .font(.system(size: 13, weight: .semibold))
                        }
                    }
                    .foregroundColor(Theme.ink2)
                    .padding(.horizontal, 14)
                    .frame(height: 36)
                    .background(Theme.bg2)
                    .clipShape(Capsule())
                    .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
                } else {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundColor(Theme.ink2)
                        .frame(width: 36, height: 36)
                        .background(Theme.bg2)
                        .clipShape(Circle())
                        .overlay(Circle().strokeBorder(Theme.line, lineWidth: 1))
                }
            }
            // The count, riding the disc's top-trailing edge in the same
            // themed pill the channel and DM rows count mentions with.
            .overlay(alignment: .topTrailing) {
                if count > 0 {
                    Text(count > 99 ? "99+" : "\(count)")
                        .font(.zkSans(10, weight: .bold))
                        .padding(.horizontal, 5)
                        .frame(minWidth: 18, minHeight: 18)
                        .zkCountPill()
                        .offset(x: 5, y: -5)
                }
            }
            // Lifts the disc off whatever message row is behind it; the
            // fill is opaque for the same reason (bg2, not bg2/0.6 as in
            // the composer box, which has the bar behind it).
            .shadow(color: .black.opacity(0.35), radius: 6, y: 2)
            // 44pt minimum tap target, same idiom as the header back
            // button.
            .frame(minWidth: 44, minHeight: 44, alignment: .bottomTrailing)
            .contentShape(Rectangle())
        }
        // Beats the scroll view's own gesture, so a tap lands while the list is
        // still decelerating instead of being spent stopping it.
        .highPriorityGesture(TapGesture().onEnded(jump))
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(label)
        .accessibilityValue(count > 0 ? "\(count) new" : "")
        .accessibilityAction(.default, jump)
        // CONCENTRIC WITH THE SEND BUTTON, matching Android and web. The send
        // button's centre sits 39.5pt in from the trailing edge: 16 (the
        // composer's .padding(.horizontal, 16)) + 8 (the input row's
        // .padding(.horizontal, 8)) + 15.5 (half the 31pt layout width of
        // `arrow.up.circle.fill` at .system(size: 26) — an SF Symbol's box is
        // ~1.2x its point size, measured 31.0 on device). Subtract this disc's
        // 18pt radius → 21.5. Flush with the composer BOX's edge would be 16,
        // which lands the disc 5.5pt right of the send button and reads as a
        // misalignment rather than a decision.
        .padding(.trailing, 21.5)
        // The 2pt gap. Measured from the ScrollView's bottom edge, which IS
        // the composer's top hairline — the composer is a bottom safeAreaInset
        // on the page, so it shortens the list rather than covering it. True
        // only because that inset is declared `spacing: 0`; with SwiftUI's
        // default spacing this reads 10pt on device.
        .padding(.bottom, 2)
    }

    /// One message's slot in the list: its optional date and "New messages"
    /// dividers, then the row. Shared by the lazy and eager parts of the list.
    ///
    /// ONE view per message on purpose. A lazy stack addresses its children by
    /// index, and a ForEach element that resolves to a varying number of views
    /// (divider? + divider? + row) makes it construct elements just to count
    /// them, and to find a scroll target's ID (WWDC26 "Dive into lazy stacks
    /// and scrolling"). Spacing is unchanged: the wrapper uses the list's own
    /// 2pt between a divider and its row.
    ///
    /// `flags` come from `rowFlags(for:)` over the pass's snapshot of the rows
    /// (see the list body), never from the live `store.messages`.
    @ViewBuilder
    private func messageElement(_ message: Message, flags: RowFlags,
                                anchors: (latest: Message?, lastRead: Message?),
                                channel ch: Channel) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if flags.dateDivider {
                DateDividerView(label: dateDividerLabel(message.createdAt))
            }
            if flags.unreadDivider {
                UnreadDividerView(themeId: store.themeId)
            }
            // .equatable() lets SwiftUI skip a row whose MessageRowData is
            // unchanged — so per-row edits and presence/typing churn no longer
            // re-render every row (O5).
            MessageRow(store: store, data: rowData(for: message, showHeader: flags.header,
                                                   anchors: anchors, channel: ch))
                .equatable()
                .id(message.id)
                .padding(.top, flags.header ? 10 : 0)
        }
        // Tells the row's media whether it is near the screen yet (eagerly
        // built rows far from the viewport must not all start downloading),
        // and records what is visible for the diagnostics overlay.
        .modifier(RowProximity(space: chatScrollSpace, messageId: message.id, probe: renderProbe))
        .onAppear { renderProbe.rowAppeared() }
        .onDisappear { renderProbe.rowDisappeared(message.id) }
    }

    /// 1:1 DM read receipts (web parity): "Read" anchors on the newest own
    /// message the recipient has viewed; "Sent"/"Delivered" anchors on the
    /// newest own message when it's still unread. Group DMs and guild
    /// channels render no receipts. Computed at most ONCE per render pass
    /// (memoized across passes by RowMemo).
    /// A gapped window (one around an older message, see
    /// AppStore.openWindowIsGapped) shows no receipt: the newest own message
    /// it holds isn't the conversation's — the receipt's anchor lies past the
    /// gap — and its "Jump to present" stays on screen at the window's bottom,
    /// in the receipt's column.
    private func dmReceiptAnchors(in rows: [Message], channel ch: Channel) -> (latest: Message?, lastRead: Message?) {
        guard ch.type == "dm", !store.openWindowIsGapped,
              let selfId = store.currentUserId else { return (nil, nil) }
        var latest: Message? = nil
        var lastRead: Message? = nil
        for m in rows where canAnchorReceipt(m, selfId: selfId) {
            latest = m
            if m.viewedAt != nil { lastRead = m }
        }
        return (latest, lastRead)
    }

    /// The rows the receipt may anchor on: our own CONFIRMED messages. The
    /// notice rows (isNoticeRow: streak expiry, a poke, a call record, the
    /// disappearing-timer and Zekk Pet notices) can be authored by us but are
    /// system-style rows that MessageRow draws without a receipt — as the
    /// anchor, they took the receipt off the conversation (after a call we
    /// placed, until our next message). Web and Android skip them too.
    private func canAnchorReceipt(_ m: Message, selfId: String) -> Bool {
        (m.authorId ?? m.author?.id) == selfId
            && m.sendState == nil
            && !isNoticeRow(m)
    }

    /// The newest row is our own message in a 1:1 DM, sent, or a text send
    /// still in flight: the case the list's bottom band shrinks for
    /// (receiptDrop) and the typing pill makes room for
    /// (typingPillTrailingRoom). A sent one carries the receipt — the receipt
    /// anchors on the LAST row canAnchorReceipt accepts, so a last row it
    /// accepts IS the anchor — and a text send carries "Sending…", then the
    /// receipt. Not an upload in flight (see receiptDrop). One look at the
    /// last row, no pass over the rest. A gapped window shows no receipt (see
    /// dmReceiptAnchors).
    private func ownMessageEndsList(_ rows: [Message], channel ch: Channel) -> Bool {
        guard ch.type == "dm", !store.openWindowIsGapped,
              let selfId = store.currentUserId, let last = rows.last else { return false }
        if last.sendState == "sending" {
            return (last.authorId ?? last.author?.id) == selfId
                && (last.attachments?.isEmpty ?? true)
        }
        return canAnchorReceipt(last, selfId: selfId)
    }

    private func dmReceipt(for message: Message, anchors: (latest: Message?, lastRead: Message?)) -> String? {
        // The receipt lives ONLY under the newest own message — the moment a
        // newer one is sent, any older "Read" status disappears with it.
        guard message.id == anchors.latest?.id else { return nil }
        if let viewedAt = message.viewedAt {
            return "Read \(shortTime(viewedAt))"
        }
        return message.deliveredAt != nil ? "Delivered" : "Sent"
    }

    /// Build a row's Equatable snapshot by resolving, ONCE here in the
    /// (observing) parent, every store-derived value the row would otherwise
    /// read off the store directly. MessageRow then holds a non-observing plain
    /// store ref, so a store mutation re-renders THIS view, recomputes each
    /// visible row's data, and only rows whose data actually changed re-render
    /// (the rest are skipped by .equatable()). Runs once per row in the eager
    /// part of the list, and per built row in the lazy part above it.
    private func rowData(for message: Message,
                         showHeader: Bool,
                         anchors: (latest: Message?, lastRead: Message?),
                         channel: Channel) -> MessageRowData {
        let replied = message.replyToId != nil ? store.repliedMessage(for: message) : nil
        // Parental control: bake the swear-word mask into the display snapshot
        // (body + reply preview) so it's captured in MessageRowData — the row's
        // Equatable gate then re-renders when the flag flips (parent toggles /
        // family loads at cold start) and the reply-quote is masked too. One
        // source of truth; no render-time mask needed downstream.
        let maskProfane = store.family?.restrictions?.filterProfanity == true
        func masked(_ d: AppStore.MessageDisplay) -> AppStore.MessageDisplay {
            if maskProfane, case .text(let s) = d { return .text(ProfanityFilter.mask(s)) }
            return d
        }
        return MessageRowData(
            message: message,
            channel: channel,
            showHeader: showHeader,
            dmReceipt: dmReceipt(for: message, anchors: anchors),
            currentUserId: store.currentUserId,
            authorStatus: store.status(for: message.authorId),
            // Role colors are guild-scoped: a DM / group-DM has no guild, so a
            // name there must never inherit the role color from whatever server
            // was open last (the store's members/roles aren't cleared on the
            // hop into DMs). Gate on the channel type, which is unambiguous
            // regardless of navigation state.
            authorColorRGB: channel.isDM ? nil : store.memberColorRGB(message.authorId ?? message.author?.id ?? ""),
            display: masked(store.display(for: message, in: channel)),
            repliedMessage: replied,
            repliedDisplay: replied.map { masked(store.display(for: $0, in: channel)) },
            localEmbeds: store.localEmbeds(for: message.id) ?? [],
            isSaved: store.isSaved(message.id),
            noticeText: DisappearingTimer.isNotice(message) ? disappearingNoticeText(message)
                : (ZekkPet.isNotice(message) ? petNoticeText(message, channel: channel) : nil),
            emojiCatalogVersion: store.emojiCatalogVersion,
            mentionContextVersion: store.mentionContextVersion,
            e2eeUnlockVersion: store.e2eeUnlockVersion,
            themeId: store.themeId,
            // Only the row being flashed and the one it replaces differ, so a
            // flash re-renders those two rows and no others.
            isHighlighted: message.id == store.highlightedMessageId
        )
    }

    /// The disappearing-timer notice's line, from its metadata: "You set
    /// disappearing messages to 1 day." for our own change, "<nickname or
    /// name> set …" / "… turned off disappearing messages." for theirs.
    /// Resolved here (nicknames are store state) so it's part of the row's
    /// Equatable snapshot. Without the metadata, the server's readable
    /// third-person content is shown as-is.
    private func disappearingNoticeText(_ m: Message) -> String {
        guard let seconds = m.metadata?.timerSeconds else { return m.text }
        let initiator = m.metadata?.initiatorId ?? m.authorId ?? m.author?.id
        if let initiator, initiator == store.currentUserId {
            return DisappearingTimer.noticeText(timerSeconds: seconds, isSelf: true, name: "")
        }
        let name: String?
        if let nick = store.dmNickname(initiator) {
            name = nick
        } else if let author = m.author, author.id == initiator {
            name = author.name
        } else {
            name = nil
        }
        if let name {
            return DisappearingTimer.noticeText(timerSeconds: seconds, isSelf: false, name: name)
        }
        return m.text.isEmpty
            ? DisappearingTimer.noticeText(timerSeconds: seconds, isSelf: false, name: "Someone")
            : m.text
    }

    /// A Zekk Pet notice's line, from its metadata: "You" when the viewer
    /// caused it ("You and Sam adopted a Zekk Pet! 🥚"), the other person's
    /// nickname or name otherwise. Resolved here (nicknames are store state)
    /// so it's part of the row's Equatable snapshot. Without the metadata, or
    /// for an event this build doesn't know, the server's readable
    /// third-person content is shown as-is. Either person can rename the pet,
    /// so its name (and that content, which carries it) goes through the
    /// swear-word mask like a message body when the viewer's guardian has it on.
    private func petNoticeText(_ m: Message, channel: Channel) -> String {
        let maskProfane = store.family?.restrictions?.filterProfanity == true
        let fallback = maskProfane ? ProfanityFilter.mask(m.text) : m.text
        guard let meta = m.metadata, meta.kind == "pet", let event = meta.event else { return fallback }
        let me = store.currentUserId
        // The other person in the DM (recipients never include the viewer).
        let peer = channel.recipients?.first(where: { $0.id != me })
        let peerName = store.dmNickname(peer?.id) ?? peer?.name ?? "them"
        let actorIsSelf = me != nil && meta.actorId == me
        let actorName: String?
        if let actorId = meta.actorId, !actorIsSelf {
            if actorId == peer?.id {
                actorName = peerName
            } else if let nick = store.dmNickname(actorId) {
                actorName = nick
            } else if let author = m.author, author.id == actorId {
                actorName = author.name
            } else {
                actorName = "Someone"
            }
        } else {
            actorName = nil
        }
        let petName = ZekkPet.displayName(meta.petName ?? ZekkPet.defaultName, maskProfane: maskProfane)
        return ZekkPet.noticeText(event: event, petName: petName,
                                  stage: meta.stage, actorIsSelf: actorIsSelf,
                                  actorName: actorName, peerName: peerName) ?? fallback
    }

    /// Encrypted DM with no key on this device → show the unlock panel.
    /// Decided from the store's live copy, not the route's `channel`, which
    /// nothing updates: when the peer turned encryption on while this chat
    /// was open, the composer stayed up and every send was refused with the
    /// error shown nowhere (the typed text or recording thrown away).
    private var isLocked: Bool {
        _ = store.e2eeUnlockVersion
        let live = store.liveCopy(of: channel)
        return live.isE2EE && !store.hasE2EEKey(for: live)
    }

    private let bottomAnchor = "bottom-anchor"

    // MARK: Header

    /// Below this header width (every iPhone up to the 393 pt ones) a 1:1
    /// DM's pet chip takes the search icon's place.
    private static let narrowHeaderWidth: CGFloat = 400

    /// The 1:1 DM's Zekk Pet, for the chip beside the streak.
    private var headerPet: PetDTO? {
        channel.isDM ? store.petState(for: channel)?.pet : nil
    }

    /// Search (none in an E2EE channel) leaves a narrow header that shows the
    /// pet chip, so the DM's name keeps the room it had before the chip.
    /// It's in the DM's settings as well.
    private var headerShowsSearch: Bool {
        !channel.isE2EE && !(narrowHeader && headerPet != nil)
    }

    private var header: some View {
        // The live one: a DM's name and picture change with the person's.
        let channel = store.liveCopy(of: routeChannel)
        return HStack(spacing: 8) {
            // Wide layout keeps the sidebar visible; back only makes sense
            // for stacked drill-downs (e.g. a thread under a forum).
            if !store.isWideLayout || store.stack.count > 1 {
                Button {
                    store.clearChannel()
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundColor(Theme.ink2)
                        .padding(.leading, 14)
                        .frame(width: 44, height: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
            }

            if channel.isDM {
                Avatar(
                    url: channel.dmAvatarUser?.avatarUrl,
                    name: store.dmDisplayTitle(channel),
                    size: 28,
                    status: store.status(for: channel.dmAvatarUser?.id),
                    ringColor: Theme.bg2,
                    toneId: channel.dmAvatarUser?.id
                )
                // E2EE badge: a small themed lock pinned to the top-right of
                // the profile picture (the only E2EE indicator in the header).
                .overlay(alignment: .topTrailing) {
                    if channel.isE2EE {
                        Image(systemName: "lock.fill")
                            .font(.system(size: 7, weight: .bold))
                            .foregroundColor(Theme.accent)
                            .frame(width: 13, height: 13)
                            .background(Theme.bg2)
                            .clipShape(Circle())
                            .overlay(Circle().strokeBorder(Theme.accent.opacity(0.45), lineWidth: 1))
                            .offset(x: 4, y: -4)
                    }
                }
                // Disappearing-messages badge: the same small themed disc,
                // bottom-left (the presence dot holds bottom-right), while the
                // DM's timer is on. A badge rather than a chip so the
                // lineLimit(1) title keeps its room on narrow phones.
                .overlay(alignment: .bottomLeading) {
                    if let timer = store.dmTimer(channel.id) {
                        Image(systemName: "timer")
                            .font(.system(size: 7, weight: .bold))
                            .foregroundColor(Theme.accent)
                            .frame(width: 13, height: 13)
                            .background(Theme.bg2)
                            .clipShape(Circle())
                            .overlay(Circle().strokeBorder(Theme.accent.opacity(0.45), lineWidth: 1))
                            .offset(x: -4, y: 4)
                            .accessibilityLabel("Disappearing messages: \(DisappearingTimer.longLabel(timer))")
                    }
                }
                // Tapping the name opens the peer's profile — the SAME
                // full-screen profile card every other surface opens
                // (store.openProfile → the presenter in MainView). 1:1 DMs
                // only: a group DM's title isn't one person.
                if channel.type == "dm", let peer = channel.dmAvatarUser {
                    Button { store.openProfile(peer) } label: {
                        Text(store.dmDisplayTitle(channel))
                            .font(.zkSans(16, weight: .semibold))
                            .foregroundColor(Theme.ink1)
                            .lineLimit(1)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens their profile")
                } else {
                    Text(store.dmDisplayTitle(channel))
                        .font(.zkSans(16, weight: .semibold))
                        .foregroundColor(Theme.ink1)
                        .lineLimit(1)
                }
                let streak = (store.dms.first(where: { $0.id == channel.id })?.streak ?? channel.streak) ?? 0
                let pet = headerPet
                // The streak and the DM's Zekk Pet read as one group, 4 pt
                // apart (the title is the only thing here that shrinks).
                if streak > 0 || pet != nil {
                    HStack(spacing: 4) {
                        if streak > 0 { StreakChip(days: streak) }
                        // An egg while the invite is open, asleep after a
                        // broken streak. Opens the pet card.
                        if let pet {
                            ZekkPetHeaderButton(pet: pet, themeId: store.themeId,
                                                maskProfane: store.family?.restrictions?.filterProfanity == true) {
                                showPetCard = true
                            }
                        }
                    }
                }
            } else {
                Image(systemName: "number")
                    .font(.system(size: 15))
                    .foregroundColor(Theme.ink3)

                Text(channel.name ?? "channel")
                    .font(.zkSans(16, weight: .semibold))
                    .foregroundColor(Theme.ink1)
                    .lineLimit(1)
            }

            // No minimum: the HStack's own spacing keeps the gap, and a
            // crowded header gives those 8 pt to the title instead.
            Spacer(minLength: 0)

            if headerShowsSearch {
                Button { showSearch = true } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 15))
                        .foregroundColor(Theme.ink3)
                }
                .padding(.trailing, 2)
            }

            // Pins are hidden in DMs (pinning 403s there anyway, and saved
            // messages cover the "keep this" need); kept in guild channels.
            if !channel.isDM {
                Button { showPins = true } label: {
                    Image(systemName: "pin.fill")
                        .font(.system(size: 13))
                        .foregroundColor(store.pins.isEmpty ? Theme.ink3 : Theme.accent)
                }
                .padding(.trailing, 2)
            }

            if !channel.isDM {
                Button { store.showMembers = true } label: {
                    Image(systemName: "person.2.fill")
                        .font(.system(size: 14))
                        .foregroundColor(Theme.ink3)
                }
                .padding(.trailing, 2)
            }

            if channel.isText {
                EmptyView()
            }

            if channel.isDM {
                Button { store.openVoice(channel) } label: {
                    Image(systemName: "phone.fill")
                        .font(.system(size: 15))
                        .foregroundColor(Theme.ink3)
                }
                .padding(.trailing, 2)
                // Poke / nudge — 1:1 DMs only. Opens a popover showing recent
                // pokes received from this person (max 6) + the variant palette
                // (poke/heart/wave/like/fire); each sends that nudge.
                if channel.type == "dm" {
                    Button {
                        showPokePopover = true
                        pokeHistoryLoading = true
                        Task {
                            pokeHistory = await store.pokeHistory(channel)
                            pokeHistoryLoading = false
                        }
                    } label: {
                        Image(systemName: "hand.point.right.fill")
                            .font(.system(size: 15))
                            .foregroundColor(Theme.ink3)
                            // A poke waits for an answer here: an accent dot,
                            // as long as it waits (the bar below says whose).
                            .overlay(alignment: .topTrailing) {
                                if store.pendingPoke(for: channel.id) != nil {
                                    Circle().fill(Theme.accent)
                                        .frame(width: 7, height: 7)
                                        .offset(x: 4, y: -3)
                                }
                            }
                    }
                    .padding(.trailing, 2)
                    .accessibilityLabel("Poke")
                    .accessibilityValue(store.pendingPoke(for: channel.id) == nil ? "" : "They poked you")
                    // A small bottom sheet (no popover arrow pointing at the
                    // icon). Compact fixed height; the poke palette is centered.
                    .sheet(isPresented: $showPokePopover) {
                        PokePopover(history: pokeHistory, loading: pokeHistoryLoading) { v in
                            showPokePopover = false
                            Task { await store.poke(channel, variant: v) }
                        }
                        .presentationDetents([.height(260)])
                        .presentationDragIndicator(.visible)
                        .presentationBackground(Theme.bg2)
                    }
                }
                Button { showDmSettings = true } label: {
                    Image(systemName: "gearshape")
                        .font(.system(size: 15))
                        .foregroundColor(Theme.ink3)
                }
                .padding(.trailing, 2)
            }

        }
        .padding(.horizontal, 14)
        .frame(height: 48)
        // The header's own width (the screen's, or the detail pane's on a
        // wide layout); nothing inside changes it.
        .onGeometryChange(for: CGFloat.self) { @Sendable geo in
            geo.size.width.rounded()
        } action: { width in
            narrowHeader = width < Self.narrowHeaderWidth
        }
        .background(Theme.bg2.opacity(0.85))
        .overlay(Rectangle().fill(Theme.lineSoft).frame(height: 1), alignment: .bottom)
        .sheet(isPresented: $showSearch) {
            SearchSheet(channel: channel)
        }
        // The members pop-up is hosted ONCE at the shell root (MainView), driven
        // by store.showMembers — the people icon below just sets the flag. One
        // sheet now serves the channel list, text channels, and threads, so it's
        // no longer presented per-MessageListView (which would double-present).
        .sheet(isPresented: $showPins) {
            PinPanelView(channel: channel)
        }
    }

    private var emptyState: some View {
        VStack(spacing: 6) {
            Image(systemName: "number")
                .font(.system(size: 32, weight: .light))
                .foregroundColor(Theme.ink3)
            Text(channel.isDM
                 ? "This is the start of your conversation with \(channel.dmTitle)"
                 : "This is the start of #\(channel.name ?? "channel")")
                .font(.zkSans(14))
                .foregroundColor(Theme.ink3)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 40)
    }

    // MARK: Composer

    private var composer: some View {
        VStack(spacing: 8) {
            if let replying = store.replyingTo {
                HStack(spacing: 8) {
                    Image(systemName: "arrowshape.turn.up.left.fill")
                        .font(.system(size: 12))
                        .foregroundColor(Theme.accent)
                    Text("Replying to")
                        .font(.zkSans(13))
                        .foregroundColor(Theme.ink3)
                    Text(replying.author?.name ?? "Unknown")
                        .font(.zkSans(13, weight: .semibold))
                        .foregroundColor(Theme.ink2)
                        .lineLimit(1)
                    Spacer()
                    Button { store.cancelReply() } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 18))
                            .foregroundColor(Theme.ink3)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Theme.bg3)
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            // ("is typing…" is no longer a line in here: see typingPill.)
            if !pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(pendingAttachments) { att in
                            ZStack(alignment: .topTrailing) {
                                if let preview = att.preview {
                                    Image(uiImage: preview)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: 56, height: 56)
                                        .clipShape(RoundedRectangle(cornerRadius: 8))
                                } else {
                                    // Video / non-image: icon placeholder (we
                                    // don't decode a video frame for the chip).
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 8).fill(Theme.bg3)
                                        Image(systemName: att.isVideo ? "video.fill" : "doc.fill")
                                            .font(.system(size: 18))
                                            .foregroundColor(Theme.ink2)
                                    }
                                    .frame(width: 56, height: 56)
                                }
                                Button {
                                    pendingAttachments.removeAll { $0.id == att.id }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 18))
                                        .symbolRenderingMode(.palette)
                                        .foregroundStyle(.white, .black.opacity(0.55))
                                }
                                .offset(x: 6, y: -6)
                            }
                            .frame(width: 56, height: 56)
                        }
                    }
                    // The × sits 6pt up and 6pt right of its chip, and the
                    // scroll view clips whatever pokes outside the row: with
                    // 2pt above, the top of every badge was cut flat. 8 on
                    // top and on the trailing end gives it room (the end
                    // matters once the row scrolls); leading stays 4 so the
                    // chips line up with the text box.
                    .padding(.leading, 4)
                    .padding(.trailing, 8)
                    .padding(.top, 8)
                    .padding(.bottom, 2)
                }
            }

            if recorder.recording || recorder.recordingComplete {
                VoiceRecorderBar(
                    recorder: recorder,
                    onSend: { url, dur, wf in
                        // The bar holds the recording until this answers: a
                        // failed send leaves it there to try again.
                        let rec = recorder
                        Task {
                            let sent = await store.sendVoiceMessage(fileURL: url, duration: dur, waveform: wf, in: channel)
                            rec.sendFinished(sent)
                        }
                    },
                    onCancel: {}
                )
            } else {
            HStack(alignment: .bottom, spacing: 8) {
                autocompleteBar

                // Web composer row: bg-2/60, rounded-lg, 1px line border,
                // accent glow ring while focused. Attach menu leads (the
                // web's paperclip), emoji opens the unified picker, send
                // trails.
                HStack(alignment: .center, spacing: 4) {
                    // One shared attach menu. Encrypted DMs get the same
                    // options (photo/video, file, voice, schedule) — each is
                    // sealed with the channel key — EXCEPT polls, which can't
                    // be E2EE (the server must read options + tally votes).
                    //
                    // Laid out as three groups that always read top to bottom
                    // in this order — what you already have (photo, camera,
                    // file), what you make here (voice, sticker, poll), and
                    // sending later — with one outline icon style throughout.
                    // `.menuOrder(.fixed)` matters: by default iOS flips a menu
                    // that opens upward from the composer so its FIRST item sits
                    // nearest the button, which turned this list upside down
                    // ("Schedule message" on top, "Photo or video" at the
                    // bottom) and made the order look random.
                    Menu {
                        Section {
                            Button { showPhotoPicker = true } label: {
                                Label("Photo or video", systemImage: "photo")
                            }
                            // Live camera capture (hidden on Simulator / camera-less
                            // devices). Sends through the same attachment path.
                            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                                Button { showCamera = true } label: {
                                    Label("Take photo", systemImage: "camera")
                                }
                            }
                            // Any document (PDF, zip, audio, a photo or video kept
                            // in Files…). Web and Android always had a file
                            // picker; iOS could only send from the photo library.
                            Button { showFileImporter = true } label: {
                                Label("File", systemImage: "doc")
                            }
                        }
                        // (Pasting an image is now done straight from the iOS
                        // keyboard — the composer field intercepts an image
                        // paste and attaches it. No menu button needed.)
                        Section {
                            Button { recorder.start() } label: { Label("Voice message", systemImage: "mic") }
                            if store.selectedGuild != nil {
                                Button { showStickers = true } label: {
                                    Label("Sticker", systemImage: SmileySymbol.outline)
                                }
                            }
                            if !channel.isE2EE {
                                Button { showPollSheet = true } label: { Label("Poll", systemImage: "checklist") }
                            }
                        }
                        Section {
                            Button { showSchedule = true } label: { Label("Schedule message", systemImage: "clock") }
                        }
                    } label: {
                        Image(systemName: "paperclip")
                            .font(.system(size: 17))
                            .foregroundColor(Theme.ink2)
                            .frame(width: 28, height: 32)
                    }
                    .menuOrder(.fixed)

                    ComposerTextView(
                        text: $draft,
                        placeholder: composerPlaceholder,
                        isFocused: $composerFocused,
                        onPasteImages: { addPastedImages($0) }
                    )

                    Button { showEmojiPicker = true } label: {
                        Image(systemName: SmileySymbol.outline)
                            .font(.system(size: 17))
                            .foregroundColor(Theme.ink2)
                            .frame(width: 28, height: 32)
                    }

                    // Always the arrow: an upload's progress is drawn in its
                    // own bubble in the chat now, where this used to turn into
                    // a spinner for as long as a video took. An upload in
                    // flight (one store-wide `uploading` flag, and a big one
                    // can run for minutes) still blocks a second ATTACHMENT
                    // send — greyed — never a plain text send.
                    Button(action: send) {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 26))
                            .foregroundColor(sendEnabled ? Theme.accent : Theme.ink4)
                    }
                    .disabled(!sendEnabled)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Theme.bg2.opacity(0.6))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(composerFocused ? Theme.accentGlow : Theme.line, lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .shadow(color: composerFocused ? Theme.accentGlow : .clear, radius: 9)
            }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 8)
        // Opaque (not .opacity(0.9)): the attach Menu applies a system dim to
        // the nebula behind the composer, and a translucent bar let that dim
        // bleed through → the bar appeared to change color when the menu opened
        // with the keyboard up. Opaque keeps it stable; visually ~identical at
        // rest since the composer sits at the bottom over little nebula.
        .background(Theme.bg1)
        .overlay(Rectangle().fill(Theme.lineSoft).frame(height: 1), alignment: .top)
        .overlay(alignment: .topLeading) { typingPill }
        .sheet(isPresented: $showEmojiPicker) {
            EmojiPickerSheet { emoji in
                showEmojiPicker = false
                draft += draft.isEmpty || draft.hasSuffix(" ") ? emoji : " " + emoji
            }
        }
        .onChange(of: pickerItems) { _, newItems in
            loadPickedItems(newItems)
        }
        .onChange(of: draft) { _, newValue in
            // Return key sends (the multi-line field inserts a newline
            // instead of submitting — catch it, strip it, send). The
            // keyboard then dismisses inside send().
            if newValue.hasSuffix("\n") {
                draft = String(newValue.dropLast())
                if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingAttachments.isEmpty {
                    send()
                }
                return
            }
            // Here, after the Return key's send: a newline on the end isn't
            // an edit, and that send is what repeats the nonce.
            dropStaleResend()
            guard !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            if Date().timeIntervalSince(lastTypingSent) > 3 {
                lastTypingSent = Date()
                store.triggerTyping()
            }
        }
        .onChange(of: store.replyingTo) { _, newValue in
            if newValue != nil { composerFocused = true }
            dropStaleResend()
        }
        .onChange(of: pendingAttachments.map(\.id)) { _, _ in dropStaleResend() }
        .sheet(isPresented: $showPollSheet) {
            CreatePollSheet()
        }
        .sheet(isPresented: $showStickers) {
            EmojiStickerPicker(draft: $draft)
        }
        .sheet(isPresented: $showSchedule) {
            ScheduleSheet(draft: $draft)
        }
        .photosPicker(
            isPresented: $showPhotoPicker,
            selection: $pickerItems,
            maxSelectionCount: 10,
            // Photos + videos everywhere — E2EE videos are encrypted on send
            // and decrypted for playback like any other attachment.
            matching: .any(of: [.images, .videos])
        )
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            switch result {
            case .success(let urls):
                addPickedFiles(urls)
            case .failure(let error):
                store.errorText = "Couldn't open that file: \(error.localizedDescription)"
            }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { image in
                showCamera = false
                guard pendingAttachments.count < 10,
                      let data = image.jpegData(compressionQuality: 0.85) else { return }
                pendingAttachments.append(PendingAttachment(
                    data: data, filename: "photo.jpg", mime: "image/jpeg",
                    isVideo: false, preview: image))
            } onCancel: {
                showCamera = false
            }
            .ignoresSafeArea()
        }
    }

    private var canSend: Bool {
        !pendingAttachments.isEmpty || !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Something to send, and not a second attachment send while one is
    /// uploading (send() refuses that too). Text with no picks is sendable
    /// even then.
    private var sendEnabled: Bool {
        canSend && !(store.uploading && !pendingAttachments.isEmpty)
    }

    private var composerPlaceholder: String {
        channel.isDM ? "Message \(channel.dmTitle)" : "Message #\(channel.name ?? "")"
    }

    /// "Alex is typing…", as a small tab sitting ON the composer's top
    /// hairline instead of a line inside the composer.
    ///
    /// Inside, every typing burst grew the composer by a line and shrank it
    /// back a few seconds later — resizing the list from the bottom each time,
    /// which slid the newest message under the composer (and, scrolled to the
    /// bottom, closed the near-bottom gate, so the next message landed out of
    /// sight). As an overlay it changes no layout at all.
    ///
    /// It straddles the hairline but sits clearly ABOVE the text box: only
    /// its bottom `typingPillDip` (4pt) hangs below the hairline, so 4pt of
    /// the composer's 8pt top padding stays open between the pill and
    /// whatever comes first in the composer (text box, reply bar, photo
    /// chips, voice recorder). The rest of its ~16–17pt (font-dependent)
    /// rises, 12–13pt, into the 15pt the list leaves under its newest row
    /// (see bottomSentinelHeight), so at the bottom of a conversation it
    /// covers no message text. (Under our own newest message that band is
    /// 6pt and holds the message's receipt, at the trailing edge, with the
    /// message text ~20pt up; the pill stops short of the receipt — see
    /// receiptDrop and typingPillTrailingRoom. While a text send is in flight
    /// the band holds its "Sending…" instead, at the leading edge, and the
    /// pill can cover that line's bottom ~3pt until the send lands.)
    /// Hit-testing is off: it is a label over whatever is beneath.
    ///
    /// The alignment guide that lifts it MUST sit on the ZStack, outside the
    /// `if let`. An overlay ignores a custom guide written on a view inside
    /// an `if` (or `switch`) — measured, both in the iPhone simulator and in
    /// a SwiftUI layout probe — and places that view's top on the hairline.
    /// That is what the December pill did: its guide sat inside the `if`, so
    /// it never straddled anything — it hung its whole height below the
    /// hairline, over the text box's top edge ("clips into the text box").
    private var typingPill: some View {
        // A plain value for the alignment closure (like the list's geometry
        // transforms), not a read of Self from inside it.
        let dip = Self.typingPillDip
        return ZStack(alignment: .topLeading) {
            if let typingText {
                Text(typingText)
                    .font(.zkSans(11))
                    .italic()
                    .foregroundColor(Theme.ink3)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 1.5)
                    .background(Theme.bg1)
                    .clipShape(Capsule())
                    .overlay(Capsule().strokeBorder(Theme.lineSoft, lineWidth: 1))
                    .padding(.leading, 16)
                    .padding(.trailing, typingPillTrailingRoom)
            }
        }
        .allowsHitTesting(false)
        .alignmentGuide(.top) { d in d.height - dip }
    }

    /// Room the typing pill leaves on its right. Rising into the list's
    /// bottom band, it shares that band with the jump control, which hovers
    /// 2pt above the hairline at the trailing edge (jumpToLatestButton) — and
    /// the composer draws above the list, so a long "… are typing…" line
    /// would paint over it. While that control shows, the line truncates
    /// short of it instead: the disc reaches 57.5pt in from the trailing edge,
    /// a gapped window's "Jump to present" capsule ~177pt (with its spinner).
    /// Same conditions as the control itself (see where it is placed).
    ///
    /// It shares the band with our own newest message's receipt too, lowered
    /// into it (receiptDrop) at the list's 16pt trailing inset. The widest is
    /// ~70pt of zkSans(10) ("Read 12:00 AM"; ~75 where the locale writes
    /// "p. m."), so 100 keeps the pill 9pt or more short of any of them at
    /// any width — and of the jump disc as well.
    private var typingPillTrailingRoom: CGFloat {
        if store.openWindowIsGapped { return 184 }
        if ownMessageEndsList(store.messages, channel: channel) { return 100 }
        if awayFromEnd { return 64 }
        return 16
    }

    /// How far the typing pill hangs below the composer's top hairline. Half
    /// the composer's 8pt top padding, so a 4pt gap stays between the pill
    /// and the text box below it. Less dip means more rise: the list's
    /// bottom band (bottomSentinelHeight) is sized for this value.
    private static let typingPillDip: CGFloat = 4

    private var typingNames: [String] {
        let now = Date()
        return store.typing.filter { $0.value > now }.keys.compactMap { nameForUser($0) }
    }

    private var typingText: String? {
        let names = typingNames
        if names.isEmpty { return nil }
        if names.count == 1 { return "\(names[0]) is typing…" }
        if names.count == 2 { return "\(names[0]) and \(names[1]) are typing…" }
        return "Several people are typing…"
    }

    private func nameForUser(_ id: String) -> String {
        if let r = channel.recipients?.first(where: { $0.id == id }) { return r.name }
        if let a = store.messages.first(where: { ($0.author?.id ?? $0.authorId) == id })?.author {
            return a.name
        }
        return "Someone"
    }

    /// A resend (ComposerResend) holds only while the composer holds exactly
    /// that send. Once it doesn't — a character typed or deleted, a pick
    /// added or removed, a reply chosen, the text scheduled or cleared — it is
    /// a different message for good, even if put back as it was: a later
    /// Send of the same words is a send of its own, not a repeat of the
    /// first one.
    private func dropStaleResend() {
        guard let pending = resend else { return }
        if pending.nonce(
            channelId: channel.id, text: draft, attachmentIds: pendingAttachments.map(\.id),
            replyToId: store.replyingTo?.id) == nil {
            resend = nil
        }
    }

    private func send() {
        // Sending dismisses the keyboard (mirrors iMessage/Discord).
        composerFocused = false
        if !pendingAttachments.isEmpty {
            // One attachment upload at a time, as the Send button enforces —
            // the Return key lands here too. Two full uploads at once hold
            // every pick, its prepared copy and both request bodies in memory.
            // Keep the picks and caption for when the first one finishes.
            guard !store.uploading else {
                store.errorText = "Wait for the current upload to finish."
                return
            }
            // All picked photos/videos go out as ONE message (the server
            // accepts up to 10 attachments per message). Clear the composer
            // optimistically for responsiveness, but keep a copy so a failed
            // upload restores the picks instead of silently losing them.
            let saved = pendingAttachments
            let caption = draft
            let replyId = store.replyingTo?.id
            // The same picks, caption and reply as a send that may already be
            // on the server: its nonce again (ComposerResend). Else a new one.
            // Only on a server with send_attempts (AppStore.sendAttemptsEnabled):
            // an older one stores each try anew anyway, and a cancel there
            // can only tell its own try's message by a nonce of its own.
            let repeatNonce = store.sendAttemptsEnabled
                ? resend?.nonce(
                    channelId: channel.id, text: caption, attachmentIds: saved.map(\.id), replyToId: replyId)
                : nil
            let nonce = repeatNonce ?? UUID().uuidString
            resend = nil
            draft = ""
            pendingAttachments = []
            pickerItems = []
            Task {
                // To THIS chat (the one on screen), like a text send — not
                // whatever `selectedChannel` happens to hold.
                let ok = await store.sendAttachments(
                    saved.map { (data: $0.data, filename: $0.filename, contentType: $0.mime) },
                    // The chips' own thumbnails: what the uploading bubble
                    // draws under its progress rings.
                    previews: saved.map(\.preview),
                    caption: caption,
                    in: channel,
                    nonce: nonce,
                    isResend: repeatNonce != nil
                )
                if !ok {
                    await MainActor.run {
                        pendingAttachments = saved
                        if draft.isEmpty { draft = caption }
                        // It may have landed even so (an error after the
                        // server stored it, a connection lost after the
                        // bytes went up): Send again, unchanged, is a retry
                        // with this nonce, answered with the stored message
                        // if there is one. Not after a cancel, or "sent,
                        // then deleted" (mayResend).
                        resend = store.mayResend(nonce)
                            ? ComposerResend(
                                nonce: nonce, channelId: channel.id, text: caption,
                                attachmentIds: saved.map(\.id), replyToId: replyId)
                            : nil
                    }
                }
            }
        } else {
            let content = applySlashTransform(draft).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !content.isEmpty else { return }
            // A share the sheet couldn't finish, unchanged: its nonce. (A
            // failed text send keeps its own on the bubble's Retry.)
            let nonce = resend?.nonce(
                channelId: channel.id, text: draft, attachmentIds: [], replyToId: store.replyingTo?.id)
            resend = nil
            draft = ""
            Task { await store.send(content, in: channel, nonce: nonce) }
        }
    }

    // MARK: Composer autocomplete (@mentions + :emoji:)

    /// The word currently being typed (everything after the last whitespace).
    /// Autocomplete keys off this; robust for the common case of typing at the
    /// end of the draft.
    private var trailingWord: String {
        if let idx = draft.lastIndex(where: { $0 == " " || $0 == "\n" || $0 == "\t" }) {
            return String(draft[draft.index(after: idx)...])
        }
        return draft
    }
    private var mentionQuery: String? {
        let w = trailingWord
        guard w.hasPrefix("@") else { return nil }
        return String(w.dropFirst())
    }
    private var emojiQuery: String? {
        let w = trailingWord
        guard w.hasPrefix(":"), w.count >= 2, !w.dropFirst().contains(":") else { return nil }
        return String(w.dropFirst())
    }
    private var mentionMatches: [GuildMember] {
        guard let q = mentionQuery else { return [] }
        let ql = q.lowercased()
        // Lowercase each member's fields ONCE — this runs on every keystroke and
        // the old code re-lowercased up to 5× per member (3 in filter, 2 in sort).
        let prepared = store.members.values.map { m -> (member: GuildMember, sortKey: String, hay: [String]) in
            (
                m,
                m.user.name.lowercased(),
                [m.user.name.lowercased(), (m.user.username ?? "").lowercased()]
            )
        }
        let filtered = ql.isEmpty ? prepared : prepared.filter { $0.hay.contains { $0.contains(ql) } }
        return Array(filtered.sorted { $0.sortKey < $1.sortKey }.prefix(6).map { $0.member })
    }
    /// @everyone / @here suggestions — guild channels only (DMs have no audience
    /// to mass-mention). The server enforces the Mention-Everyone permission on
    /// send, so a member without it gets a clear error rather than a silent drop.
    private var mentionLiterals: [String] {
        guard channel.guildId != nil, let q = mentionQuery else { return [] }
        let ql = q.lowercased()
        return ["everyone", "here"].filter { ql.isEmpty || $0.hasPrefix(ql) }
    }
    private var emojiMatches: [GuildEmoji] {
        guard let q = emojiQuery else { return [] }
        let ql = q.lowercased()
        // lazy → only lowercase names until 8 matches are found, instead of
        // lowercasing all 50+ emoji on every keystroke.
        return Array(store.guildEmojis.lazy.filter { $0.name.lowercased().contains(ql) }.prefix(8))
    }

    @ViewBuilder
    private var autocompleteBar: some View {
        if !mentionMatches.isEmpty || !mentionLiterals.isEmpty {
            VStack(spacing: 0) {
                ForEach(mentionLiterals, id: \.self) { lit in literalMentionRow(lit) }
                ForEach(mentionMatches) { m in mentionRow(m) }
            }
            .background(Theme.bg3).clipShape(RoundedRectangle(cornerRadius: 12))
            .padding(.bottom, 6)
        } else if !emojiMatches.isEmpty {
            VStack(spacing: 0) {
                ForEach(emojiMatches) { e in emojiRow(e) }
            }
            .background(Theme.bg3).clipShape(RoundedRectangle(cornerRadius: 12))
            .padding(.bottom, 6)
        } else if !slashMatches.isEmpty {
            VStack(spacing: 0) {
                ForEach(slashMatches) { c in slashRow(c) }
            }
            .background(Theme.bg3).clipShape(RoundedRectangle(cornerRadius: 12))
            .padding(.bottom, 6)
        }
    }

    private func mentionRow(_ m: GuildMember) -> some View {
        Button { applyMention(m) } label: {
            HStack(spacing: 8) {
                Avatar(url: m.user.avatarUrl, name: m.user.name, size: 24)
                Text(m.user.name)
                    .font(.zkSans(14, weight: .medium)).foregroundColor(Theme.ink1)
                if let u = m.user.username {
                    Text("@\(u)").font(.zkSans(12)).foregroundColor(Theme.ink4)
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle()).padding(.horizontal, 12).padding(.vertical, 8)
        }
        .buttonStyle(.plain)
    }

    private func emojiRow(_ e: GuildEmoji) -> some View {
        Button { applyEmoji(e) } label: {
            HStack(spacing: 8) {
                if let img = store.emojiImage(for: e) {
                    Image(uiImage: img).resizable().frame(width: 22, height: 22)
                } else {
                    Image(systemName: SmileySymbol.outline).font(.system(size: 16)).foregroundColor(Theme.ink3).frame(width: 22, height: 22)
                }
                Text(":\(e.name):").font(.zkSans(14, weight: .medium)).foregroundColor(Theme.ink1)
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle()).padding(.horizontal, 12).padding(.vertical, 8)
        }
        .buttonStyle(.plain)
    }

    private func applyMention(_ m: GuildMember) {
        draft = String(draft.dropLast(trailingWord.count)) + "<@\(m.userId)> "
    }
    private func applyLiteralMention(_ literal: String) {
        draft = String(draft.dropLast(trailingWord.count)) + "@\(literal) "
    }
    private func literalMentionRow(_ literal: String) -> some View {
        Button { applyLiteralMention(literal) } label: {
            HStack(spacing: 8) {
                Image(systemName: "at")
                    .font(.system(size: 13, weight: .bold)).foregroundColor(Theme.accent)
                    .frame(width: 24, height: 24)
                    .background(Theme.accent.opacity(0.15)).clipShape(Circle())
                Text("@\(literal)").font(.zkSans(14, weight: .semibold)).foregroundColor(Theme.ink1)
                Text(literal == "everyone" ? "Notify everyone in this channel" : "Notify those online")
                    .font(.zkSans(12)).foregroundColor(Theme.ink4)
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle()).padding(.horizontal, 12).padding(.vertical, 8)
        }
        .buttonStyle(.plain)
    }
    private func applyEmoji(_ e: GuildEmoji) {
        draft = String(draft.dropLast(trailingWord.count)) + ":\(e.name): "
    }

    // MARK: Slash commands (client-side text transforms)

    struct SlashCommand: Identifiable {
        let name: String, usage: String, description: String
        var id: String { name }
    }
    static let slashCommands: [SlashCommand] = [
        .init(name: "me", usage: "/me <action>", description: "Send an action — *you wave*"),
        .init(name: "shrug", usage: "/shrug [text]", description: "Append ¯\\_(ツ)_/¯"),
        .init(name: "tableflip", usage: "/tableflip [text]", description: "Append (╯°□°)╯︵ ┻━┻"),
        .init(name: "unflip", usage: "/unflip [text]", description: "Append ┬─┬ ノ( ゜-゜ノ)"),
        .init(name: "spoiler", usage: "/spoiler <text>", description: "Hide text behind a spoiler"),
    ]
    /// Active slash query: draft begins with "/" and the command name is still
    /// being typed (no whitespace yet).
    private var slashQuery: String? {
        guard draft.hasPrefix("/") else { return nil }
        let rest = String(draft.dropFirst())
        guard !rest.contains(where: { $0 == " " || $0 == "\n" || $0 == "\t" }) else { return nil }
        return rest
    }
    private var slashMatches: [SlashCommand] {
        guard let q = slashQuery else { return [] }
        let ql = q.lowercased()
        return MessageListView.slashCommands.filter { ql.isEmpty || $0.name.hasPrefix(ql) }
    }
    private func slashRow(_ c: SlashCommand) -> some View {
        Button { draft = "/\(c.name) " } label: {
            HStack(spacing: 8) {
                Text(c.usage).font(.zkMono(13, weight: .semibold)).foregroundColor(Theme.ink1)
                Text(c.description).font(.zkSans(12)).foregroundColor(Theme.ink4).lineLimit(1)
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle()).padding(.horizontal, 12).padding(.vertical, 8)
        }
        .buttonStyle(.plain)
    }

    /// Apply a built-in slash command to the outgoing text. Mirrors the web's
    /// transformSlashCommand: unknown commands pass through unchanged.
    private func applySlashTransform(_ input: String) -> String {
        guard input.hasPrefix("/") else { return input }
        let body = String(input.dropFirst())
        let name: String
        let arg: String
        if let sp = body.firstIndex(where: { $0 == " " || $0 == "\n" || $0 == "\t" }) {
            name = String(body[..<sp]).lowercased()
            arg = String(body[body.index(after: sp)...]).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            name = body.lowercased()
            arg = ""
        }
        let shrug = "¯\\_(ツ)_/¯"
        let tableflip = "(╯°□°)╯︵ ┻━┻"
        let unflip = "┬─┬ ノ( ゜-゜ノ)"
        let speaker = session.currentUser?.name ?? "someone"
        switch name {
        case "me": return arg.isEmpty ? input : "*\(speaker) \(arg)*"
        case "shrug": return arg.isEmpty ? shrug : "\(arg) \(shrug)"
        case "tableflip": return arg.isEmpty ? tableflip : "\(arg) \(tableflip)"
        case "unflip": return arg.isEmpty ? unflip : "\(arg) \(unflip)"
        case "spoiler": return arg.isEmpty ? input : "||\(arg)||"
        default: return input
        }
    }

    /// Put what the Share Extension staged (AppStore.consumeStagedShare) into
    /// this composer: its text joins the draft, its files become pending
    /// attachments, and the user presses send — never sent on its own. Only
    /// in the conversation it was shared to (a DM or a guild channel), or, when
    /// none was picked in the share sheet or it couldn't be opened, the one the
    /// user opens from the DM list. (In an encrypted
    /// chat that is still locked it waits in the hidden composer until unlock,
    /// and is encrypted at send like anything else.)
    ///
    /// Only while this list is the page on screen: a parent channel under a
    /// pushed thread, or a list on its way out, sees the same onChange and
    /// must not take the share into a conversation the user isn't looking at.
    private func takePendingShare() {
        guard let share = store.pendingShare else { return }
        if share.isExpired { store.expirePendingShare(); return }
        guard share.channelId == nil || share.channelId == channel.id,
              store.isShowingMessages(of: channel) else { return }
        store.pendingShare = nil
        // Into an empty composer, the composer then holds just the share.
        let wasEmpty = draft.isEmpty && pendingAttachments.isEmpty && store.replyingTo == nil
        if let text = share.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
            draft = draft.isEmpty ? text : draft + "\n" + text
        }
        for file in store.takeSharedFiles(share.files) {
            // Cap at the server's MAX_FILES_PER_MESSAGE (10).
            guard pendingAttachments.count < 10 else { break }
            let type = UTType(filenameExtension: (file.filename as NSString).pathExtension)
            let isVideo = type?.conforms(to: .movie) ?? false
            let preview = (type?.conforms(to: .image) ?? false) ? UIImage(data: file.data) : nil
            pendingAttachments.append(PendingAttachment(
                data: file.data, filename: file.filename,
                mime: type?.preferredMIMEType ?? "application/octet-stream",
                isVideo: isVideo, preview: preview))
        }
        // The share sheet sent this share and it may have landed (a failed
        // upload, re-staged; "Save for Zekktris" after a failure): Send,
        // with nothing changed, repeats that send's nonce, so a copy already
        // on the server is answered rather than posted again. Only in the
        // conversation it was sent to, and only if it is all the composer
        // holds — added to a draft, it is a different message.
        if wasEmpty, let sent = share.resend, sent.channelId == channel.id,
           !draft.isEmpty || !pendingAttachments.isEmpty {
            resend = ComposerResend(
                nonce: sent.nonce, channelId: channel.id, text: draft,
                attachmentIds: pendingAttachments.map(\.id), replyToId: nil)
        }
    }

    /// Add image(s) as pending attachments (same path as a picked photo).
    /// Called when the user pastes image(s) into the composer via the iOS
    /// keyboard (see ComposerTextView). Respects the 10-attachment cap.
    private func addPastedImages(_ images: [UIImage]) {
        for img in images {
            guard pendingAttachments.count < 10,
                  let data = img.jpegData(compressionQuality: 0.85) else { break }
            pendingAttachments.append(PendingAttachment(
                data: data, filename: "pasted.jpg", mime: "image/jpeg",
                isVideo: false, preview: img))
        }
    }

    /// Add documents picked with the attach menu's "File" entry.
    ///
    /// Same ten-per-message cap as every other way in (the server's
    /// MAX_FILES_PER_MESSAGE), plus PickedFileReader's per-file and
    /// per-message size caps. The reads run off the main actor — a 100 MB read
    /// there would freeze the composer — and whatever is left out is said out
    /// loud rather than silently dropped.
    private func addPickedFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        // Only read what can still fit: no point pulling ten 100 MB files into
        // memory to keep two of them.
        let wanted = Array(urls.prefix(max(0, 10 - pendingAttachments.count)))
        let overCount = urls.count - wanted.count
        let pendingBytes = pendingAttachments.reduce(0) { $0 + $1.data.count }
        Task {
            let outcomes = await Task.detached(priority: .userInitiated) { () -> [PickedFileReader.Outcome] in
                // One running budget across the batch, so a file that won't
                // fit is turned away from its size alone, before it is read.
                var budget = PickedFileReader.maxTotalBytes - pendingBytes
                var out: [PickedFileReader.Outcome] = []
                for url in wanted {
                    let outcome = PickedFileReader.read(url, budget: budget)
                    if case .added(let att) = outcome { budget -= att.data.count }
                    out.append(outcome)
                }
                return out
            }.value
            await MainActor.run {
                var added: [PendingAttachment] = []
                var tooBig: [String] = []
                var overTotal: [String] = []
                var unreadable: [String] = []
                for outcome in outcomes {
                    switch outcome {
                    case .added(let att): added.append(att)
                    case .tooBig(let name): tooBig.append(name)
                    case .overTotal(let name): overTotal.append(name)
                    case .unreadable(let name): unreadable.append(name)
                    }
                }
                // Re-check the room and the total: a photo-picker load may have
                // landed while these were being read.
                var room = max(0, 10 - pendingAttachments.count)
                var total = pendingAttachments.reduce(0) { $0 + $1.data.count }
                var leftOut = overCount
                for att in added {
                    if room == 0 {
                        leftOut += 1
                    } else if total + att.data.count > PickedFileReader.maxTotalBytes {
                        overTotal.append(att.filename)
                    } else {
                        pendingAttachments.append(att)
                        room -= 1
                        total += att.data.count
                    }
                }

                var notes: [String] = []
                if tooBig.count == 1 {
                    notes.append("\(tooBig[0]) is over 100 MB, so it wasn't added.")
                } else if tooBig.count > 1 {
                    notes.append("\(tooBig.count) files are over 100 MB, so they weren't added.")
                }
                if overTotal.count == 1 {
                    notes.append("\(overTotal[0]) wasn't added: a message's attachments can total at most 100 MB.")
                } else if overTotal.count > 1 {
                    notes.append("\(overTotal.count) files weren't added: a message's attachments can total at most 100 MB.")
                }
                if unreadable.count == 1 {
                    notes.append("Couldn't read \(unreadable[0]).")
                } else if unreadable.count > 1 {
                    notes.append("Couldn't read \(unreadable.count) files.")
                }
                if leftOut > 0 {
                    let which = leftOut == 1 ? "1 file was" : "\(leftOut) files were"
                    notes.append("A message holds at most 10 attachments, so \(which) left out.")
                }
                if !notes.isEmpty { store.errorText = notes.joined(separator: " ") }
            }
        }
    }

    private func loadPickedItems(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        Task {
            var loaded: [PendingAttachment] = []
            for item in items {
                guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
                let type = item.supportedContentTypes.first
                let isVideo = type?.conforms(to: .movie) ?? false
                let ext = type?.preferredFilenameExtension ?? (isVideo ? "mov" : "jpg")
                let mime = type?.preferredMIMEType ?? (isVideo ? "video/quicktime" : "image/jpeg")
                // Images get a thumbnail preview; videos use an icon (decoding
                // a frame is expensive and not worth it for a 56pt chip). Skip
                // anything that's neither a decodable image nor a video.
                let preview = isVideo ? nil : UIImage(data: data)
                if !isVideo && preview == nil { continue }
                loaded.append(PendingAttachment(
                    data: data,
                    filename: isVideo ? "video.\(ext)" : "image.\(ext)",
                    mime: mime,
                    isVideo: isVideo,
                    preview: preview
                ))
            }
            let toAdd = loaded
            await MainActor.run {
                // Cap at the server's MAX_FILES_PER_MESSAGE (10).
                let room = max(0, 10 - pendingAttachments.count)
                if room > 0 { pendingAttachments.append(contentsOf: toAdd.prefix(room)) }
                // Reset the selection so re-picking the same asset re-fires
                // onChange (and the empty value is ignored by the guard above).
                pickerItems = []
            }
        }
    }

    // MARK: Grouping

    /// Show the author header row when this message starts a new author group
    /// (or sits just under a date divider).
    /// Re-show the author header (avatar + name) at least this often within an
    /// uninterrupted run from the same sender, so a long run (person, bot, or
    /// webhook) doesn't lose its label and you don't have to scroll up to see
    /// who's talking.
    private let headerEveryNInRun = 6

    /// A system/server NOTICE — a streak warning, a poke, a call summary or a
    /// disappearing-timer change — renders as a centered line with NO avatar
    /// (see streakWarningRow / pokeRow / systemRow / disappearingNoticeRow), so it
    /// breaks the author grouping: the next real message must re-show its header
    /// and a same-author run can't be "continued" across one.
    private func isNoticeRow(_ m: Message) -> Bool {
        m.metadata?.kind == "streak_warning" || m.metadata?.kind == "poke" || m.type == "system_call"
            || DisappearingTimer.isNotice(m) || ZekkPet.isNotice(m)
    }

    /// Header and divider flags for every row, in ONE forward pass over the
    /// list's per-pass snapshot.
    ///
    /// Reading the snapshot, not the live `store.messages`, keeps a lazily-built
    /// row from computing its header against an array that has since shifted (a
    /// prepend, or the cache seed being replaced by the server window). And one
    /// pass replaces a per-row backward walk over each same-author run, which
    /// was O(n·run): fine for the dozen rows a lazy stack built, ~10ms per
    /// render for a long single-author run (a bot channel, notes to self) once
    /// the newest 80 rows are built eagerly.
    private func rowFlags(for rows: [Message]) -> [RowFlags] {
        var flags: [RowFlags] = []
        flags.reserveCapacity(rows.count)
        // Rows since the run last showed its author by count. Which rows do
        // is settled when they are first drawn: counted anew from the run's
        // first loaded row each time, a page that goes in above would move
        // the names of a whole run about.
        var since = 0
        let settled = rowMemo.repeats
        var repeats: [String: RowMemo.Repeat] = [:]
        repeats.reserveCapacity(rows.count)
        defer { rowMemo.repeats = repeats }
        for index in rows.indices {
            let current = rows[index]
            let dateDivider = shouldShowDateDivider(at: index, in: rows)
            let header: Bool
            if index == 0 {
                since = 0
                repeats[current.id] = RowMemo.Repeat(above: nil, shows: true)
                header = true
            } else {
                let previous = rows[index - 1]
                let continuesRun = previous.authorId == current.authorId
                    && !dateDivider && !isNoticeRow(previous)
                let again: Bool
                if !continuesRun {
                    again = true
                } else if let known = settled[current.id], known.above == previous.id {
                    again = known.shows
                } else {
                    again = since + 1 == headerEveryNInRun
                }
                since = again ? 0 : since + 1
                repeats[current.id] = RowMemo.Repeat(above: previous.id, shows: again)
                header = dateDivider
                    // A notice (streak/call) just above broke the visual run, so
                    // re-show the author header even if the notice was posted
                    // under the SAME authorId (streak warnings are authored by a
                    // participant) — the "show the profile picture again after
                    // a server message" case.
                    || isNoticeRow(previous)
                    || current.authorId != previous.authorId
                    // Break the group on a time gap: a message sent a minute or
                    // more after the previous one re-shows the avatar + name +
                    // timestamp, so separate exchanges don't read as one clump.
                    || startsNewExchange(after: previous, current)
                    // A message YOU sent that someone else has reacted to
                    // re-shows your avatar once it's "settled" — seen, or older
                    // than 5 minutes — so the reaction is clearly attributed.
                    || reactedOwnSettled(current)
                    // Same-author continuation: re-show the header on every Nth
                    // message of the run.
                    || again
            }
            flags.append(RowFlags(dateDivider: dateDivider,
                                  unreadDivider: shouldShowUnreadDivider(at: index, in: rows),
                                  header: header))
        }
        return flags
    }

    /// A minute or more since the previous message.
    private func startsNewExchange(after previous: Message, _ current: Message) -> Bool {
        guard let dp = messageDate(previous.createdAt),
              let dc = messageDate(current.createdAt) else { return false }
        return dc.timeIntervalSince(dp) >= 60
    }

    /// True for one of YOUR OWN messages that another person has reacted to and
    /// that has "settled": been seen (DM read receipt) OR is older than 5
    /// minutes. Used to re-show the author header/avatar on an otherwise-grouped
    /// reacted message so the reaction is clearly attributed to it.
    private func reactedOwnSettled(_ m: Message) -> Bool {
        guard let me = store.currentUserId, m.authorId == me else { return false }
        // A reaction from someone other than me (my own counts as 1 when `me`).
        let othersReacted = (m.reactions ?? []).contains { $0.count > ($0.me ? 1 : 0) }
        guard othersReacted else { return false }
        if m.viewedAt != nil { return true }                          // seen
        if let d = messageDate(m.createdAt),
           Date().timeIntervalSince(d) > 300 { return true }          // >5 min old
        return false
    }

    /// Show a date divider above the first message and whenever the calendar
    /// day changes between consecutive messages.
    private func shouldShowDateDivider(at index: Int, in rows: [Message]) -> Bool {
        guard index < rows.count else { return false }
        if index == 0 { return true }
        return isDifferentDay(rows[index - 1].createdAt, rows[index].createdAt)
    }

    /// Show the "New messages" divider before the first message newer than the
    /// frozen unread boundary captured when the channel was opened.
    private func shouldShowUnreadDivider(at index: Int, in rows: [Message]) -> Bool {
        guard let boundary = store.unreadBoundaryId, index < rows.count else { return false }
        guard snowflakeGreater(rows[index].id, than: boundary) else { return false }
        if index == 0 { return true }
        return !snowflakeGreater(rows[index - 1].id, than: boundary)
    }

    /// The row a guild channel with unread history lands on: the first loaded
    /// message past the frozen unread boundary, CLAMPED so the landing can
    /// never sit further back than `unreadLandingMaxRowsBack` rows from the
    /// newest.
    ///
    /// Unclamped (the previous `firstUnreadId`), a channel whose unread count
    /// meets or exceeds the 50-message window — or whose read state was synced
    /// stale from another device — makes EVERY loaded message newer than the
    /// boundary, so the target resolves to `store.messages.first` and the open
    /// lands on the OLDEST loaded row. That is the "way too far up" in the bug
    /// report, and it is self-reinforcing: sitting at the top with
    /// `hasMoreMessages` true means the first flick pages in another 50.
    ///
    /// The divider-landing policy itself is deliberate and matches web — only
    /// the distance is capped.
    private func unreadLandingId(_ boundary: String) -> String? {
        guard let first = store.messages.firstIndex(where: {
            snowflakeGreater($0.id, than: boundary)
        }) else { return nil }
        let clamped = max(first, store.messages.count - Self.unreadLandingMaxRowsBack)
        guard clamped >= 0, clamped < store.messages.count else { return nil }
        return store.messages[clamped].id
    }
}

/// A single message. With `showHeader`, renders avatar + name + time; grouped
/// A run of message content: either plain text (markdown-rendered) or a
/// resolved custom emoji to render inline.
private enum ContentSeg {
    case text(String)
    case emoji(GuildEmoji)
}

/// Centered date separator shown between messages on different calendar days.
struct DateDividerView: View {
    let label: String
    var body: some View {
        HStack(spacing: 12) {
            Rectangle().fill(Theme.line).frame(height: 1)
            Text(label.uppercased())
                .font(.zkSans(10, weight: .semibold))
                .tracking(0.8)
                .foregroundColor(Theme.ink3)
                .fixedSize()
            Rectangle().fill(Theme.line).frame(height: 1)
        }
        .padding(.vertical, 8)
    }
}

/// "New messages" separator marking where the user last left off: rule and
/// label in the theme's accent (it marks a place, not an error, so not red).
struct UnreadDividerView: View {
    /// The Appearance theme (store.themeId). Not read in body: it's what
    /// makes SwiftUI re-run body on a theme switch. Theme.* is a plain
    /// static, and a view whose inputs are unchanged keeps its old body, so
    /// without an input that changes the divider stayed in the old accent.
    let themeId: String

    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(Theme.accent).frame(height: 1)
            Text("New messages")
                .font(.zkSans(10, weight: .bold))
                .foregroundColor(Theme.accent)
                .fixedSize()
        }
        .padding(.vertical, 3)
    }
}

/// Immutable per-row snapshot computed once by MessageListView so MessageRow
/// can be `Equatable` and SKIP re-rendering when unrelated store churn fires
/// (a presence/typing burst, a reaction on another row, a sibling message
/// edit). It captures every value the row reads off the store that can change
/// INDEPENDENTLY of the message itself — so == over this struct is a complete
/// "did anything this row shows change?" test. Per-message mutable state
/// (reactions, pinned, editedAt, sendState, attachments, poll, embeds) lives
/// inside `message`, which is compared whole. The three version Ints stand in
/// for the rarely-changing name/emoji maps the row resolves at render time
/// through MessageRow's non-observing plain `store` ref.
struct MessageRowData: Equatable {
    var message: Message
    var channel: Channel
    var showHeader: Bool
    /// 1:1 DM read receipt ("Sent"/"Delivered"/"Read"); set only on the anchor
    /// messages, mirroring the web.
    var dmReceipt: String?
    var currentUserId: String?
    /// Resolved author presence ("online"/"idle"/…) — precomputed so presence
    /// churn that doesn't change THIS author's status is a no-op for the row.
    var authorStatus: String
    /// Author name color as raw RGB (nil = none); see AppStore.memberColorRGB.
    var authorColorRGB: Int?
    /// Decrypted/locked content state (drives the body text vs lock label).
    var display: AppStore.MessageDisplay
    /// The message this one replies to (for the reply preview), if loaded.
    var repliedMessage: Message?
    /// Display state of `repliedMessage` (so the preview text needs no second
    /// store call at render).
    var repliedDisplay: AppStore.MessageDisplay?
    /// Client-resolved embeds for an E2EE message (server can't unfurl it).
    var localEmbeds: [MessageEmbed]
    /// Save/Unsave menu label state.
    var isSaved: Bool
    /// The resolved line of a disappearing-timer notice ("You set …" /
    /// "<name> set …") or a Zekk Pet notice ("You and Sam adopted …"); nil
    /// for every other row.
    var noticeText: String?
    var emojiCatalogVersion: Int
    var mentionContextVersion: Int
    var e2eeUnlockVersion: Int
    /// The Appearance theme (store.themeId). A Zekk Pet notice draws its
    /// glyph in it (ZekkPetPalette.forTheme); every other row only needs ==
    /// to differ on a theme switch. The row draws its mention chips, links
    /// and other accents with Theme.*, a plain static nothing observes, so
    /// rows on screen during a switch (the chat under the Settings sheet)
    /// kept the old accent until their data next changed.
    var themeId: String
    /// The row a reply jump just landed on (store.highlightedMessageId): it
    /// carries a wash that fades out. True for one row at a time.
    var isHighlighted: Bool = false
}

/// follow-ups render just the content indented to align under the name.
struct MessageRow: View, Equatable {
    /// Plain (NON-observing) store reference: used only to INVOKE actions and
    /// for pure render-time lookups (emoji/mention maps). Holding it as a plain
    /// `let` — not @EnvironmentObject — means store mutations do NOT invalidate
    /// this row; only a change to `data` (compared in ==) re-renders it.
    let store: AppStore
    let data: MessageRowData
    @Environment(\.openURL) private var openURL

    // Convenience accessors so the body reads exactly as before.
    private var message: Message { data.message }
    private var channel: Channel { data.channel }
    private var showHeader: Bool { data.showHeader }
    private var dmReceipt: String? { data.dmReceipt }

    /// Equality over the value snapshot only — never the store (same singleton
    /// for every row) and never closures (the row stores none; menu/sheet
    /// actions call `store` directly). `.equatable()` at the ForEach site makes
    /// SwiftUI consult this before re-running the body.
    static func == (lhs: MessageRow, rhs: MessageRow) -> Bool { lhs.data == rhs.data }

    private let gutter: CGFloat = 52

    @State private var showEdit = false
    /// "Delete message?" is there, and open.
    @State private var askingToDelete = false
    @State private var showDeleteConfirm = false
    @State private var showForward = false
    @State private var showReactionPicker = false
    @State private var editText = ""
    @State private var videoToPlay: VideoItem?
    // Share-sheet item for a single image's "Share…" action, now hosted in the
    // row's own context menu (see singleSavableImage / menuItems) instead of a
    // nested .imageActions menu that used to swallow the reaction menu.
    @State private var imageShareItem: ImageShareItem?
    /// The picture for the share sheet is being fetched.
    @State private var preparingShare = false
    // A masked link tapped in this row, waiting on "Leave Zekktris?"
    // (see linkOpenURL).
    @State private var showExternalLinkPrompt = false
    @State private var pendingExternalLink: URL?

    var body: some View {
        // Web parity: ONLY system_call renders as a quiet notice line.
        // Other system messages (system_join welcomes, pins, …) render
        // as a regular row — the joiner's avatar on the left, name, and
        // the welcome text, as if they sent it.
        if message.metadata?.kind == "streak_warning" {
            streakWarningRow
        } else if message.metadata?.kind == "poke" {
            pokeRow
        } else if DisappearingTimer.isNotice(message) {
            // Disappearing-timer change: a quiet centered notice with no
            // context menu (nothing to edit, react to or reply to).
            disappearingNoticeRow
        } else if ZekkPet.isNotice(message) {
            // Zekk Pet news: the same quiet notice, with a small pet glyph.
            petNoticeRow
        } else if message.type == "system_call" {
            systemRow
        } else {
        rowContent
            .contextMenu { menuItems }
            .sheet(isPresented: $showEdit) {
                EditMessageSheet(message: message, text: $editText)
            }
            .sheet(isPresented: $showForward) {
                ForwardSheet(message: message)
            }
            .sheet(isPresented: $showReactionPicker) {
                EmojiPickerSheet { emoji in
                    showReactionPicker = false
                    react(emoji)
                }
            }
            // Only there while it is asked: a dialog in waiting follows its
            // anchor about, and sixty of them cost more per frame of scrolling
            // than all the rest of the rows. It opens once it is there: one
            // that is new and open at once is lost while the menu closes.
            .background {
                if askingToDelete {
                    Color.clear
                        .confirmationDialog("Delete message?", isPresented: $showDeleteConfirm, titleVisibility: .visible) {
                            Button("Delete", role: .destructive) {
                                Task { await store.deleteMessage(message) }
                            }
                            Button("Cancel", role: .cancel) {}
                        }
                        .onAppear { showDeleteConfirm = true }
                        .onChange(of: showDeleteConfirm) { _, shown in
                            if !shown { askingToDelete = false }
                        }
                }
            }
            .fullScreenCover(item: $videoToPlay) { item in
                VideoLightboxView(url: item.url)
            }
            .sheet(item: $imageShareItem) { ActivityItemsView(items: [$0.image]) }
            .keepsRow(preparingShare)
            // The words of web's link-channel prompt; the host is the one the
            // link really opens, whatever its text says.
            .alert("Leave Zekktris?", isPresented: $showExternalLinkPrompt,
                   presenting: pendingExternalLink) { url in
                Button("Cancel", role: .cancel) {}
                Button("Open") { openURL(url) }
            } message: { url in
                Text(verbatim: "You're about to visit an external site:\n" + MarkdownLinks.hostLabel(url))
            }
        }
    }

    /// Web parity: system_call renders "Missed call from X" (red) or
    /// "Call ended · 5m 23s" as a quiet notice line.
    @ViewBuilder
    private var systemRow: some View {
        HStack(spacing: 7) {
            let missed = message.metadata?.missed ?? false
            // Red "missed" styling only when the viewer actually missed a call —
            // i.e. they're the callee. The caller's own unanswered call ("No
            // answer") reads as a quiet, neutral notice, not an alert.
            let alert = missed && message.metadata?.initiatorId != data.currentUserId
            Image(systemName: alert ? "phone.arrow.down.left" : "phone")
                .font(.system(size: 11))
                .foregroundColor(alert ? Theme.dangerSoft.opacity(0.85) : Theme.ink3)
            Text(callSummary)
                .font(.zkSans(12))
                .foregroundColor(alert ? Theme.dangerSoft.opacity(0.9) : Theme.ink2)
            Text("·").foregroundColor(Theme.ink4)
            Text(shortTime(message.createdAt))
                .font(.zkSans(11))
                .foregroundColor(Theme.ink4)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 4)
        .padding(.leading, gutter)
    }

    /// "Your streak ends soon" warning — a quiet centered notice (not a bubble
    /// from the author), mirroring the system_call notice style. Content comes
    /// straight from the server message, which already leads with a 🔥 emoji —
    /// so no separate (blue, accent-tinted) flame icon here.
    private var streakWarningRow: some View {
        HStack(spacing: 0) {
            Spacer(minLength: 0)
            Text(message.text)
                .font(.zkSans(12))
                .foregroundColor(Theme.ink2)
                .multilineTextAlignment(.center)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 5)
        .padding(.horizontal, gutter)
    }

    /// The disappearing-messages timer changed — a centered notice with the
    /// timer glyph ("You set disappearing messages to 1 day.", "Alex turned
    /// off disappearing messages."). The line is resolved in rowData from
    /// the notice's metadata; the content is the server's fallback.
    private var disappearingNoticeRow: some View {
        HStack(spacing: 6) {
            Spacer(minLength: 0)
            Image(systemName: "timer")
                .font(.system(size: 11))
                .foregroundColor(Theme.ink3)
            Text(data.noticeText ?? message.text)
                .font(.zkSans(12))
                .foregroundColor(Theme.ink2)
                .multilineTextAlignment(.center)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 5)
        .padding(.horizontal, gutter)
        .accessibilityElement(children: .combine)
    }

    /// Something happened to the DM's Zekk Pet — a centered notice with a
    /// small pet glyph in the viewer's theme ("You and Sam adopted a Zekk
    /// Pet! 🥚", "Zekk grew into a Kid!"). The line is resolved in rowData
    /// from the notice's metadata; the content is the server's fallback.
    private var petNoticeRow: some View {
        let art = ZekkPet.noticeArt(event: message.metadata?.event, stage: message.metadata?.stage)
        return HStack(spacing: 6) {
            Spacer(minLength: 0)
            ZekkPetArt(stage: art.stage, mood: art.mood, palette: ZekkPetPalette.forTheme(data.themeId),
                       animated: false)
                .frame(width: 16, height: 16)
                .accessibilityHidden(true)
            Text(data.noticeText ?? message.text)
                .font(.zkSans(12))
                .foregroundColor(Theme.ink2)
                .multilineTextAlignment(.center)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 5)
        .padding(.horizontal, gutter)
        .accessibilityElement(children: .combine)
    }

    /// A poke / nudge — a centered notice ("👉 Alice poked you", or "👉 You
    /// poked them" on your own). The recipient's device also buzzes on arrival
    /// (AppStore MESSAGE_CREATE handler).
    private var pokeRow: some View {
        let variant = PokeVariant(rawValue: message.metadata?.pokeType ?? "poke") ?? .poke
        let isMine = message.metadata?.initiatorId == data.currentUserId
        let text = isMine
            ? "You \(variant.sentVerb)"
            : "\(message.author?.name ?? "Someone") \(variant.verb)"
        return HStack(spacing: 6) {
            Spacer(minLength: 0)
            Text(variant.emoji).font(.system(size: 15))
            Text(text).font(.zkSans(12)).foregroundColor(Theme.ink2)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 5)
        .padding(.horizontal, gutter)
    }

    private var callSummary: String {
        let missed = message.metadata?.missed ?? false
        let caller = message.author?.name ?? "Someone"
        if missed {
            // The caller (initiator) shouldn't read "Missed call from <self>".
            // For them an unanswered call is simply "No answer"; the callee
            // still sees "Missed call from <caller>".
            if message.metadata?.initiatorId == data.currentUserId { return "No answer" }
            return "Missed call from \(caller)"
        }
        let ms = message.metadata?.durationMs ?? 0
        let total = ms / 1000
        let label: String
        if total >= 3600 {
            label = "\(total / 3600)h \((total % 3600) / 60)m"
        } else if total >= 60 {
            label = "\(total / 60)m \(total % 60)s"
        } else {
            label = "\(total)s"
        }
        return "Call ended · \(label)"
    }

    static let quickEmoji = ["👍", "❤️", "😂", "🎉", "😮", "😢", "🙏", "🔥"]

    @ViewBuilder
    private var menuItems: some View {
        Menu {
            ForEach(MessageRow.quickEmoji, id: \.self) { e in
                Button(e) { react(e) }
            }
            Divider()
            Button { showReactionPicker = true } label: {
                Label("More…", systemImage: "plus.circle")
            }
        } label: {
            Label("Add reaction", systemImage: SmileySymbol.outline)
        }
        Button { store.setReply(message) } label: {
            Label("Reply", systemImage: "arrowshape.turn.up.left")
        }
        // Never in a DM or group DM: the server refuses every pin there
        // ("Cannot pin messages in a DM"), and the header has no Pins button
        // to show one. Nor on a send still in flight or failed: the server
        // doesn't know that message. In a server channel the server decides
        // (Manage Messages, with channel overrides, which the app can't see
        // for every member), as before.
        if !channel.isDM && message.sendState == nil {
            Button { Task { await store.togglePin(message) } } label: {
                Label(message.pinned == true ? "Unpin" : "Pin",
                      systemImage: message.pinned == true ? "pin.slash" : "pin")
            }
        }
        Button { showForward = true } label: {
            Label("Forward", systemImage: "arrowshape.turn.up.right")
        }
        Button { Task { await store.toggleSave(message) } } label: {
            Label(data.isSaved ? "Unsave" : "Save",
                  systemImage: data.isSaved ? "bookmark.slash" : "bookmark")
        }
        // Only CONFIRMED own messages get Edit/Delete. An optimistic
        // placeholder (sendState "sending"/"failed") has a client-UUID id,
        // so editing/deleting it PATCHes /messages/<UUID> → 400 and the
        // edit is silently lost — which read as "I can't edit the message I
        // just sent." Failed rows have their own inline Retry/Delete.
        if isOwn && message.sendState == nil && withinMutateWindow {
            Button { beginEdit() } label: {
                Label("Edit", systemImage: "pencil")
            }
            Button(role: .destructive) { askingToDelete = true } label: {
                Label("Delete", systemImage: "trash")
            }
        }
        // Image actions live in THIS row menu (not a nested .imageActions
        // context menu on the photo) so that long-pressing a single photo still
        // reaches "Add reaction" above. Only shown when the message's sole media
        // is an image (plain OR E2EE); the provider decrypts on demand.
        if let img = singleSavableImage {
            Divider()
            Button {
                Task { if let i = await loadSingleImage(img) { _ = await PhotoSaver.save(i) } }
            } label: { Label("Save to Photos", systemImage: "square.and.arrow.down") }
            Button {
                Task { if let i = await loadSingleImage(img) { await MainActor.run { UIPasteboard.general.image = i } } }
            } label: { Label("Copy Image", systemImage: "doc.on.doc") }
            Button {
                preparingShare = true
                Task {
                    defer { preparingShare = false }
                    if let i = await loadSingleImage(img) { imageShareItem = ImageShareItem(image: i) }
                }
            } label: { Label("Share…", systemImage: "square.and.arrow.up") }
        }
    }

    /// The message's sole image attachment (plain or E2EE), when there's exactly
    /// one media attachment and it's an image — i.e. the `singleMedia` case.
    /// Drives the image actions folded into `menuItems`. nil for text-only,
    /// single-video, multi-media (grid), and file/voice messages.
    private var singleSavableImage: Attachment? {
        // Not while it's still uploading: its url is a local stand-in.
        guard message.sendState == nil, let attachments = message.attachments else { return nil }
        let media = attachments.filter { att in
            att.isVoiceMessage != true &&
            (isEncrypted(att) ? encryptedInnerIsImage(att) : (att.isImage || att.isVideo))
        }
        guard media.count == 1, let only = media.first, isGridImage(only) else { return nil }
        // Save/Copy/Share all resolve the FULL-SIZE bytes; once retention has
        // aged the original out there are none to resolve, so the actions drop
        // out of the menu rather than failing silently on a dead URL.
        guard !only.blobExpired else { return nil }
        return only
    }

    /// Resolve the full-resolution UIImage for a single image attachment —
    /// decrypting E2EE bytes off the main actor, or loading the plain URL.
    private func loadSingleImage(_ att: Attachment) async -> UIImage? {
        // Belt-and-braces: the menu already hides these actions for an expired
        // original (singleSavableImage), and neither branch below has anything
        // to fetch once the full-size object is gone.
        guard !att.blobExpired else { return nil }
        if isEncrypted(att) {
            guard let data = await store.decryptedAttachmentData(att, in: channel) else { return nil }
            return await Task.detached(priority: .userInitiated) { UIImage(data: data) }.value
        }
        guard let url = assetURL(att.url) else { return nil }
        return await RetryingImage.load(url)
    }

    private var isOwn: Bool {
        let authorId = message.authorId ?? message.author?.id
        return authorId != nil && authorId == data.currentUserId
    }

    /// Authors can edit/delete their own message only within a minute of
    /// posting (matches the server). After that the menu hides both actions.
    /// Re-evaluated each time the menu opens, so it locks once the minute is up.
    private var withinMutateWindow: Bool {
        guard let d = messageDate(message.createdAt) else { return true }
        return Date().timeIntervalSince(d) <= 60
    }

    private func beginEdit() {
        switch data.display {
        case .text(let t): editText = t
        default: editText = message.text
        }
        showEdit = true
    }

    private func react(_ emoji: String) {
        Task { await store.toggleReaction(message, emoji: emoji) }
    }

    @ViewBuilder
    private var replyPreview: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrowshape.turn.up.left.fill")
                .font(.system(size: 10))
                .foregroundColor(Theme.ink3)
            if let replied = data.repliedMessage {
                Avatar(url: replied.author?.avatarUrl, name: replied.author?.name ?? "?",
                       size: 16, ringColor: Theme.bg1)
                Text(replied.author?.name ?? "Unknown")
                    .font(.zkSans(12, weight: .semibold))
                    .foregroundColor(Theme.ink2)
                Text(replyPreviewText(replied, display: data.repliedDisplay ?? .text(replied.text)))
                    .font(.zkSans(12))
                    .foregroundColor(Theme.ink3)
                    .lineLimit(1)
            } else {
                Text("Replying to a message")
                    .font(.zkSans(12))
                    .foregroundColor(Theme.ink3)
                    .italic()
            }
        }
        .padding(.bottom, 1)
        // Tap the quote to see the message it answers, in place (store.
        // jumpToMessage: centred and washed when loaded; fetched around it
        // when not; "isn't available" when it's gone). Android had this for
        // loaded originals only; web's quote isn't clickable yet.
        .contentShape(Rectangle())
        .onTapGesture {
            if let rid = message.replyToId { store.jumpToMessage(rid) }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel("Jump to original message")
        .accessibilityValue(replyPreviewAccessibilityValue)
    }

    /// What the quote says, for VoiceOver: the label is the action, this is
    /// the content it would otherwise read.
    private var replyPreviewAccessibilityValue: String {
        guard let replied = data.repliedMessage else { return "Replying to a message" }
        let text = replyPreviewText(replied, display: data.repliedDisplay ?? .text(replied.text))
        return "\(replied.author?.name ?? "Unknown"): \(text)"
    }

    private func replyPreviewText(_ m: Message, display: AppStore.MessageDisplay) -> String {
        switch display {
        case .text(let t):
            // `t` (from repliedDisplay) is already profanity-masked upstream in
            // rowData when the viewer is a supervised child with the filter on.
            if !t.isEmpty { return t }
            if m.sticker != nil { return "🏷️ Sticker" }
            if m.attachments?.contains(where: { $0.isVoiceMessage == true }) == true { return "🎤 Voice message" }
            if m.attachments?.isEmpty == false { return "📎 Attachment" }
            if m.poll != nil { return "📊 Poll" }
            return "Message"
        case .locked, .undecryptable:
            return "🔒 Encrypted message"
        }
    }

    /// Webhook persona (web parity): when set, the override name/avatar
    /// replace the author's user record everywhere in the row.
    private var isWebhook: Bool { message.webhookId != nil }
    /// A "member joined" welcome (system_join) is authored in the data by the
    /// joining user, but reads as the SERVER welcoming the newcomer — so we
    /// swap the author identity to the guild's name + icon (the welcome body
    /// still @-mentions the newcomer). Also suppresses the joiner's profile
    /// tap, role color, clan tag, decoration, and BOT badge on this row.
    private var isServerAuthor: Bool { message.type == "system_join" }
    private var systemJoinGuild: Guild? {
        guard isServerAuthor else { return nil }
        if let gid = data.channel.guildId {
            return store.guilds.first(where: { $0.id == gid }) ?? store.selectedGuild
        }
        return store.selectedGuild
    }
    private var displayName: String {
        if let g = systemJoinGuild { return g.name }
        if isWebhook { return message.authorOverrideName ?? message.author?.name ?? "Webhook" }
        // In a DM, the peer's messages show the viewer's personal nickname.
        if data.channel.isDM, let nick = store.dmNickname(message.author?.id) { return nick }
        return message.author?.name ?? "Unknown"
    }
    private var displayAvatarUrl: String? {
        if let g = systemJoinGuild { return g.iconUrl }
        if isWebhook { return message.authorOverrideAvatar ?? message.author?.avatarUrl }
        return message.author?.avatarUrl
    }

    private var rowContent: some View {
        HStack(alignment: .top, spacing: 0) {
            if showHeader {
                Avatar(
                    url: displayAvatarUrl,
                    name: displayName,
                    size: 40,
                    status: (isWebhook || isServerAuthor) ? nil : data.authorStatus,
                    ringColor: Theme.bg1,
                    decoration: (isWebhook || isServerAuthor) ? nil : message.author?.avatarDecoration,
                    toneId: isServerAuthor
                        ? systemJoinGuild?.id
                        : (isWebhook ? message.webhookId : (message.authorId ?? message.author?.id))
                )
                .frame(width: gutter, alignment: .leading)
                .onTapGesture { if !isWebhook, !isServerAuthor, let a = message.author { store.openProfile(a) } }
            } else if message.expireAfterSeconds != nil {
                // A grouped row has no header line to carry the time, so its
                // disappearing-timer icon sits in the gutter, under the
                // avatar column.
                disappearingIcon
                    .frame(width: 40)
                    .padding(.top, 5)
                    .frame(width: gutter, alignment: .leading)
            } else {
                Color.clear.frame(width: gutter)
            }

            VStack(alignment: .leading, spacing: 4) {
                if message.replyToId != nil {
                    replyPreview
                }
                if showHeader {
                    HStack(alignment: .center, spacing: 4) {
                        if !isWebhook, !isServerAuthor, let a = message.author { NameTag(a) }
                        StaffName((isWebhook || isServerAuthor) ? nil : message.author,
                                  text: displayName,
                                  color: (isWebhook || isServerAuthor) ? Theme.ink1 : (data.authorColorRGB.map { store.color(fromRGB: $0) } ?? Theme.ink1),
                                  font: .zkSans(15, weight: .medium))
                            .onTapGesture { if !isWebhook, !isServerAuthor, let a = message.author { store.openProfile(a) } }
                        if isWebhook {
                            Text("WEBHOOK")
                                .font(.zkSans(8.5, weight: .bold))
                                .tracking(0.5)
                                .foregroundColor(Theme.accent2)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(Theme.accent2.opacity(0.2))
                                .clipShape(RoundedRectangle(cornerRadius: 4))
                        }
                        if message.author?.isBot == true && !isServerAuthor {
                            Text("BOT")
                                .font(.zkSans(8.5, weight: .bold))
                                .tracking(0.5)
                                .foregroundColor(Theme.accent)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(Theme.accent.opacity(0.2))
                                .clipShape(RoundedRectangle(cornerRadius: 4))
                        }
                        Text(shortTime(message.createdAt))
                            .font(.zkSans(11))
                            .foregroundColor(Theme.ink3)
                        if message.editedAt != nil {
                            Text("(edited)")
                                .font(.zkSans(11))
                                .foregroundColor(Theme.ink3)
                        }
                        if message.expireAfterSeconds != nil {
                            disappearingIcon
                        }
                    }
                }
                if let fwd = message.forwardedFrom {
                    forwardedBlock(fwd)
                }
                content
                stickerView
                pollView
                attachmentsView
                embedsView
                reactionsView
                sendStatusView
                if let dmReceipt {
                    Text(dmReceipt)
                        .font(.zkSans(10))
                        .foregroundColor(Theme.ink3)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .padding(.top, 1)
                }
            }
            Spacer(minLength: 0)
        }
        // Web parity: pinned rows carry a faint amber wash.
        .background(
            message.pinned == true
                ? Color(hex: 0xF59E0B).opacity(0.04)
                : Color.clear
        )
        // A reply jump's target: Theme.jumpFlash (the web's .message-flash —
        // the same wash its jump-to-message route flashes) in quickly, then
        // fading out when the store clears the highlight. A little wider than
        // the row so the wash reads as a band, not a box around the text.
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Theme.jumpFlash)
                .padding(.horizontal, -6)
                .opacity(data.isHighlighted ? 1 : 0)
                .animation(data.isHighlighted ? .easeIn(duration: 0.12) : .easeOut(duration: 0.7),
                           value: data.isHighlighted)
        )
    }

    /// The small timer glyph on a message sent with a disappearing timer. No
    /// countdown: a ticking row would defeat the Equatable row skipping.
    private var disappearingIcon: some View {
        Image(systemName: "timer")
            .font(.system(size: 10))
            .foregroundColor(Theme.ink3)
            .accessibilityLabel(disappearingHint)
    }

    private var disappearingHint: String {
        guard let s = message.expireAfterSeconds else { return "Disappearing message" }
        return "Disappears \(DisappearingTimer.longLabel(s)) after it's seen"
    }

    @ViewBuilder
    private var sendStatusView: some View {
        if message.sendState == "sending", let job = store.uploadJob(message.id) {
            // An attachment send: its phase, observed from the job itself so a
            // progress tick redraws this line and not the row — "Encrypting
            // 2/3…", "Uploading 42% · 12.3 of 29.1 MB", "Processing…".
            UploadStatusLine(job: job)
                .padding(.top, 2)
        } else if message.sendState == "sending" {
            HStack(spacing: 5) {
                ProgressView().scaleEffect(0.6)
                Text("Sending…")
                    .font(.zkSans(11))
                    .foregroundColor(Theme.ink3)
            }
            .padding(.top, 2)
        } else if message.sendState == "failed" {
            HStack(spacing: 10) {
                HStack(spacing: 4) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 11))
                    Text("Failed to send").font(.zkSans(11))
                }
                .foregroundColor(Theme.danger)
                Button("Retry") { Task { await store.retrySend(message.id) } }
                    .font(.zkSans(11, weight: .semibold))
                    .foregroundColor(Theme.accent)
                Button("Delete") { store.discardFailed(message.id) }
                    .font(.zkSans(11, weight: .semibold))
                    .foregroundColor(Theme.ink3)
            }
            .padding(.top, 2)
        }
    }

    @ViewBuilder
    private var content: some View {
        switch data.display {
        case .text(let t):
            // `t` is already profanity-masked upstream in rowData when the viewer
            // is a supervised child with the filter on (baked into the display
            // snapshot so the row's Equatable gate re-renders on toggle).
            if !t.isEmpty {
                if let jumbo = emojiOnly(t) {
                    HStack(spacing: 4) {
                        ForEach(Array(jumbo.enumerated()), id: \.offset) { _, e in
                            jumboEmoji(e)
                        }
                    }
                    .padding(.vertical, 2)
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(splitCodeBlocks(t).enumerated()), id: \.offset) { _, block in
                            blockView(block)
                        }
                    }
                }
            }
        case .locked:
            Label("Locked", systemImage: "lock.fill")
                .font(.zkSans(14))
                .foregroundColor(Theme.ink3)
        case .undecryptable:
            Label("Couldn't decrypt", systemImage: "lock.slash")
                .font(.zkSans(14))
                .foregroundColor(Theme.ink3)
        }
    }

    // ── Fenced code blocks ───────────────────────────────────────────────────
    // Mirrors the web's markdown pass 1: split ```fenced``` blocks out so they
    // render as monospace blocks while the rest goes through inline markdown.
    enum ContentBlock {
        case text(String)
        case code(String)
    }

    private func splitCodeBlocks(_ s: String) -> [ContentBlock] {
        guard s.contains("```") else { return [.text(s)] }
        let re = MessageRow.codeBlockRegex
        let ns = s as NSString
        let matches = re.matches(in: s, range: NSRange(location: 0, length: ns.length))
        if matches.isEmpty { return [.text(s)] }
        var blocks: [ContentBlock] = []
        var last = 0
        for m in matches {
            if m.range.location > last {
                let txt = ns.substring(with: NSRange(location: last, length: m.range.location - last))
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\n"))
                if !txt.isEmpty { blocks.append(.text(txt)) }
            }
            var code = ns.substring(with: m.range(at: 1))
            while code.hasSuffix("\n") { code.removeLast() }
            blocks.append(.code(code))
            last = m.range.location + m.range.length
        }
        if last < ns.length {
            let txt = ns.substring(with: NSRange(location: last, length: ns.length - last))
                .trimmingCharacters(in: CharacterSet(charactersIn: "\n"))
            if !txt.isEmpty { blocks.append(.text(txt)) }
        }
        return blocks
    }

    @ViewBuilder
    private func blockView(_ block: ContentBlock) -> some View {
        switch block {
        case .text(let tt):
            inlineText(tt)
                .font(.zkSans(15))
                .foregroundColor(Theme.ink1)
                .tint(Theme.accent)
                .fixedSize(horizontal: false, vertical: true)
                .environment(\.openURL, linkOpenURL())
        case .code(let cc):
            codeBlockView(cc)
        }
    }

    @ViewBuilder
    private func codeBlockView(_ code: String) -> some View {
        // Web `pre`: bg-bg-3, rounded-md, px-3 py-2, mono at 0.9em — no border.
        ScrollView(.horizontal, showsIndicators: false) {
            Text(code)
                .font(.zkMono(13.5))
                .foregroundColor(Theme.ink1)
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
        }
        .background(Theme.bg3)
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    // ── Custom emoji (`:name:`) inline rendering ────────────────────────────
    private static let emojiTokenRegex = try! NSRegularExpression(pattern: ":([a-z0-9_]{2,32}):")
    // Compiled once (was rebuilt on every row render): the fenced-code-block
    // splitter and the mention-token matcher. NSRegularExpression compilation
    // is the expensive part — matching against a short message body is cheap.
    private static let codeBlockRegex = try! NSRegularExpression(pattern: "```[^\\n]*\\n?([\\s\\S]*?)```")
    private static let mentionRegex = try! NSRegularExpression(pattern: "<@!?\\d+>|<@&\\d+>|<#\\d+>|@everyone\\b|@here\\b")

    private func parseSegments(_ s: String) -> [ContentSeg] {
        let map = store.emojiByName
        if map.isEmpty || !s.contains(":") { return [.text(s)] }
        let ns = s as NSString
        let matches = MessageRow.emojiTokenRegex.matches(in: s, range: NSRange(location: 0, length: ns.length))
        if matches.isEmpty { return [.text(s)] }
        var segs: [ContentSeg] = []
        var last = 0
        for m in matches {
            let name = ns.substring(with: m.range(at: 1))
            guard let emoji = map[name] else { continue }  // unresolved → stays literal text
            if m.range.location > last {
                segs.append(.text(ns.substring(with: NSRange(location: last, length: m.range.location - last))))
            }
            segs.append(.emoji(emoji))
            last = m.range.location + m.range.length
        }
        if last < ns.length {
            segs.append(.text(ns.substring(with: NSRange(location: last, length: ns.length - last))))
        }
        return segs.isEmpty ? [.text(s)] : segs
    }

    /// If the message is only resolvable emoji (1–12) and whitespace, return
    /// them for jumbo rendering; otherwise nil.
    private func emojiOnly(_ s: String) -> [GuildEmoji]? {
        let segs = parseSegments(s)
        var emojis: [GuildEmoji] = []
        for seg in segs {
            switch seg {
            case .emoji(let e): emojis.append(e)
            case .text(let t):
                if !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
            }
        }
        return (emojis.isEmpty || emojis.count > 12) ? nil : emojis
    }

    /// Resolve user/role/channel mention tokens (<@id>, <@!id>, <@&id>, <#id>)
    /// into readable, accent-colored labels; everything else is markdown-parsed.
    /// Mirrors the web markdown renderer's mention chips.
    private func richContent(_ s: String) -> AttributedString {
        guard s.contains("<@") || s.contains("<#") || s.contains("@everyone") || s.contains("@here")
        else { return markdownAttributed(s) }
        let re = MessageRow.mentionRegex
        let ns = s as NSString
        let matches = re.matches(in: s, range: NSRange(location: 0, length: ns.length))
        if matches.isEmpty { return markdownAttributed(s) }
        var result = AttributedString("")
        var last = 0
        for m in matches {
            if m.range.location > last {
                result.append(markdownAttributed(ns.substring(with: NSRange(location: last, length: m.range.location - last))))
            }
            let token = ns.substring(with: m.range)
            var chip = AttributedString(mentionLabel(token))
            chip.foregroundColor = Theme.accentSoft
            chip.backgroundColor = Theme.accent.opacity(0.2)
            chip.font = .zkSans(15, weight: .medium)
            // A USER mention (<@id> / <@!id>, NOT a role <@&id>, channel <#id>,
            // or @everyone/@here) becomes a tappable link → opens the profile.
            // Routed through a zk://user/<id> link intercepted by the openURL
            // handler on each richContent render site.
            if token.hasPrefix("<@"), !token.hasPrefix("<@&") {
                let uid = token.filter { $0.isNumber }
                if !uid.isEmpty { chip.link = URL(string: "zk://user/\(uid)") }
            }
            result.append(chip)
            last = m.range.location + m.range.length
        }
        if last < ns.length {
            result.append(markdownAttributed(ns.substring(with: NSRange(location: last, length: ns.length - last))))
        }
        return result
    }

    /// openURL handler for richContent: a user-mention chip (zk://user/<id>)
    /// opens that user's profile; a masked markdown link, or an address that
    /// hides its real host (see MarkdownLinks), asks "Leave Zekktris?" first;
    /// a plain http(s) link opens as before. Nothing else opens, whatever a
    /// message manages to put in a link.
    private func linkOpenURL() -> OpenURLAction {
        OpenURLAction { url in
            if url.scheme == "zk", url.host == "user" {
                store.openProfile(byId: url.lastPathComponent)
                return .handled
            }
            if let target = MarkdownLinks.unwrap(url) {
                pendingExternalLink = target
                showExternalLinkPrompt = true
                return .handled
            }
            return MarkdownLinks.isWeb(url) ? .systemAction : .discarded
        }
    }

    private func mentionLabel(_ token: String) -> String {
        if token == "@everyone" || token == "@here" { return token }
        let digits = token.filter { $0.isNumber }
        if token.hasPrefix("<#") {
            return "#\(store.channelById[digits]?.name ?? "channel")"
        }
        if token.hasPrefix("<@&") {
            return "@\(store.roleById[digits]?.name ?? "role")"
        }
        // User mention. memberName covers guild members; in a DM that map is
        // empty, so fall back to the DM recipients and this message's author so
        // the name resolves instead of showing the literal "@user".
        if let name = store.memberName(digits) { return "@\(name)" }
        if let r = channel.recipients?.first(where: { $0.id == digits }) { return "@\(r.name)" }
        if let a = message.author, a.id == digits { return "@\(a.name)" }
        return "@user"
    }

    private func inlineText(_ s: String) -> Text {
        var result = Text("")
        for seg in parseSegments(s) {
            switch seg {
            case .text(let t):
                result = result + Text(richContent(t))
            case .emoji(let e):
                if let img = store.emojiImage(for: e) {
                    result = result + Text(Image(uiImage: img)).baselineOffset(-3)
                } else {
                    result = result + Text(":\(e.name):")
                }
            }
        }
        return result
    }

    @ViewBuilder
    private func jumboEmoji(_ e: GuildEmoji) -> some View {
        // CachedImage seeds decoded pixels from DecodedImageCache on the first
        // frame, so a recycled row paints instantly instead of re-downloading +
        // re-decoding on every scroll-back (AsyncImage caches nothing across
        // view recreations).
        if let url = assetURL(e.url) {
            CachedImage(url: url, contentMode: .fit) {
                Text(":\(e.name):").font(.zkSans(14)).foregroundColor(Theme.ink3)
            } failure: {
                Text(":\(e.name):").font(.zkSans(14)).foregroundColor(Theme.ink3)
            }
            .frame(width: 40, height: 40)
        } else {
            Text(":\(e.name):").font(.zkSans(14)).foregroundColor(Theme.ink3)
        }
    }

    @ViewBuilder
    private var pollView: some View {
        if let poll = message.poll {
            PollCard(poll: poll) { option in
                Task { await store.togglePollVote(message: message, option: option) }
            }
        }
    }

    @ViewBuilder
    private var stickerView: some View {
        if let sticker = message.sticker, let url = assetURL(sticker.url) {
            CachedImage(url: url, contentMode: .fit) {
                ProgressView().frame(width: 120, height: 120)
            } failure: {
                Text(":\(sticker.name):").font(.zkSans(13)).foregroundColor(Theme.ink3)
            }
            .frame(width: 140, height: 140, alignment: .leading)
            .padding(.top, 2)
        }
    }

    @ViewBuilder
    private var embedsView: some View {
        // Server-resolved embeds when present; otherwise the client-resolved
        // ones for an E2EE message (the server can't unfurl ciphertext, so it
        // sent embeds: [] and we unfurled locally after decrypting).
        let serverEmbeds = message.embeds ?? []
        let embeds = serverEmbeds.isEmpty ? data.localEmbeds : serverEmbeds
        if !embeds.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(embeds.enumerated()), id: \.offset) { _, e in
                    embedCard(e)
                }
            }
            .padding(.top, 2)
        }
    }

    @ViewBuilder
    private func embedCard(_ e: MessageEmbed) -> some View {
        if e.kind == "rich" {
            richEmbedCard(e)
        } else if e.kind == "image", let img = assetURL(e.imageUrl) {
            // Pure image unfurl. CachedImage (decoded cache + off-main downsample)
            // so a scroll-back doesn't re-decode full-res on the main thread; a
            // reserved box so it doesn't reflow the row when it loads.
            CachedImage(url: img, contentMode: .fit) { Color.clear } failure: { Color.clear }
                .frame(maxWidth: 260, minHeight: 146, maxHeight: 146, alignment: .leading)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .onTapGesture { store.openLightbox(img) }
        } else {
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 2).fill(Theme.accent).frame(width: 3)
                VStack(alignment: .leading, spacing: 5) {
                    if let site = e.siteName, !site.isEmpty {
                        HStack(spacing: 5) {
                            if let fav = assetURL(e.faviconUrl) {
                                CachedImage(url: fav, contentMode: .fill) { Color.clear } failure: { Color.clear }
                                    .frame(width: 14, height: 14).clipShape(RoundedRectangle(cornerRadius: 3))
                            }
                            Text(site).font(.zkSans(11)).foregroundColor(Theme.ink3).lineLimit(1)
                        }
                    }
                    if let title = e.title, !title.isEmpty {
                        Text(title).font(.zkSans(14, weight: .semibold))
                            .foregroundColor(Theme.accent).lineLimit(2)
                    }
                    if let desc = e.description, !desc.isEmpty {
                        Text(desc).font(.zkSans(13)).foregroundColor(Theme.ink2)
                            .lineLimit(4).fixedSize(horizontal: false, vertical: true)
                    }
                    if (e.title?.isEmpty ?? true) && (e.description?.isEmpty ?? true) {
                        Text(e.url).font(.zkSans(13)).foregroundColor(Theme.accent).lineLimit(1)
                    }
                    if let img = assetURL(e.imageUrl) {
                        CachedImage(url: img, contentMode: .fit) { Color.clear } failure: { Color.clear }
                            .frame(maxWidth: 240, minHeight: 135, maxHeight: 135, alignment: .leading)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .onTapGesture { store.openLightbox(img) }
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: 300, alignment: .leading)
            .background(Theme.bg2)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
            .onTapGesture { if let u = URL(string: e.url) { openURL(u) } }
        }
    }

    /// Rich (Discord-style) webhook embed: accent bar, author, title/desc,
    /// name/value fields, image, thumbnail, footer + timestamp. Mirrors the web
    /// RichEmbedCard.
    @ViewBuilder
    private func richEmbedCard(_ e: MessageEmbed) -> some View {
        HStack(alignment: .top, spacing: 0) {
            RoundedRectangle(cornerRadius: 2).fill(embedAccent(e.color)).frame(width: 3)
            VStack(alignment: .leading, spacing: 6) {
                if let author = e.authorName, !author.isEmpty {
                    HStack(spacing: 6) {
                        if let icon = assetURL(e.authorIconUrl) {
                            CachedImage(url: icon, contentMode: .fill) { Color.clear } failure: { Color.clear }
                                .frame(width: 18, height: 18).clipShape(Circle())
                        }
                        Text(author).font(.zkSans(12, weight: .semibold))
                            .foregroundColor(Theme.ink2).lineLimit(1)
                    }
                }
                if let title = e.title, !title.isEmpty {
                    Text(title).font(.zkSans(14, weight: .semibold))
                        .foregroundColor(e.url.isEmpty ? Theme.ink1 : Theme.accent)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let desc = e.description, !desc.isEmpty {
                    // Discord renders markdown (bold/italic/code/links) in embed
                    // descriptions — route through the same renderer as message
                    // bodies instead of plain Text.
                    Text(richContent(desc)).font(.zkSans(13)).foregroundColor(Theme.ink2)
                        .environment(\.openURL, linkOpenURL())
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let fields = e.fields, !fields.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(fields.enumerated()), id: \.offset) { _, f in
                            VStack(alignment: .leading, spacing: 1) {
                                Text(f.name).font(.zkSans(12, weight: .semibold)).foregroundColor(Theme.ink1)
                                Text(richContent(f.value)).font(.zkSans(13)).foregroundColor(Theme.ink2)
                                    .environment(\.openURL, linkOpenURL())
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
                if let img = assetURL(e.imageUrl) {
                    CachedImage(url: img, contentMode: .fit) { Color.clear } failure: { Color.clear }
                        .frame(maxWidth: 280, minHeight: 158, maxHeight: 158, alignment: .leading)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                        .onTapGesture { store.openLightbox(img) }
                }
                let footer = embedFooter(e)
                if !footer.isEmpty {
                    HStack(spacing: 6) {
                        if let icon = assetURL(e.footerIconUrl) {
                            CachedImage(url: icon, contentMode: .fill) { Color.clear } failure: { Color.clear }
                                .frame(width: 16, height: 16).clipShape(Circle())
                        }
                        Text(footer).font(.zkSans(11)).foregroundColor(Theme.ink3).lineLimit(2)
                    }
                }
            }
            .padding(10)
            if let thumb = assetURL(e.thumbnailUrl) {
                CachedImage(url: thumb, contentMode: .fill) { Color.clear } failure: { Color.clear }
                    .frame(width: 64, height: 64)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .padding([.top, .trailing], 10)
            }
        }
        .frame(maxWidth: 340, alignment: .leading)
        .background(Theme.bg2)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())
        .onTapGesture {
            // http(s) only — the server scheme-validates webhook embed urls, but
            // guard here too so a non-web scheme can't trigger an unintended
            // deep link from untrusted embed input.
            if let u = URL(string: e.url), u.scheme == "http" || u.scheme == "https" {
                openURL(u)
            }
        }
    }

    /// Accent colour from a Discord sRGB int; falls back to the theme accent.
    private func embedAccent(_ color: Int?) -> Color {
        guard let c = color else { return Theme.accent }
        return Color(
            red: Double((c >> 16) & 0xff) / 255,
            green: Double((c >> 8) & 0xff) / 255,
            blue: Double(c & 0xff) / 255)
    }

    /// Footer line: footer text joined with a short formatted timestamp.
    private func embedFooter(_ e: MessageEmbed) -> String {
        var parts: [String] = []
        if let f = e.footerText, !f.isEmpty { parts.append(f) }
        if let ts = e.timestamp, !ts.isEmpty, let d = ISO8601DateFormatter().date(from: ts) {
            let fmt = DateFormatter()
            fmt.dateFormat = "MMM d, h:mm a"
            parts.append(fmt.string(from: d))
        }
        return parts.joined(separator: " • ")
    }

    /// Snapshot of a forwarded message: an attribution line + the source
    /// content, in a left-bordered block. Mirrors ForwardedMessageBlock.
    private func forwardedBlock(_ fwd: ForwardSource) -> some View {
        let where_ = fwd.channel?.name.map { "#\($0)" } ?? "a channel"
        let who = fwd.author?.name ?? "Unknown"
        return HStack(alignment: .top, spacing: 8) {
            Rectangle().fill(Theme.line).frame(width: 3)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 5) {
                    Image(systemName: "arrowshape.turn.up.right.fill")
                        .font(.system(size: 9)).foregroundColor(Theme.ink3)
                    Text("Forwarded from \(who) in \(where_)")
                        .font(.zkSans(11))
                        .foregroundColor(Theme.ink3)
                        .lineLimit(1)
                }
                if fwd.content.isEmpty {
                    Text("[unavailable]")
                        .font(.zkSans(14)).italic()
                        .foregroundColor(Theme.ink4)
                } else {
                    Text(fwd.content)
                        .font(.zkSans(14))
                        .foregroundColor(Theme.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.vertical, 2)
    }

    /// Is this an E2EE (.zke) attachment in this (encrypted) channel?
    private func isEncrypted(_ att: Attachment) -> Bool {
        channel.isE2EE && (att.filename?.hasSuffix(".zke") == true)
    }

    /// For an encrypted attachment, does its INNER filename look like an image?
    private func encryptedInnerIsImage(_ att: Attachment) -> Bool {
        guard let n = att.filename, n.hasSuffix(".zke") else { return false }
        let ext = (String(n.dropLast(4)) as NSString).pathExtension.lowercased()
        return ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tiff"].contains(ext)
    }

    /// Is this a groupable photo (plain image OR encrypted image)?
    private func isGridImage(_ att: Attachment) -> Bool {
        isEncrypted(att) ? encryptedInnerIsImage(att) : att.isImage
    }

    @ViewBuilder
    private var attachmentsView: some View {
        if let attachments = message.attachments, !attachments.isEmpty, message.sendState != nil {
            // An attachment send still uploading (AppStore.sendAttachments'
            // bubble): the user's own photos under progress rings, videos and
            // documents as bar rows, each with its ×. The `zk-upload://` urls
            // stand for the job's previews and are never fetched. No job (it
            // ended a moment before its row was replaced): nothing to draw.
            if let job = store.uploadJob(message.id) {
                PendingUploadAttachmentsView(job: job, attachments: attachments) {
                    store.cancelUpload(message.id)
                }
                .padding(.top, 2)
            }
        } else if let attachments = message.attachments, !attachments.isEmpty {
            // Voice first (own decrypting view), then a GRID of photos/videos —
            // including ENCRYPTED photos — so 2+ group into a tidy 2-col grid
            // instead of a messy stack. Encrypted videos/files (and plain
            // files) render individually after.
            // Partition in ONE pass (was 4 filters + a Set) — order preserved
            // within each bucket. Voice first; then groupable media (plain
            // image/video, or encrypted image); then everything else (encrypted
            // video/file decrypts in EncryptedAttachmentView, plus plain files).
            // Wrapped in a closure since a @ViewBuilder can't host imperative
            // statements directly.
            let (voice, media, leftover): ([Attachment], [Attachment], [Attachment]) = {
                var v: [Attachment] = []
                var m: [Attachment] = []
                var l: [Attachment] = []
                for att in attachments {
                    if att.isVoiceMessage == true {
                        v.append(att)
                    } else if isEncrypted(att) ? encryptedInnerIsImage(att) : (att.isImage || att.isVideo) {
                        m.append(att)
                    } else {
                        l.append(att)
                    }
                }
                return (v, m, l)
            }()
            VStack(alignment: .leading, spacing: 6) {
                ForEach(voice) {
                    VoiceMessageView(store: store, attachment: $0, channel: channel,
                                     e2eeUnlockVersion: data.e2eeUnlockVersion)
                }
                if media.count >= 2 {
                    mediaGrid(media)
                } else {
                    ForEach(media) { singleMedia($0) }
                }
                ForEach(leftover) { att in
                    if isEncrypted(att) {
                        EncryptedAttachmentView(store: store, attachment: att, channel: channel, e2eeUnlockVersion: data.e2eeUnlockVersion)
                    } else {
                        fileChip(att)
                    }
                }
            }
            .padding(.top, 2)
        }
    }

    /// A single photo/video when a message has just one media attachment.
    @ViewBuilder
    private func singleMedia(_ att: Attachment) -> some View {
        if isEncrypted(att) {
            EncryptedAttachmentView(store: store, attachment: att, channel: channel, e2eeUnlockVersion: data.e2eeUnlockVersion)
        } else if att.isImage, let inlineURL = inlineAttachmentURL(att) {
            // Reserve the image's final on-screen size UP FRONT from its known
            // width/height so loading doesn't reflow the row (and the bottom).
            let dim = imageDisplaySize(att)
            // Inline shows the small server thumbnail when present; the tap opens
            // the full image (full `url`) — unless retention has aged the
            // original out, in which case the thumbnail IS all that's left, so
            // the tap is inert and a small badge says why.
            CachedImage(url: inlineURL, contentMode: .fit) {
                if dim != nil {
                    Rectangle().fill(Theme.bg3).overlay(ProgressView().tint(Theme.accent))
                } else {
                    ProgressView().frame(width: 140, height: 90)
                }
            } failure: {
                fileChip(att)
            }
            .onTapGesture {
                guard !att.blobExpired, let full = assetURL(att.url) else { return }
                store.openLightbox(full)
            }
            .frame(width: dim?.width, height: dim?.height)
            .frame(maxWidth: 240, maxHeight: 240, alignment: .leading)
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay(alignment: .bottomLeading) {
                if att.blobExpired { ExpiredOriginalBadge() }
            }
            // Long-press → the message row's context menu (Add reaction, Reply,
            // …, plus Save/Copy/Share for this photo). NOT a nested .imageActions
            // menu here — that used to swallow the reaction menu on single photos.
        } else if att.isVideo {
            // Expired video: no playable original left, so the chip renders
            // inert rather than opening a dead URL into a stuck player.
            videoChip(att, url: att.blobExpired ? nil : assetURL(att.url))
        } else {
            fileChip(att)
        }
    }

    /// 2-column grid for a message with 2+ photos/videos, plus a Save-all
    /// affordance. Tapping a photo opens the swipeable lightbox across all the
    /// message's photos; tapping a video opens the full-screen player.
    @ViewBuilder
    private func mediaGrid(_ media: [Attachment]) -> some View {
        // Images for the paged lightbox = plain images AND encrypted images —
        // MINUS any whose original has expired, since the lightbox is a
        // full-size view and those bytes are gone. They still render inline
        // from their thumbnail; they just aren't openable.
        let images = media.filter { isGridImage($0) && !$0.blobExpired }
        // Same for "Save all": only what can still be fetched at full size.
        let savable = media.filter { !$0.blobExpired }
        // Two columns, built eagerly. This used to be a LazyVGrid, i.e. a lazy
        // container nested inside a row of the message list — the same family
        // of lazy bookkeeping behind the black-chat bug, for at most a handful
        // of cells. Same geometry: two equal columns, 4pt apart both ways, an
        // odd last photo in the left column.
        let pairs = stride(from: 0, to: media.count, by: 2).map {
            Array(media[$0..<min($0 + 2, media.count)])
        }
        VStack(alignment: .leading, spacing: 6) {
            VStack(spacing: 4) {
                ForEach(pairs, id: \.first?.id) { pair in
                    HStack(spacing: 4) {
                        ForEach(pair) { att in
                            gridCell(att, images: images).frame(maxWidth: .infinity)
                        }
                        if pair.count == 1 {
                            Color.clear.frame(maxWidth: .infinity)
                        }
                    }
                }
            }
            .frame(maxWidth: 260)
            if !savable.isEmpty {
                SaveAllButton(store: store, media: savable, channel: channel)
            }
        }
    }

    @ViewBuilder
    private func gridCell(_ att: Attachment, images: [Attachment]) -> some View {
        if isEncrypted(att) {
            // Encrypted photo: decrypting square thumbnail. Tap → paged
            // lightbox across the message's photos (plain + decrypted E2EE) —
            // but not once the original expired: the lightbox is full-size and
            // that ciphertext is gone (the encrypted thumbnail survives).
            EncryptedThumb(store: store, attachment: att, channel: channel, e2eeUnlockVersion: data.e2eeUnlockVersion) {
                guard !att.blobExpired else { return }
                Task { await store.openImageLightbox(images: images, tapped: att.id, in: channel) }
            }
            .overlay(alignment: .bottomLeading) {
                if att.blobExpired { ExpiredOriginalBadge() }
            }
        } else if att.isImage, let inlineURL = inlineAttachmentURL(att) {
            // Inline grid cell shows the small server thumbnail when present;
            // the tap opens the full image via openImageLightbox — inert once
            // the original expired (the thumbnail is all that's left).
            Rectangle()
                .fill(Theme.bg3)
                .aspectRatio(1, contentMode: .fit)
                .overlay(
                    CachedImage(url: inlineURL, contentMode: .fill) {
                        ProgressView().tint(Theme.accent)
                    } failure: {
                        Image(systemName: "photo").foregroundColor(Theme.ink3)
                    }
                )
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(alignment: .bottomLeading) {
                    if att.blobExpired { ExpiredOriginalBadge() }
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    guard !att.blobExpired else { return }
                    Task { await store.openImageLightbox(images: images, tapped: att.id, in: channel) }
                }
        } else if att.isVideo {
            let playURL = att.blobExpired ? nil : assetURL(att.url)
            Rectangle()
                .fill(Color.black)
                .aspectRatio(1, contentMode: .fit)
                .overlay(
                    // No play glyph once the original is gone — there is
                    // nothing left to play.
                    Group {
                        if playURL != nil {
                            Image(systemName: "play.circle.fill")
                                .font(.system(size: 30))
                                .foregroundColor(.white.opacity(0.9))
                        } else {
                            Image(systemName: "clock")
                                .font(.system(size: 22))
                                .foregroundColor(.white.opacity(0.75))
                        }
                    }
                )
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(alignment: .bottomLeading) {
                    if att.blobExpired { ExpiredOriginalBadge() }
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    guard let playURL else { return }
                    videoToPlay = VideoItem(url: playURL)
                }
        } else {
            fileChip(att)
        }
    }

    /// The on-screen size a message image will occupy, derived from its known
    /// pixel dimensions fit into the 240×240 bound (the same box the loaded
    /// image lands in). Returned so the placeholder can reserve EXACTLY that
    /// space and the image loads in without reflowing the row. nil when the
    /// dimensions are unknown (e.g. encrypted attachments) — caller falls back
    /// to the flexible layout.
    private func imageDisplaySize(_ att: Attachment) -> CGSize? {
        guard let w = att.width, let h = att.height, w > 0, h > 0 else { return nil }
        let bound: CGFloat = 240
        let scale = min(bound / CGFloat(w), bound / CGFloat(h))
        return CGSize(width: CGFloat(w) * scale, height: CGFloat(h) * scale)
    }

    /// A document (or any attachment with no richer view) as a chip that
    /// opens on tap — see AttachmentFileChip.
    private func fileChip(_ att: Attachment) -> some View {
        AttachmentFileChip(store: store, attachment: att, channel: channel)
    }

    /// Tappable video attachment chip → opens the full-screen player. `url` is
    /// nil once retention aged the original out — the chip then renders inert
    /// (no play glyph, no tap) instead of handing a dead URL to AVPlayer, which
    /// would sit on a spinner forever.
    private func videoChip(_ att: Attachment, url: URL?) -> some View {
        Button {
            if let url { videoToPlay = VideoItem(url: url) }
        } label: {
            HStack(spacing: 8) {
                ZStack {
                    RoundedRectangle(cornerRadius: 6).fill(Theme.bg1)
                        .frame(width: 40, height: 40)
                    Image(systemName: url == nil ? "clock" : "play.fill")
                        .font(.system(size: 15))
                        .foregroundColor(url == nil ? Theme.ink3 : Theme.accent)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(att.filename ?? "video")
                        .font(.zkSans(13, weight: .medium))
                        .foregroundColor(Theme.ink1)
                        .lineLimit(1)
                    if let sub = chipSubtitle(att) {
                        Text(sub)
                            .font(.zkSans(11))
                            .foregroundColor(Theme.ink3)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(8)
            .frame(maxWidth: 240, alignment: .leading)
            .background(Theme.bg3)
            .clipShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .disabled(url == nil)
    }

    @ViewBuilder
    private var reactionsView: some View {
        if let reactions = message.reactions, !reactions.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(reactions, id: \.emoji) { r in
                        ReactionPill(store: store, reaction: r) { react(r.emoji) }
                    }
                    // Web parity: trailing "+" pill opens the emoji picker.
                    Button { showReactionPicker = true } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundColor(Theme.ink3)
                            .frame(width: 28, height: 24)
                            .background(Theme.bg2)
                            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Theme.line, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.top, 2)
        }
    }
}

private func byteString(_ bytes: Int) -> String {
    let kb = 1024.0
    let mb = kb * 1024
    let b = Double(bytes)
    if b >= mb { return String(format: "%.1f MB", b / mb) }
    if b >= kb { return String(format: "%.0f KB", b / kb) }
    return "\(bytes) B"
}

// MARK: - Expired originals (attachment blob retention)
//
// Media retention ages out the FULL-SIZE object of old attachments and stamps
// `blobExpiredAt`. It is OFF unless an operator turns it on: the server's
// ATTACHMENT_RETENTION_DAYS defaults to 0 (disabled) and, once set,
// ATTACHMENT_RETENTION_DRY_RUN defaults to true (log-only), with
// docker-compose.yml pinning both to those defaults. So on a stock deployment
// nothing ever expires — but the client must still handle it, because any
// instance may enable it. The message, its text, the attachment
// row (filename/size/dimensions) and the small thumbnail all survive — only the
// original bytes are gone, and `url` is deliberately still populated (it is
// non-optional in every shipped client), so it now points at a dead path.
// Everything that would fetch the full size — inline fallback, lightbox, video
// player, Save/Copy/Share, gallery, E2EE decrypt — must gate on `blobExpired`,
// never on a missing url.

/// The URL to render INLINE for a plain (non-E2EE) image: the small server
/// thumbnail when there is one, else the original — but never the original once
/// it has expired, since that path no longer resolves. nil ⇒ nothing renderable
/// (an expired attachment with no thumbnail, which retention doesn't produce);
/// callers fall back to the file chip.
private func inlineAttachmentURL(_ att: Attachment) -> URL? {
    if let thumb = att.thumbnailUrl.flatMap({ assetURL($0) }) { return thumb }
    return att.blobExpired ? nil : assetURL(att.url)
}

/// Secondary line under a file/video chip: the size, plus the expired note once
/// the server has dropped the original.
private func chipSubtitle(_ att: Attachment) -> String? {
    let size = att.size.map { byteString($0) }
    guard att.blobExpired else { return size }
    return size.map { "\($0) · original expired" } ?? "Original expired"
}

/// Calm corner marker for a photo/video whose full-size original the server no
/// longer stores. Sits over the surviving thumbnail — deliberately small and
/// unobtrusive (the picture is still there; only the original went).
private struct ExpiredOriginalBadge: View {
    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "clock")
                .font(.system(size: 9, weight: .semibold))
            Text("Original expired")
                .font(.zkSans(10, weight: .medium))
        }
        .foregroundColor(.white.opacity(0.92))
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .background(Color.black.opacity(0.45))
        .clipShape(Capsule())
        .padding(6)
        // Decorative only — never steal the tap/long-press from the photo.
        .allowsHitTesting(false)
    }
}

struct ReactionPill: View {
    // Plain (non-observing) ref — only used for emoji-glyph lookups at render.
    // The parent row's emojiCatalogVersion (in its ==) re-renders the row, and
    // thus its pills, when the custom-emoji catalog/images change.
    let store: AppStore
    let reaction: ReactionAggregate
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 4) {
                glyph
                Text("\(reaction.count)")
                    .font(.zkSans(11))
                    .foregroundColor(Theme.ink2)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(reaction.me ? Theme.accent.opacity(0.2) : Theme.bg2)
            .overlay(
                RoundedRectangle(cornerRadius: 6)
                    .strokeBorder(reaction.me ? Theme.accent.opacity(0.6) : Theme.line, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 6))
        }
        .buttonStyle(.plain)
    }

    /// Unicode reactions render as text; `:name:` custom reactions resolve
    /// against the guild emoji index (web ReactionGlyph parity).
    @ViewBuilder
    private var glyph: some View {
        if reaction.emoji.hasPrefix(":") && reaction.emoji.hasSuffix(":"),
           let e = store.emojiByName[String(reaction.emoji.dropFirst().dropLast())],
           let img = store.emojiImage(for: e) {
            Image(uiImage: img)
                .resizable()
                .scaledToFit()
                .frame(width: 18, height: 18)
        } else {
            Text(reaction.emoji)
                .font(.zkSans(13))
                .frame(height: 18)
        }
    }
}

/// Shown in place of the timeline when an encrypted DM has no local key.
/// Collects the shared password, verifies it, and unlocks the conversation.
private struct UnlockPanel: View {
    @EnvironmentObject private var store: AppStore
    let channel: Channel
    @State private var password = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 16) {
            Spacer()
            Image(systemName: "lock.fill")
                .font(.system(size: 40))
                .foregroundColor(Theme.accent)
            Text("End-to-end encrypted")
                .font(.zkSans(18, weight: .semibold))
                .foregroundColor(Theme.ink1)
            Text("Enter the shared password to read and send messages here.")
                .font(.zkSans(14))
                .foregroundColor(Theme.ink3)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)

            SecureField("Password", text: $password)
                .textContentType(.password)
                .focused($focused)
                .submitLabel(.go)
                .onSubmit(unlock)
                .foregroundColor(Theme.ink1)
                .padding(.horizontal, 12)
                .padding(.vertical, 11)
                .background(Theme.bg2)
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.line, lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .padding(.horizontal, 32)

            if let err = store.e2eeError {
                Text(err)
                    .font(.zkSans(13))
                    .foregroundColor(Theme.danger)
            }

            Button(action: unlock) {
                Text("Unlock")
                    .font(.zkSans(15, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 13)
                    .foregroundColor(.white)
                    .background(password.isEmpty ? Theme.accent.opacity(0.4) : Theme.accent)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            }
            .disabled(password.isEmpty)
            .padding(.horizontal, 32)

            Spacer()
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg1)
        .onAppear { focused = true }
    }

    private func unlock() {
        guard !password.isEmpty else { return }
        Task {
            if await store.unlockE2EE(channel, password: password) { password = "" }
        }
    }
}

/// Sheet for turning on E2EE for a DM by choosing a shared password.
private struct EnableE2EESheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let channel: Channel
    @State private var password = ""
    @State private var confirm = ""
    @State private var busy = false

    /// Shortest password a NEW encryption may start with. The server keeps the
    /// salt and a verifier of the key, so anyone holding a copy of the database
    /// can try guesses offline; short ones fall in minutes. Only checked here,
    /// where a password is chosen: UnlockPanel takes whatever the other person
    /// set, so older, shorter passwords still open their chats.
    private static let minPasswordLength = 10

    private var longEnough: Bool { password.count >= Self.minPasswordLength }
    private var canEnable: Bool { longEnough && password == confirm }

    var body: some View {
        NavigationStack {
            ZStack {
                Theme.bg1.ignoresSafeArea()
                VStack(alignment: .leading, spacing: 16) {
                    Text("Pick a shared password and share it with the other person out-of-band. The server never sees it — they enter the same password to read these messages.")
                        .font(.zkSans(14))
                        .foregroundColor(Theme.ink2)

                    secureField("Password", text: $password)
                    secureField("Confirm password", text: $confirm)

                    if !longEnough {
                        // A hint while the first field is being typed; an error
                        // once a too-short password is being confirmed.
                        Text("Use at least \(Self.minPasswordLength) characters")
                            .font(.zkSans(12))
                            .foregroundColor(confirm.isEmpty ? Theme.ink3 : Theme.danger)
                    }
                    if !confirm.isEmpty && confirm != password {
                        Text("Passwords don't match")
                            .font(.zkSans(12))
                            .foregroundColor(Theme.danger)
                    }
                    if let err = store.e2eeError {
                        Text(err)
                            .font(.zkSans(13))
                            .foregroundColor(Theme.danger)
                    }

                    Button(action: enable) {
                        ZStack {
                            if busy { ProgressView().tint(.white) }
                            else { Text("Enable encryption").font(.zkSans(15, weight: .semibold)) }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 13)
                        .foregroundColor(.white)
                        .background(canEnable ? Theme.accent : Theme.accent.opacity(0.4))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                    .disabled(!canEnable || busy)

                    Text("Note: enabling encryption is permanent until disabled, and existing plaintext history stays readable. New messages from both sides are encrypted. Link previews are off by default; when on, the link — not the message — is sent to your server to build the preview.")
                        .font(.zkSans(12))
                        .foregroundColor(Theme.ink3)

                    Spacer()
                }
                .padding(20)
            }
            .navigationTitle("Encrypt DM")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
    }

    private func secureField(_ title: String, text: Binding<String>) -> some View {
        SecureField(title, text: text)
            .textContentType(.newPassword)
            .foregroundColor(Theme.ink1)
            .padding(.horizontal, 12)
            .padding(.vertical, 11)
            .background(Theme.bg2)
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.line, lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private func enable() {
        guard canEnable, !busy else { return }
        busy = true
        Task {
            let ok = await store.enableE2EE(channel, password: password)
            busy = false
            if ok { dismiss() }
        }
    }
}

/// A picked-but-not-yet-sent attachment held by the composer. `preview` is
/// a thumbnail for images; nil for video (the chip shows a film icon
/// instead of decoding a frame).
private struct PendingAttachment: Identifiable {
    let id = UUID()
    let data: Data
    let filename: String
    let mime: String
    let isVideo: Bool
    let preview: UIImage?
}

/// Turns what the composer's "File" picker (`.fileImporter`) hands back into
/// a PendingAttachment, which then takes the normal MediaPrep → (encrypt) →
/// upload path. Pure and off-main-safe: call it from a detached task.
private enum PickedFileReader {
    /// Per-file cap: the server's default MAX_UPLOAD_SIZE_MB. Checked from the
    /// file's metadata BEFORE reading where possible, so picking a multi-GB
    /// video never pulls it into memory only for the server to refuse it.
    static let maxBytes = 100 * 1024 * 1024

    /// Cap on ALL of one message's attachments together, counting what is
    /// already in the composer. Two reasons, one number. zekktris.com is
    /// reached through a Cloudflare Tunnel, which turns away any request body
    /// over 100 MB with its own 413 before the server sees it. And every
    /// pending file sits in memory, is copied again into the request body
    /// (and once more, encrypted, in an E2EE DM): ten files at the per-file
    /// cap would be 2-3 GB at peak, past what iOS lets a foreground app use —
    /// the app would be killed mid-send.
    static let maxTotalBytes = 100 * 1024 * 1024

    /// The everyday photo formats: what the photo picker sends, and what
    /// MediaPrep is there to shrink. Only these go up as images (see read).
    private static let photoTypes: [UTType] = [.jpeg, .png, .gif, .webP, .heic, .heif]

    enum Outcome {
        case added(PendingAttachment)
        case tooBig(String)
        /// Under the per-file cap, but more than what `maxTotalBytes` has left.
        case overTotal(String)
        case unreadable(String)
    }

    /// `budget` is how many bytes this message can still take (maxTotalBytes
    /// minus everything already pending or added).
    static func read(_ url: URL, budget: Int) -> Outcome {
        let name = url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
        // The picker's URLs point outside the sandbox (iCloud Drive, another
        // app's File Provider) and are only readable inside a security-scoped
        // access window.
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
        if let size = values?.fileSize {
            if size > maxBytes { return .tooBig(name) }
            if size > budget { return .overTotal(name) }
        }
        // A coordinated read, so a cloud document that is only a placeholder on
        // this device is fetched by its File Provider first instead of reading
        // as missing.
        var contents: Data?
        var coordinationError: NSError?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { readURL in
            contents = try? Data(contentsOf: readURL)
        }
        guard let bytes = contents else { return .unreadable(name) }
        // The metadata size can be missing or stale (a placeholder reports its
        // stub), so the caps are checked again on the real bytes.
        guard bytes.count <= maxBytes else { return .tooBig(name) }
        guard bytes.count <= budget else { return .overTotal(name) }

        let type = values?.contentType ?? UTType(filenameExtension: url.pathExtension)
        var mime = type?.preferredMIMEType ?? "application/octet-stream"
        var preview: UIImage?
        if mime.hasPrefix("image/") {
            // Only an everyday PHOTO format goes up as an image. MediaPrep
            // re-encodes any single-frame `image/*` it can decode to a 1920 px
            // WebP/JPEG and renames it: right for a photo, data loss for a
            // file someone chose to send AS a file. ImageIO decodes PSD, TIFF,
            // camera RAW, BMP and more, so design.psd would have arrived as a
            // lossy design.webp. (Web leaves those alone too: compressImage.ts
            // only touches jpeg/png/webp.)
            //
            // And only one this device can DECODE: in an encrypted DM the send
            // refuses an image it can't build the mandatory thumbnail for (see
            // AppStore.sendAttachments), and a truncated JPEG is still a
            // perfectly good FILE. Decoded the same way MediaPrep builds its
            // preview, so "decodes here" means "gets a thumbnail there".
            //
            // Everything else goes as `application/octet-stream`, which
            // MediaPrep passes through untouched and which needs no thumbnail,
            // encrypted or not. The server keys the stored type off the
            // extension anyway.
            if let type, photoTypes.contains(where: { type.conforms(to: $0) }) {
                preview = ImageDownsampler.decode(bytes, maxPixels: 168)
            }
            if preview == nil { mime = "application/octet-stream" }
        }
        return .added(PendingAttachment(
            data: bytes, filename: name, mime: mime,
            isVideo: mime.hasPrefix("video/"), preview: preview))
    }
}

/// UITextView subclass that accepts pasted images. SwiftUI's `TextField`
/// can't intercept an image paste from the keyboard's edit menu — a copied
/// image is silently dropped. This enables the "Paste" item whenever the
/// pasteboard holds an image and routes those images to a handler (which adds
/// them as pending attachments), so pasting works straight from the keyboard
/// instead of a separate menu button.
private final class ImagePasteTextView: UITextView {
    var onPasteImages: (([UIImage]) -> Void)?

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), UIPasteboard.general.hasImages {
            return true
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        // Prefer images: if the clipboard holds image(s), hand them off and
        // stop — don't also dump a file path / alt text into the field. Plain
        // text (no image) falls through to the normal text paste.
        if UIPasteboard.general.hasImages,
           let images = UIPasteboard.general.images, !images.isEmpty {
            onPasteImages?(images)
            return
        }
        super.paste(sender)
    }
}

/// Composer text input backed by `ImagePasteTextView`. Mirrors the prior
/// SwiftUI `TextField`: vertical auto-grow (up to `maxHeight`, then it
/// scrolls), a placeholder, a focus binding bridged to `@FocusState`-style
/// state, and Theme styling. Exists so image paste can be intercepted (see
/// above).
private struct ComposerTextView: UIViewRepresentable {
    @Binding var text: String
    let placeholder: String
    @Binding var isFocused: Bool
    let onPasteImages: ([UIImage]) -> Void

    /// How tall the field may grow before its text scrolls: 30% of the height
    /// available to it — from under the status bar down to the field's own
    /// bottom edge, which sits on the keyboard while typing — but never under
    /// 5 lines (the old fixed cap, so no screen gets a shorter field than
    /// before) nor over 8. A fixed 5 lines left a long message on a Pro Max
    /// scrolling inside a sliver of the screen; there it now reaches ~7 lines
    /// over the keyboard and 8 without it, while an SE with the keyboard up
    /// keeps its 5 and the conversation keeps its share of the screen. The
    /// field's bottom edge doesn't move as it grows (the composer grows
    /// upward), so the cap can't feed back into itself.
    static func maxHeight(line: CGFloat, inset: CGFloat, in view: UIView) -> CGFloat {
        let lo = ceil(line * 5 + inset)
        let hi = ceil(line * 8 + inset)
        guard let window = view.window else { return lo }
        let bottom = view.convert(view.bounds, to: window).maxY
        let available = bottom - window.safeAreaInsets.top
        return min(hi, max(lo, (available * 0.3).rounded(.down)))
    }

    func makeUIView(context: Context) -> ImagePasteTextView {
        let tv = ImagePasteTextView()
        tv.delegate = context.coordinator
        tv.onPasteImages = onPasteImages
        tv.font = UIFont.preferredFont(forTextStyle: .body)
        tv.textColor = UIColor(Theme.ink1)
        tv.tintColor = UIColor(Theme.accent)
        tv.backgroundColor = .clear
        tv.isScrollEnabled = true
        tv.textContainerInset = UIEdgeInsets(top: 6, left: 0, bottom: 6, right: 0)
        tv.textContainer.lineFragmentPadding = 0
        tv.text = text

        let placeholderLabel = UILabel()
        placeholderLabel.text = placeholder
        placeholderLabel.font = tv.font
        placeholderLabel.textColor = UIColor(Theme.ink3)
        placeholderLabel.numberOfLines = 1
        placeholderLabel.translatesAutoresizingMaskIntoConstraints = false
        tv.addSubview(placeholderLabel)
        NSLayoutConstraint.activate([
            placeholderLabel.leadingAnchor.constraint(equalTo: tv.leadingAnchor),
            placeholderLabel.topAnchor.constraint(equalTo: tv.topAnchor, constant: 6),
            placeholderLabel.trailingAnchor.constraint(lessThanOrEqualTo: tv.trailingAnchor),
        ])
        placeholderLabel.isHidden = !text.isEmpty
        context.coordinator.placeholderLabel = placeholderLabel
        return tv
    }

    func updateUIView(_ uiView: ImagePasteTextView, context: Context) {
        if uiView.text != text {
            uiView.text = text
            // Text set from outside (an emoji picked, a draft restored, a
            // mention completed): keep the caret — at the end — in view.
            context.coordinator.revealCaret(in: uiView)
        }
        uiView.onPasteImages = onPasteImages
        context.coordinator.placeholderLabel?.text = placeholder
        context.coordinator.placeholderLabel?.isHidden = !uiView.text.isEmpty
        // Focus bridge — defer to the next runloop so we never mutate the
        // responder chain mid-layout. Idempotent via the isFirstResponder guard.
        let wantFocus = isFocused
        DispatchQueue.main.async {
            if wantFocus, !uiView.isFirstResponder {
                uiView.becomeFirstResponder()
            } else if !wantFocus, uiView.isFirstResponder {
                uiView.resignFirstResponder()
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ImagePasteTextView, context: Context) -> CGSize? {
        let line = uiView.font?.lineHeight ?? 18
        let inset = uiView.textContainerInset.top + uiView.textContainerInset.bottom
        let minH = ceil(line + inset)
        let maxH = Self.maxHeight(line: line, inset: inset, in: uiView)
        let width = proposal.width ?? uiView.bounds.width
        // Width not resolved yet (degenerate first pass): reserve a single
        // line so the bar never collapses to zero height before re-measure.
        guard width > 0 else { return CGSize(width: width, height: minH) }
        let fitting = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        context.coordinator.noteOverflow(fitting.height > maxH + 0.5, in: uiView)
        return CGSize(width: width, height: min(max(fitting.height, minH), maxH))
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        private let parent: ComposerTextView
        weak var placeholderLabel: UILabel?
        /// Whether the text was taller than the field at the last measure.
        private var overflowing = false

        init(_ parent: ComposerTextView) { self.parent = parent }

        func textViewDidChange(_ textView: UITextView) {
            // Mutating the bound text re-evaluates the owning SwiftUI view,
            // which re-runs sizeThatFits below — that's what drives the
            // auto-grow as the user types.
            parent.text = textView.text
            placeholderLabel?.isHidden = !textView.text.isEmpty
            revealCaret(in: textView)
        }

        /// Scroll the caret into view once SwiftUI has applied the height the
        /// new text asks for. UITextView scrolls to the caret against the
        /// frame it has at the keystroke — the old height, while growing — and
        /// a capped field then sat with the line being typed under its bottom
        /// edge, and jumped as later keystrokes scrolled it back.
        func revealCaret(in textView: UITextView) {
            DispatchQueue.main.async {
                textView.scrollRangeToVisible(textView.selectedRange)
            }
        }

        /// The text just outgrew the field (it scrolls from here on): flash
        /// the scroll indicator once, so a long draft reads as scrollable
        /// rather than cut off. Only on the crossing, not every keystroke.
        func noteOverflow(_ now: Bool, in textView: UITextView) {
            defer { overflowing = now }
            guard now, !overflowing else { return }
            DispatchQueue.main.async { textView.flashScrollIndicators() }
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !parent.isFocused {
                DispatchQueue.main.async { self.parent.isFocused = true }
            }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            if parent.isFocused {
                DispatchQueue.main.async { self.parent.isFocused = false }
            }
        }
    }
}

/// Wrapper so a video URL can drive a `.fullScreenCover(item:)`.
private struct VideoItem: Identifiable {
    let id = UUID()
    let url: URL
}

/// Full-screen player shown when a video attachment is tapped.
private struct VideoLightboxView: View {
    let url: URL
    @Environment(\.dismiss) private var dismiss
    @State private var player: AVPlayer?

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            if let player {
                VideoPlayer(player: player).ignoresSafeArea()
            }
            Button { dismiss() } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundColor(.white)
                    .padding(10)
                    .background(Circle().fill(.black.opacity(0.5)))
            }
            .padding()
        }
        .onAppear {
            let p = AVPlayer(url: url)
            player = p
            p.play()
        }
        .onDisappear {
            player?.pause()
            player = nil
        }
    }
}

/// Sheet for editing one of the current user's messages.
struct EditMessageSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let message: Message
    // Bound to the parent row's @State editText, which beginEdit() fills with
    // the message's current (E2EE-decrypted) content right before presenting —
    // so the field is pre-filled, and re-edits aren't stale (a re-seeded private
    // @State was ignored when SwiftUI reused the sheet's view identity).
    @Binding var text: String

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                TextField("Message", text: $text, axis: .vertical)
                    .lineLimit(3...10)
                    .padding(12)
                    .background(Theme.bg3)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .foregroundColor(Theme.ink1)
                Spacer()
            }
            .padding(16)
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("Edit message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        let newText = text
                        dismiss()
                        Task { await store.editMessage(message, newContent: newText) }
                    }
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

/// A poll attached to a message: question, tappable options with live tallies.
struct PollCard: View {
    let poll: Poll
    let onVote: (PollOption) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(poll.question)
                .font(.zkSans(15, weight: .semibold))
                .foregroundColor(Theme.ink1)
            ForEach(poll.options.sorted { $0.position < $1.position }) { option in
                PollOptionRow(option: option, poll: poll) { onVote(option) }
            }
            HStack(spacing: 5) {
                Text("\(poll.totalVoters) vote\(poll.totalVoters == 1 ? "" : "s")")
                if poll.multipleChoice { Text("· Multiple choice") }
                if !poll.isOpen { Text("· Closed") }
            }
            .font(.zkSans(11))
            .foregroundColor(Theme.ink3)
        }
        .padding(12)
        .frame(maxWidth: 320, alignment: .leading)
        .background(Theme.bg2)
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.line, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .padding(.top, 2)
    }
}

private struct PollOptionRow: View {
    let option: PollOption
    let poll: Poll
    let onTap: () -> Void

    private var fraction: Double {
        poll.totalVoters > 0 ? Double(option.voteCount) / Double(poll.totalVoters) : 0
    }
    private var voted: Bool { poll.myVotes.contains(option.id) }

    var body: some View {
        Button(action: onTap) {
            ZStack(alignment: .leading) {
                GeometryReader { geo in
                    RoundedRectangle(cornerRadius: 8)
                        .fill(voted ? Theme.accent.opacity(0.28) : Theme.bg3)
                        .frame(width: max(6, geo.size.width * fraction))
                }
                HStack(spacing: 6) {
                    if voted {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 13))
                            .foregroundColor(Theme.accent)
                    }
                    Text(option.text)
                        .font(.zkSans(14))
                        .foregroundColor(Theme.ink1)
                        .lineLimit(2)
                    Spacer()
                    Text("\(option.voteCount)")
                        .font(.zkSans(12, weight: .medium))
                        .foregroundColor(Theme.ink2)
                }
                .padding(.horizontal, 10)
            }
            .frame(height: 36)
            .background(Theme.bg3.opacity(0.4))
            .clipShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .disabled(!poll.isOpen)
    }
}

/// Sheet for composing a new poll (question, options, choice mode, duration).
struct CreatePollSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss

    @State private var question = ""
    @State private var options: [String] = ["", ""]
    @State private var multipleChoice = false
    @State private var durationHours = 24

    private let durations: [(String, Int)] = [
        ("1 hour", 1), ("6 hours", 6), ("1 day", 24), ("3 days", 72), ("1 week", 168),
    ]

    private var trimmedOptions: [String] {
        options.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }
    private var canCreate: Bool {
        !question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && trimmedOptions.count >= 2
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    section("QUESTION") {
                        TextField("Ask something…", text: $question, axis: .vertical)
                            .lineLimit(1...3)
                            .padding(12)
                            .background(Theme.bg3)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .foregroundColor(Theme.ink1)
                    }

                    section("OPTIONS") {
                        VStack(spacing: 8) {
                            ForEach(options.indices, id: \.self) { i in
                                HStack(spacing: 8) {
                                    TextField("Option \(i + 1)", text: $options[i])
                                        .padding(12)
                                        .background(Theme.bg3)
                                        .clipShape(RoundedRectangle(cornerRadius: 10))
                                        .foregroundColor(Theme.ink1)
                                    if options.count > 2 {
                                        Button { options.remove(at: i) } label: {
                                            Image(systemName: "minus.circle.fill")
                                                .font(.system(size: 20))
                                                .foregroundColor(Theme.ink3)
                                        }
                                    }
                                }
                            }
                            if options.count < 10 {
                                Button { options.append("") } label: {
                                    Label("Add option", systemImage: "plus.circle")
                                        .font(.zkSans(14))
                                        .foregroundColor(Theme.accent)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                    }

                    Toggle("Allow multiple answers", isOn: $multipleChoice)
                        .font(.zkSans(15))
                        .foregroundColor(Theme.ink1)
                        .tint(Theme.accent)

                    section("DURATION") {
                        Picker("Duration", selection: $durationHours) {
                            ForEach(durations, id: \.1) { label, hours in
                                Text(label).tag(hours)
                            }
                        }
                        .pickerStyle(.segmented)
                    }
                }
                .padding(16)
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("New Poll")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") {
                        let q = question
                        let opts = trimmedOptions
                        let multi = multipleChoice
                        let hours = durationHours
                        dismiss()
                        Task { await store.sendPoll(question: q, options: opts, multipleChoice: multi, durationHours: hours) }
                    }
                    .disabled(!canCreate)
                }
            }
        }
    }

    @ViewBuilder
    private func section(_ title: String, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.zkSans(11, weight: .bold))
                .foregroundColor(Theme.ink3)
            content()
        }
    }
}

/// In-channel full-text message search.
struct SearchSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let channel: Channel
    @State private var query = ""

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundColor(Theme.ink3)
                    TextField("Search this \(channel.isDM ? "conversation" : "channel")", text: $query)
                        .foregroundColor(Theme.ink1)
                        .submitLabel(.search)
                        .autocorrectionDisabled()
                        .onSubmit { Task { await store.searchMessages(query) } }
                    if !query.isEmpty {
                        Button { query = ""; store.clearSearch() } label: {
                            Image(systemName: "xmark.circle.fill").foregroundColor(Theme.ink3)
                        }
                    }
                }
                .padding(12)
                .background(Theme.bg3)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .padding(16)

                if store.searching {
                    Spacer(); ProgressView().tint(Theme.accent); Spacer()
                } else if store.searchResults.isEmpty {
                    Spacer()
                    Text(query.isEmpty ? "Type to search messages" : "No matches")
                        .font(.zkSans(14))
                        .foregroundColor(Theme.ink3)
                    Spacer()
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(store.searchResults) { msg in
                                SearchResultRow(message: msg)
                                Divider().overlay(Theme.line)
                            }
                        }
                        .padding(.horizontal, 12)
                    }
                }
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("Search")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { store.clearSearch(); dismiss() } label: { Image(systemName: "chevron.left").font(.system(size: 20, weight: .semibold)).foregroundColor(Theme.ink2).frame(width: 44, height: 44).contentShape(Rectangle()) }.accessibilityLabel("Close")
                }
            }
        }
    }
}

private struct SearchResultRow: View {
    let message: Message

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(message.author?.name ?? "Unknown")
                    .font(.zkSans(13, weight: .semibold))
                    .foregroundColor(Theme.ink2)
                Text(shortTime(message.createdAt))
                    .font(.zkSans(11))
                    .foregroundColor(Theme.ink3)
            }
            Text(previewText)
                .font(.zkSans(14))
                .foregroundColor(Theme.ink1)
                .lineLimit(3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 10)
    }

    private var previewText: String {
        if !message.text.isEmpty { return message.text }
        if message.poll != nil { return "📊 Poll" }
        if message.attachments?.isEmpty == false { return "📎 Attachment" }
        return "(no text)"
    }
}

/// Cross-DM search — searches every direct-message conversation at once,
/// mirroring the web "Search all DMs" panel. Reuses the same server full-text
/// search as the per-channel SearchSheet, via /users/@me/dms/search. Styled to
/// match SearchSheet (same field, states, and result rows); the only
/// difference is results span conversations and tapping one opens its DM.
struct DMSearchSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundColor(Theme.ink3)
                    TextField("Search all DMs", text: $query)
                        .foregroundColor(Theme.ink1)
                        .submitLabel(.search)
                        .autocorrectionDisabled()
                        .onSubmit { Task { await store.searchDMs(query) } }
                    if !query.isEmpty {
                        Button { query = ""; store.clearDMSearch() } label: {
                            Image(systemName: "xmark.circle.fill").foregroundColor(Theme.ink3)
                        }
                    }
                }
                .padding(12)
                .background(Theme.bg3)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .padding(16)

                if store.dmSearching {
                    Spacer(); ProgressView().tint(Theme.accent); Spacer()
                } else if store.dmSearchResults.isEmpty {
                    Spacer()
                    Text(query.isEmpty ? "Search across every direct message" : "No matches")
                        .font(.zkSans(14))
                        .foregroundColor(Theme.ink3)
                    Spacer()
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(store.dmSearchResults) { msg in
                                DMSearchResultRow(message: msg) { dismiss() }
                                Divider().overlay(Theme.line)
                            }
                        }
                        .padding(.horizontal, 12)
                    }
                }
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("Search DMs")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { store.clearDMSearch(); dismiss() } label: { Image(systemName: "chevron.left").font(.system(size: 20, weight: .semibold)).foregroundColor(Theme.ink2).frame(width: 44, height: 44).contentShape(Rectangle()) }.accessibilityLabel("Close")
                }
            }
            .onDisappear { store.clearDMSearch() }
        }
    }
}

/// A cross-DM search result row. Like the per-channel SearchResultRow but
/// tappable: opens the DM the matched message belongs to.
private struct DMSearchResultRow: View {
    let message: Message
    let onOpen: () -> Void
    @EnvironmentObject private var store: AppStore

    var body: some View {
        Button {
            if let dm = store.dms.first(where: { $0.id == message.channelId }) {
                store.selectChannel(dm)
                onOpen()
            }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(message.author?.name ?? "Unknown")
                        .font(.zkSans(13, weight: .semibold))
                        .foregroundColor(Theme.ink2)
                    Text(shortTime(message.createdAt))
                        .font(.zkSans(11))
                        .foregroundColor(Theme.ink3)
                }
                Text(previewText)
                    .font(.zkSans(14))
                    .foregroundColor(Theme.ink1)
                    .lineLimit(3)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 10)
        }
        .buttonStyle(.plain)
    }

    private var previewText: String {
        if !message.text.isEmpty { return message.text }
        if message.poll != nil { return "📊 Poll" }
        if message.attachments?.isEmpty == false { return "📎 Attachment" }
        return "(no text)"
    }
}

/// Box so AttributedString (a value type) can live in NSCache, which needs
/// class instances.
private final class AttributedStringBox {
    let value: AttributedString
    init(_ value: AttributedString) { self.value = value }
}

/// Pure-function memo for `markdownAttributed`. The markdown parse below is the
/// single most expensive step in a message row's body, and the row re-evaluates
/// its body on every list republish — including reaction / read-receipt edits
/// that don't touch the text. Because the output depends ONLY on the input
/// string (no store / resolution state), caching by string is a strict
/// memoization: identical input always yields the identical AttributedString,
/// so a re-render that doesn't change the text reuses the parse instead of
/// redoing it. NSCache is thread-safe and self-evicts under memory pressure;
/// the count cap bounds it for the long-lived case.
private let markdownCache: NSCache<NSString, AttributedStringBox> = {
    let cache = NSCache<NSString, AttributedStringBox>()
    cache.countLimit = 2000
    return cache
}()

/// Render a chat message body as inline markdown — bold, italic, `code`,
/// ~~strikethrough~~, and [links](url) — while preserving newlines and runs of
/// whitespace. Falls back to the raw string if it can't be parsed as markdown.
/// Links go through `MarkdownLinks.gate`.
///
/// Result is memoized by the input string (see `markdownCache`): a pure
/// function of `string`, so the cache never changes the rendered output.
func markdownAttributed(_ string: String) -> AttributedString {
    let key = string as NSString
    if let cached = markdownCache.object(forKey: key) {
        return cached.value
    }
    let options = AttributedString.MarkdownParsingOptions(
        allowsExtendedAttributes: true,
        interpretedSyntax: .inlineOnlyPreservingWhitespace,
        failurePolicy: .returnPartiallyParsedIfPossible
    )
    let result: AttributedString
    if let attributed = try? AttributedString(markdown: string, options: options) {
        result = MarkdownLinks.gate(attributed)
    } else {
        result = AttributedString(string)
    }
    markdownCache.setObject(AttributedStringBox(result), forKey: key)
    return result
}

/// What the links in a message may do. Message text comes from other people,
/// and `[text](url)` lets them choose both what a link says and where it goes.
/// So, from the markdown:
/// - only http(s) stays a link. Any other scheme (tel:, sms:, our own
///   zekktris:// deep links, other apps' schemes) reads as plain text, like
///   web and Android, which link nothing but http(s) addresses.
/// - a link whose text isn't plainly its own address (textIsURL) is
///   re-pointed at a zk://open-link wrapper, so tapping it asks first and
///   names the host it really goes to (MessageRow.linkOpenURL).
/// Mention chips (zk://user/<id>) are added after this, by richContent.
private enum MarkdownLinks {
    private static let wrapperHost = "open-link"
    /// RFC 3986 "unreserved": everything else in the wrapped address is
    /// percent-encoded, so the query value round-trips exactly.
    private static let unreserved = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    static func gate(_ parsed: AttributedString) -> AttributedString {
        let links = parsed.runs[\.link]
        guard links.contains(where: { $0.0 != nil }) else { return parsed }
        // Rebuilt piece by piece, so no index of `parsed` is used on a
        // mutated copy.
        var out = AttributedString()
        for (link, range) in links {
            var piece = AttributedString(parsed[range])
            if let url = link {
                if !isWeb(url) {
                    piece.link = nil
                } else if !textIsURL(String(parsed[range].characters), url) {
                    piece.link = wrap(url)
                }
            }
            out.append(piece)
        }
        return out
    }

    static func isWeb(_ url: URL) -> Bool {
        let scheme = url.scheme?.lowercased()
        return (scheme == "http" || scheme == "https") && !(url.host ?? "").isEmpty
    }

    /// The real address behind a wrapped (masked) link; nil for any other URL.
    static func unwrap(_ url: URL) -> URL? {
        guard url.scheme == "zk", url.host == wrapperHost,
              let to = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                  .queryItems?.first(where: { $0.name == "to" })?.value,
              let target = URL(string: to), isWeb(target) else { return nil }
        return target
    }

    /// What "Leave Zekktris?" names: the host the link really opens, kept
    /// encoded ("xn--…" or %-escapes) so look-alike letters show as what
    /// they are.
    static func hostLabel(_ url: URL) -> String {
        if let host = url.host(percentEncoded: true), !host.isEmpty { return host }
        return url.absoluteString
    }

    private static func wrap(_ url: URL) -> URL? {
        guard let to = url.absoluteString.addingPercentEncoding(withAllowedCharacters: unreserved)
        else { return nil }
        return URL(string: "zk://\(wrapperHost)?to=\(to)")
    }

    /// True when a link reads as its own address: a pasted URL, with or
    /// without its scheme ("www.example.com" links to http://www.example.com).
    /// Such a link needs no warning; anything else might be pretending, and
    /// so might a full address that hides where it goes: text drawn out of
    /// order (bidi controls, invisible marks), user info
    /// ("https://good.com@evil.com" opens evil.com), or an international
    /// host, whose look-alike letters the prompt spells out (hostLabel).
    private static func textIsURL(_ text: String, _ url: URL) -> Bool {
        let hidden: Set<Unicode.GeneralCategory> = [.format, .control]
        if text.unicodeScalars.contains(where: { hidden.contains($0.properties.generalCategory) }) {
            return false
        }
        if url.user(percentEncoded: true) != nil { return false }
        let host = (url.host(percentEncoded: true) ?? "").lowercased()
        if host.contains("%") || host.hasPrefix("xn--") || host.contains(".xn--") { return false }
        let shown = withoutTrailingSlash(text.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !shown.isEmpty else { return false }
        let address = url.absoluteString
        for candidate in [address, address.removingPercentEncoding ?? address] {
            let target = withoutTrailingSlash(candidate)
            if shown == target { return true }
            if let sep = target.range(of: "://"), shown == target[sep.upperBound...] { return true }
        }
        return false
    }

    private static func withoutTrailingSlash(_ s: String) -> String {
        s.hasSuffix("/") ? String(s.dropLast()) : s
    }
}

// MARK: - Profile card

/// Floating profile shown when tapping a user anywhere (message author,
/// member list, voice tile). Mirrors the web ProfileCard: avatar, name,
/// @username, presence, and relationship-aware actions.
/// Sizing for the profile card sheet. On "Designed for iPad on Mac" a `.sheet`
/// renders as a form-sheet that does NOT grow to the `.large` detent, so the
/// content under the avatar was squeezed into a small scrolling strip. There we
/// give the card an explicit generous size so it fits without an inner scroll
/// bar; on iPhone/iPad it opens at 75% of the screen (so it reads as a card,
/// not a full takeover) and can still be dragged up to full height. The
/// `selection` binding pins the INITIAL detent to 0.75 (a detent Set is
/// unordered, so order alone wouldn't guarantee where it opens).
private struct ProfileCardPresentation: ViewModifier {
    @State private var detent: PresentationDetent = .fraction(0.75)
    func body(content: Content) -> some View {
        if ProcessInfo.processInfo.isiOSAppOnMac {
            content.frame(minWidth: 600, idealWidth: 620, minHeight: 880, idealHeight: 920)
        } else {
            content.presentationDetents([.fraction(0.75), .large], selection: $detent)
        }
    }
}

/// A rounded message bubble whose LEFT edge bulges out into a tail — drawn as
/// ONE continuous outline (rounded rect + tail in a single path), so the stroke
/// has no seam and it reads as a single message box. `tailCenterY` (fraction
/// down the body) places the tail; `tailTipDY` slides the tip up/down — positive
/// points down-and-left (SW) at the avatar, negative up-and-left (NW).
private struct SpeechBubbleLeft: Shape {
    var cornerRadius: CGFloat = 9
    var tailWidth: CGFloat = 8   // how far the tail protrudes left of the body
    var tailHeight: CGFloat = 8  // vertical span of the tail base
    var tailCenterY: CGFloat = 0.5
    var tailTipDY: CGFloat = 0   // tip vertical offset; positive = points SW

    func path(in rect: CGRect) -> Path {
        let r = min(cornerRadius, rect.height / 2 - 1, (rect.width - tailWidth) / 2 - 1)
        let minX = rect.minX + tailWidth   // body's left edge (tail protrudes left of this)
        let maxX = rect.maxX
        let minY = rect.minY
        let maxY = rect.maxY
        // Tail base, clamped onto the straight part of the left edge.
        let minCY = minY + r + tailHeight / 2
        let maxCY = maxY - r - tailHeight / 2
        let cy = min(max(minY + (maxY - minY) * tailCenterY, minCY), max(minCY, maxCY))

        var p = Path()
        p.move(to: CGPoint(x: minX + r, y: minY))                                   // top edge
        p.addLine(to: CGPoint(x: maxX - r, y: minY))
        p.addQuadCurve(to: CGPoint(x: maxX, y: minY + r), control: CGPoint(x: maxX, y: minY)) // TR
        p.addLine(to: CGPoint(x: maxX, y: maxY - r))                                // right edge
        p.addQuadCurve(to: CGPoint(x: maxX - r, y: maxY), control: CGPoint(x: maxX, y: maxY)) // BR
        p.addLine(to: CGPoint(x: minX + r, y: maxY))                                // bottom edge
        p.addQuadCurve(to: CGPoint(x: minX, y: maxY - r), control: CGPoint(x: minX, y: maxY)) // BL
        p.addLine(to: CGPoint(x: minX, y: cy + tailHeight / 2))                     // down to tail base
        p.addLine(to: CGPoint(x: rect.minX, y: cy + tailTipDY))                     // out to the tail tip
        p.addLine(to: CGPoint(x: minX, y: cy - tailHeight / 2))                     // back to the edge
        p.addLine(to: CGPoint(x: minX, y: minY + r))                               // up the left edge
        p.addQuadCurve(to: CGPoint(x: minX + r, y: minY), control: CGPoint(x: minX, y: minY)) // TL
        p.closeSubpath()
        return p
    }
}

/// Report form — the reporter must BOTH pick a reason AND describe what
/// happened (both required). Files to the current server's moderation queue.
struct ReportUserSheet: View {
    let user: PublicUser
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var reason: ReportReason?
    @State private var details = ""
    @State private var submitting = false

    private var canSubmit: Bool {
        reason != nil
            && !details.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !submitting
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("Reports go to this server's moderators. Choose a reason and describe what happened.")
                        .font(.zkSans(13)).foregroundColor(Theme.ink3)

                    Text("REASON").font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                    VStack(spacing: 0) {
                        ForEach(ReportReason.allCases) { r in
                            Button { reason = r } label: {
                                HStack {
                                    Text(r.label).font(.zkSans(15)).foregroundColor(Theme.ink1)
                                    Spacer()
                                    Image(systemName: reason == r ? "largecircle.fill.circle" : "circle")
                                        .foregroundColor(reason == r ? Theme.accent : Theme.ink4)
                                }
                                .contentShape(Rectangle())
                                .padding(.horizontal, 12).padding(.vertical, 11)
                            }
                            .buttonStyle(.plain)
                            if r != ReportReason.allCases.last { Divider().overlay(Theme.line) }
                        }
                    }
                    .background(Theme.bg2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                    Text("WHAT HAPPENED?").font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                    TextField("Describe why you're reporting this user…", text: $details, axis: .vertical)
                        .lineLimit(3...6)
                        .foregroundColor(Theme.ink1)
                        .padding(12).background(Theme.bg2)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .onChange(of: details) { _, v in if v.count > 1000 { details = String(v.prefix(1000)) } }
                    Text("\(details.count)/1000").font(.zkSans(11)).foregroundColor(Theme.ink4)

                    Button { submit() } label: {
                        Text(submitting ? "Submitting…" : "Submit Report")
                            .font(.zkSans(15, weight: .semibold)).foregroundColor(.white)
                            .frame(maxWidth: .infinity).padding(.vertical, 13)
                            .background(canSubmit ? Theme.danger : Theme.bg3)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSubmit)
                }
                .padding(18)
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("Report User").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }

    private func submit() {
        guard let reason, canSubmit else { return }
        submitting = true
        Task {
            await store.reportUser(user.id, reason: reason.rawValue,
                                   details: details.trimmingCharacters(in: .whitespacesAndNewlines))
            dismiss()
        }
    }
}

struct ProfileCardView: View {
    /// What the place they were tapped in knew of them.
    private let known: PublicUser
    /// All of it, once the server has answered.
    private var user: PublicUser { fetched ?? known }
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var session: Session
    /// Full profile lazily fetched from GET /users/:id when the card opens —
    /// supplies canMessage (Message/Call gate) plus bio/banner that list-derived
    /// users don't carry. Mirrors the web card's fullProfile fallback.
    @State private var fetched: PublicUser?
    @State private var showReport = false
    @State private var showNicknameEditor = false
    @State private var nicknameDraft = ""
    @State private var nicknameError: String?
    @State private var showContactPicker = false
    @State private var contactLinkMessage: String?
    /// The no-permission fallback: iOS writes the entry itself.
    @State private var showAddToContacts = false
    /// The Contacts card this account is linked to, if any. Drives whether the
    /// button offers to add the link or take it away.
    @State private var linkedContactId: String?

    init(user: PublicUser) { known = user }

    private var isSelf: Bool { user.id == session.currentUser?.id }
    private var relType: String? { store.relationshipType(with: user.id) }
    private var liveStatus: String { store.status(for: user.id) }
    /// Show the Message/Call pair only when the viewer may reach this user —
    /// mirrors web (`rel !== 'blocked' && (canMessage || rel === 'friend')`).
    private var canShowContact: Bool {
        relType != "blocked" && (user.canMessage == true || relType == "friend")
    }

    var body: some View {
        // ONE scroll area for the whole card. The banner and the avatar/name row
        // used to sit above the ScrollView, fixed — a 250pt banner plus the
        // header came to ~320pt, and at the sheet's 75% detent on a smaller
        // iPhone (~500pt on an SE) that left a ~180pt sliver for the bio, the
        // achievements and the Message/Call buttons. Every extra row of
        // achievements pushed those buttons further out of reach, which is the
        // "cut off on some devices, worse with lots of achievements" report.
        // Scrolling the whole card means nothing can end up out of reach, and
        // the avatar's overhang onto the banner is still within one content
        // view, so it isn't clipped.
        ScrollView {
        VStack(spacing: 0) {
            // Custom status floats IN the banner (bottom-left, to the right of
            // the avatar) so it never pushes the display name down; its tail
            // points left at the avatar — like the picture is speaking.
            ZStack(alignment: .bottomLeading) {
                BannerView(url: assetURL(user.bannerUrl))

                customStatusBubble
                    .padding(.leading, 92)
                    .padding(.bottom, 10)
            }

            // Avatar straddles the banner's bottom edge — half over the
            // banner, half below — with name + username to its right.
            // Outside the ScrollView so the overhang isn't clipped.
            HStack(alignment: .top, spacing: 12) {
                Avatar(url: user.avatarUrl, name: user.name, size: 76,
                       status: liveStatus, ringColor: Theme.bg1, decoration: user.avatarDecoration)
                    .padding(.top, -38)

                VStack(alignment: .leading, spacing: 3) {
                    // Name, clan tag and badges on one line when they fit, and
                    // the badges on a line of their own when they don't. The
                    // pills can't shrink, so a long name beside a clan tag and a
                    // tier badge used to push the whole card wider than a small
                    // phone — clipping everything, not just the name.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 5) {
                            NameTag(user)
                            profileName
                            profileBadges
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 5) {
                                NameTag(user)
                                profileName
                            }
                            HStack(spacing: 5) { profileBadges }
                        }
                    }
                    if let uname = user.username {
                        Text("@\(uname)")
                            .font(.zkSans(14))
                            .foregroundColor(Theme.ink3)
                    }
                }
                .padding(.top, 6)

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 18)

            VStack(alignment: .leading, spacing: 14) {
                // Bio first…
                if let bio = user.bio, !bio.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("ABOUT ME")
                            .font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                        Text(bio)
                            .font(.zkSans(14)).foregroundColor(Theme.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                // …then EARNED achievements only (the Settings gallery shows all),
                // behind one closed row as on web: the full grid inline put
                // Message / Call further down with every few badges earned.
                AchievementsSection(userId: user.id, earnedOnly: true, collapsible: true)

                // Message / Call / friend actions — only for OTHER users. Your
                // own card just shows your profile (no "this is you" filler).
                if !isSelf {
                    Rectangle().fill(Theme.line).frame(height: 1)
                    actions
                }

                if store.canManageRoles && !store.roles.isEmpty && store.members[user.id] != nil {
                    rolesSection
                }

                Spacer(minLength: 0)
            }
            .padding(18)
        }
        }
        .background(Theme.bg1)
        .modifier(ProfileCardPresentation())
        .task(id: user.id) {
            // Whether this account already sits on a Contacts card decides
            // whether the button offers to add the link or remove it. Keyed on
            // user.id so reusing the card for someone else re-reads it.
            linkedContactId = ContactLinks.contactId(forUserId: user.id)
            // Refresh relationships so the friend button reflects the CURRENT
            // status — the in-memory list is only loaded on the DMs/friends
            // screen, so opening a guild member's card cold otherwise showed
            // "Add Friend" for someone you're already friends with (web fetches
            // relationships on card-open for the same reason).
            if !isSelf { await store.loadRelationships() }
            // Full profile for canMessage + bio/banner the list user may omit
            // (mirrors web's on-open fetch). On failure it stays nil → non-friends
            // see no contact buttons, same as web's fetch-fail behavior.
            fetched = try? await APIClient.shared.getUserProfile(userId: user.id)
        }
        .sheet(isPresented: $showReport) {
            ReportUserSheet(user: user).environmentObject(store)
        }
        .sheet(isPresented: $showNicknameEditor) {
            NavigationStack {
                VStack(alignment: .leading, spacing: 14) {
                    Text("A nickname only you see, shown in place of \(user.name)'s name in direct messages.")
                        .font(.zkSans(13)).foregroundColor(Theme.ink3)
                        .fixedSize(horizontal: false, vertical: true)
                    TextField("Nickname", text: $nicknameDraft)
                        .textInputAutocapitalization(.words)
                        .font(.zkSans(16)).foregroundColor(Theme.ink1)
                        .padding(.horizontal, 12).padding(.vertical, 10)
                        .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
                        .onChange(of: nicknameDraft) { _, v in
                            if v.count > 32 { nicknameDraft = String(v.prefix(32)) }
                        }
                    if let nicknameError {
                        Text(nicknameError).font(.zkSans(12)).foregroundColor(Theme.dangerSoft)
                    }
                    HStack(spacing: 10) {
                        Button {
                            Task {
                                if let err = await store.setDmNickname(userId: user.id, to: nicknameDraft) {
                                    nicknameError = err
                                } else {
                                    showNicknameEditor = false
                                }
                            }
                        } label: {
                            Text("Save").font(.zkSans(15, weight: .semibold)).foregroundColor(.white)
                                .frame(maxWidth: .infinity).padding(.vertical, 11)
                                .background(Theme.accent).clipShape(RoundedRectangle(cornerRadius: 10))
                        }
                        if store.dmNickname(user.id) != nil {
                            Button {
                                Task {
                                    _ = await store.setDmNickname(userId: user.id, to: nil)
                                    showNicknameEditor = false
                                }
                            } label: {
                                Text("Remove").font(.zkSans(15, weight: .medium)).foregroundColor(Theme.danger)
                                    .frame(maxWidth: .infinity).padding(.vertical, 11)
                                    .background(Theme.bg3).clipShape(RoundedRectangle(cornerRadius: 10))
                            }
                        }
                    }
                    // One save at a time: until the last one has answered,
                    // even after Cancel and reopening.
                    .disabled(store.nicknameSavesInFlight.contains(user.id))
                    .opacity(store.nicknameSavesInFlight.contains(user.id) ? 0.5 : 1)
                    Spacer()
                }
                .padding(18)
                .background(Theme.bg1.ignoresSafeArea())
                .navigationTitle("Nickname")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { showNicknameEditor = false }
                    }
                }
            }
            .presentationDetents([.height(260)])
        }
    }

    /// Custom status as a speech bubble floating in the banner (to the right of
    /// the avatar), its tail on the LEFT edge pointing back at the avatar — like
    /// the picture is saying it. Empty / expired → nothing.
    @ViewBuilder
    private var customStatusBubble: some View {
        let emoji = user.customStatusEmoji?.trimmingCharacters(in: .whitespaces) ?? ""
        let text = user.customStatus?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // Treat a past expiry as cleared, like web's formatCustomStatus — the
        // server leaves expired statuses on the row for the client to hide.
        let exp = user.customStatusExpiresAt
        let expired = (exp?.isEmpty == false) && !customStatusHasFutureExpiry(exp)
        if !expired, !emoji.isEmpty || !text.isEmpty {
            let shape = SpeechBubbleLeft(tailTipDY: 8) // points SW (down-left) toward the avatar
            HStack(spacing: 5) {
                if !emoji.isEmpty { Text(emoji).font(.zkSans(13)) }
                if !text.isEmpty {
                    Text(text)
                        .font(.zkSans(12, weight: .medium)).foregroundColor(Theme.ink1)
                        .lineLimit(2)
                }
            }
            .padding(.leading, 11 + 8) // extra leading room for the 8pt left tail
            .padding(.trailing, 11)
            .padding(.vertical, 6)
            .background(shape.fill(Theme.bg3))
            .overlay(shape.stroke(Theme.line, lineWidth: 1))
            .shadow(color: .black.opacity(0.28), radius: 5, x: 0, y: 2)
        }
    }

    private var profileName: some View {
        StaffName(user,
                  text: user.displayName ?? user.username ?? "Unknown",
                  color: store.memberColor(user.id) ?? Theme.ink1,
                  font: .zkSans(21, weight: .bold))
    }

    @ViewBuilder
    private var profileBadges: some View {
        if user.isBot == true {
            Text("BOT")
                .font(.zkSans(10, weight: .bold))
                .padding(.horizontal, 5).padding(.vertical, 1)
                .background(Theme.accent.opacity(0.2))
                .foregroundColor(Theme.accent)
                .clipShape(RoundedRectangle(cornerRadius: 4))
        }
        // Perk tier title — ships on the full-profile fetch (nil when
        // opted out or not a member).
        TierBadge(tier: user.subscriptionTier)
    }

    /// Run `work` once a sheet has finished going away. A sheet's own
    /// `onDismiss` can't be relied on here (see the sheets above), and an alert
    /// raised mid-dismissal is dropped, so the one thing that has to be true is
    /// that this lands after the animation.
    private func afterSheetCloses(_ work: @escaping () -> Void) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
    }

    /// Write the entry onto the card the user picked.
    private func writePickedContact(_ contactId: String) {
        guard let username = user.username, !username.isEmpty else { return }
        switch ContactsLink.link(username: username, userId: user.id, toContactWithId: contactId) {
        case .linked(let name):
            linkedContactId = contactId
            // Re-donate under the card's name: that donation is what Siri
            // matches a spoken name against.
            redonateDM()
            contactLinkMessage =
                "Linked to \(name). Say \u{201C}Hey Siri, message \(name) on Zekktris\u{201D}."
        case .unlinked:
            break
        case .permissionDenied:
            showAddToContacts = true
        case .failed(let reason):
            contactLinkMessage = reason
        }
    }

    /// After the system Add-to-Contacts sheet. Nothing is written here — iOS
    /// already did it — this only records WHICH card it landed on, which is
    /// what Siri matches against.
    private func confirmContactLink(_ contactId: String, _ contactName: String?) {
        ContactsLink.remember(userId: user.id, contactId: contactId, contactName: contactName)
        linkedContactId = contactId
        // Re-donate right away, under the CARD'S name: that donation is what
        // Siri matches a spoken name against, and it is what makes this work
        // whether or not Contacts kept the instant-message entry.
        redonateDM()
        let spoken = contactName ?? user.name
        contactLinkMessage =
            "Linked to \(spoken). Say \u{201C}Hey Siri, message \(spoken) on Zekktris\u{201D}."
    }

    /// Take the entry back off the card and stop tying this account to it.
    private func unlinkContact() {
        guard let contactId = linkedContactId,
              let username = user.username, !username.isEmpty else { return }
        let outcome = ContactsLink.unlink(
            username: username, userId: user.id, fromContactWithId: contactId,
        )
        // Cleared regardless: unlink() forgets the mapping even when the card
        // couldn't be edited, so the button must not keep offering to remove
        // something that is already gone from our side.
        linkedContactId = nil
        redonateDM()
        switch outcome {
        case .unlinked(let name):
            contactLinkMessage = "Removed from \(name)."
        case .linked:
            break   // unlink never reports this
        case .permissionDenied:
            contactLinkMessage = "Zekktris needs access to Contacts to change this."
        case .failed(let reason):
            contactLinkMessage = reason
        }
    }

    /// Re-donate this conversation so Siri picks up (or drops) the contact
    /// identifier immediately rather than at the next open.
    private func redonateDM() {
        guard let dm = store.dms.first(where: { channel in
            channel.type == "dm" && (channel.recipients ?? []).contains { $0.id == user.id }
        }) else { return }
        store.donateShareSuggestion(dm, force: true)
        // The watch matches spoken names against the linked CARD name too, and
        // it only learns names from this push. Without it, linking a contact
        // takes effect on the phone immediately and on the wrist not until the
        // DM list happens to change.
        store.syncWatch()
    }

    /// The card's own actions: what you came here to do stays on the card, and
    /// the rest lives behind the gear. Message and Call are the reason a
    /// profile gets opened; renaming, linking a contact, unfriending and
    /// blocking are occasional and were crowding them out.
    @ViewBuilder
    private var actions: some View {
        VStack(spacing: 10) {
            HStack(spacing: 10) {
                // Message + Call only when the viewer can reach this user
                // (gated like web — see canShowContact).
                if canShowContact {
                    Button { message() } label: {
                        Label("Message", systemImage: "bubble.left.fill")
                            .font(.zkSans(15, weight: .semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(Theme.accent)
                            .foregroundColor(.white)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }

                    Button { call() } label: {
                        Label("Call", systemImage: "phone.fill")
                            .font(.zkSans(15, weight: .semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(Theme.accent)
                            .foregroundColor(.white)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                } else {
                    Spacer(minLength: 0)
                }
                if !isSelf { optionsMenu }
            }

            // Friend INVITATIONS stay on the card — accepting or sending one is
            // a reason to open a profile. Removing a friend is not, so it sits
            // in the menu with the other rarely-wanted actions.
            if relType != "friend" { friendButton }
        }
                // On the container, not on an EmptyView child: a sheet attached to
        // EmptyView has nothing to present from.
        //
        // iOS does the writing (see AddToContactsSheet) and hands back the
        // saved card. The result is reported from onDismiss rather than from
        // the callback: an alert raised while the sheet is still dismissing is
        // dropped, which is how the previous version managed to fail — and
        // succeed — completely silently.
        // NOT driven by `onDismiss`. Both of these host a UIKit controller
        // that DISMISSES ITSELF on completion, so by the time the callback runs
        // SwiftUI already considers the sheet closed — setting the binding to
        // false is then a no-op and onDismiss never fires, which silently
        // dropped every link made through the picker. The work is scheduled
        // from the callback instead, one dismissal-length later so the alert it
        // raises isn't swallowed by a sheet still going away.
        .sheet(isPresented: $showContactPicker) {
            ContactPickerSheet(
                onPick: { contactId in
                    showContactPicker = false
                    afterSheetCloses { writePickedContact(contactId) }
                },
                onCancel: { showContactPicker = false },
            )
        }
        .sheet(isPresented: $showAddToContacts) {
            AddToContactsSheet(
                username: user.username ?? "",
                suggestedName: user.name,
                onDone: { contactId, contactName in
                    showAddToContacts = false
                    guard let contactId else { return }
                    afterSheetCloses { confirmContactLink(contactId, contactName) }
                },
            )
        }
        .alert(
            "Contacts",
            isPresented: Binding(
                get: { contactLinkMessage != nil },
                set: { if !$0 { contactLinkMessage = nil } },
            ),
            presenting: contactLinkMessage,
        ) { _ in
            Button("OK", role: .cancel) { contactLinkMessage = nil }
        } message: { text in
            Text(text)
        }
    }
    /// Everything that isn't Message or Call.
    private var optionsMenu: some View {
        Menu {
            if relType == "friend" {
                Button(role: .destructive) {
                    Task { await store.removeFriend(user) }
                } label: {
                    Label("Remove Friend", systemImage: "person.badge.minus")
                }
            }

            if user.isBot != true {
                Button {
                    nicknameDraft = store.dmNickname(user.id) ?? ""
                    nicknameError = nil
                    showNicknameEditor = true
                } label: {
                    Label(
                        store.dmNickname(user.id) != nil ? "Edit Nickname" : "Set Nickname",
                        systemImage: "pencil",
                    )
                }

                // Puts this account on a contact card as a "Zekktris" instant
                // message entry, which is how Siri turns a REAL name into this
                // conversation: "message Sam Rivera on Zekktris" works once
                // his card knows the handle.
                if user.username?.isEmpty == false {
                    if linkedContactId != nil {
                        Button {
                            Task {
                                guard await ContactsLink.requestAccess() else {
                                    contactLinkMessage =
                                        "Zekktris needs access to Contacts to change this. Settings › Zekktris › Contacts."
                                    return
                                }
                                unlinkContact()
                            }
                        } label: {
                            Label("Unlink Contact", systemImage: "person.crop.circle.badge.minus")
                        }
                    } else {
                        Button {
                            Task {
                                // Writing it ourselves is the path that works
                                // (verified on a simulator probe: iOS keeps the
                                // custom "Zekktris" service and reads it back),
                                // and it is the only one that tells us WHICH
                                // card was used. It needs permission, so when
                                // that isn't granted fall back to the system
                                // sheet, which needs none.
                                if await ContactsLink.requestAccess() {
                                    showContactPicker = true
                                } else {
                                    showAddToContacts = true
                                }
                            }
                        } label: {
                            Label("Link Contact", systemImage: "person.crop.circle.badge.plus")
                        }
                    }
                }
            }

            // Report — only for a member of the CURRENT server (not DMs/friends).
            if store.members[user.id] != nil && relType != "friend" {
                Button { showReport = true } label: {
                    Label("Report User", systemImage: "flag")
                }
            }

            Divider()

            Button(role: .destructive) { toggleBlock() } label: {
                Label(
                    relType == "blocked" ? "Unblock" : "Block",
                    systemImage: relType == "blocked" ? "hand.raised.slash" : "nosign",
                )
            }
        } label: {
            Image(systemName: "gearshape.fill")
                .font(.system(size: 16, weight: .semibold))
                .frame(width: 48, height: 44)
                .background(Theme.bg3)
                .foregroundColor(Theme.ink1)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .accessibilityLabel("More options")
    }


    @ViewBuilder
    private var friendButton: some View {
        switch relType {
        case .some("outgoing_request"):
            secondaryButton("Cancel Friend Request", icon: "xmark") {
                Task { await store.removeFriend(user) }
            }
        case .some("incoming_request"):
            secondaryButton("Accept Friend Request", icon: "person.badge.plus") {
                Task { await store.acceptFriend(user) }
            }
        case .some("friend"):
            secondaryButton("Remove Friend", icon: "person.badge.minus") {
                Task { await store.removeFriend(user) }
            }
        case .some("blocked"):
            EmptyView()
        default:
            secondaryButton("Add Friend", icon: "person.badge.plus") {
                Task { _ = await store.addFriend(username: user.username ?? user.name) }
            }
        }
    }

    private func secondaryButton(_ title: String, icon: String,
                                 disabled: Bool = false,
                                 _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
                .font(.zkSans(15, weight: .medium))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 11)
                .background(Theme.bg3)
                .foregroundColor(disabled ? Theme.ink3 : Theme.ink1)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .disabled(disabled)
    }

    private func message() {
        Task {
            guard let ch = await store.startDM(with: user) else { return }
            store.profileUser = nil
            store.showMembers = false
            store.push(.messages(ch))
        }
    }

    private func call() {
        Task {
            guard let ch = await store.startDM(with: user) else { return }
            store.profileUser = nil
            store.showMembers = false
            store.openVoice(ch)
        }
    }

    private var assignableRoles: [Role] {
        store.roles
            .filter { $0.id != store.selectedGuild?.id }
            .sorted { $0.position > $1.position }
    }

    @ViewBuilder
    private var rolesSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("ROLES").font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
            ForEach(assignableRoles) { role in
                Button {
                    Task { await store.toggleMemberRole(user.id, role: role) }
                } label: {
                    HStack(spacing: 8) {
                        Circle().fill(store.roleColor(role) ?? Theme.ink4).frame(width: 12, height: 12)
                        Text(role.name).font(.zkSans(14)).foregroundColor(Theme.ink1)
                        Spacer()
                        Image(systemName: store.memberHasRole(user.id, role.id) ? "checkmark.circle.fill" : "circle")
                            .foregroundColor(store.memberHasRole(user.id, role.id) ? Theme.accent : Theme.ink4)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func toggleBlock() {
        Task {
            if relType == "blocked" { await store.unblockUser(user) }
            else { await store.blockUser(user) }
        }
    }
}

// MARK: - Member list

/// Guild member roster (flat, sorted by display name). Tapping a member
/// opens their ProfileCard. Role-hoisted sections are deferred until
/// roles are modeled.
struct MemberListView: View {
    @EnvironmentObject private var store: AppStore
    // Held so it can be forwarded to the ProfileCardView sheet below — on
    // "Designed for iPad on Mac", SwiftUI's sheet presentation host does not
    // inherit environment objects, so they must be re-injected explicitly.
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var selectedProfile: PublicUser?
    @State private var reportTarget: PublicUser?

    private struct MemberSection: Identifiable {
        let id: String
        let label: String
        let color: Color?
        var members: [GuildMember]
    }

    /// Memoized sections + the input stamp they were computed from. The view
    /// body re-evaluates on EVERY AppStore publish (presence churn included),
    /// but the sections only actually change when members/roles change
    /// (mentionContextVersion) or presence flushes (presenceVersion). Recompute
    /// only when that stamp moves — otherwise reuse the cached sort.
    @State private var cachedSections: [MemberSection] = []
    @State private var sectionsStamp: Int = -1

    private var sectionsInputStamp: Int {
        // Combine the two cheap monotonic counters into one key.
        store.mentionContextVersion &* 0x9E3779B1 &+ store.presenceVersion
    }

    private func refreshSectionsIfNeeded() {
        let stamp = sectionsInputStamp
        guard stamp != sectionsStamp else { return }
        sectionsStamp = stamp
        cachedSections = computeSections()
    }

    /// Discord-style hoisted sections (matches the web MemberList): one
    /// section per hoisted role, members under their highest hoisted role,
    /// an "Online" bucket for the rest, and a separate "Offline" bucket.
    private func computeSections() -> [MemberSection] {
        let allMembers = Array(store.members.values)
        let hoisted = store.roles.filter { $0.hoist }.sorted { $0.position < $1.position }
        var roleIdx: [String: Int] = [:]
        for (i, r) in hoisted.enumerated() { roleIdx[r.id] = i }

        var buckets: [MemberSection] = hoisted.map {
            MemberSection(id: "role:\($0.id)", label: $0.name, color: store.roleColor($0), members: [])
        }
        var online = MemberSection(id: "online", label: "Online", color: nil, members: [])
        var offline = MemberSection(id: "offline", label: "Offline", color: nil, members: [])

        for m in allMembers {
            let st = store.status(for: m.userId)
            if st == "offline" || st == "invisible" { offline.members.append(m); continue }
            var bestIdx = -1
            for rid in (m.roleIds ?? []) {
                if let idx = roleIdx[rid], bestIdx == -1 || idx < bestIdx { bestIdx = idx }
            }
            if bestIdx == -1 { online.members.append(m) } else { buckets[bestIdx].members.append(m) }
        }

        func byName(_ a: GuildMember, _ b: GuildMember) -> Bool {
            a.user.name.localizedCaseInsensitiveCompare(b.user.name) == .orderedAscending
        }
        for i in buckets.indices { buckets[i].members.sort(by: byName) }
        online.members.sort(by: byName)
        offline.members.sort(by: byName)

        var out = buckets.filter { !$0.members.isEmpty }
        if !online.members.isEmpty { out.append(online) }
        if !offline.members.isEmpty { out.append(offline) }
        return out
    }

    var body: some View {
        NavigationStack {
            Group {
                if store.members.isEmpty {
                    VStack(spacing: 10) {
                        ProgressView().tint(Theme.accent)
                        Text("Loading members…")
                            .font(.zkSans(13))
                            .foregroundColor(Theme.ink3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(cachedSections) { section in
                                sectionHeader(section)
                                ForEach(section.members) { m in
                                    Button { selectedProfile = m.user } label: {
                                        memberRow(m)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                        .padding(.vertical, 6)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.bg1)
            // Recompute the hoisted sections only when their real inputs move
            // (members/roles or a presence flush), not on every AppStore publish.
            .onAppear { refreshSectionsIfNeeded() }
            .onChange(of: sectionsInputStamp) { _, _ in refreshSectionsIfNeeded() }
            .navigationTitle("Members — \(store.members.count)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    // Every presentation is now a sheet (channel list, text
                    // channel, thread, wide, guild-settings): a leading "<"
                    // closes it. dismiss() handles the sheet; clearing
                    // showMembers covers the store-driven presentations.
                    Button { dismiss(); store.showMembers = false } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 18, weight: .semibold))
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Close members")
                }
            }
        }
        .fullScreenCover(item: $selectedProfile) { u in
            // Profile is its own full-screen PAGE with the standard "<" back
            // chevron (matches the profileUser presenter in MainView). Re-inject
            // env objects for the Mac cover host (ProfileCardView reads both).
            NavigationStack {
                ProfileCardView(user: u)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button { selectedProfile = nil } label: {
                                Image(systemName: "chevron.left")
                                    .font(.system(size: 20, weight: .semibold))
                                    .foregroundColor(Theme.ink2)
                                    .frame(width: 44, height: 44)
                                    .contentShape(Rectangle())
                            }
                            .accessibilityLabel("Back")
                        }
                    }
            }
            .environmentObject(store)
            .environmentObject(session)
            .environmentObject(store.voice)
        }
        .sheet(item: $reportTarget) { u in
            ReportUserSheet(user: u).environmentObject(store)
        }
    }

    private func sectionHeader(_ s: MemberSection) -> some View {
        Text("\(s.label.uppercased()) — \(s.members.count)")
            .font(.zkSans(11, weight: .semibold))
            .foregroundColor(s.color ?? Theme.ink3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 4)
    }

    private func memberRow(_ m: GuildMember) -> some View {
        HStack(spacing: 10) {
            Avatar(url: m.user.avatarUrl, name: m.user.name, size: 32,
                   status: store.status(for: m.userId),
                   ringColor: Theme.bg1, decoration: m.user.avatarDecoration)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 4) {
                    NameTag(m.user)
                    StaffName(m.user,
                              text: m.user.name,
                              color: store.memberColor(m.userId) ?? Theme.ink1,
                              font: .zkSans(15, weight: .medium))
                }
            }
            Spacer()
            if m.user.isBot == true {
                Text("BOT")
                    .font(.zkSans(9, weight: .bold))
                    .padding(.horizontal, 4).padding(.vertical, 1)
                    .background(Theme.accent.opacity(0.2))
                    .foregroundColor(Theme.accent)
                    .clipShape(RoundedRectangle(cornerRadius: 3))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .contentShape(Rectangle())
        .contextMenu {
            Button { store.openProfile(m.user) } label: {
                Label("View Profile", systemImage: "person.crop.circle")
            }
            if m.userId != store.currentUserId {
                // Report another member (this is a guild member list — a server
                // context). Not offered for friends. Opens a form to pick a
                // reason + describe what happened; surfaces to mods in guild
                // settings → Reports.
                if store.relationshipType(with: m.userId) != "friend" {
                    Button { reportTarget = m.user } label: {
                        Label("Report User", systemImage: "flag")
                    }
                }
                if store.canModerateMembers {
                    Menu {
                        Button { Task { await store.timeoutMember(m.userId, minutes: 5) } } label: { Text("5 minutes") }
                        Button { Task { await store.timeoutMember(m.userId, minutes: 60) } } label: { Text("1 hour") }
                        Button { Task { await store.timeoutMember(m.userId, minutes: 1440) } } label: { Text("1 day") }
                        Button { Task { await store.timeoutMember(m.userId, minutes: 10080) } } label: { Text("1 week") }
                        Divider()
                        Button { Task { await store.timeoutMember(m.userId, minutes: 0) } } label: { Text("Remove timeout") }
                    } label: { Label("Timeout", systemImage: "clock") }
                }
                if store.canKickMembers {
                    Button(role: .destructive) { Task { await store.kickMember(m.userId) } } label: {
                        Label("Kick", systemImage: "person.fill.xmark")
                    }
                }
                if store.canBanMembers {
                    Button(role: .destructive) { Task { await store.banMember(m.userId) } } label: {
                        Label("Ban", systemImage: "hammer.fill")
                    }
                }
            }
        }
    }
}

// MARK: - Pin panel

/// Lists a channel's pinned messages (newest first). Each row can be
/// unpinned in place. Mirrors the web PinPanel.
struct PinPanelView: View {
    let channel: Channel
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if store.loadingPins && store.pins.isEmpty {
                    VStack(spacing: 10) {
                        ProgressView().tint(Theme.accent)
                        Text("Loading pins…")
                            .font(.zkSans(13)).foregroundColor(Theme.ink3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if store.pins.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "pin")
                            .font(.system(size: 30, weight: .light))
                            .foregroundColor(Theme.ink3)
                        Text("No pinned messages yet")
                            .font(.zkSans(14)).foregroundColor(Theme.ink3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(store.pins) { m in
                                pinRow(m)
                                Rectangle().fill(Theme.line).frame(height: 1)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.bg1)
            .navigationTitle("Pinned Messages")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Image(systemName: "chevron.left").font(.system(size: 20, weight: .semibold)).foregroundColor(Theme.ink2).frame(width: 44, height: 44).contentShape(Rectangle()) }.accessibilityLabel("Close")
                }
            }
        }
    }

    private func pinRow(_ m: Message) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Avatar(url: m.author?.avatarUrl, name: m.author?.name ?? "?",
                   size: 32, ringColor: Theme.bg1)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(m.author?.name ?? "Unknown")
                        .font(.zkSans(14, weight: .semibold))
                        .foregroundColor(Theme.ink1)
                    Text(shortTime(m.createdAt))
                        .font(.zkSans(11))
                        .foregroundColor(Theme.ink3)
                }
                Text(pinText(m))
                    .font(.zkSans(14))
                    .foregroundColor(Theme.ink2)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 6)
            Button { Task { await store.togglePin(m) } } label: {
                Image(systemName: "pin.slash")
                    .font(.system(size: 14))
                    .foregroundColor(Theme.ink3)
            }
            .accessibilityLabel("Unpin")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func pinText(_ m: Message) -> String {
        switch store.display(for: m, in: channel) {
        case .text(let t):
            if !t.isEmpty { return t }
            if m.sticker != nil { return "🏷️ Sticker" }
            if m.attachments?.contains(where: { $0.isVoiceMessage == true }) == true { return "🎤 Voice message" }
            if m.attachments?.isEmpty == false { return "📎 Attachment" }
            if m.poll != nil { return "📊 Poll" }
            return "Message"
        case .locked, .undecryptable:
            return "🔒 Encrypted message"
        }
    }
}

// MARK: - Image lightbox

/// Full-screen image viewer: pinch to zoom, drag to pan when zoomed,
/// double-tap to toggle zoom, tap ✕ to close. Mirrors the web ImageLightbox.
struct ImageLightboxView: View {
    let item: LightboxImage
    /// A plain reference, deliberately NOT `@EnvironmentObject`.
    ///
    /// This is the "swipe stops halfway between two photos" bug. Observing
    /// AppStore re-rendered this view — and so the paging TabView — on EVERY
    /// store publish: the 3s open-channel poll, presence, typing, the voice
    /// heal. A re-render that lands while a page swipe is in flight leaves the
    /// pager frozen between two pages, which is why it happened at random. The
    /// viewer only ever CALLS the store (decrypt, save); it never needs to
    /// react to it. Same pattern as EncryptedThumb.
    let store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var index: Int
    @State private var savedFlash = false

    init(item: LightboxImage, store: AppStore) {
        self.item = item
        self.store = store
        _index = State(initialValue: item.startIndex)
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            // Paged: swipe left/right between a message's images. Each page
            // owns its own zoom/pan state (LightboxPage) so zoom doesn't leak
            // across swipes.
            TabView(selection: $index) {
                ForEach(Array(item.items.enumerated()), id: \.offset) { i, it in
                    LightboxPage(item: it, store: store).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()

            // Left/right paging arrows for a multi-image group (web parity:
            // the web lightbox has ‹ › + arrow keys). Swipe still works — these
            // are just the explicit affordance. Dimmed + disabled at the ends.
            if item.items.count > 1 {
                HStack {
                    navButton("chevron.left") {
                        withAnimation { index = max(0, index - 1) }
                    }
                    .opacity(index > 0 ? 1 : 0.3)
                    .disabled(index == 0)
                    Spacer()
                    navButton("chevron.right") {
                        withAnimation { index = min(item.items.count - 1, index + 1) }
                    }
                    .opacity(index < item.items.count - 1 ? 1 : 0.3)
                    .disabled(index == item.items.count - 1)
                }
                .padding(.horizontal, 12)
            }

            VStack {
                HStack {
                    if item.items.count > 1 {
                        Text("\(index + 1) / \(item.items.count)")
                            .font(.zkSans(13, weight: .medium))
                            .foregroundColor(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Color.white.opacity(0.18))
                            .clipShape(Capsule())
                    }
                    Spacer()
                    // Save the current image to Photos (decrypted bytes for an
                    // E2EE item — never the ciphertext).
                    Button { saveCurrent() } label: {
                        Image(systemName: savedFlash ? "checkmark" : "square.and.arrow.down")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundColor(.white)
                            .padding(10)
                            .background(Color.white.opacity(0.18))
                            .clipShape(Circle())
                    }
                    .disabled(savedFlash)
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundColor(.white)
                            .padding(10)
                            .background(Color.white.opacity(0.18))
                            .clipShape(Circle())
                    }
                }
                Spacer()
            }
            .padding(16)
        }
    }

    /// Save the currently-shown image to the Photos library. Uses the in-memory
    /// UIImage when present (decrypted E2EE pages already hold it); otherwise
    /// loads the plain image by URL. Briefly flips the icon to a checkmark.
    private func saveCurrent() {
        guard index >= 0, index < item.items.count else { return }
        let it = item.items[index]
        Task {
            let ok: Bool
            if let img = it.image {
                // Decrypted E2EE page already in memory.
                ok = await PhotoSaver.save(img)
            } else if let (att, channel) = it.encrypted,
                      let data = await store.decryptedAttachmentData(att, in: channel) {
                // Lazy E2EE page — decrypt the full blob and save those bytes
                // (never the ciphertext). The session cache makes this cheap if
                // the page already decrypted for display.
                ok = await PhotoSaver.save(data: data)
            } else if let url = it.url, let data = await RetryingImage.loadData(url) {
                // Plain image — save the ORIGINAL bytes (preserves format/quality).
                ok = await PhotoSaver.save(data: data)
            } else {
                ok = false
            }
            guard ok else { return }
            savedFlash = true
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            savedFlash = false
        }
    }

    /// A circular translucent paging arrow, matching the close button's style.
    private func navButton(_ system: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: system)
                .font(.system(size: 20, weight: .semibold))
                .foregroundColor(.white)
                .padding(12)
                .background(Color.white.opacity(0.18))
                .clipShape(Circle())
        }
    }
}

/// One zoom/pannable page in the lightbox.
private struct LightboxPage: View {
    let item: LightboxItem
    /// Not observed, for the same reason as ImageLightboxView.store: each page
    /// re-rendering on every store publish is part of what froze a swipe.
    let store: AppStore
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    // Full-res image decrypted on-appear for a LAZY encrypted item (gallery
    // lightbox). Only the visible/adjacent pages of the paged TabView build,
    // so only those decrypt — not the whole loaded photo set.
    @State private var resolved: UIImage?
    /// The decrypt or the decode failed. Without this, the encrypted branch spun
    /// a `ProgressView` FOREVER on failure — `resolved` never becomes non-nil.
    @State private var decryptFailed = false

    var body: some View {
        // E2EE images arrive as a LAZY encrypted reference, decrypted on-appear;
        // plain attachments load by URL. Both get the same zoom/pan.
        if item.encrypted != nil {
            // `resolved` (full-res) wins once decoded. `item.image` is the
            // already-decrypted inline THUMBNAIL: shown instantly so the viewer is
            // never blank, and it remains the fallback if the full decrypt fails.
            Group {
                if let image = resolved ?? item.image {
                    zoomable(Image(uiImage: image).resizable().scaledToFit())
                } else if decryptFailed {
                    Image(systemName: "lock.trianglebadge.exclamationmark")
                        .font(.system(size: 28))
                        .foregroundColor(.white)
                } else {
                    ProgressView().tint(.white)
                }
            }
            .task {
                guard resolved == nil, let (att, channel) = item.encrypted else { return }
                // Prefer the full blob (lightbox is full-resolution); decode
                // OFF the main actor with a generous cap so zoom stays sharp
                // while a bare main-thread UIImage(data:) on a multi-MB JPEG
                // never blocks the swipe. Mirrors GalleryThumb's on-appear.
                guard let data = await store.decryptedAttachmentData(att, in: channel) else {
                    decryptFailed = true
                    return
                }
                let decoded = await Task.detached(priority: .userInitiated) {
                    ImageDownsampler.decode(data, maxPixels: 2048)
                }.value
                if let decoded { resolved = decoded } else { decryptFailed = true }
            }
        } else if let image = item.image {
            zoomable(Image(uiImage: image).resizable().scaledToFit())
        } else if let url = item.url {
            AsyncImage(url: url) { phase in
                switch phase {
                case .success(let image):
                    zoomable(image.resizable().scaledToFit())
                case .empty:
                    ProgressView().tint(.white)
                default:
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 28))
                        .foregroundColor(.white)
                }
            }
        }
    }

    /// Pinch-zoom, drag-pan (only when zoomed), and double-tap-to-toggle.
    @ViewBuilder
    private func zoomable<V: View>(_ content: V) -> some View {
        // Pinch + double-tap are always available. Pinch is a two-finger
        // gesture and double-tap is a tap, so neither competes with the
        // parent TabView's one-finger horizontal page swipe.
        let base = content
            .scaleEffect(scale)
            .offset(offset)
            .gesture(
                MagnificationGesture()
                    .onChanged { value in scale = max(1, lastScale * value) }
                    .onEnded { _ in
                        lastScale = scale
                        if scale <= 1 {
                            withAnimation { offset = .zero; lastOffset = .zero }
                        }
                    }
            )
            .onTapGesture(count: 2) {
                withAnimation {
                    if scale > 1 {
                        scale = 1; lastScale = 1; offset = .zero; lastOffset = .zero
                    } else {
                        scale = 2.5; lastScale = 2.5
                    }
                }
            }

        // Pan is a one-finger DragGesture, which DOES compete with the paging
        // TabView, so it must not participate at rest: leaving it attached made
        // SwiftUI's gesture arbitration give the inner drag priority over the
        // TabView and swallow the left/right swipe-to-page entirely (an
        // always-on `.simultaneousGesture` still claims the touch even when its
        // handler early-returns).
        //
        // It is disabled with a gesture MASK rather than by branching the view.
        // An `if scale > 1 { base.simultaneousGesture(…) } else { base }` builds
        // two DIFFERENT view identities, so crossing the threshold — a stray
        // second finger during a swipe, or a pinch settling back to 1 — tears
        // the view down and rebuilds it MID-DRAG. The TabView's in-flight page
        // drag is then cancelled with no end event, so it never snaps and the
        // screen keeps two photos side by side: the "swipes halfway and shows
        // half and half" bug. `including:` keeps one identity and just takes
        // this gesture out of arbitration while at rest.
        base.simultaneousGesture(
            DragGesture()
                .onChanged { value in
                    offset = CGSize(
                        width: lastOffset.width + value.translation.width,
                        height: lastOffset.height + value.translation.height
                    )
                }
                .onEnded { _ in lastOffset = offset },
            including: scale > 1 ? .all : .subviews
        )
    }
}

/// Decrypting square thumbnail for an encrypted photo in the media grid.
private struct EncryptedThumb: View {
    let store: AppStore
    let attachment: Attachment
    let channel: Channel
    /// Fed from the row's MessageRowData so the decrypt task re-runs on E2EE
    /// unlock without this view observing the store.
    let e2eeUnlockVersion: Int
    let onTap: () -> Void
    @State private var image: UIImage?
    /// False while the row is far from the viewport (see RowProximity).
    @Environment(\.chatMediaNear) private var mediaNear
    /// The bitmap was let go because the row went far; don't repaint it from
    /// the cache until the row comes back near.
    @State private var released = false

    var body: some View {
        Rectangle()
            .fill(Theme.bg3)
            .aspectRatio(1, contentMode: .fit)
            .overlay(
                Group {
                    if let image {
                        Image(uiImage: image).resizable().scaledToFill()
                    } else {
                        Image(systemName: "lock.doc")
                            .font(.system(size: 18))
                            .foregroundColor(Theme.accent)
                    }
                }
            )
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
            .onTapGesture { if image != nil { onTap() } }
            // Far off screen: let go of the decoded bitmap (the cell is a fixed
            // square, so nothing moves). Coming back repaints from
            // EncryptedThumbCache, or re-decrypts if that has been evicted.
            .onChange(of: mediaNear) { _, near in
                if !near, image != nil {
                    image = nil
                    released = true
                }
            }
            .task(id: MediaTaskKey(version: e2eeUnlockVersion, near: mediaNear)) {
                guard image == nil else { return }
                // Let go while far: stay that way until the row comes back.
                if released && !mediaNear { return }
                released = false
                // Decoded-thumb cache: on scroll-back paint instantly, skipping
                // both the byte fetch and the ImageIO re-decode.
                if let cached = EncryptedThumbCache.image(attachment.id, 400) { image = cached; return }
                // Not near the screen yet: the download + decrypt waits, and
                // this task re-runs when the row comes near.
                guard mediaNear else { return }
                // Prefer the small encrypted thumbnail (tiny download + decrypt);
                // fall back to the full blob for old messages without one — but
                // never once retention expired that blob (the fetch would 404
                // and the decrypt fail; the thumbnail is kept forever).
                var data = await store.decryptedThumbnailData(attachment, in: channel)
                if data == nil, !attachment.blobExpired {
                    data = await store.decryptedAttachmentData(attachment, in: channel)
                }
                if let data {
                    let decoded = await Task.detached(priority: .userInitiated) {
                        ImageDownsampler.decode(data, maxPixels: 400)
                    }.value
                    // Locked or signed out meanwhile: keep the emptied cache empty.
                    guard store.e2eeKey(for: channel) != nil else { return }
                    if let decoded { EncryptedThumbCache.store(decoded, attachment.id, 400) }
                    image = decoded
                }
            }
    }
}

/// "Save all to Photos" for a multi-media message. Keeps its own status so it
/// gives feedback (Saving… → Saved N) without app-wide toast plumbing.
private struct SaveAllButton: View {
    let store: AppStore
    let media: [Attachment]
    let channel: Channel
    @State private var label = "Save all to Photos"
    @State private var busy = false
    /// Which item is being fetched, and how far: "Saving 2 of 3 · 42%". A
    /// video used to sit on a bare "Saving…" for as long as it took.
    @StateObject private var meter = TransferMeter()

    private var busyLabel: String {
        var text = meter.itemCount > 1 ? "Saving \(meter.item) of \(meter.itemCount)" : "Saving"
        if meter.received > 0, let f = meter.fraction, f < 1 {
            text += " · \(Int((f * 100).rounded(.down)))%"
        } else {
            text += "…"
        }
        return text
    }

    var body: some View {
        Button {
            guard !busy else { return }
            busy = true
            label = "Saving…"
            Task {
                let n = await store.saveMediaToPhotos(media, in: channel, meter: meter)
                await MainActor.run {
                    label = n > 0 ? "Saved \(n) to Photos" : "Couldn't save"
                    busy = false
                }
            }
        } label: {
            Label(busy && meter.active ? busyLabel : label, systemImage: "square.and.arrow.down")
                .font(.zkSans(12, weight: .medium))
                .foregroundColor(Theme.accent)
                .monospacedDigit()
                .padding(.vertical, 2)
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .keepsRow(busy)
    }
}

// MARK: - Forward sheet

/// Pick a destination to forward a message to (current server's text
/// channels + your DMs). Mirrors the web ForwardModal.
struct ForwardSheet: View {
    let message: Message
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss

    private var textChannels: [Channel] {
        store.channels.filter { $0.isText }.sorted { ($0.position ?? 0) < ($1.position ?? 0) }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if !textChannels.isEmpty {
                        sectionLabel(store.selectedGuild?.name ?? "Server")
                        ForEach(textChannels) { ch in
                            targetRow(symbol: "number", name: ch.name ?? "channel") {
                                Task { await store.forwardMessage(message, to: ch); dismiss() }
                            }
                        }
                    }
                    if !store.dms.isEmpty {
                        sectionLabel("Direct Messages")
                        ForEach(store.dms) { dm in
                            targetRow(symbol: "at", name: dm.dmTitle) {
                                Task { await store.forwardMessage(message, to: dm); dismiss() }
                            }
                        }
                    }
                    if textChannels.isEmpty && store.dms.isEmpty {
                        Text("No channels to forward to.")
                            .font(.zkSans(14)).foregroundColor(Theme.ink3)
                            .frame(maxWidth: .infinity).padding(.top, 40)
                    }
                }
                .padding(.vertical, 6)
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("Forward to…")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }

    private func sectionLabel(_ t: String) -> some View {
        Text(t.uppercased())
            .font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 4)
    }
    private func targetRow(symbol: String, name: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: symbol).font(.system(size: 14)).foregroundColor(Theme.ink3).frame(width: 18)
                Text(name).font(.system(size: 15)).foregroundColor(Theme.ink1).lineLimit(1)
                Spacer()
                Image(systemName: "arrowshape.turn.up.right").font(.system(size: 12)).foregroundColor(Theme.ink4)
            }
            .padding(.horizontal, 16).padding(.vertical, 10).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Saved messages

/// Your bookmarked messages, newest first. Mirrors the web SavedView.
struct SavedView: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if store.loadingSaved && store.saved.isEmpty {
                    VStack(spacing: 10) {
                        ProgressView().tint(Theme.accent)
                        Text("Loading…").font(.zkSans(13)).foregroundColor(Theme.ink3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if store.saved.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "bookmark")
                            .font(.system(size: 30, weight: .light)).foregroundColor(Theme.ink3)
                        Text("No saved messages").font(.zkSans(14)).foregroundColor(Theme.ink3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(store.saved) { item in
                                savedRow(item)
                                Rectangle().fill(Theme.line).frame(height: 1)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background {
                // Opaque base -> abyss nebula -> 90% column wash (web bg-1/90).
                ZStack { Theme.bg1; AbyssBackground(); Theme.bg1.opacity(0.9) }.ignoresSafeArea()
            }
            .navigationTitle("Saved Messages")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) { PageBackButton() }
            }
        }
        .task { await store.loadSaved() }
    }

    private func savedRow(_ item: SavedMessageItem) -> some View {
        let m = item.message
        return HStack(alignment: .top, spacing: 10) {
            Avatar(url: m.author?.avatarUrl, name: m.author?.name ?? "?", size: 32, ringColor: Theme.bg1)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(m.author?.name ?? "Unknown")
                        .font(.zkSans(14, weight: .semibold)).foregroundColor(Theme.ink1)
                    if let cn = item.channel?.name {
                        Text("#\(cn)").font(.zkSans(11)).foregroundColor(Theme.ink3).lineLimit(1)
                    }
                    Text(shortTime(m.createdAt)).font(.zkSans(11)).foregroundColor(Theme.ink4)
                }
                Text(savedText(m))
                    .font(.zkSans(14)).foregroundColor(Theme.ink2)
                    .lineLimit(5).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 6)
            Button { Task { await store.toggleSave(m) } } label: {
                Image(systemName: "bookmark.slash").font(.system(size: 14)).foregroundColor(Theme.ink3)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
    }

    private func savedText(_ m: Message) -> String {
        if E2EE.isEncrypted(m.text) { return "🔒 Encrypted message" }
        if m.text.isEmpty {
            if m.sticker != nil { return "🏷️ Sticker" }
            if m.attachments?.contains(where: { $0.isVoiceMessage == true }) == true { return "🎤 Voice message" }
            if m.attachments?.isEmpty == false { return "📎 Attachment" }
            if m.poll != nil { return "📊 Poll" }
            if let fwd = m.forwardedFrom { return "↪︎ \(fwd.content)" }
            return "Message"
        }
        return m.text
    }
}

// MARK: - Emoji + sticker picker

/// A two-tab picker: custom emoji (inserts `:name:` into the draft) and
/// stickers (sends immediately). Mirrors the web emoji/sticker picker.
struct EmojiStickerPicker: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @Binding var draft: String
    @State private var tab = 0
    private let cols = [GridItem(.adaptive(minimum: 64), spacing: 10)]
    private let stickerCols = [GridItem(.adaptive(minimum: 84), spacing: 10)]

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("", selection: $tab) {
                    Text("Emoji").tag(0)
                    Text("Stickers").tag(1)
                }
                .pickerStyle(.segmented)
                .padding(12)

                if tab == 0 { emojiGrid } else { stickerGrid }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle(tab == 0 ? "Emoji" : "Stickers").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button { dismiss() } label: { Image(systemName: "chevron.left").font(.system(size: 20, weight: .semibold)).foregroundColor(Theme.ink2).frame(width: 44, height: 44).contentShape(Rectangle()) }.accessibilityLabel("Close") } }
            .task { await store.loadEmojis(); await store.loadStickers() }
        }
    }

    private var emojiGrid: some View {
        ScrollView {
            if store.guildEmojis.isEmpty {
                emptyState("face.dashed", "No custom emoji in this server.")
            } else {
                LazyVGrid(columns: cols, spacing: 10) {
                    ForEach(store.guildEmojis) { e in
                        Button {
                            draft += draft.isEmpty || draft.hasSuffix(" ") ? ":\(e.name):" : " :\(e.name):"
                        } label: {
                            AsyncImage(url: assetURL(e.url)) { phase in
                                switch phase {
                                case .success(let image): image.resizable().scaledToFit()
                                case .empty: ProgressView()
                                default: Image(systemName: "photo").foregroundColor(Theme.ink3)
                                }
                            }
                            .frame(width: 40, height: 40)
                            .frame(width: 56, height: 56)
                            .background(Theme.bg2)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(16)
            }
        }
    }

    private var stickerGrid: some View {
        ScrollView {
            if store.guildStickers.isEmpty {
                emptyState("face.dashed", "No stickers in this server.")
            } else {
                LazyVGrid(columns: stickerCols, spacing: 10) {
                    ForEach(store.guildStickers) { s in
                        Button {
                            Task { await store.sendSticker(s) }
                            dismiss()
                        } label: {
                            VStack(spacing: 4) {
                                AsyncImage(url: assetURL(s.url)) { phase in
                                    switch phase {
                                    case .success(let image): image.resizable().scaledToFit()
                                    case .empty: ProgressView()
                                    default: Image(systemName: "photo").foregroundColor(Theme.ink3)
                                    }
                                }
                                .frame(width: 72, height: 72)
                                Text(s.name).font(.zkSans(10)).foregroundColor(Theme.ink3).lineLimit(1)
                            }
                            .frame(width: 84, height: 96)
                            .background(Theme.bg2)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(16)
            }
        }
    }

    private func emptyState(_ icon: String, _ text: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 30)).foregroundColor(Theme.ink3)
            Text(text).font(.system(size: 14)).foregroundColor(Theme.ink3)
        }
        .frame(maxWidth: .infinity).padding(.top, 50)
    }
}

// MARK: - Schedule message

/// Schedule the current draft for future delivery, and manage the pending
/// queue. Mirrors the web SchedulePickerModal + ScheduledMessagesView.
struct ScheduleSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @Binding var draft: String

    @State private var date = Date().addingTimeInterval(3600)
    @State private var busy = false
    @State private var error: String?

    private var trimmedDraft: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if trimmedDraft.isEmpty {
                        Text("Type a message in the composer first, then schedule it for later.")
                            .font(.zkSans(13)).foregroundColor(Theme.ink3)
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("SCHEDULE MESSAGE").font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                            Text(draft)
                                .font(.zkSans(14)).foregroundColor(Theme.ink1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10).background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
                            DatePicker("Send at", selection: $date, in: Date()..., displayedComponents: [.date, .hourAndMinute])
                                .foregroundColor(Theme.ink1).tint(Theme.accent)
                            Button { schedule() } label: {
                                Text(busy ? "Scheduling…" : "Schedule")
                                    .font(.zkSans(15, weight: .semibold)).foregroundColor(.white)
                                    .frame(maxWidth: .infinity).padding(.vertical, 11)
                                    .background(Theme.accent).clipShape(RoundedRectangle(cornerRadius: 10))
                            }
                            .disabled(busy)
                            if let error { Text(error).font(.zkSans(13)).foregroundColor(Theme.danger) }
                        }
                    }

                    Divider().overlay(Theme.line)

                    Text("PENDING").font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                    if store.loadingScheduled && store.scheduledMessages.isEmpty {
                        ProgressView().tint(Theme.accent).frame(maxWidth: .infinity).padding(.top, 8)
                    } else if store.scheduledMessages.isEmpty {
                        Text("No scheduled messages.").font(.zkSans(13)).foregroundColor(Theme.ink4)
                    } else {
                        ForEach(store.scheduledMessages) { sm in scheduledRow(sm) }
                    }
                }
                .padding(16)
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("Scheduled").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button { dismiss() } label: { Image(systemName: "chevron.left").font(.system(size: 20, weight: .semibold)).foregroundColor(Theme.ink2).frame(width: 44, height: 44).contentShape(Rectangle()) }.accessibilityLabel("Close") } }
            .task { await store.loadScheduled() }
        }
    }

    private func scheduledRow(_ sm: ScheduledMessage) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(store.scheduledDisplayContent(sm)).font(.zkSans(14)).foregroundColor(Theme.ink1).lineLimit(3)
                Text(Self.whenText(sm.scheduledFor)).font(.zkSans(11)).foregroundColor(Theme.accent)
                if let err = sm.lastError, !err.isEmpty {
                    Text("Failed: \(err)").font(.zkSans(11)).foregroundColor(Theme.danger).lineLimit(1)
                }
            }
            Spacer()
            Button(role: .destructive) { Task { await store.cancelScheduled(sm) } } label: {
                Image(systemName: "trash").font(.system(size: 13)).foregroundColor(Theme.danger)
            }
            .buttonStyle(.plain)
        }
        .padding(12).background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
    }

    private func schedule() {
        busy = true; error = nil
        let content = trimmedDraft
        Task {
            let err = await store.scheduleMessage(content: content, at: date)
            busy = false
            if let err { error = err } else { draft = "" }
        }
    }

    private static let parseFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f
    }()
    private static let parsePlain = ISO8601DateFormatter()
    private static let display: DateFormatter = {
        let f = DateFormatter(); f.dateStyle = .medium; f.timeStyle = .short; return f
    }()

    static func whenText(_ iso: String) -> String {
        let date = parseFractional.date(from: iso) ?? parsePlain.date(from: iso)
        guard let date else { return iso }
        return display.string(from: date)
    }
}

// MARK: - DM settings

/// Per-DM settings + close. Mirrors the web DmSettingsPanel. The
/// disappearing-messages timer is a property of the conversation (it applies
/// to both sides' new messages, each counting from when it's read); it's
/// changed on its own screen, DisappearingMessagesView.
struct DmSettingsSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let channel: Channel
    @State private var showEnableE2EE = false
    @State private var confirmDisableE2EE = false
    @State private var showDisappearing = false
    @State private var showSearch = false

    /// Live channel state (E2EE flips arrive via CHANNEL_UPDATE).
    private var liveChannel: Channel {
        store.dms.first(where: { $0.id == channel.id }) ?? channel
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    // Order (top→bottom): Search, Shared media, Notifications,
                    // Read receipts, Disappearing messages, End-to-end
                    // encryption, Close DM.
                    // Search is also in the header, except where a narrow
                    // header gives its place to the pet chip. None in E2EE.
                    if !liveChannel.isE2EE {
                        Text("SEARCH")
                            .font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                        Button { showSearch = true } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "magnifyingglass")
                                    .font(.system(size: 13)).foregroundColor(Theme.accent)
                                Text("Search messages")
                                    .font(.zkSans(14, weight: .medium)).foregroundColor(Theme.ink1)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 11, weight: .semibold)).foregroundColor(Theme.ink3)
                            }
                            .padding(12)
                            .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        Divider().overlay(Theme.line)
                    }

                    Text("SHARED MEDIA")
                        .font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                    NavigationLink {
                        MediaGalleryView(channel: liveChannel)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "photo.on.rectangle.angled")
                                .font(.system(size: 13)).foregroundColor(Theme.accent)
                            Text("Photos & Files")
                                .font(.zkSans(14, weight: .medium)).foregroundColor(Theme.ink1)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold)).foregroundColor(Theme.ink3)
                        }
                        .padding(12)
                        .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                    .buttonStyle(.plain)

                    Divider().overlay(Theme.line)

                    Text("NOTIFICATIONS")
                        .font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                    notificationPreviewToggle
                    Text(notifPreviewFootnote)
                        .font(.zkSans(12)).foregroundColor(Theme.ink3)

                    Divider().overlay(Theme.line)

                    Text("READ RECEIPTS")
                        .font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                    readReceiptsToggle

                    Divider().overlay(Theme.line)

                    Text("DISAPPEARING MESSAGES")
                        .font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                    disappearingRow

                    Divider().overlay(Theme.line)

                    Text("END-TO-END ENCRYPTION")
                        .font(.zkSans(11, weight: .bold)).foregroundColor(Theme.ink3)
                    if liveChannel.isE2EE {
                        HStack(spacing: 8) {
                            Image(systemName: "lock.fill")
                                .font(.system(size: 13))
                                .foregroundColor(Theme.accent)
                            Text("Enabled")
                                .font(.zkSans(14, weight: .medium)).foregroundColor(Theme.ink1)
                            Spacer()
                            Button("Turn Off…", role: .destructive) { confirmDisableE2EE = true }
                                .font(.zkSans(13, weight: .semibold))
                                .foregroundColor(Theme.dangerSoft)
                        }
                        .padding(12)
                        .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12))
                        Text("Messages are encrypted with your shared password. Link previews are off by default; when on (Settings → Security), the link — not the message — is sent to your server to build the preview. Turning this off permanently deletes the encrypted history for both of you.")
                            .font(.zkSans(12)).foregroundColor(Theme.ink3)
                    } else {
                        Button { showEnableE2EE = true } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "lock.open")
                                    .font(.system(size: 13))
                                    .foregroundColor(Theme.accent)
                                Text("Turn On End-to-End Encryption")
                                    .font(.zkSans(14, weight: .medium)).foregroundColor(Theme.ink1)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 11, weight: .semibold)).foregroundColor(Theme.ink3)
                            }
                            .padding(12)
                            .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                        Text("Encrypts this conversation with a password you both share. Only devices that know it can read messages.")
                            .font(.zkSans(12)).foregroundColor(Theme.ink3)
                    }

                    Divider().overlay(Theme.line)

                    Button(role: .destructive) {
                        Task { await store.closeDM(channel); dismiss() }
                    } label: {
                        Label("Close DM", systemImage: "xmark.circle")
                            .font(.zkSans(15)).foregroundColor(Theme.danger)
                    }
                    Text("Removes this conversation from your list. The other person keeps their copy.")
                        .font(.zkSans(11)).foregroundColor(Theme.ink4)
                }
                .padding(16)
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle(channel.dmTitle).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button { dismiss() } label: { Image(systemName: "chevron.left").font(.system(size: 20, weight: .semibold)).foregroundColor(Theme.ink2).frame(width: 44, height: 44).contentShape(Rectangle()) }.accessibilityLabel("Close") } }
            .task { await store.loadDmSettings(channel.id) }
            .sheet(isPresented: $showEnableE2EE) {
                EnableE2EESheet(channel: liveChannel)
            }
            .sheet(isPresented: $showDisappearing) {
                DisappearingMessagesView(channel: liveChannel)
            }
            .sheet(isPresented: $showSearch) {
                SearchSheet(channel: liveChannel)
            }
            .confirmationDialog(
                "Turn off encryption?",
                isPresented: $confirmDisableE2EE,
                titleVisibility: .visible
            ) {
                Button("Turn Off & Delete History", role: .destructive) {
                    Task { await store.disableE2EE(liveChannel) }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("All encrypted messages in this conversation are permanently deleted for both of you.")
            }
        }
    }

    // Per-user notification-preview preference (mirrors web's
    // NotificationPreviewToggle). Default depends on encryption: plaintext DMs
    // preview the message; E2EE DMs hide it unless the user opts in.
    private var notifPreviewEffective: Bool {
        store.dmNotifShowContent ?? !liveChannel.isE2EE
    }
    private var notifPreviewFootnote: String {
        liveChannel.isE2EE
            ? "When on, push notifications reveal the decrypted message and sender. When off, you only see that you have new messages — your encrypted content stays hidden on the lock screen."
            : "When on, push notifications show a preview of the message. When off, you only see that you have new messages."
    }
    @ViewBuilder
    private var notificationPreviewToggle: some View {
        Toggle(isOn: Binding(
            get: { notifPreviewEffective },
            set: { newValue in
                // Reflect the tap IMMEDIATELY (synchronously) so SwiftUI's
                // re-read of `get` sees the new value — otherwise the knob
                // snapped back to off because the update only happened inside
                // the async Task. The Task then persists and reverts on failure.
                let prev = store.dmNotifShowContent
                store.dmNotifShowContent = newValue
                Task { await store.persistDmNotifShowContent(channel.id, newValue, fallback: prev) }
            }
        )) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Show message in notifications")
                    .font(.zkSans(15)).foregroundColor(Theme.ink1)
                Text(liveChannel.isE2EE
                    ? "Reveals decrypted message text in push notifications."
                    : "Previews message text in push notifications.")
                    .font(.zkSans(11)).foregroundColor(Theme.ink4)
            }
        }
        .tint(Theme.accent)
        .disabled(store.loadingDmSettings)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
    }

    // Per-USER read-receipts preference (mirrors web's ReadReceiptsToggle).
    // Scope is the whole account, not just this DM. nil = server default `true`.
    private var readReceiptsToggle: some View {
        Toggle(isOn: Binding(
            get: { store.currentUser?.dmReadReceiptsEnabled ?? true },
            set: { newValue in
                let prev = store.currentUser?.dmReadReceiptsEnabled
                store.currentUser?.dmReadReceiptsEnabled = newValue
                Task { await store.persistDmReadReceiptsEnabled(newValue, fallback: prev) }
            }
        )) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Send read receipts")
                    .font(.zkSans(15)).foregroundColor(Theme.ink1)
                Text("Let people you DM see Delivered and Read on their messages. When off, you won't see receipts on messages sent to you either.")
                    .font(.zkSans(11)).foregroundColor(Theme.ink4)
            }
        }
        .tint(Theme.accent)
        .disabled(store.currentUser == nil)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 10))
    }

    // Key backup / restore was removed — the shared conversation password is
    // the single unlock path (the per-DM key is re-derivable from it), so a
    // key file is redundant. See UnlockPanel.unlock() / store.unlockE2EE.

    /// "Disappearing messages · <current value> ›" — opens the
    /// Disappearing Messages screen. Styled like the Photos & Files row.
    /// Disabled until the DM's timer is known, so the screen never opens on
    /// a guessed value.
    private var disappearingRow: some View {
        let known = store.isDmTimerKnown(channel.id)
        return Button { showDisappearing = true } label: {
            HStack(spacing: 8) {
                Image(systemName: "timer")
                    .font(.system(size: 13)).foregroundColor(Theme.accent)
                Text("Disappearing messages")
                    .font(.zkSans(14, weight: .medium)).foregroundColor(Theme.ink1)
                Spacer()
                if known {
                    Text(DisappearingTimer.label(store.dmTimer(channel.id)))
                        .font(.zkSans(13)).foregroundColor(Theme.ink3)
                        .lineLimit(1)
                } else if store.loadingDmSettings {
                    ProgressView().tint(Theme.accent).scaleEffect(0.7)
                } else {
                    Text("Unavailable")
                        .font(.zkSans(13)).foregroundColor(Theme.ink4)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold)).foregroundColor(Theme.ink3)
            }
            .padding(12)
            .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!known)
    }
}

// MARK: - Disappearing messages

/// Signal's "Disappearing Messages" screen: Off, the seven presets (longest
/// first) and Custom Time, under the description. A choice is only a draft
/// until ✓ (disabled while it equals the current setting); ✕ or a swipe down
/// discards it. Presented as its own sheet with its own NavigationStack from
/// DmSettingsSheet, so Custom Time can push. Mirrors the web's modal.
struct DisappearingMessagesView: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let channel: Channel
    /// The user's choice in seconds (.some(nil) = Off) once they make one;
    /// committed only by ✓. Until then (nil) the screen follows the live
    /// setting, as on web and Android: a change the other person (or another
    /// device) makes while this is open moves the check, rather than leaving
    /// the old row checked with ✓ on — a tap that would undo their change.
    @State private var picked: Int?? = nil
    @State private var saving = false
    @State private var showCustom = false
    @State private var saveError: String?

    /// The live setting (another device may change it while this is open).
    private var current: Int? { store.dmTimer(channel.id) }
    /// The pending choice in seconds (nil = Off): the user's pick, else the
    /// live setting.
    private var draft: Int? {
        if case .some(let choice) = picked { return choice }
        return current
    }
    /// Custom Time edits the pick through this (seeding it counts as one,
    /// as opening Custom Time does on web).
    private var draftBinding: Binding<Int?> {
        Binding(get: { draft }, set: { picked = .some($0) })
    }
    private var bounds: ClosedRange<Int> {
        DisappearingTimer.bounds(maxTtlSeconds: store.dmMaxTtlSeconds)
    }
    /// The presets this server accepts (an older one takes none above 1 day).
    private var presets: [Int] { DisappearingTimer.presets.filter { bounds.contains($0) } }
    /// Anything on but not a listed preset (60, 120, 90 …) is Custom.
    private var isCustom: Bool {
        guard let d = draft else { return false }
        return !presets.contains(d)
    }
    private var canSave: Bool {
        guard !saving, draft != current else { return false }
        if let d = draft { return bounds.contains(d) }
        return true
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(DisappearingTimer.screenDescription)
                        .font(.zkSans(13)).foregroundColor(Theme.ink3)
                        .fixedSize(horizontal: false, vertical: true)
                    VStack(spacing: 0) {
                        optionRow("Off", value: nil)
                        ForEach(presets, id: \.self) { seconds in
                            Divider().overlay(Theme.line)
                            optionRow(DisappearingTimer.longLabel(seconds), value: seconds)
                        }
                        Divider().overlay(Theme.line)
                        customRow
                    }
                    .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12))
                    if let saveError {
                        Text(saveError)
                            .font(.zkSans(12)).foregroundColor(Theme.danger)
                    }
                }
                .padding(16)
            }
            .background(Theme.bg1.ignoresSafeArea())
            .navigationTitle("Disappearing Messages").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundColor(Theme.ink2)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .disabled(saving)
                    .accessibilityLabel("Cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { save() } label: {
                        if saving {
                            ProgressView().tint(Theme.accent).frame(width: 44, height: 44)
                        } else {
                            Image(systemName: "checkmark")
                                .font(.system(size: 18, weight: .semibold))
                                .foregroundColor(canSave ? Theme.accent : Theme.ink4)
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                    }
                    .disabled(!canSave)
                    .accessibilityLabel("Save")
                }
            }
            .navigationDestination(isPresented: $showCustom) {
                DisappearingCustomTimeView(draft: draftBinding, bounds: bounds)
            }
        }
        .interactiveDismissDisabled(saving)
    }

    /// Leading-edge checkmark (as in Signal on iOS), in a fixed column so the
    /// labels line up whichever row is selected.
    private func checkmark(_ on: Bool) -> some View {
        Image(systemName: "checkmark")
            .font(.system(size: 14, weight: .semibold))
            .foregroundColor(Theme.accent)
            .opacity(on ? 1 : 0)
            .frame(width: 18)
            .accessibilityHidden(true)
    }

    private func optionRow(_ label: String, value: Int?) -> some View {
        let selected = draft == value
        return Button { picked = .some(value) } label: {
            HStack(spacing: 10) {
                checkmark(selected)
                Text(label).font(.zkSans(15)).foregroundColor(Theme.ink1)
                Spacer()
            }
            .contentShape(Rectangle())
            .padding(.horizontal, 12).padding(.vertical, 12)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// "Custom Time · <its value> ›": selected when the draft isn't a listed
    /// preset; pushes the number + unit wheel.
    private var customRow: some View {
        Button { showCustom = true } label: {
            HStack(spacing: 10) {
                checkmark(isCustom)
                Text("Custom Time").font(.zkSans(15)).foregroundColor(Theme.ink1)
                Spacer()
                if isCustom, let d = draft {
                    Text(DisappearingTimer.longLabel(d))
                        .font(.zkSans(13)).foregroundColor(Theme.ink3)
                        .lineLimit(1)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold)).foregroundColor(Theme.ink3)
            }
            .contentShape(Rectangle())
            .padding(.horizontal, 12).padding(.vertical, 12)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isCustom ? .isSelected : [])
    }

    private func save() {
        guard canSave else { return }
        saving = true
        saveError = nil
        let value = draft
        Task {
            let ok = await store.setDmTtl(channel.id, value)
            saving = false
            // The store reverted the setting; keep the draft so it can be retried.
            if ok { dismiss() } else { saveError = store.errorText ?? "Couldn't change disappearing messages." }
        }
    }
}

/// Custom Time: the number + unit wheel. Seeded once from the current choice
/// (DisappearingTimer.customInitial); moving it updates the parent's draft
/// live, and the parent's ✓ still commits.
private struct DisappearingCustomTimeView: View {
    @Binding var draft: Int?
    let bounds: ClosedRange<Int>
    @State private var value = DisappearingTimer.Custom(count: 1, unit: .days)
    @State private var seeded = false

    var body: some View {
        VStack(spacing: 16) {
            Text(DisappearingTimer.longLabel(value.seconds))
                .font(.zkSans(17, weight: .semibold)).foregroundColor(Theme.ink1)
                .padding(.top, 8)
            DisappearingTimeWheel(value: $value, bounds: bounds)
                .frame(maxWidth: .infinity)
                .frame(height: 216)
                .background(Theme.bg2).clipShape(RoundedRectangle(cornerRadius: 12))
            Spacer(minLength: 0)
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Theme.bg1.ignoresSafeArea())
        .navigationTitle("Custom Time").navigationBarTitleDisplayMode(.inline)
        .onAppear {
            // Once per visit (onAppear can repeat on the same screen).
            guard !seeded else { return }
            seeded = true
            value = DisappearingTimer.customInitial(draft, bounds: bounds)
            draft = value.seconds
        }
        .onChange(of: value) { _, newValue in
            draft = newValue.seconds
        }
    }
}

/// One UIPickerView with two components (count, unit) for Custom Time — one
/// picker rather than two adjacent SwiftUI wheel Pickers, whose touch areas
/// overlap. Changing the unit clamps the count to the new unit's range
/// (DisappearingTimer.changeUnit), which reloads the count column.
private struct DisappearingTimeWheel: UIViewRepresentable {
    @Binding var value: DisappearingTimer.Custom
    let bounds: ClosedRange<Int>

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIPickerView {
        let picker = UIPickerView()
        picker.dataSource = context.coordinator
        picker.delegate = context.coordinator
        picker.setContentHuggingPriority(.defaultLow, for: .horizontal)
        picker.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        context.coordinator.sync(picker, to: value, bounds: bounds)
        return picker
    }

    func updateUIView(_ picker: UIPickerView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.sync(picker, to: value, bounds: bounds)
    }

    final class Coordinator: NSObject, UIPickerViewDataSource, UIPickerViewDelegate {
        var parent: DisappearingTimeWheel
        /// What the two columns list right now; sync keeps them in step.
        private var counts: ClosedRange<Int> = 1...1
        private var units: [DisappearingTimer.Unit] = []

        init(_ parent: DisappearingTimeWheel) { self.parent = parent }

        /// Reload the columns only when what they list changed (the unit, or
        /// the server's bounds), then move the wheels to `value`.
        func sync(_ picker: UIPickerView, to value: DisappearingTimer.Custom, bounds: ClosedRange<Int>) {
            let wantUnits = DisappearingTimer.units(within: bounds)
            let wantCounts = DisappearingTimer.counts(for: value.unit, bounds: bounds) ?? (1...1)
            if wantUnits != units || wantCounts != counts {
                units = wantUnits
                counts = wantCounts
                picker.reloadAllComponents()
            }
            let countRow = min(max(value.count - counts.lowerBound, 0), counts.count - 1)
            if picker.selectedRow(inComponent: 0) != countRow {
                picker.selectRow(countRow, inComponent: 0, animated: false)
            }
            if let unitRow = units.firstIndex(of: value.unit), picker.selectedRow(inComponent: 1) != unitRow {
                picker.selectRow(unitRow, inComponent: 1, animated: false)
            }
        }

        func numberOfComponents(in pickerView: UIPickerView) -> Int { 2 }

        func pickerView(_ pickerView: UIPickerView, numberOfRowsInComponent component: Int) -> Int {
            component == 0 ? counts.count : units.count
        }

        func pickerView(_ pickerView: UIPickerView, titleForRow row: Int, forComponent component: Int) -> String? {
            if component == 0 { return String(counts.lowerBound + row) }
            return row < units.count ? units[row].label : nil
        }

        func pickerView(_ pickerView: UIPickerView, didSelectRow row: Int, inComponent component: Int) {
            var next = parent.value
            if component == 0 {
                next.count = counts.lowerBound + row
            } else {
                guard row < units.count else { return }
                next = DisappearingTimer.changeUnit(next, to: units[row], bounds: parent.bounds)
            }
            if next != parent.value { parent.value = next }
        }
    }
}

/// Live camera capture for the composer — wraps UIImagePickerController(.camera).
/// The captured photo is handed back as a UIImage; the composer turns it into a
/// JPEG PendingAttachment and sends it through the normal attachment path (so
/// E2EE encryption + upload work unchanged, in DMs and channels alike).
private struct CameraPicker: UIViewControllerRepresentable {
    let onCapture: (UIImage) -> Void
    let onCancel: () -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.cameraCaptureMode = .photo
        picker.mediaTypes = ["public.image"]
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }
        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage {
                parent.onCapture(image)
            } else {
                parent.onCancel()
            }
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            parent.onCancel()
        }
    }
}

// MARK: - Image long-press actions (save / copy / share)

/// Share-sheet host for an arbitrary set of activity items (e.g. a UIImage).
private struct ActivityItemsView: UIViewControllerRepresentable {
    let items: [Any]
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

/// Identifiable wrapper so a UIImage can drive `.sheet(item:)`.
private struct ImageShareItem: Identifiable {
    let id = UUID()
    let image: UIImage
}

// The per-image long-press menu (Save to Photos / Copy / Share) that used to
// live here as an `.imageActions` ViewModifier was removed: as a nested
// .contextMenu on the photo it swallowed the message row's reaction menu, so
// single-photo messages couldn't be reacted to. Those actions now live in the
// row's own context menu (MessageRow.menuItems, gated on singleSavableImage),
// which decrypts E2EE bytes on demand via loadSingleImage — so the saved /
// shared / copied bytes are still the DECRYPTED image (no plaintext URL).

// MARK: - File attachments (tap to open)

/// Temporary copies of attachments in tmp, which iOS never purges for us. In
/// an encrypted DM they hold DECRYPTED plaintext. Each view deletes its own
/// when it is done, which a crash or kill skips, so they are also swept by
/// name:
///
/// - Opened attachments (AttachmentFileChip): one directory per open, named
///   `prefix` + the conversation's id. A chip can't always delete its own:
///   the app killed while Quick Look is open, or the row removed under it (a
///   purge when encryption is turned off). Swept at launch and sign-out, and
///   a conversation's own at its relock.
/// - Encrypted videos and voice notes decrypted for playback
///   (EncryptedAttachmentView, VoiceMessageView) as soon as their row comes
///   near the screen, named `playbackPrefix`. Swept at launch and sign-out
///   only: at a relock, rows of a chat that is still unlocked may be playing
///   one.
enum OpenedFileCopies {
    static let prefix = "zk-open-"
    static let playbackPrefix = "zk-plain-"

    /// A fresh directory for one opened copy of a file from `channelId`.
    static func directory(for channelId: String) -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent(prefix + channelId + "-" + UUID().uuidString, isDirectory: true)
    }

    /// Remove the opened copies of `channelId`'s files (every conversation's
    /// when nil), and the playback files too when `includingPlayback`.
    static func sweep(channelId: String? = nil, includingPlayback: Bool = false) {
        let fm = FileManager.default
        let tmp = fm.temporaryDirectory
        // The "-" closes the id, so channel 12's sweep can't reach channel 123's.
        let opened = prefix + (channelId.map { $0 + "-" } ?? "")
        guard let names = try? fm.contentsOfDirectory(atPath: tmp.path) else { return }
        for name in names where name.hasPrefix(opened) || (includingPlayback && name.hasPrefix(playbackPrefix)) {
            try? fm.removeItem(at: tmp.appendingPathComponent(name))
        }
    }
}

/// A non-media attachment (PDF, zip, audio, a document…) as a tappable chip.
///
/// The chip used to be inert: a received document showed its name and size
/// and nothing else, so it could be seen in the chat but never opened. The
/// tap now downloads the bytes — in an encrypted DM decrypting the `.zke` blob
/// through `decryptedAttachmentData`, the same path photos and voice notes
/// use — writes them to a temporary file under the file's REAL name (so Quick
/// Look, and any app it is shared to, recognises the type) and opens it in
/// Quick Look, whose share button reaches Save to Files / Open in….
private struct AttachmentFileChip: View {
    let store: AppStore
    let attachment: Attachment
    let channel: Channel
    @State private var loading = false
    @State private var failed = false
    /// An encrypted file in a conversation this device holds no key for.
    /// Kept apart from `failed`: retrying can't fix it, unlocking can.
    @State private var locked = false
    /// The temporary copy Quick Look is showing; nil while it isn't presented.
    @State private var previewURL: URL?
    /// The open in flight, cancelled if the chip goes away before it lands
    /// (or when it is tapped again: see openFile).
    @State private var openTask: Task<Void, Never>?
    /// How far the open's download has got.
    @StateObject private var meter = TransferMeter()

    private var isEncrypted: Bool {
        channel.isE2EE && (attachment.filename?.hasSuffix(".zke") == true)
    }

    /// The name the user knows: no `.zke` wire suffix on an encrypted file.
    private var displayName: String {
        let n = attachment.filename ?? "file"
        return isEncrypted ? String(n.dropLast(4)) : n
    }

    private var subtitle: String? {
        if locked { return "Unlock this conversation to open" }
        if failed { return "Couldn't open. Tap to try again." }
        if loading {
            // All of the ciphertext is here: what's left is the decrypt.
            if isEncrypted, let f = meter.fraction, f >= 1 { return "Decrypting…" }
            // "Downloading 42% · 14.7 of 35.0 MB" — it used to say only
            // "Downloading…" for however long a big file took.
            if meter.received > 0 {
                return TransferText.downloadStatus(received: meter.received, expected: meter.expected)
            }
            return isEncrypted ? "Decrypting…" : "Downloading…"
        }
        if isEncrypted && !attachment.blobExpired { return "Encrypted file" }
        return chipSubtitle(attachment)
    }

    var body: some View {
        Button(action: openFile) {
            HStack(spacing: 8) {
                Image(systemName: attachment.blobExpired ? "clock"
                      : (locked ? "lock.slash" : (isEncrypted ? "lock.doc" : "doc.fill")))
                    .foregroundColor(attachment.blobExpired ? Theme.ink3
                                     : (locked ? Theme.dangerSoft : (isEncrypted ? Theme.accent : Theme.ink3)))
                VStack(alignment: .leading, spacing: 1) {
                    Text(displayName)
                        .font(.zkSans(13, weight: .medium))
                        .foregroundColor(Theme.ink1)
                        .lineLimit(1)
                    if let sub = subtitle {
                        Text(sub)
                            .font(.zkSans(11))
                            .foregroundColor(failed || locked ? Theme.dangerSoft : Theme.ink3)
                            .monospacedDigit()
                    }
                }
                if loading {
                    // Determinate once the length is known; tapping cancels.
                    TransferRing(fraction: meter.received > 0 ? meter.fraction : nil,
                                 size: 18, lineWidth: 2,
                                 color: Theme.accent, track: Theme.ink4.opacity(0.5))
                } else if !attachment.blobExpired {
                    Image(systemName: "arrow.down.circle").foregroundColor(Theme.ink3)
                }
            }
            .padding(8)
            .background(Theme.bg3)
            .clipShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        // Retention aged the bytes out: nothing left to open. (A tap while it
        // downloads cancels the download — see openFile.)
        .disabled(attachment.blobExpired)
        .accessibilityHint(loading ? "Cancels the download" : "")
        .quickLookPreview($previewURL)
        .keepsRow(loading || previewURL != nil)
        .onChange(of: previewURL) { shown, now in
            // Dismissed: the temporary copy (plaintext, for an encrypted file)
            // has served its purpose.
            if now == nil, let shown { Self.removeTempCopy(shown) }
        }
        .onDisappear {
            openTask?.cancel()
            openTask = nil
            // The cancelled open leaves the chip's state alone (see openFile).
            loading = false
            meter.end()
        }
    }

    private func openFile() {
        guard !attachment.blobExpired else { return }
        // A tap while it downloads cancels it: a 100 MB file on a slow link
        // can take minutes, and there was no way out but leaving the chat.
        if loading {
            openTask?.cancel()
            openTask = nil
            loading = false
            meter.end()
            return
        }
        failed = false
        // No key for this conversation on this device: nothing to decrypt
        // with, so say what will help instead of downloading a blob that can't
        // be opened. Checked on every tap, so it opens once unlocked.
        locked = isEncrypted && !store.hasE2EEKey(for: channel)
        guard !locked else { return }
        loading = true
        meter.begin()
        openTask = Task { @MainActor in
            let url = await fetchTempCopy(progress: meter.sink())
            // The chip went away mid-open (Back, or its row scrolled off), or
            // the open was cancelled: nothing will present or later delete
            // this copy, plaintext for an encrypted file, so delete it now —
            // and leave the chip's state to whatever came after.
            if Task.isCancelled {
                if let url { Self.removeTempCopy(url) }
                return
            }
            loading = false
            meter.end()
            if let url {
                previewURL = url
            } else if isEncrypted && !store.hasE2EEKey(for: channel) {
                // Relocked while it downloaded: decryptedAttachmentData's nil
                // means that here, not a failed download.
                locked = true
            } else {
                failed = true
            }
        }
    }

    /// The attachment's plaintext bytes in a fresh temporary file named like
    /// the original, or nil when they couldn't be had. Each open gets its own
    /// directory, so the real filename can be used as-is without colliding.
    /// `progress` follows the download.
    private func fetchTempCopy(progress: @escaping @Sendable (Int64, Int64?) -> Void) async -> URL? {
        let dir = OpenedFileCopies.directory(for: channel.id)
        let dest = dir.appendingPathComponent(Self.safeFileName(displayName))
        guard (try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)) != nil else {
            return nil
        }
        if isEncrypted {
            guard let plain = await store.decryptedAttachmentData(attachment, in: channel, onProgress: progress) else {
                Self.removeTempCopy(dest)
                return nil
            }
            // Off the main actor: this can be a 100 MB write.
            let written = await Task.detached(priority: .userInitiated) {
                (try? plain.write(to: dest, options: .atomic)) != nil
            }.value
            if written { return dest }
            Self.removeTempCopy(dest)
            return nil
        }
        guard let src = assetURL(attachment.url) else {
            Self.removeTempCopy(dest)
            return nil
        }
        // A download task streams to disk, so a big file never sits in memory
        // whole, and says how far it has got. The file it hands back is not
        // deleted for us: it is moved into place, and removed here whatever
        // happened (a no-op once moved). A non-2xx answer throws there.
        guard let (downloaded, _) = try? await store.api.download(src, onProgress: progress) else {
            Self.removeTempCopy(dest)
            return nil
        }
        defer { try? FileManager.default.removeItem(at: downloaded) }
        guard (try? FileManager.default.moveItem(at: downloaded, to: dest)) != nil else {
            Self.removeTempCopy(dest)
            return nil
        }
        return dest
    }

    /// Remove a temporary copy together with its per-open directory.
    private static func removeTempCopy(_ file: URL) {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }

    /// The name as ONE safe path component. The server stores whatever name
    /// the sender's client sent, so a "/" must not become a directory and an
    /// empty or dot-only name still needs something.
    private static func safeFileName(_ name: String) -> String {
        let cleaned = name
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty || cleaned == "." || cleaned == ".." ? "file" : cleaned
    }
}

/// Downloads an encrypted (.zke) attachment, decrypts it with the DM's
/// channel key, and renders the result — images inline (tap to zoom via a
/// temporary file is skipped; encrypted images stay in-memory), videos as a
/// play chip, and anything else as a tap-to-open AttachmentFileChip. Shows a
/// lock placeholder until the key is unlocked on this device.
struct EncryptedAttachmentView: View {
    let store: AppStore
    let attachment: Attachment
    let channel: Channel
    /// Fed from the row's MessageRowData so the decrypt task re-runs on E2EE
    /// unlock without this view observing the store.
    let e2eeUnlockVersion: Int
    @State private var image: UIImage?
    @State private var videoURL: URL?
    @State private var playingVideo: VideoItem?
    @State private var failed = false
    @State private var loading = true
    /// False while the row is far from the viewport (see RowProximity). A
    /// video here is a FULL-blob download and decrypt, so this matters most.
    @Environment(\.chatMediaNear) private var mediaNear
    /// The image was let go because the row went far; don't repaint it from
    /// the cache until the row comes back near.
    @State private var released = false
    /// A video's download (videos have no thumbnail: the whole blob comes
    /// down before anything plays).
    @StateObject private var meter = TransferMeter()

    init(store: AppStore, attachment: Attachment, channel: Channel, e2eeUnlockVersion: Int) {
        self.store = store
        self.attachment = attachment
        self.channel = channel
        self.e2eeUnlockVersion = e2eeUnlockVersion
        // A fresh view of a picture that has decrypted before draws it on its
        // FIRST frame, from the decoded-thumbnail cache, instead of the
        // "Decrypting…" chip until the task below has run. The lazy message
        // stack builds a row's view afresh each time the row comes back, and
        // for a photo without dimensions every such build changed the row's
        // height twice (see reservedSize).
        let cached = Self.isFile(attachment) || Self.isVideo(attachment)
            ? nil : EncryptedThumbCache.image(attachment.id, 720)
        if let cached { Self.rememberShape(cached, attachment.id) }
        _image = State(initialValue: cached)
        _loading = State(initialValue: cached == nil)
    }

    /// Original name without the .zke wire suffix.
    private var displayName: String { Self.innerName(attachment) }

    private static func innerName(_ attachment: Attachment) -> String {
        let n = attachment.filename ?? "file"
        return n.hasSuffix(".zke") ? String(n.dropLast(4)) : n
    }

    private var isVideo: Bool { Self.isVideo(attachment) }

    private static func isVideo(_ attachment: Attachment) -> Bool {
        let ext = (innerName(attachment) as NSString).pathExtension.lowercased()
        return ["mp4", "mov", "m4v", "qt", "webm", "avi", "mkv"].contains(ext)
    }

    /// Neither a video nor an image by its inner name, so a document. It
    /// renders as a tap-to-open AttachmentFileChip and is NOT fetched on
    /// appear: the image path below would download and decrypt the whole blob
    /// (no thumbnail exists for a document) the moment the row came near, only
    /// to find it isn't a picture.
    ///
    /// "Image" is decided by TYPE, not by the row's short extension list
    /// (`encryptedInnerIsImage`, which only picks what joins the media grid):
    /// an .avif, .jfif or .tif — web keeps the original name of an image it
    /// doesn't re-encode — is still drawn inline here, as it always was. An
    /// image type this device can't draw (an SVG) still ends up on the chip,
    /// through the decode-failure fallback in `body`.
    private var isFile: Bool { Self.isFile(attachment) }

    private static func isFile(_ attachment: Attachment) -> Bool {
        guard !isVideo(attachment) else { return false }
        let ext = (innerName(attachment) as NSString).pathExtension.lowercased()
        return !(UTType(filenameExtension: ext)?.conforms(to: .image) ?? false)
    }

    /// The video's ciphertext is coming down (and not all here yet).
    private var downloading: Bool {
        meter.active && meter.received > 0 && (meter.fraction ?? 0) < 1
    }

    /// The loading line: "Downloading 42% · 14.7 of 35.0 MB" while a video
    /// comes down — it used to read "Decrypting…" for the whole download —
    /// then "Decrypting…".
    private var loadingText: String {
        downloading
            ? TransferText.downloadStatus(received: meter.received, expected: meter.expected)
            : "Decrypting…"
    }

    /// Slot to reserve so the row doesn't reflow when the encrypted image
    /// decrypts: from the (plaintext) dims sent with it, else from the size it
    /// was drawn at earlier this session (EncryptedImageSizes). nil for videos
    /// and files, and for a photo sent without dims (older uploads) that
    /// hasn't been drawn yet → the unreserved layout.
    ///
    /// That second source matters more than it looks. An unreserved row is
    /// the ~46pt chip until the picture decrypts, then up to 240pt, on every
    /// fresh view of it; the lazy stack's height for the rows above the screen
    /// swung by thousands of points with those (in a DM with a few dozen such
    /// photos, a short drag up from the bottom threw the reader 50 messages
    /// up), and drifted on every re-render of the list, which, with the
    /// list's resize re-pin, left the reader unable to scroll up at all after
    /// a jump to the bottom.
    private var reservedSize: CGSize? {
        guard !isVideo, !isFile else { return nil }
        if let w = attachment.width, let h = attachment.height, w > 0, h > 0 {
            return Self.fitted(CGSize(width: CGFloat(w), height: CGFloat(h)))
        }
        return EncryptedImageSizes.size(attachment.id)
    }

    /// A picture whose dimensions came with it (see reservedSize).
    private var hasSentDims: Bool {
        guard !isVideo, !isFile, let w = attachment.width, let h = attachment.height else { return false }
        return w > 0 && h > 0
    }

    /// The size a picture of this shape is drawn at: fitted to the 240pt box
    /// the image branch of `body` draws it in.
    private static func fitted(_ size: CGSize) -> CGSize {
        let bound: CGFloat = 240
        let s = min(bound / size.width, bound / size.height)
        return CGSize(width: size.width * s, height: size.height * s)
    }

    /// The decrypting / failed / expired chip. `compact`: just its icon (and
    /// the ring), for a reserved slot too short for the whole chip.
    private func statusChip(compact: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: failed ? "lock.slash" : (attachment.blobExpired ? "clock" : "lock.doc"))
                .foregroundColor(failed ? Theme.dangerSoft
                                 : (attachment.blobExpired ? Theme.ink3 : Theme.accent))
            if !compact {
                VStack(alignment: .leading, spacing: 1) {
                    Text(displayName)
                        .font(.zkSans(13, weight: .medium))
                        .foregroundColor(Theme.ink1)
                        .lineLimit(1)
                    // An expired original is not a decrypt failure — say so
                    // plainly instead of implying the key is bad. A real
                    // decrypt failure still wins, since that's the actionable
                    // one (unlock the conversation).
                    Text(failed
                         ? "Couldn't decrypt"
                         : (attachment.blobExpired
                            ? (chipSubtitle(attachment) ?? "Original expired")
                            : (loading ? loadingText : "Encrypted file")))
                        .font(.zkSans(11))
                        .foregroundColor(failed ? Theme.dangerSoft : Theme.ink3)
                        .monospacedDigit()
                }
            }
            if loading && !failed && !attachment.blobExpired {
                // A video's download fills the ring; otherwise it spins.
                TransferRing(fraction: downloading ? meter.fraction : nil,
                             size: 18, lineWidth: 2,
                             color: Theme.accent, track: Theme.ink4.opacity(0.5))
            }
        }
        .padding(compact ? 4 : 8)
        .background(Theme.bg3)
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    /// Remembers the size this picture is drawn at (EncryptedImageSizes).
    private static func rememberShape(_ image: UIImage, _ attachmentId: String) {
        guard image.size.width > 0, image.size.height > 0 else { return }
        EncryptedImageSizes.remember(fitted(image.size), attachmentId)
    }

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable().scaledToFit()
                    .frame(maxWidth: 240, maxHeight: 240, alignment: .leading)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    // Tap → full-screen preview of the DECRYPTED image (no plaintext
                    // URL). Presents IMMEDIATELY with a LAZY encrypted reference —
                    // the lightbox page decrypts + downsamples the full image
                    // on-appear (same as the multi-photo path; the decrypt cache
                    // makes repeat opens instant). This used to `await` the full
                    // decrypt BEFORE presenting, so the first tap looked dead for a
                    // beat and an impatient second tap queued a SECOND open, which
                    // stacked/re-presented the viewer ("tap again → opens multiple,
                    // still there after exiting one").
                    .onTapGesture {
                        // Once retention has expired the original there is no
                        // full-size view to open — the lightbox would download +
                        // decrypt a blob that no longer exists. Inert, exactly
                        // like the plain-image path; the badge says why.
                        guard !attachment.blobExpired else { return }
                        // Carry the inline thumbnail as an instant placeholder AND a
                        // decrypt-failure fallback; the page swaps in the full-res
                        // decode on-appear.
                        store.openLightbox(
                            items: [LightboxItem(image: image, encrypted: (attachment, channel))],
                            startIndex: 0)
                    }
                    .overlay(alignment: .bottomLeading) {
                        if attachment.blobExpired { ExpiredOriginalBadge() }
                    }
                    // Per-image E2EE lock badge removed — the lock by the DM
                    // header already signals the whole conversation is encrypted.
                    // Long-press actions (Add reaction + Save/Copy/Share the
                    // decrypted bytes) come from the message row's context menu
                    // (see singleSavableImage / loadSingleImage) — NOT a nested
                    // .imageActions menu, which used to swallow the reaction menu
                    // on single photos.
            } else if let videoURL {
                // Decrypted video → tappable chip → full-screen player. The
                // bytes were written to a temp file (AVPlayer needs a URL).
                Button { playingVideo = VideoItem(url: videoURL) } label: {
                    HStack(spacing: 8) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 6).fill(Theme.bg1)
                                .frame(width: 40, height: 40)
                            Image(systemName: "play.fill")
                                .font(.system(size: 15))
                                .foregroundColor(Theme.accent)
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(displayName)
                                .font(.zkSans(13, weight: .medium))
                                .foregroundColor(Theme.ink1)
                                .lineLimit(1)
                            if let size = attachment.size {
                                Text(byteString(size))
                                    .font(.zkSans(11))
                                    .foregroundColor(Theme.ink3)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(8)
                    .frame(maxWidth: 240, alignment: .leading)
                    .background(Theme.bg3)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
            } else if isFile || (!isVideo && !loading && !failed) {
                // A document — or an "image" that decrypted fine but isn't one
                // this device can draw. Either way the bytes are a file the
                // user can open.
                AttachmentFileChip(store: store, attachment: attachment, channel: channel)
            } else {
                // In a reserved slot shorter than the chip — a panorama's, ~6:1
                // and wider — the whole chip would spill over the text above and
                // the reactions below: then just its icon (and ring).
                ViewThatFits(in: .vertical) {
                    statusChip(compact: false)
                    statusChip(compact: true)
                }
            }
        }
        // Reserve the image's slot up front (when dims are known) so the row
        // doesn't jump when the encrypted image decrypts. No-op for videos /
        // old messages without dims.
        .frame(width: reservedSize?.width, height: reservedSize?.height, alignment: .leading)
        .fullScreenCover(item: $playingVideo) { VideoLightboxView(url: $0.url) }
        .onDisappear {
            // Decrypted video is written to a temp file (iOS doesn't auto-purge
            // NSTemporaryDirectory); remove it when the row goes away.
            if let videoURL { try? FileManager.default.removeItem(at: videoURL) }
        }
        // The whole video came down for that file, so the row stays with it:
        // made anew, it would load everything again. One that is still coming
        // is given up five screens away, or a fling past many videos would
        // load them all.
        .keepsRow(videoURL != nil)
        .keepsRow(meter.active, within: 5)
        // Far off screen: let go of the decoded image — but only when its slot
        // is reserved from the dimensions sent with it, so the row keeps its
        // height and nothing on screen moves. Coming back repaints from
        // EncryptedThumbCache, or re-decrypts if that has been evicted. A
        // photo sent without them keeps its picture while its view lives,
        // its slot remembered or not (EncryptedImageSizes): it has no
        // thumbnail, so making it again means the full image's download.
        .onChange(of: mediaNear) { _, near in
            if !near, image != nil, hasSentDims {
                image = nil
                loading = true
                released = true
            }
        }
        .task(id: MediaTaskKey(version: e2eeUnlockVersion, near: mediaNear)) {
            // A document is fetched on tap, by its chip — nothing to do here.
            if isFile {
                loading = false
                return
            }
            // Still showing its picture after another conversation's relock
            // emptied EncryptedImageSizes (clearDecryptedMedia is global):
            // remember its size again while this one's key is still here, or
            // its next rebuild loses the slot.
            if let image, EncryptedImageSizes.size(attachment.id) == nil,
               store.e2eeKey(for: channel) != nil {
                Self.rememberShape(image, attachment.id)
            }
            // Don't redo the decrypt/decode (or re-write the video temp file)
            // once this row has already resolved. A not-yet-resolved row (incl.
            // a previously-failed one) still retries, so a real unlock recovers.
            guard image == nil, videoURL == nil else { return }
            // Let go while far: stay that way until the row comes back.
            if released && !mediaNear { return }
            released = false
            // Decoded-thumb cache: on scroll-back paint instantly, skipping the
            // byte fetch + ImageIO re-decode — even before the row is near.
            if !isVideo, let cached = EncryptedThumbCache.image(attachment.id, 720) {
                Self.rememberShape(cached, attachment.id)
                image = cached
                loading = false
                return
            }
            // Not near the screen yet: the download + decrypt waits, and this
            // task re-runs when the row comes near.
            guard mediaNear else { return }
            loading = true
            failed = false
            if isVideo {
                // Encrypted video has no thumbnail, so an expired original means
                // there is nothing left to decrypt: stop at the chip (which reads
                // "original expired") instead of downloading a dead blob and
                // reporting it as a decrypt failure.
                guard !attachment.blobExpired else {
                    loading = false
                    return
                }
                // Video has no thumbnail — decrypt the full blob to a temp file,
                // the download's progress shown on the way.
                meter.begin()
                defer { meter.end() }
                let decrypted = await store.decryptedAttachmentData(attachment, in: channel, onProgress: meter.sink())
                guard let data = decrypted else {
                    // Cancelled (the row went, or a relock moved the key's
                    // version on): not a failure — the next run takes over.
                    if Task.isCancelled { return }
                    loading = false
                    failed = true
                    return
                }
                let ext = (displayName as NSString).pathExtension.lowercased()
                let tmp = FileManager.default.temporaryDirectory
                    .appendingPathComponent(OpenedFileCopies.playbackPrefix + UUID().uuidString + "." + (ext.isEmpty ? "mp4" : ext))
                // (Not on the main thread: a long one takes a tenth of a second,
                // in the middle of somebody's scrolling.)
                let written = await Task.detached(priority: .userInitiated) {
                    (try? data.write(to: tmp)) != nil
                }.value
                // The row went, or the chat was locked, in the meantime.
                guard !Task.isCancelled else {
                    try? FileManager.default.removeItem(at: tmp)
                    return
                }
                if written {
                    videoURL = tmp
                    loading = false
                } else {
                    loading = false
                    failed = true
                }
            } else {
                // Inline image (the decoded-thumb cache was checked above).
                // Decrypt the small thumbnail (tiny download + decrypt); fall back
                // to the full blob for old messages — but never once retention
                // expired that blob. Decode off-main. The lightbox / Save decrypt
                // the FULL image on tap (also gated on blobExpired).
                var data = await store.decryptedThumbnailData(attachment, in: channel)
                if data == nil, !attachment.blobExpired {
                    data = await store.decryptedAttachmentData(attachment, in: channel)
                }
                guard let data else {
                    loading = false
                    failed = true
                    return
                }
                let decoded = await Task.detached(priority: .userInitiated) {
                    ImageDownsampler.decode(data, maxPixels: 720)
                }.value
                // Locked (or signed out) while it decoded: the caches were just
                // emptied for that, and must stay so — the picture is plaintext,
                // and so is its shape. The store re-checks the key after its own
                // decrypt; this is the one wait after that.
                guard store.e2eeKey(for: channel) != nil else { return }
                if let decoded {
                    EncryptedThumbCache.store(decoded, attachment.id, 720)
                    Self.rememberShape(decoded, attachment.id)
                }
                image = decoded
                loading = false
                failed = (image == nil && !data.isEmpty) ? false : failed
            }
        }
    }
}

// MARK: - Shared media gallery

/// All photos & documents shared in a DM / channel, in two tabs. Reads
/// GET /channels/:id/attachments (newest-first, paginated) and buckets
/// client-side, so encrypted (.zke) attachments are classified by their inner
/// filename and decrypted for display. Photos open in the lightbox.
struct MediaGalleryView: View {
    let channel: Channel
    @EnvironmentObject private var store: AppStore
    private enum Tab: String, CaseIterable { case media = "Photos", files = "Files" }
    @State private var tab: Tab = .media
    @State private var items: [Attachment] = []
    @State private var loading = false
    @State private var hasMore = true
    @State private var lightbox: LightboxImage?

    private func realName(_ a: Attachment) -> String {
        let n = a.filename ?? ""
        return n.hasSuffix(".zke") ? String(n.dropLast(4)) : n
    }
    private func isImage(_ a: Attachment) -> Bool {
        if a.isImage { return true }
        let ext = (realName(a) as NSString).pathExtension.lowercased()
        return ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tiff"].contains(ext)
    }
    private var media: [Attachment] { items.filter { isImage($0) && $0.isVoiceMessage != true } }
    private var files: [Attachment] { items.filter { !isImage($0) && $0.isVoiceMessage != true } }
    private var current: [Attachment] { tab == .media ? media : files }

    private let cols = [GridItem(.adaptive(minimum: 108), spacing: 3)]

    var body: some View {
        VStack(spacing: 0) {
            Picker("", selection: $tab) {
                ForEach(Tab.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .padding(12)

            ScrollView {
                if tab == .media {
                    LazyVGrid(columns: cols, spacing: 3) {
                        ForEach(media) { att in
                            GalleryThumb(attachment: att, channel: channel,
                                         onOpen: { tappedId in openGalleryLightbox(tapped: tappedId) })
                        }
                    }
                    .padding(.horizontal, 3)
                } else {
                    LazyVStack(spacing: 0) {
                        ForEach(files) { a in
                            GalleryFileRow(attachment: a, displayName: realName(a))
                            Divider().overlay(Theme.line).padding(.leading, 52)
                        }
                    }
                }

                if loading {
                    ProgressView().tint(Theme.accent).padding(.vertical, 18)
                } else if hasMore && !items.isEmpty {
                    // Bottom sentinel: paginates the underlying stream (both tabs
                    // re-filter as `items` grows).
                    Color.clear.frame(height: 1)
                        .onAppear { Task { await loadMore() } }
                } else if current.isEmpty {
                    Text(tab == .media ? "No photos shared yet." : "No files shared yet.")
                        .font(.zkSans(13)).foregroundColor(Theme.ink3)
                        .frame(maxWidth: .infinity).padding(.vertical, 44)
                }
            }
        }
        .background(Theme.bg1.ignoresSafeArea())
        .navigationTitle("Shared Media").navigationBarTitleDisplayMode(.inline)
        .task { if items.isEmpty { await loadMore() } }
        // Present the lightbox from WITHIN the gallery (which lives inside the
        // DM-settings sheet) so a tapped photo pops OVER it. The app-root
        // store.lightbox cover sits behind the sheet and wouldn't appear until
        // the sheet was closed.
        .fullScreenCover(item: $lightbox) { ImageLightboxView(item: $0, store: store) }
    }

    private func loadMore() async {
        guard !loading, hasMore else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await APIClient.shared.channelAttachments(channelId: channel.id, before: items.last?.id)
            let seen = Set(items.map { $0.id })
            items.append(contentsOf: page.filter { !seen.contains($0.id) })
            hasMore = page.count >= 60
        } catch {
            hasMore = false
        }
    }

    /// Build a paged lightbox across the WHOLE loaded photo set (so swiping
    /// left/right scrolls through every shared photo, not just the tapped one),
    /// opening on the tapped image. Mirrors AppStore.openImageLightbox but
    /// targets this view's own cover (the app-root cover sits behind the
    /// settings sheet this gallery lives in). Plain images stay lazy via their
    /// URL; encrypted images decrypt through the session media cache (visible
    /// thumbs are already cached from their on-appear decrypt).
    private func openGalleryLightbox(tapped: String) {
        var lbItems: [LightboxItem] = []
        var start = 0
        for att in media {
            let it: LightboxItem?
            if att.blobExpired {
                // Retention aged the full-size object out; the lightbox is a
                // full-size view, so this photo isn't in the pageable set (it
                // still shows as a thumbnail in the grid, badged). Tapping one
                // does nothing rather than paging to a dead URL.
                it = nil
            } else if att.filename?.hasSuffix(".zke") == true {
                // Carry a LAZY encrypted reference — the visible LightboxPage
                // decrypts + downsamples on-appear. This loops over the whole
                // loaded set (potentially hundreds); eagerly downloading +
                // decrypting each full-res blob here froze the UI for seconds
                // on tap. The paged TabView only builds the current/adjacent
                // pages, so only those images decrypt; the rest resolve as the
                // user swipes.
                it = LightboxItem(encrypted: (att, channel))
            } else if let url = assetURL(att.url) {
                it = LightboxItem(url: url)
            } else {
                it = nil
            }
            if let it {
                if att.id == tapped { start = lbItems.count }
                lbItems.append(it)
            }
        }
        guard !lbItems.isEmpty else { return }
        lightbox = LightboxImage(items: lbItems, startIndex: start)
    }
}

/// One square photo cell — plain (RetryingImage) or E2EE (decrypted in-place).
private struct GalleryThumb: View {
    let attachment: Attachment
    let channel: Channel
    /// Reports the tapped attachment id so the gallery can open a paged
    /// lightbox across the whole photo set (not just this one image).
    let onOpen: (String) -> Void
    @EnvironmentObject private var store: AppStore
    @State private var decrypted: UIImage?
    @State private var tried = false
    private var isEncrypted: Bool { attachment.filename?.hasSuffix(".zke") == true }

    var body: some View {
        Color.clear
            .aspectRatio(1, contentMode: .fit)
            .overlay {
                if isEncrypted {
                    if let img = decrypted {
                        Image(uiImage: img).resizable().scaledToFill()
                    } else {
                        ZStack {
                            Theme.bg3
                            Image(systemName: tried ? "lock.slash" : "lock.fill")
                                .foregroundColor(Theme.ink3)
                        }
                    }
                } else if let url = inlineAttachmentURL(attachment) {
                    // Thumbnail first (it's a 108pt cell), and NEVER the
                    // original once retention expired it.
                    RetryingImage(url: url)
                }
            }
            .clipped()
            .overlay(alignment: .bottomLeading) {
                if attachment.blobExpired { ExpiredOriginalBadge() }
            }
            .contentShape(Rectangle())
            // An expired photo has no full-size view to open — the grid
            // thumbnail is the whole of what survives.
            .onTapGesture { if !attachment.blobExpired { onOpen(attachment.id) } }
            .task(id: store.e2eeUnlockVersion) {
                guard isEncrypted, decrypted == nil else { return }
                // Decoded-thumb cache (shared with the inline thumb at 400px):
                // scroll-back paints instantly with no re-decode.
                if let cached = EncryptedThumbCache.image(attachment.id, 400) {
                    decrypted = cached
                    tried = true
                    return
                }
                // Prefer the small thumbnail, then decode OFF the main actor with
                // downsampling — a bare UIImage(data:) on the full blob here
                // decoded multi-megapixel JPEGs on the main thread, hitching the
                // gallery grid. Mirrors the inline EncryptedThumb path.
                var data = await store.decryptedThumbnailData(attachment, in: channel)
                if data == nil, !attachment.blobExpired {
                    data = await store.decryptedAttachmentData(attachment, in: channel)
                }
                if let data {
                    let decoded = await Task.detached(priority: .userInitiated) {
                        ImageDownsampler.decode(data, maxPixels: 400)
                    }.value
                    // Locked or signed out meanwhile: keep the emptied cache empty.
                    guard store.e2eeKey(for: channel) != nil else { return }
                    if let decoded { EncryptedThumbCache.store(decoded, attachment.id, 400) }
                    decrypted = decoded
                }
                tried = true
            }
    }
}

/// One document row in the Files tab. Plain files open via the system; encrypted
/// files show their name (decrypt-to-open is a future add).
private struct GalleryFileRow: View {
    let attachment: Attachment
    let displayName: String
    @Environment(\.openURL) private var openURL
    private var isEncrypted: Bool { attachment.filename?.hasSuffix(".zke") == true }

    var body: some View {
        // Retention aged the file's bytes out: no download affordance and no
        // tap — the row stays as a record of what was shared.
        let expired = attachment.blobExpired
        HStack(spacing: 12) {
            Image(systemName: expired ? "clock" : (isEncrypted ? "lock.doc.fill" : "doc.fill"))
                .foregroundColor(expired ? Theme.ink3 : Theme.accent).frame(width: 28)
            VStack(alignment: .leading, spacing: 1) {
                Text(displayName).font(.zkSans(14, weight: .medium)).foregroundColor(Theme.ink1).lineLimit(1)
                if let sub = chipSubtitle(attachment) {
                    Text(sub).font(.zkSans(11)).foregroundColor(Theme.ink3)
                }
            }
            Spacer()
            if !isEncrypted && !expired { Image(systemName: "arrow.down.circle").foregroundColor(Theme.ink3) }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .contentShape(Rectangle())
        .onTapGesture {
            if !isEncrypted, !expired, let url = assetURL(attachment.url) { openURL(url) }
        }
    }
}

// MARK: - Poke history popover

/// Poke button popover: recent pokes received on this DM (max 6) above the
/// poke palette, each with how long ago ("just now", "2m", "3h", "5d") and an
/// accent dot on the ones that are new since the DM was opened.
/// Kept simple/dependency-free so it renders reliably inside the header
/// popover.
private struct PokePopover: View {
    let history: [PokeHistoryEntry]
    let loading: Bool
    let onPoke: (PokeVariant) -> Void

    var body: some View {
        VStack(spacing: 12) {
            // "RECENT POKES" header + list (secondary). Scrolls if there are
            // several so it never pushes the palette off the compact sheet.
            VStack(alignment: .leading, spacing: 8) {
                Text("RECENT POKES")
                    .font(.zkSans(10, weight: .bold)).tracking(0.5)
                    .foregroundColor(Theme.ink3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if loading {
                    Text("Loading…").font(.zkSans(13)).foregroundColor(Theme.ink3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else if history.isEmpty {
                    Text("No pokes yet — say hi below.")
                        .font(.zkSans(13)).foregroundColor(Theme.ink3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(history) { p in
                                HStack(spacing: 6) {
                                    Text(p.variant.emoji).font(.system(size: 15))
                                    Text(p.initiatorName)
                                        .font(.zkSans(13, weight: .medium)).foregroundColor(Theme.ink1)
                                        .lineLimit(1)
                                    Text(p.variant.verb).font(.zkSans(13)).foregroundColor(Theme.ink2)
                                    Spacer(minLength: 8)
                                    // Unseen when this DM was opened (the
                                    // fetches since marked it seen on the
                                    // server; AppStore.pokeHistory keeps it).
                                    if p.seen == false {
                                        Circle().fill(Theme.accent)
                                            .frame(width: 6, height: 6)
                                            .accessibilityLabel("New")
                                    }
                                    Text(PendingPokes.ago(p.createdAt, now: Date()))
                                        .font(.zkSans(11)).foregroundColor(Theme.ink3)
                                }
                            }
                        }
                    }
                    .frame(maxHeight: 120)
                }
            }

            Divider().overlay(Theme.line)

            // Poke palette — CENTERED. `maxWidth: .infinity` centers the packed
            // button row within the full-width sheet.
            HStack(spacing: 10) {
                ForEach(PokeVariant.allCases) { v in
                    Button { onPoke(v) } label: {
                        Text(v.emoji).font(.system(size: 24)).frame(width: 40, height: 40)
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .top)
        .background(Theme.bg2)
    }
}

/// Diagnostics for the message list, behind the staff-only overlay
/// (ChatDiagnosticsHUD). A reference type so that recording into it — from
/// every row's onAppear and every geometry action — never re-renders the list
/// it is describing.
final class RenderProbe {
    /// Mirrors the overlay switch. The timeline only records while it is on.
    var enabled = false
    var openedAt = Date()
    private var opened = false
    /// Rows currently built: +1 on appear, −1 on disappear. Never reset, so it
    /// cannot be wiped by a reset that runs after the first layout (which made
    /// the old `drawn:0` read as "no row ever existed" when it didn't prove it).
    var liveRows = 0
    /// Every row onAppear since this list was created.
    var appearedRows = 0
    /// Ids of rows whose frame currently intersects the viewport, as measured
    /// by RowProximity. "Rows exist but none is on screen" and "nothing exists"
    /// are different bugs; this tells them apart.
    var visibleIds: Set<String> = []
    /// Measured content and viewport heights (onGeometryChange).
    var contentHeight: CGFloat = 0
    var viewportHeight: CGFloat = 0
    /// iOS 18+ scroll geometry: offset, content height, container height, the
    /// content insets and the visible rect's bottom edge.
    var geoOffset: CGFloat = 0
    var geoContent: CGFloat = 0
    var geoContainer: CGFloat = 0
    var geoInsetTop: CGFloat = 0
    var geoInsetBottom: CGFloat = 0
    var geoVisibleMaxY: CGFloat = 0
    /// Which measurement last moved the near-bottom gate ("seed" until one has).
    var nearSource = "seed"
    /// The content container's own at-the-bottom reading (nil until measured).
    var nearBottomMeasured: Bool?
    /// The last overlay probe tapped, and what it reported.
    var lastProbe = "none"
    /// Set by ScrollViewNudger once it is in a window: a real UIKit scroll of
    /// the backing UIScrollView (see its `drag()`).
    var dragUIKit: (() -> String)?
    /// Timeline: every landing, scrollTo, row-count change, content resize,
    /// page load and probe, with seconds since the open. Bounded.
    private(set) var events: [String] = []

    /// The first appear of this list sets the clock; a Rebuild re-runs the
    /// appear but keeps the timeline, so the events before it stay readable.
    func markOpened() {
        guard !opened else { return }
        opened = true
        openedAt = Date()
    }

    func log(_ event: String) {
        guard enabled else { return }
        events.append(String(format: "%.2f ", Date().timeIntervalSince(openedAt)) + event)
        if events.count > 60 { events.removeFirst(events.count - 60) }
    }

    func rowAppeared() {
        liveRows += 1
        appearedRows += 1
    }

    func rowDisappeared(_ id: String) {
        liveRows -= 1
        visibleIds.remove(id)
    }

    func rowPlacement(_ id: String, visible: Bool) {
        if visible { visibleIds.insert(id) } else { visibleIds.remove(id) }
    }
}

/// Scroll bookkeeping MessageListView needs without re-rendering (a class
/// box, like RenderProbe).
final class ScrollClock {
    /// Until when an ANIMATED scroll to the bottom (own send, followed append,
    /// shrink re-pin, jump button) is still running.
    private var animatedScrollUntil = Date.distantPast
    /// The oldest loaded message id when this view asked for an older page.
    /// The store sets that same id as `pendingScrollAnchorId` once the page has
    /// prepended, which is how the restore tells a prepend from a jump.
    var prependFromId: String?
    /// An older-page request from this oldest id brought nothing new; don't ask
    /// again until the reader scrolls away from the top and back.
    var stalledAtId: String?
    /// Until when the jump button (or a window replaced by the present) holds
    /// the list to the bottom. See pinActive().
    private var pinUntil = Date.distantPast
    /// A re-pin is already queued for the end of the running animation.
    var repinScheduled = false
    /// A resize re-pin was passed over because the reader was moving the list;
    /// asked again once it comes to rest (MessageListView.listCameToRest).
    var repinAfterReader = false
    /// Where the reader held the list AT the bottom when such a re-pin was
    /// first passed over: the re-pin still goes ahead at rest if they let go
    /// there, even when that very resize took the bottom away from under them
    /// and shut the gate.
    var deferredAtBottom: Metrics?
    /// A check for the reader letting go of the list is pending
    /// (MessageListView.settleWhenReaderStops).
    var restCheckScheduled = false
    /// The height of the newest (eager) rows and the bottom sentinel below
    /// them: everything below the older (lazy) rows, which ends the content.
    /// Real heights only, so it doesn't swing with the lazy stack's estimate
    /// (MessageListView.trimPagedHistory). nil until measured.
    var eagerTail: CGFloat?
    /// The row the eager part started with when eagerTail was measured: a
    /// seam moved since then makes it a reading of other rows (until their
    /// layout measures them again).
    var eagerTailFirstId: String?
    /// Where a reader moving down among the newest rows was, when the
    /// history above them was due to go (offsetChanged): how far the top of
    /// the viewport sat above the end of the content, and the offset then.
    struct TrimMark {
        let fromEnd: CGFloat
        let offset: CGFloat
    }
    /// A trim for a reader moving down among the newest rows is on its way
    /// (offsetChanged → MessageListView.trimAbove).
    private var trimQueuedAt = Date.distantPast
    /// History was dropped from above a moving reader: paging waits until the
    /// list comes to rest, or their finger takes it back up (offsetChanged;
    /// MessageListView.trimAbove).
    var pagingHeldUntilRest = false {
        didSet { heldDeepest = nil }
    }
    /// While paging is held: the furthest down the reader's own steps have
    /// taken the list since (the largest offset). Their finger taking it
    /// back up is a turn of `turnBackUp` from there — not one frame's
    /// jitter under a finger that rests, or settles as it lifts.
    private var heldDeepest: CGFloat?
    static let turnBackUp: CGFloat = 44
    /// A jump (a reply's quote, a mention, a notification) has just put the
    /// reader on a row, which is often near the top of what is loaded: the
    /// window fetched around it, or the oldest of the paged history. Older
    /// paging waits until the reader scrolls up themselves — a finger or a
    /// keyboard (offsetChanged: Full Keyboard Access's scrolls decelerate, as
    /// a fling does), or the system for them: taking the list to the top
    /// (the status bar: offsetChanged's takenToTop), an assistive scroll up
    /// (assistiveScrollUpReleasesJumpHold), an animated scroll the scroll
    /// phase reports (systemScrollEnded) — or the list is back at the bottom
    /// (MessageListView.setNearBottom). For VoiceOver or Switch Control after
    /// a jump that settled at the top, where no scroll up can go, it goes
    /// once the row has had its time (MessageListView.pageAgainAfterJumpAtTop).
    /// Paged in at once, with the reader at rest, a page went in above the
    /// row they had just been shown, then another on the reading the first
    /// left, and as SwiftUI settled its estimate of those rows the row slid
    /// off the screen: "I see it for a brief second, then it vanishes".
    private(set) var pagingHeldForJump = false {
        didSet { jumpHoldDeepest = nil }
    }
    /// While paging is held for a jump: the furthest down the reader's own
    /// steps have taken the list since (as heldDeepest).
    private var jumpHoldDeepest: CGFloat?

    /// Counts the jumps that have held paging (holdPagingForJump), so a
    /// release timed for one jump can tell its hold is still that jump's
    /// (MessageListView.pageAgainAfterJumpAtTop). Never reset: a timer from
    /// before a fresh open must not match a jump after it.
    private(set) var jumpGeneration = 0

    func holdPagingForJump() {
        pagingHeldForJump = true
        jumpSettledAt = nil
        // A scroll of the system's begun before this jump is no scroll up
        // from it: measured from where the list was before the jump moved
        // it, its rest let go of this jump's hold at once (systemScrollEnded).
        systemScrollFrom = nil
        jumpGeneration += 1
    }

    /// Where the list was once a jump had settled (restoreAnchor, a turn
    /// after its last restore): what an assistive scroll up is measured from
    /// (assistiveScrollUpReleasesJumpHold).
    private var jumpSettledAt: CGFloat?
    func noteJumpSettled() { jumpSettledAt = lastOffsetY }

    /// VoiceOver or Switch Control is running, and the list is now well above
    /// where a jump settled: they scrolled it up, by a means no UIKit flag
    /// reports (systemScrollEnded covers it on iOS 18 when the scroll phase
    /// does; this, asked as the top of the rows comes near, on iOS 17 too).
    /// Whether this let go of the hold.
    @MainActor
    func assistiveScrollUpReleasesJumpHold() -> Bool {
        guard pagingHeldForJump,
              UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning,
              let settled = jumpSettledAt, let y = lastOffsetY,
              settled - y > Self.turnBackUp else { return false }
        pagingHeldForJump = false
        return true
    }

    /// Whether this call let go of a hold (the caller asks for a page).
    @discardableResult
    func releaseJumpPagingHold() -> Bool {
        guard pagingHeldForJump else { return false }
        pagingHeldForJump = false
        return true
    }

    /// The list began an animated scroll (iOS 18+, ScrollPhaseTracker). Not
    /// one of ours (noteAnimatedScroll): the system's, for the reader (see
    /// systemScrollFrom). It moves the list off a jump's row, which is
    /// theirs from now (heldJump): put back on the next resize, it pulled
    /// them back to the row they scrolled away from.
    func systemScrollBegan() {
        guard !isAnimatingScroll else { return }
        systemScrollFrom = lastOffsetY
        if heldJump != nil {
            heldJump = nil
            finder?.probe?.log("jump row let go (a scroll of the system's)")
        }
    }

    /// The list came to rest. After a scroll of the system's (systemScrollBegan)
    /// that took it UP, older paging held for a jump is the reader's again, as
    /// their finger's turn up makes it (offsetChanged): else a VoiceOver
    /// reader, who never drags, got no older history after a jump until they
    /// were back at the bottom. Whether this let go (the caller asks for a page).
    func systemScrollEnded() -> Bool {
        defer { systemScrollFrom = nil }
        guard let from = systemScrollFrom, let y = lastOffsetY,
              pagingHeldForJump, from - y > Self.turnBackUp else { return false }
        pagingHeldForJump = false
        return true
    }

    /// The row a jump (a reply quote, a mention, a notification) has just put
    /// on screen, kept where it landed while the rows around it size: photos
    /// above it, in an encrypted chat decrypted only after the rows show,
    /// pushed it down off the screen once they took their height ("I see it
    /// for a brief second, then it vanishes"). Re-applied on each resize
    /// (MessageListView.contentHeightChanged) until the reader moves the list
    /// (offsetChanged), something else moves it (an arrival followed down, a
    /// newer page, any landing at the bottom: `landing` set again), or its
    /// time is up. Never held for VoiceOver or Switch Control, whose scrolls
    /// away from it nothing here sees (MessageListView.restoreAnchor).
    struct HeldJump {
        let id: String
        let point: UnitPoint
        let until: Date
        var reapplied = 0
    }
    private(set) var heldJump: HeldJump?
    /// A backstop for a hold that keeps resizing the list it moves, which
    /// rows that are all built can't: every photo in a jump's window takes
    /// its height once.
    private static let maxJumpReapplies = 40

    func holdJumpTarget(_ id: String, at point: UnitPoint, for duration: TimeInterval) {
        heldJump = HeldJump(id: id, point: point, until: Date().addingTimeInterval(duration))
    }

    func endJumpHold() {
        heldJump = nil
    }

    /// The held row to put back, if the hold still runs (counted).
    func jumpTargetToReapply() -> HeldJump? {
        guard var held = heldJump else { return nil }
        guard Date() < held.until, held.reapplied < Self.maxJumpReapplies else {
            heldJump = nil
            return nil
        }
        held.reapplied += 1
        heldJump = held
        return held
    }

    /// The held row for the diagnostics overlay: its id's tail, time left.
    var heldJumpLabel: String {
        guard let held = heldJump else { return "–" }
        let left = held.until.timeIntervalSinceNow
        return left > 0 ? "…\(held.id.suffix(4)) \(String(format: "%.1f", left))s" : "expired"
    }

    /// The rest at the bottom's drop, held up by something on its way, is
    /// asked again shortly, at most this many more times
    /// (MessageListView.trimAtBottom).
    var trimRetryScheduled = false
    var trimRetriesLeft = 0
    /// Armed with the height being dropped from above a moving reader, and
    /// where they were: the first content-size change that shrinks by at
    /// least half of it puts them back there in the same pass
    /// (contentSizeChanged). Disarmed by that, or after half a second.
    var trimHold: (dropping: CGFloat, mark: TrimMark)?
    private var trimHoldArmedAt = Date.distantPast
    /// The last offset seen (offsetChanged), for the direction of travel.
    private var lastOffsetY: CGFloat?
    /// The reader has moved the list since it was opened (a step of theirs,
    /// offsetChanged): the open's settle window no longer puts it back at
    /// its landing (MessageListView.settlingAfterOpen).
    private(set) var readerMovedList = false
    /// Where an animated scroll that isn't one of ours began, while it runs,
    /// when the scroll phase reports one (ScrollPhaseTracker): the system's,
    /// for the reader. It sets none of UIKit's tracking, dragging or
    /// decelerating flags, so to the reader's-step checks in offsetChanged it
    /// is not the reader's. The status bar's scroll to the top is reported as
    /// no phase at all (iOS 26), and is caught at the top instead
    /// (offsetChanged's takenToTop); VoiceOver's and Switch Control's also by
    /// assistiveScrollUpReleasesJumpHold.
    private var systemScrollFrom: CGFloat?
    /// Set while we write the offset ourselves (ownOffsetWrite): a move to
    /// the top in one of those is never the system's (offsetChanged's
    /// takenToTop).
    private(set) var writingOwnOffset = false

    /// Runs `write`, a change of the offset of our own, flagged as ours for
    /// the KVO it sets off (UIKit reports a contentOffset write at once).
    @MainActor
    func ownOffsetWrite(_ write: () -> Void) {
        let was = writingOwnOffset
        writingOwnOffset = true
        defer { writingOwnOffset = was }
        write()
    }
    /// The reader has scrolled up among the older rows since they went in
    /// (offsetChanged): only then can their estimate run away under them.
    private var visitedOlderRows = false
    /// When the content last changed by a page or more at once
    /// (contentSizeChanged): for a moment after, the offset may not have
    /// caught up with it yet (a page's place being held), and where the
    /// viewport seems to be is not where the reader is.
    private var lastBigResizeAt = Date.distantPast
    /// The KVO behind offsetChanged and trimHold, on the backing
    /// UIScrollView's content offset and size.
    private lazy var watcher = ScrollViewWatcher(clock: self)
    /// A check that the list really has left the bottom is pending (see
    /// MessageListView.scrollLeftBottom).
    var bottomCheckScheduled = false
    /// A gapped window's newer page is being fetched or put in (see
    /// MessageListView.pageNewerIn): its rows aren't arrivals.
    var pagingNewer = false
    /// The top of the loaded history is within one screen of the viewport.
    var topWithinScreen = false
    /// A fling is decelerating (iOS 18+, from onScrollPhaseChange; always
    /// false on iOS 17).
    var isDecelerating = false
    /// The viewport's last measured height (iOS 17's shrink re-pin, and
    /// listCameToRest's within-a-screen check).
    var viewportHeight: CGFloat = 0
    /// When the near-bottom gate last closed (iOS 17's shrink re-pin).
    var nearBottomLostAt = Date.distantPast
    /// The content container's own "at the bottom" reading (its bottom edge
    /// within nearBottomSlop of the viewport's), as of its last change; nil
    /// before the first. See MessageListView.reopenGateIfAtBottom.
    var contentAtBottom: Bool?
    /// The view backing the chat's UIScrollView lookup (ScrollViewNudger).
    fileprivate weak var finder: ScrollViewNudger.FinderView?

    var isAnimatingScroll: Bool { Date() < animatedScrollUntil }
    /// What is left of the running animated scroll (0 when none).
    var animationRemaining: TimeInterval { max(0, animatedScrollUntil.timeIntervalSinceNow) }

    /// The scrolls use `.easeOut(duration: 0.2)`; a little slack covers layout.
    func noteAnimatedScroll(duration: TimeInterval = 0.2) {
        animatedScrollUntil = Date().addingTimeInterval(duration + 0.15)
    }

    /// A fresh open (or a rebuilt scroll view): nothing carries over.
    func resetForOpen() {
        pinUntil = .distantPast
        repinScheduled = false
        repinAfterReader = false
        deferredAtBottom = nil
        restCheckScheduled = false
        trimQueuedAt = .distantPast
        pagingHeldUntilRest = false
        pagingHeldForJump = false
        heldJump = nil
        readerMovedList = false
        systemScrollFrom = nil
        jumpSettledAt = nil
        trimRetryScheduled = false
        trimRetriesLeft = 0
        trimHold = nil
        lastOffsetY = nil
        visitedOlderRows = false
        lastBigResizeAt = .distantPast
        bottomCheckScheduled = false
        pagingNewer = false
        isDecelerating = false
        nearBottomLostAt = .distantPast
    }

    func pin(for duration: TimeInterval) {
        pinUntil = Date().addingTimeInterval(duration)
    }

    func cancelPin() {
        pinUntil = .distantPast
    }

    /// Whether the READER is moving the list right now: a finger on it, or
    /// their fling still running (the backing UIScrollView's own isTracking /
    /// isDragging / isDecelerating). False without the scroll view.
    @MainActor
    func readerScrolling() -> Bool {
        guard let sv = finder?.scrollView else { return false }
        return sv.isTracking || sv.isDragging || sv.isDecelerating
    }

    /// Whether the reader is MOVING the list: dragging it, or their fling
    /// still running. Unlike readerScrolling(), a finger only resting on it
    /// (a tap on its way, the quote's own tap ending) is no move.
    @MainActor
    func readerMovesList() -> Bool {
        guard let sv = finder?.scrollView else { return false }
        return sv.isDragging || sv.isDecelerating
    }

    /// How far the list has scrolled since `mark` (toward the bottom is
    /// positive). nil without the scroll view.
    @MainActor
    func readerTravel(since mark: Metrics) -> CGFloat? {
        guard let now = scrollMetrics() else { return nil }
        return now.offset - mark.offset
    }

    /// Whether a pin still holds the list to the bottom. The reader taking
    /// hold of the list ends it for good — re-issued scrolls must never fight
    /// a finger (the scroll-phase tracker ends it too, on iOS 18+).
    @MainActor
    func pinActive() -> Bool {
        guard Date() < pinUntil else { return false }
        if let sv = finder?.scrollView, sv.isTracking || sv.isDragging {
            pinUntil = .distantPast
            return false
        }
        return true
    }

    /// Whether the near-bottom gate was open within the last `seconds`.
    func wasNearBottom(within seconds: TimeInterval) -> Bool {
        Date().timeIntervalSince(nearBottomLostAt) < seconds
    }

    /// The backing UIScrollView's offset and content height right now.
    struct Metrics {
        let offset: CGFloat
        let contentHeight: CGFloat
    }

    @MainActor
    func scrollMetrics() -> Metrics? {
        guard let sv = finder?.scrollView else { return nil }
        return Metrics(offset: sv.contentOffset.y, contentHeight: sv.contentSize.height)
    }

    /// How far the backing UIScrollView sits above its bottom right now; nil
    /// without one. The near-bottom gate's measure on iOS 18+
    /// (NearBottomGeometry), the shrink check's, and reopenGateIfAtBottom's.
    @MainActor
    func distanceFromBottom() -> CGFloat? {
        guard let sv = finder?.scrollView else { return nil }
        return sv.contentSize.height + sv.adjustedContentInset.bottom
            - (sv.contentOffset.y + sv.bounds.height)
    }

    /// How far the top of the loaded content sits above the top of the
    /// viewport right now; nil without the scroll view. The near-top
    /// reading's own measure, read off the backing UIScrollView
    /// (MessageListView.maybeLoadOlder).
    @MainActor
    func distanceFromTop() -> CGFloat? {
        guard let sv = finder?.scrollView else { return nil }
        return sv.contentOffset.y + sv.adjustedContentInset.top
    }

    /// Arm trimHold with the height about to be dropped, and where the
    /// reader was.
    func armTrimHold(dropping: CGFloat, from mark: TrimMark) {
        trimHold = (dropping, mark)
        trimHoldArmedAt = Date()
    }

    /// Starts the KVO on `sv` (ScrollViewWatcher), once per scroll view.
    @MainActor
    fileprivate func watch(_ sv: UIScrollView) {
        watcher.watch(sv)
    }

    /// The backing UIScrollView's offset changed (KVO, every frame it moves).
    /// A reader who has been up among the older rows, now moving down with
    /// the top of the viewport a screen or more down among the newest rows:
    /// the older rows are due to go (FinderView's onDeepAmongNewest →
    /// MessageListView.trimAbove), before the next re-render re-makes their
    /// estimate under the reader.
    @MainActor
    fileprivate func offsetChanged(in sv: UIScrollView) {
        let y = sv.contentOffset.y
        let previous = lastOffsetY
        lastOffsetY = y
        // The reader's own steps only: moving the list, by what a finger or
        // a fling covers in a frame — a jump of more is the offset being set
        // (a page's place held, a scroll to a row) — and not just after the
        // content jumped by a page (see lastBigResizeAt).
        let readerStep = previous.map { abs(y - $0) < viewportHeight / 2 } ?? false
            && (sv.isTracking || sv.isDragging || sv.isDecelerating)
            && Date().timeIntervalSince(lastBigResizeAt) > 0.2
        // Moved by the reader: dragged or flung. A finger only resting on the
        // list (isTracking alone) moves nothing; what moves the offset under
        // it — a landing re-applied, the bottom held across a resize — ended
        // the open's settle window for a reader who never moved it.
        if readerStep, sv.isDragging || sv.isDecelerating { readerMovedList = true }
        // Paging held since history was dropped from above this reader: their
        // finger taking the list back up lets it go at once — the top is close
        // above them, and they are headed for it — dragged or flicked (a
        // flick's finger covers little of the way, the fling after it the
        // rest). Measured from the furthest down their own steps have taken
        // it since; any other move of the offset (this drop's place held, a
        // scroll to a row) starts that afresh, and so does a step from or to
        // past the bottom: a fling's bounce back off it is no turn, nor is
        // the frame of the drop itself, which can see the content already
        // shrunk under an offset its place is not yet held at (and comes
        // before lastBigResizeAt is stamped).
        if pagingHeldUntilRest {
            let bottom = sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom
            if !readerStep || y > bottom || (previous ?? y) > bottom {
                heldDeepest = nil
            } else {
                let deepest = max(heldDeepest ?? y, y)
                heldDeepest = deepest
                if sv.panGestureRecognizer.state == .changed || sv.isDecelerating,
                   deepest - y > Self.turnBackUp {
                    pagingHeldUntilRest = false
                    finder?.probe?.log("paging goes again (turned back up)")
                    finder?.onPagingReleased?()
                }
            }
        }
        // Taken all the way to the top of the rows, well above where a jump
        // settled, and not by the reader's own steps: the system scrolled it
        // there for them — the status bar's scroll to the top (no scroll
        // phase reports it, so systemScrollEnded never sees it: measured on
        // iOS 26: the offset goes to the top in one step, only the drawing
        // animates), or VoiceOver's or Voice Control's. Not a write of our own
        // (writingOwnOffset): the place held as rows drop, setOffset, the
        // held row put back. A jump that itself landed at the top settled
        // there, so this never ends its hold.
        let takenToTop = !readerStep && !isAnimatingScroll && !writingOwnOffset
            && y + sv.adjustedContentInset.top <= 0.5
            && (jumpSettledAt.map { $0 - y > Self.turnBackUp } ?? false)
        // Held since a jump: the reader taking the list UP lets it go — a
        // turn of `turnBackUp` from the furthest down their own steps have
        // taken it, so a finger's jitter as a drag down begins doesn't, and
        // only while dragged or flung, as above: the offset moved under a
        // finger that only rests on the list is no turn of theirs. A reader
        // who only scrolls down wants no page; the hold ends for them at the
        // bottom. Taken to the top for them, it goes too: the top is where
        // older history is asked for.
        if pagingHeldForJump {
            if !(readerStep && (sv.isDragging || sv.isDecelerating)) {
                jumpHoldDeepest = nil
                if takenToTop {
                    pagingHeldForJump = false
                    finder?.probe?.log("paging goes again (taken to the top after a jump)")
                    finder?.onPagingReleased?()
                }
            } else {
                let deepest = max(jumpHoldDeepest ?? y, y)
                jumpHoldDeepest = deepest
                if deepest - y > Self.turnBackUp {
                    pagingHeldForJump = false
                    finder?.probe?.log("paging goes again (scrolled up after a jump)")
                    finder?.onPagingReleased?()
                }
            }
        }
        // The reader moving the list takes it from a jump's held row: no
        // re-apply may move it from under them (heldJump). So does the
        // system taking it to the top for them.
        if let held = heldJump, sv.isDragging || sv.isDecelerating || takenToTop {
            heldJump = nil
            if Date() < held.until { finder?.probe?.log("jump row let go (the reader scrolled)") }
        }
        guard let eager = eagerTail else { return }
        let height = sv.contentSize.height
        let fromEnd = height - (y + sv.adjustedContentInset.top)
        // No more than a screen above the newest rows: no older rows (gone,
        // or never paged in) — whatever goes in next is unvisited.
        guard height - eager > viewportHeight else {
            visitedOlderRows = false
            return
        }
        if fromEnd > eager {
            if readerStep { visitedOlderRows = true }
            return
        }
        // Down, a screen or more below the older rows, and not within reach
        // of the bottom (resting there drops them: listCameToRest).
        guard visitedOlderRows, readerStep, let previous, y > previous,
              trimHold == nil, Date().timeIntervalSince(trimQueuedAt) > 0.25,
              eager - fromEnd > viewportHeight, fromEnd - viewportHeight > 200,
              let trigger = finder?.onDeepAmongNewest else { return }
        trimQueuedAt = Date()
        trigger(TrimMark(fromEnd: fromEnd, offset: y))
    }

    /// The backing UIScrollView's content height changed from `old` to `new`,
    /// inside the pass that set it (KVO). Only an armed trimHold acts: a
    /// shrink of at least half the dropped height is the trim's own layout,
    /// and the reader goes back to where they were (its mark), less what
    /// their own scrolling has covered since — the rows they see stay put.
    /// (SwiftUI doesn't hold the place itself while the reader moves it.)
    @MainActor
    fileprivate func contentSizeChanged(from old: CGFloat, to new: CGFloat, in sv: UIScrollView) {
        if abs(new - old) >= 1000 { lastBigResizeAt = Date() }
        guard let hold = trimHold else { return }
        guard Date().timeIntervalSince(trimHoldArmedAt) < 0.5 else {
            trimHold = nil
            return
        }
        guard old - new >= hold.dropping / 2 else { return }
        trimHold = nil
        let inset = sv.adjustedContentInset
        let y = sv.contentOffset.y
        // Their own travel since the mark is a frame or two of it. Any more,
        // and the offset was moved some other way meanwhile — this very
        // drop's place already held, or a scroll — and is left where it is.
        let travelled = y - hold.mark.offset
        guard abs(travelled) <= viewportHeight else {
            finder?.probe?.log("place not held: moved \(Int(travelled))pt since the mark")
            return
        }
        let fromEnd = hold.mark.fromEnd - travelled
        let lowest = -inset.top
        let highest = max(lowest, new + inset.bottom - sv.bounds.height)
        let target = min(max(new - inset.top - fromEnd, lowest), highest)
        ownOffsetWrite { sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: target) }
        lastOffsetY = target
        finder?.probe?.log("place held: \(Int(y))→\(Int(target)) (-\(Int(old - new))pt)")
    }

    /// How far the top of the viewport sits above the end of the content
    /// right now; nil without the scroll view. Compared with eagerTail: more,
    /// and the viewport's top is up in the older rows.
    @MainActor
    func viewportTopFromEnd() -> CGFloat? {
        guard let sv = finder?.scrollView else { return nil }
        return sv.contentSize.height - (sv.contentOffset.y + sv.adjustedContentInset.top)
    }

    /// Move the backing UIScrollView to `y` (clamped to its range) by writing
    /// contentOffset directly. Unlike a SwiftUI scrollTo, a fling in progress
    /// carries on from the new offset instead of stopping dead.
    @MainActor
    func setOffset(_ y: CGFloat) {
        guard let sv = finder?.scrollView else { return }
        let top = -sv.adjustedContentInset.top
        let bottom = max(top, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)
        ownOffsetWrite { sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: min(max(y, top), bottom)) }
    }

    /// Stop a fling where it is (UIKit's documented way: set the offset to the
    /// current one, unanimated). SwiftUI ignores a programmatic scroll while
    /// the list decelerates under UIKit's own momentum.
    @MainActor
    func stopDeceleration() {
        guard let sv = finder?.scrollView, sv.isDecelerating else { return }
        sv.setContentOffset(sv.contentOffset, animated: false)
    }
}

/// The message list's per-pass row bookkeeping — the indexed rows, every
/// row's header/divider flags and the read-receipt anchors — kept across
/// renders (a class box, like ScrollClock, so updating it never re-renders).
///
/// The list observes the whole store, so ANY published change re-renders it:
/// a typing burst, a presence flush, a pet tick. Each pass rebuilt all three
/// over every loaded row — the flags alone are a pass of date parsing and
/// author comparisons — which at 120Hz (8.3ms a frame) is a visible share
/// of the budget once a few hundred rows are loaded. They depend only on the
/// rows and the few store values in `Key`, so they are rebuilt only when one
/// of those changes. `minute` re-derives a header that is time-based (an own
/// reacted message re-shows its avatar once it is 5 minutes old).
private final class RowMemo {
    struct Key: Equatable {
        let version: Int
        let count: Int
        let lastId: String?
        let unreadBoundary: String?
        let selfId: String?
        let receipts: Bool
        let minute: Int
    }

    struct Pass {
        let indexed: [(offset: Int, element: Message)]
        let items: [ChatListItem]
        let flags: [RowFlags]
        let anchors: (latest: Message?, lastRead: Message?)
    }

    /// Whether a row shows its author again by count, and under which row
    /// that was settled (MessageListView.rowFlags).
    struct Repeat {
        let above: String?
        let shows: Bool
    }
    var repeats: [String: Repeat] = [:]

    private var key: Key?
    private var pass = Pass(indexed: [], items: [], flags: [], anchors: (nil, nil))

    func resolve(_ key: Key, rows: [Message],
                 items: () -> [ChatListItem],
                 flags: () -> [RowFlags],
                 anchors: () -> (latest: Message?, lastRead: Message?)) -> Pass {
        if key != self.key {
            self.key = key
            pass = Pass(indexed: Array(rows.enumerated()), items: items(), flags: flags(), anchors: anchors())
        }
        return pass
    }
}

/// A message as ChatList shows it, with the lines that stand above it.
private struct ChatRow: ChatListRow {
    struct Above: Equatable {
        let date: String?
        let unread: Bool
        let header: Bool
    }

    let above: Above
    let data: MessageRowData
    let store: AppStore
    let session: Session

    static func == (a: ChatRow, b: ChatRow) -> Bool { a.above == b.above && a.data == b.data }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let date = above.date { DateDividerView(label: date) }
            if above.unread { UnreadDividerView(themeId: data.themeId) }
            MessageRow(store: store, data: data)
                .equatable()
                .padding(.top, above.header ? 10 : 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        // Each row is a hosting view of its own: what the app hands down from
        // its root (ZekktrisApp) has to be handed on.
        .environmentObject(store)
        .environmentObject(session)
        .environmentObject(store.voice)
        .environment(\.font, .zkSans(15))
        .tint(Theme.accent)
    }
}

/// One row's header and divider decisions for a render pass (see
/// MessageListView.rowFlags).
private struct RowFlags {
    let dateDivider: Bool
    let unreadDivider: Bool
    let header: Bool
}

/// The near-top measurement, with the row count it was taken against (see
/// MessageListView.nearTopRows), and whether the top is within one screen
/// (a page held back during a fling goes in then — see maybeLoadOlder).
private struct NearTopReading: Equatable, Sendable {
    let near: Bool
    let withinScreen: Bool
    let rows: Int
}

/// The message that starts the eager part of the list (see
/// MessageListView.eagerAnchor). `createdAt` keeps the split sensible for the
/// moment between that row disappearing and the anchor being re-pinned.
private struct EagerAnchor: Equatable {
    let id: String
    let createdAt: String
}

/// Where a row sits relative to the chat's viewport.
private enum RowPlacement: Equatable, Sendable {
    /// Intersects the viewport.
    case visible
    /// Within two screens above or below: start loading its media.
    case near
    /// Further, but within five screens: leave its media as it is.
    case far
    /// More than five screens away: its media may be released.
    case distant

    init(frame: CGRect, viewport: CGFloat) {
        // No viewport reading: fail open, so the row's media still loads.
        guard viewport > 0 else {
            self = .near
            return
        }
        if frame.maxY > 0 && frame.minY < viewport {
            self = .visible
        } else if frame.maxY > -2 * viewport && frame.minY < 3 * viewport {
            // Roughly the band a lazy stack would have built, so media starts
            // loading before it is seen.
            self = .near
        } else if frame.maxY > -5 * viewport && frame.minY < 6 * viewport {
            self = .far
        } else {
            self = .distant
        }
    }
}

/// Measures a message row's placement against the chat viewport, in the
/// list's named coordinate space, and hands its media `chatMediaNear`.
///
/// The newest rows are built eagerly (see MessageListView.eagerRowCount).
/// Without this, every photo, encrypted image, encrypted video and voice note
/// in that window would start downloading and decrypting the moment the chat
/// opened, where the lazy list used to load only what was near the screen.
///
/// Hysteresis, so nothing flickers at an edge: a row turns near within two
/// screens and turns back only beyond five. Media that turns far may drop its
/// decoded image (only where that cannot change the row's height) so an
/// eager window that has been scrolled through doesn't pin every bitmap in it.
private struct RowProximity: ViewModifier {
    let space: String
    let messageId: String
    let probe: RenderProbe
    @State private var near = false

    func body(content: Content) -> some View {
        let space = self.space
        content
            .environment(\.chatMediaNear, near)
            .onGeometryChange(for: RowPlacement.self) { @Sendable geo in
                RowPlacement(frame: geo.frame(in: .named(space)),
                             viewport: geo.bounds(of: .named(space))?.height ?? 0)
            } action: { placement in
                switch placement {
                case .visible, .near:
                    if !near { near = true }
                case .distant:
                    if near { near = false }
                case .far:
                    break
                }
                probe.rowPlacement(messageId, visible: placement == .visible)
            }
    }
}

/// `.task(id:)` key for media that waits until its row is near the viewport:
/// re-runs on an E2EE unlock (version) and when the row first comes near.
/// Shared with VoiceMessageView.
struct MediaTaskKey: Equatable {
    let version: Int
    let near: Bool
}

/// Staff-only diagnostics overlay for the message list. Shows the list's live
/// state (refreshed twice a second) and the end of its event timeline, plus
/// probes that each test one thing for real:
///  • Drag — a genuine UIKit scroll of 120pt and back (a finger, minus the
///    finger), with the visible-row count before and after in the timeline.
///  • Bottom — the landing's own scrollTo.
///  • Tint — paints the content container, to show whether the content layer
///    is on screen at all.
///  • Rebuild — recreates the scroll view.
/// "Copy" puts the full readout, with the whole timeline, on the clipboard so
/// it can be pasted into a report.
private struct ChatDiagnosticsHUD: View {
    let snapshot: () -> String
    let copyText: () -> String
    let probes: [(String, () -> Void)]
    @State private var copied = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { _ in
            VStack(alignment: .leading, spacing: 6) {
                Text(snapshot())
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundColor(.green)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    ForEach(Array(probes.enumerated()), id: \.offset) { _, p in
                        probe(p.0, p.1)
                    }
                    probe(copied ? "Copied" : "Copy") {
                        UIPasteboard.general.string = copyText()
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                    }
                }
            }
            .padding(8)
            .background(Color.black.opacity(0.82))
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .padding(8)
        }
    }

    private func probe(_ title: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11, weight: .semibold))
                .foregroundColor(.black)
                .padding(.horizontal, 8).padding(.vertical, 5)
                .background(Color.green)
                .clipShape(RoundedRectangle(cornerRadius: 5))
        }
        .buttonStyle(.plain)
    }
}

/// KVO on the backing UIScrollView's content offset and size, for
/// ScrollClock.offsetChanged and trimHold: inside the very pass that changes
/// them, which no SwiftUI callback is. The observer-method form; UIKit
/// changes both on the main thread, so each call goes to the main-actor
/// clock through MainActor.assumeIsolated.
private final class ScrollViewWatcher: NSObject {
    private weak var clock: ScrollClock?
    private weak var watched: UIScrollView?
    private static let offsetKey = #keyPath(UIScrollView.contentOffset)
    private static let sizeKey = #keyPath(UIScrollView.contentSize)

    init(clock: ScrollClock) {
        self.clock = clock
    }

    @MainActor
    func watch(_ sv: UIScrollView) {
        guard sv !== watched else { return }
        stop()
        sv.addObserver(self, forKeyPath: Self.offsetKey, options: [], context: nil)
        sv.addObserver(self, forKeyPath: Self.sizeKey, options: [.old, .new], context: nil)
        watched = sv
    }

    private func stop() {
        watched?.removeObserver(self, forKeyPath: Self.offsetKey)
        watched?.removeObserver(self, forKeyPath: Self.sizeKey)
    }

    deinit {
        stop()
    }

    override func observeValue(forKeyPath keyPath: String?, of object: Any?,
                               change: [NSKeyValueChangeKey: Any]?,
                               context: UnsafeMutableRawPointer?) {
        guard let sv = object as? UIScrollView else { return }
        if keyPath == Self.offsetKey {
            MainActor.assumeIsolated { clock?.offsetChanged(in: sv) }
            return
        }
        guard let old = (change?[.oldKey] as? NSValue)?.cgSizeValue,
              let new = (change?[.newKey] as? NSValue)?.cgSizeValue,
              old.height != new.height else { return }
        MainActor.assumeIsolated {
            clock?.contentSizeChanged(from: old.height, to: new.height, in: sv)
        }
    }
}

/// Finds the UIScrollView backing the chat's SwiftUI ScrollView and exposes a
/// real scroll of it through the render probe (the overlay's "Drag").
///
/// The old probe set the offset 1pt away and straight back in the same pass,
/// which SwiftUI never observed — so "uikit:ok→0" in earlier readouts proved
/// nothing. This one animates 120pt up with UIKit's own animation and back
/// 0.6s later: continuous offset changes across many frames, the closest code
/// can get to a finger.
///
/// It sits in the ScrollView's background (a sibling of its content, since the
/// content may be exactly what never rendered), so it searches outward: up the
/// superview chain, and at each level for a UIScrollView covering this view's
/// centre.
///
/// It also hands that UIScrollView to the scroll code (ScrollClock.finder) for
/// the few things SwiftUI's ScrollView can't do: stop a fling before the jump
/// button scrolls, read the offset and content size around a page going in,
/// and correct the offset without stopping a fling.
private struct ScrollViewNudger: UIViewRepresentable {
    let probe: RenderProbe
    let clock: ScrollClock
    /// A reader moving down a screen or more among the newest rows, with
    /// older rows above them (ScrollClock.offsetChanged).
    let onDeepAmongNewest: (ScrollClock.TrimMark) -> Void
    /// Paging, held since history was dropped from above the reader, let go
    /// by their finger taking the list back up (ScrollClock.offsetChanged).
    let onPagingReleased: () -> Void

    func makeUIView(context: Context) -> FinderView {
        let v = FinderView()
        v.isUserInteractionEnabled = false
        v.backgroundColor = .clear
        v.probe = probe
        v.clock = clock
        v.onDeepAmongNewest = onDeepAmongNewest
        v.onPagingReleased = onPagingReleased
        clock.finder = v
        return v
    }

    func updateUIView(_ v: FinderView, context: Context) {
        v.probe = probe
        v.clock = clock
        v.onDeepAmongNewest = onDeepAmongNewest
        v.onPagingReleased = onPagingReleased
        clock.finder = v
    }

    final class FinderView: UIView {
        weak var probe: RenderProbe? {
            didSet { probe?.dragUIKit = { [weak self] in self?.drag() ?? "gone" } }
        }
        /// The UIScrollView found last, while it is still in a window. The
        /// search walks the view tree, and the scroll code asks on every page.
        private weak var found: UIScrollView?
        /// Watches each scroll view found (ScrollClock.watch).
        weak var clock: ScrollClock?
        /// Handed over on every update, so they are always the current view's.
        var onDeepAmongNewest: ((ScrollClock.TrimMark) -> Void)?
        var onPagingReleased: (() -> Void)?

        var scrollView: UIScrollView? {
            if let sv = found, sv.window != nil { return sv }
            found = findScrollView()
            if let found { clock?.watch(found) }
            return found
        }

        // Found as soon as it can be, so its content size is watched before
        // anything needs it.
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { _ = scrollView }
        }

        func drag() -> String {
            guard let sv = scrollView else { return "no scrollview" }
            let start = sv.contentOffset
            let top = -sv.adjustedContentInset.top
            sv.setContentOffset(CGPoint(x: start.x, y: max(top, start.y - 120)), animated: true)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak sv] in
                sv?.setContentOffset(start, animated: true)
            }
            return "ok from \(Int(start.y))"
        }

        private func findScrollView() -> UIScrollView? {
            guard let window else { return nil }
            let centre = convert(CGPoint(x: bounds.midX, y: bounds.midY), to: window)
            var ancestor: UIView? = superview
            for _ in 0..<8 {
                guard let a = ancestor else { break }
                if let hit = search(a, centre: centre, in: window) { return hit }
                ancestor = a.superview
            }
            return nil
        }

        private func search(_ v: UIView, centre: CGPoint, in window: UIWindow) -> UIScrollView? {
            if let sv = v as? UIScrollView, !(sv is UITextView),
               sv.convert(sv.bounds, to: window).contains(centre) {
                return sv
            }
            for sub in v.subviews {
                if let hit = search(sub, centre: centre, in: window) { return hit }
            }
            return nil
        }
    }
}

/// Records scroll geometry into the render probe for the diagnostics overlay.
/// Writes to a reference type, so it never re-renders the list it observes.
private struct DiagnosticsGeometry: ViewModifier {
    let probe: RenderProbe
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: [CGFloat].self) { geo in
                [geo.contentOffset.y, geo.contentSize.height, geo.containerSize.height,
                 geo.contentInsets.top, geo.contentInsets.bottom, geo.visibleRect.maxY]
            } action: { _, v in
                probe.geoOffset = v[0]; probe.geoContent = v[1]; probe.geoContainer = v[2]
                probe.geoInsetTop = v[3]; probe.geoInsetBottom = v[4]; probe.geoVisibleMaxY = v[5]
            }
        } else {
            content
        }
    }
}

/// Reports whether a scroll view is at (or within `slop` of) its bottom, on
/// each change of its LIVE scroll geometry (by the backing UIScrollView's own
/// distance; see the transform) rather than from a measurement published
/// from inside the scrolling content.
///
/// Split out as a ViewModifier purely so the availability check can wrap a
/// single modifier: `onScrollGeometryChange` is iOS 18+, and on iOS 17 this is
/// a no-op, leaving MessageListView's content-container reading to drive the
/// gate (and its viewport-height reading the shrink re-pin).
///
/// One reading carries both the gate and the visible height, so a shrink of
/// the visible area arrives WITH the reading from just before it — whether
/// the reader was at the bottom when the composer grew is then a fact, not a
/// guess about which of two callbacks ran first. The offset rides along too,
/// so the action can tell which way the list moved at a crossing: it runs on
/// every scrolled frame (offset and height to the half point), and all it
/// does on most of them is compare.
private struct NearBottomGeometry: ViewModifier {
    let slop: CGFloat
    /// The backing UIScrollView's own distance from its bottom
    /// (ScrollClock.distanceFromBottom); nil until ScrollViewNudger has found
    /// the scroll view.
    let uikitDistance: () -> CGFloat?
    /// The backing UIScrollView's contentOffset.y (nil without one): which way
    /// the list moved between two readings.
    let uikitOffset: () -> CGFloat?
    /// The "at the bottom" reading changed; the second value says whether the
    /// list's offset moved toward the bottom in that reading — false when the
    /// reading turned "at the bottom" because the content shrank above a
    /// reader holding still or moving up (MessageListView.nearBottomReading).
    let onChange: (_ atBottom: Bool, _ movedDown: Bool) -> Void
    /// The visible area shrank by the given points while at the bottom.
    /// Returns whether the list re-pinned to the bottom.
    let onShrinkAtBottom: (CGFloat) -> Bool

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollGeometryChange(for: BottomReading.self) { geo in
                // How far the reader is from the bottom of the scrollable
                // range, by the backing UIScrollView's own measure (content
                // height plus its adjusted bottom inset, less the bottom of its
                // bounds). The scroll geometry calls this on every change of
                // offset, content size, insets or container — when that
                // distance can change — but its own numbers can't be trusted
                // for the distance itself:
                //
                // the slop (nearBottomSlop, 18pt) is a fraction of the
                // composer's bottom inset (~92pt), so taking the inset wrong
                // misses by far more than the tolerance, and which of its
                // fields include that inset is not what the documentation
                // implies. Measured on iOS 26.5 (the diagnostics overlay's "to
                // bottom" line), at the true bottom: the bounds-based measure
                // (content + insets.bottom − offset − container) reads +92, the
                // visibleRect one (content − visibleRect.maxY) −92 — each off
                // by the whole inset, in opposite directions, so the smaller of
                // the two (the gate until build 12) said "at the bottom" until
                // the reader was ~110pt up: the jump button appeared that late,
                // and the gate reopened as late on the way back down. iOS 18
                // wasn't measured. UIScrollView's contentOffset /
                // adjustedContentInset / bounds mean the same on every version,
                // and read 0 there, 500 at 500pt up.
                //
                // Without the scroll view (not found yet: only around the
                // first frames of an open, which lands at the bottom and seeds
                // the gate open), the smaller of the two geometry measures:
                // late to show the button, never stuck showing it.
                let distance = uikitDistance() ?? {
                    let byInsets = (geo.contentSize.height + geo.contentInsets.bottom)
                        - (geo.contentOffset.y + geo.containerSize.height)
                    let byVisible = geo.contentSize.height - geo.visibleRect.maxY
                    return min(byInsets, byVisible)
                }()
                // The offset rides along so the action can tell the reader
                // reaching the bottom from the bottom coming up to them (the
                // reading changes on every scrolled frame as a result; the
                // action's work is a couple of comparisons).
                let offset = uikitOffset() ?? geo.contentOffset.y
                return BottomReading(atBottom: distance <= slop,
                                     visibleHeight: (geo.visibleRect.height * 2).rounded() / 2,
                                     offset: (offset * 2).rounded() / 2)
            } action: { old, new in
                // At the bottom, and the composer (or keyboard, reply bar,
                // chips…) took some of the screen: re-pin. The reading for the
                // shrunk area says "not at the bottom" only because of the
                // shrink itself — the re-pin puts the reader back — so the
                // gate stays open rather than flash the jump button for a
                // frame.
                if old.atBottom, old.visibleHeight > 0,
                   new.visibleHeight < old.visibleHeight - 0.5,
                   onShrinkAtBottom(old.visibleHeight - new.visibleHeight) {
                    return
                }
                if new.atBottom != old.atBottom {
                    onChange(new.atBottom, new.offset > old.offset + 0.25)
                }
            }
        } else {
            content
        }
    }
}

/// NearBottomGeometry's reading: at the bottom, the visible height, and the
/// offset (to the half point).
private struct BottomReading: Equatable {
    let atBottom: Bool
    let visibleHeight: CGFloat
    let offset: CGFloat
}

/// Tracks the scroll phase (iOS 18+; a no-op on iOS 17) into the ScrollClock:
/// a decelerating fling holds older pages back until it settles (see
/// MessageListView.maybeLoadOlder), and the reader dragging the list ends a
/// jump-button pin at once.
private struct ScrollPhaseTracker: ViewModifier {
    let clock: ScrollClock
    /// The list came to rest (or stopped decelerating): a held page may go in.
    let onSettled: () -> Void
    /// The list is idle again after any movement — the reader's drag or fling,
    /// or an animated scroll (MessageListView.listCameToRest).
    let onRest: () -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollPhaseChange { old, new in
                clock.isDecelerating = new == .decelerating
                if new == .interacting { clock.cancelPin() }
                // Animated, and not by us: the system scrolling for the reader
                // (ScrollClock.systemScrollBegan).
                if new == .animating, old != .animating { clock.systemScrollBegan() }
                if old == .decelerating, new != .decelerating { onSettled() }
                if new == .idle, old != .idle { onRest() }
            }
        } else {
            content
        }
    }
}
