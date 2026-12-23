import AppIntents
import os

/// Console.app: subsystem `com.zekktris.native.watchkitapp.appintents`. Which
/// step ran and how it ended — counts and outcome codes, never a name or the
/// message (the same goes for the SiriBreadcrumbs each step leaves for the
/// watch app's Siri status screen).
private let appIntentLog = Logger(subsystem: "com.zekktris.native.watchkitapp.appintents", category: "siri")

/// Sending a DM from the wrist by voice, as an APP INTENT — the SECOND path.
///
/// THE PROVEN PATH IS SiriKit (ZekktrisWatchIntents, INSendMessageIntent):
/// "Send a Zekktris message to <name>" sent from the wrist on the Sep 25 2026
/// build (TestFlight 60), with Siri asking "What do you want to say to
/// <name>?". Never remove that extension or the AppIntentVocabulary.plist:
/// 1f28b991 did, on the belief that watch Siri no longer routes to SiriKit,
/// and nothing sent from the wrist until it was reverted (88b701c2). SiriKit
/// messaging is not deprecated on watchOS, and it is the only documented way
/// for Siri to send a message through a third-party app there.
///
/// This App Intent is what other word orders ("…to <name> on Zekktris") would
/// need, through its App Shortcut phrases. It has never been seen to send on
/// the wrist: a phrase with a name in it needs Siri's index of names (see
/// perform), and whether watch Siri reads App Shortcuts declared only in an
/// extension is undocumented. It asks "What do you want to say?" (no name),
/// which tells the two paths apart on the wrist.
///
/// Lives in the ZekktrisWatchAppIntents EXTENSION, not the watch app: from the
/// app, Siri could match and fill this intent but never run it (see
/// ZekktrisWatchAppIntentsExtension).
struct WatchSendMessageAppIntent: AppIntent {
    static var title: LocalizedStringResource = "Send a Message"
    static var description = IntentDescription("Send a Zekktris direct message.")
    /// Sends from the intent itself — no app launch, which is the whole point.
    static var openAppWhenRun = false

    @Parameter(title: "To", requestValueDialog: "Who do you want to message?")
    var recipient: WatchSiriPeer

    @Parameter(title: "Message", requestValueDialog: "What do you want to say?")
    var message: String

    init() {}
    init(recipient: WatchSiriPeer, message: String) {
        self.recipient = recipient
        self.message = message
    }

    static var parameterSummary: some ParameterSummary {
        Summary("Send \(\.$message) to \(\.$recipient)")
    }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        func outcome(_ code: String) {
            appIntentLog.info("perform: \(code, privacy: .public)")
            SiriBreadcrumbs.record(.appIntent, "perform", code)
        }
        // First, so the trail shows Siri got this far even if a step below
        // hangs or the process is ended.
        outcome("start")
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            outcome("empty")
            return .result(dialog: "There was nothing to send.")
        }
        // The intent token, then the access token (see WatchWidgetBridge.perform).
        let authorizations = WatchWidgetBridge.authorizations()
        guard !authorizations.isEmpty, let base = WatchWidgetBridge.baseURL(), !base.isEmpty else {
            // The watch only has credentials once the phone app has run and
            // synced them, so this is "open Zekktris on your phone", not an error.
            outcome("no-credentials")
            return .result(dialog: "Open Zekktris on your iPhone first, then try again.")
        }
        guard let dm = WatchWidgetBridge.siriDMs().first(where: { $0.id == recipient.channelId }) else {
            outcome("no-conversation")
            return .result(dialog: "I couldn't find that conversation.")
        }
        // One of the 12 most recent DMs, which the phone relays as poke
        // targets, rather than one known only from the directory.
        let relayed = WatchWidgetBridge.dms().contains { $0.id == dm.id }
        // An encrypted DM without a key must fail, never fall back to plaintext.
        guard let encrypted = dm.e2ee else {
            outcome("unknown-encryption")
            return .result(dialog: "Open Zekktris on your watch once, then try again.")
        }
        let key = encrypted ? WatchWidgetBridge.e2eeKey(forChannel: dm.id) : nil
        if encrypted, key == nil {
            // Keys come only from the phone, and only for the poke targets.
            // For one of those the key was locked on the phone; opening the
            // chat there unlocks it and sends it over. A DM known only from
            // the directory never gets a key here, so sending it from the
            // phone is the only honest answer.
            outcome(relayed ? "locked-recent" : "locked-directory")
            return .result(dialog: relayed
                ? "Open that chat in Zekktris on your iPhone, then try again."
                : "That chat is encrypted. Send it from Zekktris on your iPhone.")
        }
        // A name Siri kept from an older index that today's names no longer
        // include: a nickname the user has since moved to someone else, a
        // first name that is now someone else's. Siri's index is rebuilt only
        // after a send through this path, so it can lag; each id carries a
        // hash of its name (WatchSiriNames.entryId), so such an entity no
        // longer matches any current one, though it still names a DM.
        let groups = WatchSiriPeerQuery.groups()
        let current = WatchSiriNames.isCurrent(recipient.id, in: groups)
        // An older DM, or a name that isn't current, is read back by its full
        // name before anything goes. An older DM was picked from a couple of
        // hundred names rather than the dozen messaged lately — by a bare
        // first name or a one-word account name, or by a "who?" answer
        // fuzzy-matched against all of them — and this path has no other
        // confirmation, so a wrong pick would go out silently. "No" ends the
        // intent without sending.
        let fullName = dm.contactName ?? dm.name
        if WatchSiriNames.needsConfirmation(entityId: recipient.id, relayed: relayed, groups: groups) {
            // Logged before the question: a "No" ends perform by throwing.
            SiriBreadcrumbs.record(.appIntent, "perform", current ? "confirming" : "confirming-stale-name")
            try await confirm("Send it to \(fullName)?")
        }
        let answer = await WatchPokeAPI.sendMessageAnswer(
            baseURL: base, authorizations: authorizations, channelId: dm.id,
            content: text, e2ee: encrypted, e2eeKey: key,
        )
        let ok = answer == .sent
        outcome(ok ? (encrypted ? "sent-encrypted" : "sent") : answer.code)
        if ok {
            // Names spoken INSIDE a phrase ("…to wifey on Zekktris") are
            // matched against an index Siri holds, refreshed only when told —
            // and the provider lives in this extension, so this is the only
            // place it can be told. ONLY after a send that went through: once
            // the index has names, the phrase "Send a Zekktris message to
            // <name>" can match here instead of reaching SiriKit, the wrist's
            // proven path. A send that went all the way through this path is
            // the proof that taking it over is safe on this watch. Before
            // that, a failed run (no credentials, a refusal, a "No") left an
            // index behind and could have moved the proven wording onto a path
            // that had just failed. A phrase without a name never depends on
            // the index: Siri asks who, and the answer goes through
            // entities(matching:) below.
            ZekktrisWatchShortcuts.updateAppShortcutParameters()
            SiriBreadcrumbs.markIndexRefreshed()
        }
        // The name that was said, unless it no longer names this person.
        return .result(dialog: ok ? "Sent to \(current ? recipient.name : fullName)." : "That didn't send.")
    }

    /// Asks before anything is sent. "No" throws, which ends the intent.
    private func confirm(_ question: IntentDialog) async throws {
        if #available(watchOS 11.0, *) {
            try await requestConfirmation(actionName: .send, dialog: question)
        } else {
            try await confirmOnWatchOS10(question)
        }
    }

    @diagnose(DeprecatedDeclaration, as: ignored, reason: "watchOS 10 has no other way to ask in our own words")
    private func confirmOnWatchOS10(_ question: IntentDialog) async throws {
        try await requestConfirmation(result: .result(dialog: question), confirmationActionName: .send)
    }
}

/// A DM the watch can send to. Backed by the App Group: the list the poke
/// complication reads plus the Siri directory of every other 1:1 DM
/// (WatchWidgetBridge.siriDMs), so the answer to "who?" can be anyone the
/// phone knows about. The names that can be said inside a phrase are the most
/// recent ones only (see suggestedEntities).
///
/// CONTACT LINKING. The phone relays the name on the linked Contacts card with
/// each DM, and that name is what this presents when there is one — because a
/// name spoken INSIDE a phrase ("message Sam Rivera on Zekktris") is matched
/// against an index built from these titles, not by asking the app. An account
/// name Siri has never been told about cannot be recognised there, which is the
/// whole reason contact linking exists on the phone.
///
/// A DM can be published under several names (see WatchSiriNames.groups): the
/// card name, the Zekktris name when a linked card's differs, and — only when
/// unambiguous — a first name and the user's nickname for them. Each name's id
/// is the channel id, the kind of name and a hash of the name
/// (WatchSiriNames.entryId); `channelId` strips the rest back off.
struct WatchSiriPeer: AppEntity, Identifiable {
    /// Entity id: the DM channel id, the kind of name and a hash of it.
    let id: String
    /// What Siri says and matches — the linked card name, or the display name.
    let name: String

    /// The DM this refers to, whichever of the names was spoken.
    var channelId: String { WatchSiriNames.channelId(of: id) }

    static var typeDisplayRepresentation = TypeDisplayRepresentation(name: "Person")
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
    static var defaultQuery = WatchSiriPeerQuery()
}

/// `EntityStringQuery`, not a plain `EntityQuery`: the string form is what Siri
/// calls with a spoken name, and it is where the loose matching lives. Exact
/// display names would mean saying the account name exactly. SiriMatching is
/// the ranking the iPhone extensions use too (a length-aware fuzzy floor so
/// "Mom" can't land on "Tom"), over the names WatchSiriNames.matchNames
/// gives: linked contact name, nickname, display name, username. The
/// nickname is the watch's own addition — the iPhone's extensions rank the
/// other three, and the phone's Siri learns nicknames from its donations.
struct WatchSiriPeerQuery: EntityStringQuery {
    func entities(for identifiers: [String]) async throws -> [WatchSiriPeer] {
        Self.all().filter { identifiers.contains($0.id) }
    }

    /// Searches EVERY 1:1 DM (WatchWidgetBridge.siriDMs), not only the ones
    /// offered in `suggestedEntities`: the answer to "Who do you want to
    /// message?" comes here. `entities(for:)` covers them all as well.
    func entities(matching string: String) async throws -> [WatchSiriPeer] {
        let dms = WatchWidgetBridge.siriDMs()
        let candidates = dms.map { SiriCandidate(id: $0.id, names: WatchSiriNames.matchNames(Self.source($0))) }
        let ranked = SiriMatching.rank(heard: string, in: candidates)
        let byChannel = Dictionary(grouping: Self.all(), by: \.channelId)
        // The card-named entry first, which is the one `all()` puts first.
        let hits = ranked.compactMap { byChannel[$0.id]?.first }
        // How long the heard name was and how many it matched — not the name.
        appIntentLog.info("matching: heard \(string.count, privacy: .public) chars of \(dms.count, privacy: .public) DMs, \(hits.count, privacy: .public) hits")
        SiriBreadcrumbs.record(.appIntent, "matching", "heard \(string.count) chars, \(hits.count) of \(dms.count)")
        return hits
    }

    func suggestedEntities() async throws -> [WatchSiriPeer] {
        let list = Self.suggested()
        appIntentLog.info("suggested: \(list.count, privacy: .public) names")
        SiriBreadcrumbs.record(.appIntent, "suggested", "\(list.count) names")
        return list
    }

    /// How many entities Siri's phrase index is offered. Apple allows about
    /// 1000 App Shortcut phrases per locale, and a phrase that names the
    /// recipient counts once for every suggested entity — 9 of them do (see
    /// ZekktrisWatchShortcuts), so 9 x 70 = 630 plus the 3 without a name:
    /// well short of the limit however long the directory gets. The poke
    /// targets always fit (12, at most 4 names each). Change this with the
    /// phrase list.
    static let suggestionLimit = 70

    /// Every DM under every name it goes by, for `entities(for:)` and
    /// `entities(matching:)`.
    static func all() -> [WatchSiriPeer] { groups().flatMap { $0.entries.map(peer) } }

    /// What Siri's index is given (WatchSiriNames.suggested).
    static func suggested() -> [WatchSiriPeer] {
        WatchSiriNames.suggested(groups(), limit: suggestionLimit).map(peer)
    }

    /// One group per DM, in `siriDMs()` order: the poke targets, then the
    /// rest of the directory, newest first (WatchSiriNames.groups).
    static func groups() -> [WatchSiriNames.Group] {
        let targets = WatchWidgetBridge.dms()
        let dms = WatchWidgetBridge.siriDMs(targets: targets)
        return WatchSiriNames.groups(targets: targets.map(source), all: dms.map(source))
    }

    static func source(_ dm: WatchWidgetDM) -> WatchSiriNames.Source {
        WatchSiriNames.Source(
            id: dm.id, name: dm.name, contactName: dm.contactName,
            nickname: dm.nickname, username: dm.username,
        )
    }

    private static func peer(_ entry: WatchSiriNames.Entry) -> WatchSiriPeer {
        WatchSiriPeer(id: entry.id, name: entry.name)
    }
}

/// The spoken phrases. Declared in the App Intents extension, beside the intent
/// they invoke — an App Intents extension may own its App Shortcuts, and there
/// must be only one provider per app, so the watch app itself declares none.
///
/// Every phrase has to contain `\(.applicationName)`, exactly once — that is
/// the framework's rule, and it is also what makes "with Zekktris" the thing
/// that routes a plain "send a message" to us instead of to Messages.
///
/// The wrist matches these EXACTLY, so a word order that isn't listed can't
/// match. None of the phrases with a name has been seen to match on the wrist
/// yet (see WatchSendMessageAppIntent); "Send a Zekktris message to <name>"
/// reaches SiriKit there. Keep this list the same as the iPhone's
/// (ZekktrisShortcuts).
struct ZekktrisWatchShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: WatchSendMessageAppIntent(),
            phrases: [
                // The wrist's versions of the iPhone's example phrases. The
                // NAME can be spoken inline because the recipient is an
                // AppEntity and its suggested values are indexed (see
                // WatchSiriPeerQuery.suggestedEntities, and the refresh in
                // perform); what cannot be inlined is the message body — App
                // Shortcuts allow one parameter per phrase and only for
                // enumerable types — so Siri asks "what do you want to say?"
                // after it has the person.
                "Send a \(.applicationName) message to \(\.$recipient)",
                "Send a message to \(\.$recipient) on \(.applicationName)",
                "Message \(\.$recipient) on \(.applicationName)",
                "Tell \(\.$recipient) something on \(.applicationName)",
                "Send a message on \(.applicationName) to \(\.$recipient)",
                "Send a message to \(.applicationName) to \(\.$recipient)",
                "Send \(\.$recipient) a message on \(.applicationName)",
                "Send a message to \(\.$recipient) with \(.applicationName)",
                "Message \(\.$recipient) with \(.applicationName)",
                // And without a name, for "send a message" then being asked who.
                "Send a message with \(.applicationName)",
                "Send a \(.applicationName) message",
                "Send a message on \(.applicationName)",
            ],
            shortTitle: "Send a Message",
            systemImageName: "bubble.left.and.bubble.right.fill",
        )
    }
}
