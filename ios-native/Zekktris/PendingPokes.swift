import Foundation

// ═══════════════════════════════════════════════════════════════════════════
// Pending pokes — the poke waiting for an answer in each 1:1 DM.
// ═══════════════════════════════════════════════════════════════════════════
//
// A poke used to leave a trace only while this app happened to be connected
// (the live POKE event), and opening the DM wiped even that, so a poke that
// landed while the phone was in a pocket left nothing in the app at all. A
// server with READY features.poke_state keeps it PENDING until it's answered
// — poked back, a live message sent in that DM, or dismissed (×) — on any of
// the user's devices, or for 72 hours: the DM list carries it (`pendingPoke`),
// a new one arrives as POKE, and POKE_STATE says what changed elsewhere
// (looked at, answered, dismissed, a block). AppStore keeps one per DM in
// `pendingPokes`; the rules here are pure so they can be unit-tested
// (ZekktrisTests/PendingPokesTests.swift compiles this file in, as
// project.yml says).
//
// An older server keeps nothing: the entry is made from the live POKE and
// cleared when the DM is opened, as the pill always was.

/// One DM's pending poke: the newest unanswered poke the user got there, how
/// many it stands for (`count`, at most 6 — the server's history buffer) and
/// whether they have all been looked at (`seen`: the DM opened, or its poke
/// list read). Decoded from the DM list's `pendingPoke` (camelCase), read from
/// POKE_STATE's `pending` (snake_case, `init(wire:)`), or made from a live
/// POKE (`PendingPokes.receiving`).
struct PendingPoke: Codable, Hashable {
    /// The poke's id, a snowflake — the same in POKE, POKE_STATE and the DM
    /// list, so one poke heard twice is recognised. "local-…" for one made
    /// from the live event of a server that sends no ids.
    var id: String
    /// poke|heart|wave|like|fire, kept raw so a newer server's variant still
    /// reads (with its own emoji).
    var pokeType: String
    var emoji: String
    var initiatorId: String
    /// When it was sent (ISO-8601).
    var createdAt: String
    var count: Int
    var seen: Bool

    init(id: String, pokeType: String, emoji: String, initiatorId: String,
         createdAt: String, count: Int = 1, seen: Bool = false) {
        self.id = id
        self.pokeType = pokeType
        self.emoji = emoji
        self.initiatorId = initiatorId
        self.createdAt = createdAt
        self.count = count
        self.seen = seen
    }

    private enum CodingKeys: String, CodingKey {
        case id, pokeType, emoji, initiatorId, createdAt, count, seen
    }

    /// Never throws. The DM list is decoded in one piece (Channel is
    /// synthesized Codable), so a `pendingPoke` this build can't read must
    /// not cost the user every conversation: it decodes with an empty id,
    /// which AppStore ignores (`isUsable`).
    init(from decoder: Decoder) throws {
        let c = try? decoder.container(keyedBy: CodingKeys.self)
        id = (try? c?.decode(String.self, forKey: .id)) ?? ""
        pokeType = (try? c?.decode(String.self, forKey: .pokeType)) ?? "poke"
        emoji = (try? c?.decode(String.self, forKey: .emoji)) ?? "👉"
        initiatorId = (try? c?.decode(String.self, forKey: .initiatorId)) ?? ""
        createdAt = (try? c?.decode(String.self, forKey: .createdAt)) ?? ""
        count = max(1, (try? c?.decode(Int.self, forKey: .count)) ?? 1)
        seen = (try? c?.decode(Bool.self, forKey: .seen)) ?? false
    }

    /// POKE_STATE's `pending`, snake_case like POKE. nil without an id.
    init?(wire d: [String: Any]) {
        guard let id = d["id"] as? String, !id.isEmpty else { return nil }
        self.init(id: id,
                  pokeType: (d["poke_type"] as? String) ?? "poke",
                  emoji: (d["emoji"] as? String) ?? "👉",
                  initiatorId: (d["initiator_id"] as? String) ?? "",
                  createdAt: (d["created_at"] as? String) ?? "",
                  count: max(1, (d["count"] as? Int) ?? 1),
                  seen: (d["seen"] as? Bool) ?? false)
    }

    /// Read well enough to show: it has an id.
    var isUsable: Bool { !id.isEmpty }

    /// Past the server's window (PendingPokes.pendingHours). The DM list
    /// stops carrying it then; an app left open for days drops it itself.
    /// A time that can't be read never expires it.
    func isExpired(at now: Date) -> Bool {
        guard let sent = PendingPokes.date(createdAt) else { return false }
        return now.timeIntervalSince(sent) > PendingPokes.pendingHours * 3600
    }
}

/// The rules for keeping AppStore.pendingPokes in step with the server.
enum PendingPokes {
    /// How long an unanswered poke stays pending (the server's
    /// POKE_PENDING_HOURS).
    static let pendingHours: Double = 72
    /// The most pokes one entry stands for (the server keeps the newest 6 per
    /// DM and recipient).
    static let maxCount = 6

    /// A live POKE from the other person, as an entry. `id` / `createdAt`
    /// are absent from servers without features.poke_state: such a poke gets
    /// a local id (never mistaken for a snowflake) and the time it arrived.
    static func incoming(id: String?, pokeType: String, emoji: String, initiatorId: String,
                         createdAt: String?, now: Date) -> PendingPoke {
        PendingPoke(id: (id?.isEmpty == false ? id : nil) ?? "local-\(UUID().uuidString)",
                    pokeType: pokeType, emoji: emoji, initiatorId: initiatorId,
                    createdAt: (createdAt?.isEmpty == false ? createdAt : nil) ?? iso(now),
                    count: 1, seen: false)
    }

    /// The DM's entry once a live POKE from the other person (`poke`, from
    /// `incoming`) lands on `current`:
    /// - the same poke again (the DM list or POKE_STATE already brought it):
    ///   unchanged;
    /// - an older poke delivered late: the newer one stays;
    /// - otherwise the new poke, unseen, counting the ones still waiting
    ///   before it (an expired entry no longer counts).
    static func receiving(_ current: PendingPoke?, _ poke: PendingPoke, now: Date) -> PendingPoke {
        guard let current, current.isUsable, !current.isExpired(at: now) else { return poke }
        if current.id == poke.id { return current }
        if isNewer(current.id, than: poke.id) { return current }
        var next = poke
        next.count = min(maxCount, current.count + 1)
        next.seen = false
        return next
    }

    /// The DM's entry after POKE_STATE (`state` nil: nothing pending there
    /// any more — answered, dismissed, or a block). The server read it just
    /// before sending, so it wins, except over a newer poke this device
    /// already has (a state read a moment before that poke was stored).
    static func applyingState(_ current: PendingPoke?, _ state: PendingPoke?) -> PendingPoke? {
        guard let state else { return nil }
        if let current, isNewer(current.id, than: state.id) { return current }
        return state
    }

    /// The map after a DM-list fetch. `fetched` is what the list carried, by
    /// channel id; `changedSince` the DMs whose entry a live event or one of
    /// our own actions changed after the fetch was sent (their answer is
    /// newer than the list's, so they keep it). `authoritative`: the server
    /// keeps pending pokes (READY features.poke_state), so a DM the list
    /// carries none for has none. Without that word nothing is removed: an
    /// older server sends no pending state at all, and the entries made from
    /// its live pokes would vanish on every reload. A fetched entry older
    /// than the one held (a poke that landed while the list was read) never
    /// replaces it.
    static func hydrated(_ current: [String: PendingPoke], fetched: [String: PendingPoke],
                         authoritative: Bool, changedSince: Set<String>) -> [String: PendingPoke] {
        var next = current
        for (channelId, poke) in fetched where poke.isUsable && !changedSince.contains(channelId) {
            if let held = current[channelId], isNewer(held.id, than: poke.id) { continue }
            next[channelId] = poke
        }
        if authoritative {
            for channelId in current.keys
            where fetched[channelId]?.isUsable != true && !changedSince.contains(channelId) {
                next[channelId] = nil
            }
        }
        return next
    }

    /// How long after a poke was sent the server may not have stored it yet
    /// (it sends POKE just BEFORE it stores the poke): a mark-seen in that
    /// moment marks nothing there. Twice the POKE handler's own one-second
    /// wait, for a device clock a moment behind the server's.
    static let storeGraceSeconds: TimeInterval = 2

    /// Sent less than storeGraceSeconds before `now`, by the time it carries
    /// (the server's clock) — or "later" than now, a device clock behind the
    /// server's. A time that can't be read counts as long ago.
    static func isJustSent(_ poke: PendingPoke, now: Date) -> Bool {
        guard let sent = date(poke.createdAt) else { return false }
        return now.timeIntervalSince(sent) < storeGraceSeconds
    }

    /// How recent a poke a DM-list fetch took away has to be for its
    /// delivered notification to stay (droppedByFetch). Wider than
    /// storeGraceSeconds: it covers a list read before a brand-new poke was
    /// stored, whose push has only just been shown — and a few seconds of
    /// clock difference.
    static let droppedNotificationGraceSeconds: TimeInterval = 30

    /// The DMs whose poke a DM-list fetch took away (`current` → `next`):
    /// answered or dismissed on another device while this one couldn't hear
    /// POKE_STATE, or past its window — so its delivered notification goes
    /// too. Not one sent within droppedNotificationGraceSeconds: a list read
    /// a moment before the server stored a new poke drops it wrongly, and
    /// that poke's notification is the one the user is about to look at.
    static func droppedByFetch(_ current: [String: PendingPoke], _ next: [String: PendingPoke],
                               now: Date) -> [String] {
        current.compactMap { channelId, poke -> String? in
            guard next[channelId] == nil else { return nil }
            if let sent = date(poke.createdAt),
               now.timeIntervalSince(sent) < droppedNotificationGraceSeconds { return nil }
            return channelId
        }.sorted()
    }

    /// Newest first: by snowflake when both are ids, else by time sent.
    static func newestFirst(_ a: PendingPoke, _ b: PendingPoke) -> Bool {
        if let x = UInt64(a.id), let y = UInt64(b.id) { return x > y }
        return (date(a.createdAt) ?? .distantPast) > (date(b.createdAt) ?? .distantPast)
    }

    /// True when both are snowflakes and `a` is the later one. A local id
    /// (an older server's live poke) is never "newer": a poke that reached
    /// us later is always the latest one there.
    static func isNewer(_ a: String, than b: String) -> Bool {
        guard let x = UInt64(a), let y = UInt64(b) else { return false }
        return x > y
    }

    /// "just now", "4m", "2h", "3d" — how long ago, for the strip, the bar
    /// and the poke history. Empty when the time can't be read.
    static func ago(_ iso: String, now: Date) -> String {
        guard let then = date(iso) else { return "" }
        let s = max(0, Int(now.timeIntervalSince(then)))
        if s < 45 { return "just now" }
        if s < 3600 { return "\(max(1, s / 60))m" }
        if s < 86400 { return "\(s / 3600)h" }
        return "\(s / 86400)d"
    }

    /// An ISO-8601 time, with or without fractional seconds (the server
    /// sends `toISOString()`, with milliseconds).
    static func date(_ iso: String) -> Date? {
        guard !iso.isEmpty else { return nil }
        if let d = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(iso) { return d }
        return try? Date.ISO8601FormatStyle().parse(iso)
    }

    /// A time as the server writes it.
    static func iso(_ date: Date) -> String {
        date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }
}
