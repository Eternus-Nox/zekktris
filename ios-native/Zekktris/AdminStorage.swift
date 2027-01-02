import Foundation
import Observation

// Admin → Storage: what the server answers, what the page says, and in which
// order answers count. No views in here: it is compiled into the test bundle
// too (AdminStorageTests). The website's is apps/web/src/lib/adminStorage.ts.

// MARK: What the server answers

/// Every answer also tells how old its numbers are. An older server measures
/// each time it is asked, and sends neither.
protocol StorageMeasured {
    /// nil: never yet.
    var measuredAt: String? { get }
    var measuring: Bool? { get }
}

/// One page of a list.
protocol StoragePage: StorageMeasured {
    associatedtype Row: Identifiable where Row.ID == String
    var page: Int { get }
    var pageSize: Int { get }
    var total: Int { get }
    var rows: [Row] { get }
}

struct StorageOverview: Codable, StorageMeasured {
    struct Amount: Codable { let bytes: Int; let files: Int }
    struct OnDisk: Codable {
        let totalBytes: Int; let totalCount: Int
        let unusedBytes: Int; let unusedCount: Int
        /// By StorageKind; together they are the total.
        var kinds: [String: Amount]?
    }
    struct Storage: Codable { let onDisk: OnDisk }
    let storage: Storage
    var measuredAt: String?
    var measuring: Bool?
}

/// One server or person.
struct StorageWeight: Codable, Identifiable {
    let id: String
    var name: String
    /// People only.
    var handle: String?
    var imageUrl: String?
    /// Servers only.
    var members: Int?
    var isBot: Bool?
    var bytes = 0
    var files = 0
    var lastActiveAt: String?
    /// Messages of the last 30 days.
    var messages30d = 0
    /// Deleted, but files are still on the disk.
    var gone = false
}

struct StorageWeights: Codable, StoragePage {
    let page: Int
    let pageSize: Int
    /// Rows, bytes and files of all that fits the search.
    let total: Int
    let bytes: Int
    let files: Int
    /// The heaviest of all, whatever is searched for.
    let largestBytes: Int
    let rows: [StorageWeight]
    var measuredAt: String?
    var measuring: Bool?
}

struct StorageItem: Codable, Identifiable {
    let id: String
    var filename: String?
    var format: String?
    var compressed: Bool?
    var category: String
    var sizeBytes: Int
    var mtimeMs: Double?
    var referenced: Bool
}

struct StorageListing: Codable, StoragePage {
    let items: [StorageItem]
    let page: Int
    let pageSize: Int
    let total: Int
    /// Of what fits the filters.
    let filteredBytes: Int
    /// Of the whole instance, whatever the filters.
    let unusedBytes: Int
    let unusedCount: Int
    /// By StorageKind, of the server or person asked for.
    let categoryCounts: [String: Int]
    var measuredAt: String?
    var measuring: Bool?

    var rows: [StorageItem] { items }
}

struct StorageGcResult: Codable { let scanned: Int; let deleted: Int }
struct StorageCompression: Codable { let changed: Bool; let beforeBytes: Int; let afterBytes: Int }

// MARK: What is asked for

enum StorageWeightSort: String, CaseIterable {
    case largest, smallest, active, quiet

    var label: String {
        switch self {
        case .largest: return "Largest first"
        case .smallest: return "Smallest first"
        case .active: return "Most active"
        case .quiet: return "Longest quiet"
        }
    }
}

enum StorageFileSort: String, CaseIterable {
    case size, smallest, recent

    var label: String {
        switch self {
        case .size: return "Largest first"
        case .smallest: return "Smallest first"
        case .recent: return "Newest first"
        }
    }
}

enum StorageKind: String, CaseIterable {
    case attachment, avatar, banner, emoji, sticker, other, unused

    /// On the chips above the files, and on a file.
    var label: String {
        switch self {
        case .attachment: return "Attachments"
        case .avatar: return "Avatars"
        case .banner: return "Banners"
        case .emoji: return "Emoji"
        case .sticker: return "Stickers"
        case .other: return "Other"
        case .unused: return "Unused"
        }
    }

    /// In the overview, where unused files have a number of their own.
    fileprivate var overviewName: String? {
        switch self {
        case .attachment: return "Message files"
        case .avatar: return "Avatars"
        case .banner: return "Banners"
        case .emoji: return "Custom emojis"
        case .sticker: return "Stickers"
        case .other: return "Other pictures"
        case .unused: return nil
        }
    }
}

enum StorageSide: String { case servers, users }

struct StorageWeightQuery: Equatable {
    let of: StorageSide
    var sort = StorageWeightSort.largest
    var search = ""
}

struct StorageFileQuery: Equatable {
    /// Whose files are shown.
    struct Owner: Equatable {
        let of: StorageSide
        let id: String
        let name: String
    }
    var owner: Owner?
    /// nil: all.
    var kind: StorageKind?
    var sort = StorageFileSort.size
    var search = ""

    /// Everything of this one: a kind or a name looked for before would hide
    /// some of it.
    func all(of owner: Owner) -> StorageFileQuery { StorageFileQuery(owner: owner, sort: sort) }
}

// MARK: What the page says

enum StorageText {
    private static let english = Locale(identifier: "en_US")

    static func number(_ n: Int) -> String { n.formatted(.number.locale(english)) }

    /// "1 file", "1,204 files"
    static func counted(_ n: Int, _ one: String) -> String { "\(number(n)) \(one)\(n == 1 ? "" : "s")" }

    static func bytes(_ n: Int) -> String { TransferText.bytes(Int64(n)) }

    /// What lies on the disk, by kind: only what is there.
    static func kinds(_ kinds: [String: StorageOverview.Amount]) -> [(name: String, value: String)] {
        StorageKind.allCases.compactMap { kind in
            guard let name = kind.overviewName, let amount = kinds[kind.rawValue], amount.files > 0 else { return nil }
            return (name, "\(number(amount.files)) · \(bytes(amount.bytes))")
        }
    }

    /// The number on a chip above the files. "All" is their sum: one server's
    /// or person's, if one is chosen.
    static func files(of kind: StorageKind?, in counts: [String: Int]) -> Int {
        guard let kind else { return counts.values.reduce(0, +) }
        return counts[kind.rawValue] ?? 0
    }

    static func date(_ iso: String?) -> Date? {
        guard let iso else { return nil }
        return (try? Date(iso, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(iso, strategy: .iso8601))
    }

    private static let spans: [(seconds: TimeInterval, name: String)] = [
        (365 * 86_400, "year"), (30 * 86_400, "month"), (86_400, "day"), (3_600, "hour"), (60, "minute"),
    ]

    /// "5 minutes ago". A clock that runs ahead of the server's says "just now".
    static func ago(_ date: Date, now: Date) -> String {
        let past = now.timeIntervalSince(date)
        guard let span = spans.first(where: { past >= $0.seconds }) else { return "just now" }
        return counted(Int(past / span.seconds), span.name) + " ago"
    }

    static func measured(_ status: StorageMeasurement, now: Date) -> String {
        date(status.measuredAt).map { "Measured \(ago($0, now: now))" } ?? "Not measured yet"
    }

    /// Behind the name: "@sam", or "12 members".
    static func who(_ row: StorageWeight) -> String? {
        if let handle = row.handle, !handle.isEmpty { return handle.hasPrefix("@") ? handle : "@" + handle }
        return row.gone ? nil : row.members.map { counted($0, "member") }
    }

    /// Under the bar. `isMeasured`: before the first measurement nobody knows
    /// the files, and the messages are counted together with them.
    static func about(_ row: StorageWeight, isMeasured: Bool, now: Date) -> String {
        var parts = isMeasured ? [counted(row.files, "file")] : []
        if !row.gone {
            parts.append(date(row.lastActiveAt).map { "active \(ago($0, now: now))" } ?? "never active")
            if isMeasured { parts.append("\(counted(row.messages30d, "message")) in 30 days") }
        }
        return parts.joined(separator: " · ")
    }

    /// How much of the bar is full. Little is still to be seen, nothing isn't.
    static func share(_ bytes: Int, of largest: Int) -> Double {
        guard bytes > 0, largest > 0 else { return 0 }
        return min(1, max(0.01, Double(bytes) / Double(largest)))
    }

    /// Newer uploads sit under a random key, so the server sends
    /// "<key>/<name>": only the name means anything to a reader. It keeps to
    /// itself what somebody sent in a direct chat, and says so only where one
    /// person's files are listed.
    static func name(of item: StorageItem, owner: StorageFileQuery.Owner?) -> String {
        guard let full = item.filename, !full.isEmpty else {
            return owner?.of == .users ? "File from a direct chat" : "(unnamed)"
        }
        let name = full.split(separator: "/").last.map(String.init)
        return name ?? full
    }

    static func deleteQuestion(_ item: StorageItem, owner: StorageFileQuery.Owner?) -> String {
        item.filename?.isEmpty == false ? "Delete “\(name(of: item, owner: owner))”?" : "Delete this file?"
    }

    static func deleteWarning(_ item: StorageItem) -> String {
        item.referenced ? "It is still in use. Where it is shown it will be missing." : "Nothing uses it."
    }

    static func compressed(_ result: StorageCompression) -> String {
        guard result.changed else { return "Already as small as it gets" }
        return "Saved \(bytes(result.beforeBytes - result.afterBytes)): \(bytes(result.beforeBytes)) is now \(bytes(result.afterBytes))"
    }
}

// MARK: Which answers count

/// Answers don't always come in the order of their questions. One counts only
/// if none to a later question was taken before it.
struct AnswerOrder {
    private var asked = 0
    private var taken = 0

    /// Asks: keep the number for the answer.
    mutating func ask() -> Int {
        asked += 1
        return asked
    }

    /// Whether to take the answer to this question.
    mutating func take(_ question: Int) -> Bool {
        guard question >= taken else { return false }
        taken = question
        return true
    }

    /// Whether nothing was asked since.
    func isLast(_ question: Int) -> Bool { question == asked }
}

struct StorageMeasurement: Equatable {
    var measuredAt: String?
    var measuring: Bool

    /// Whether the numbers are from a later measurement than `before`.
    func isNewer(than before: StorageMeasurement) -> Bool {
        guard let now = StorageText.date(measuredAt) else { return false }
        return StorageText.date(before.measuredAt).map { now > $0 } ?? true
    }
}

/// How old the numbers are, and whether the server measures again right now.
@MainActor @Observable
final class StorageMeter {
    /// nil: no answer yet, or a server that doesn't say.
    private(set) var status: StorageMeasurement?
    /// Goes up when there are new numbers: what is shown is asked for again.
    private(set) var version = 0
    private var order = AnswerOrder()
    /// The newest that came, for which the page was loaded.
    private var newest: StorageMeasurement?

    /// Before a question: keep the number for its answer.
    func ask() -> Int { order.ask() }

    func note(_ question: Int, _ answer: some StorageMeasured) {
        guard let measuring = answer.measuring, order.take(question) else { return }
        let now = StorageMeasurement(measuredAt: answer.measuredAt, measuring: measuring)
        status = now
        guard let newest else { return newest = now }
        guard now.isNewer(than: newest) else { return }
        self.newest = now
        version += 1
    }

    /// Somebody asked for new numbers, or that failed. What was asked before
    /// this doesn't know of it yet.
    func say(measuring: Bool) {
        _ = order.take(order.ask())
        status = StorageMeasurement(measuredAt: status?.measuredAt, measuring: measuring)
    }
}

enum StoragePages {
    enum Wanted { case all, more }

    /// Which pages to ask for. With "Show more" the last open one comes along
    /// again: whoever left the front of the list meanwhile moved the others
    /// up, and the one between the two pages would be in neither.
    static func toAsk(open: Int, _ wanted: Wanted) -> ClosedRange<Int> {
        wanted == .more ? max(1, open)...(open + 1) : 1...max(1, open)
    }

    /// The rows of all pages. While numbers change, a row can slip onto the
    /// next page: it is listed once.
    static func rows<Page: StoragePage>(of pages: [Page]) -> [Page.Row] {
        var seen = Set<String>()
        return pages.flatMap(\.rows).filter { seen.insert($0.id).inserted }
    }

    static func hasMore<Page: StoragePage>(_ pages: [Page]) -> Bool {
        guard let last = pages.last else { return false }
        return !last.rows.isEmpty && last.page * last.pageSize < last.total
    }
}

/// A list that grows by "Show more". What is on the screen stays there until
/// the answer to the newest question is in.
@MainActor @Observable
final class StorageList<Query: Equatable, Page: StoragePage> {
    private(set) var query: Query
    private(set) var pages: [Page] = []
    /// What the pages answer.
    private var answered: Query
    private(set) var loading: StoragePages.Wanted?
    /// What came to nothing, and why.
    private(set) var problem: (of: StoragePages.Wanted, error: any Error)?
    private var order = AnswerOrder()
    private let fetch: @MainActor (Query, Int) async throws -> Page

    init(_ query: Query, fetch: @escaping @MainActor (Query, Int) async throws -> Page) {
        self.query = query
        answered = query
        self.fetch = fetch
    }

    var rows: [Page.Row] { StoragePages.rows(of: pages) }
    /// The rows are those of an earlier question.
    var isBehind: Bool { answered != query }
    var hasMore: Bool { !isBehind && StoragePages.hasMore(pages) }

    /// Looks at it in another way.
    func show(_ change: (inout Query) -> Void) {
        let before = query
        change(&query)
        if query != before { Task { await load(.all) } }
    }

    func load(_ wanted: StoragePages.Wanted) async {
        let query = query
        let before = isBehind ? [] : pages
        // New numbers while somebody waits for more: then that page as well.
        let waitsForMore = loading == .more && !isBehind
        let numbers = StoragePages.toAsk(open: before.count + (waitsForMore && wanted == .all ? 1 : 0), wanted)
        let mine = order.ask()
        loading = waitsForMore ? .more : wanted
        problem = nil
        // (Not ended when the page that asked goes away: it may be back.)
        let asked = numbers.map { number in Task { try await fetch(query, number) } }
        do {
            var answers: [Page] = []
            for one in asked { answers.append(try await one.value) }
            guard order.isLast(mine) else { return }
            pages = before.prefix(numbers.lowerBound - 1) + answers
            answered = query
        } catch {
            guard order.isLast(mine) else { return }
            problem = (waitsForMore ? .more : wanted, error)
        }
        loading = nil
    }
}
