import Foundation

/// The server bar: the order of the servers, and the folders some of them are
/// in. Both are the account's, on all its devices (web: lib/guildOrder.ts and
/// lib/railMoves.ts, Android: data/ServerBar.kt). Also a change of it, with
/// nil for the part that stays.
struct ServerBar: Codable, Equatable {
    /// Servers that aren't in it come behind the others.
    var guildOrder: [String]?
    var guildFolders: [GuildFolder]?

    var isEmpty: Bool { guildOrder == nil && guildFolders == nil }

    /// The parts a gateway message has a word on.
    static func read(_ message: [String: Any]?) -> ServerBar {
        ServerBar(guildOrder: message?["guildOrder"] as? [String], guildFolders: [GuildFolder].read(message))
    }

    func changed(by change: ServerBar) -> ServerBar {
        ServerBar(guildOrder: change.guildOrder ?? guildOrder, guildFolders: change.guildFolders ?? guildFolders)
    }

    /// Without the parts that are the same in `other`.
    func without(_ other: ServerBar) -> ServerBar {
        ServerBar(guildOrder: guildOrder == other.guildOrder ? nil : guildOrder,
                  guildFolders: guildFolders == other.guildFolders ? nil : guildFolders)
    }

    // MARK: As a list

    /// A server, or the heading of a folder, whose servers follow it.
    struct Row: Identifiable, Equatable {
        let id: String
        var isFolder = false
        /// The folder a server is in.
        var folder: String?
    }

    /// `servers`: all there are. A folder stands where its first server does,
    /// with all of them in its own order.
    func rows(_ servers: [String]) -> [Row] {
        let all = Set(servers)
        let order = guildOrder ?? []
        let ordered = Set(order)
        var folderOf: [String: GuildFolder] = [:]
        for folder in guildFolders ?? [] { for id in folder.guildIds { folderOf[id] = folder } }
        var rows: [Row] = []
        var shown = Set<String>()
        for id in order.filter(all.contains) + servers.filter({ !ordered.contains($0) }) where !shown.contains(id) {
            let folder = folderOf[id]
            let together = folder?.guildIds.filter { all.contains($0) && folderOf[$0]?.id == folder?.id } ?? [id]
            if let folder { rows.append(Row(id: folder.id, isFolder: true)) }
            rows += together.map { Row(id: $0, folder: folder?.id) }
            shown.formUnion(together)
        }
        return rows
    }

    /// `rows` after dragging one of them. `to` is a place among the rows as
    /// they were, as `onMove` gives it.
    ///
    /// Between two servers of a folder, or below its heading, a server is in
    /// that folder; at its end only if it was before. A folder takes its
    /// servers along, and never goes into another one.
    static func moving(_ rows: [Row], from: Int, to: Int) -> [Row] {
        let row = rows[from]
        var block = [row]
        if row.isFolder { block += rows[(from + 1)...].prefix { $0.folder == row.id } }
        var rest = rows
        rest.removeSubrange(from..<(from + block.count))
        var place = min(to <= from ? to : max(from, to - block.count), rest.count)
        if row.isFolder {
            while place < rest.count, rest[place].folder != nil { place += 1 }
        } else {
            let above = place > 0 ? rest[place - 1] : nil
            let folder = above?.isFolder == true ? above?.id : above?.folder
            let goesOn = place < rest.count && rest[place].folder == folder
            block[0].folder = above?.isFolder == true || goesOn || row.folder == folder ? folder : nil
        }
        rest.insert(contentsOf: block, at: place)
        return rest
    }

    /// What is different with the servers as in `rows`. A folder goes with its
    /// last server.
    func change(to rows: [Row]) -> ServerBar {
        let servers = rows.filter { !$0.isFolder }
        let ids = servers.map(\.id)
        let shown = Set(ids)
        let folders = (guildFolders ?? []).compactMap { folder in
            var f = folder
            // One that isn't shown (it was left) stays, behind the others.
            f.guildIds = servers.filter { $0.folder == f.id }.map(\.id) + f.guildIds.filter { !shown.contains($0) }
            return f.guildIds.isEmpty ? nil : f
        }
        return ServerBar(guildOrder: ids == guildOrder?.filter(shown.contains) ? nil : ids,
                         guildFolders: folders == guildFolders ?? [] ? nil : folders)
    }
}

/// What was changed of the server bar on this device and isn't the account's
/// yet, as it is kept.
struct UnsavedServerBar: Codable, Equatable {
    var change = ServerBar()
    /// Parts that were sent and got no answer: the account may have them.
    var unanswered: [ServerBar] = []
}

/// Brings what was changed here to the account. Until then it is shown instead
/// of what the account has, so no answer to something older makes the bar jump
/// back, and goes to the server one request at a time.
@MainActor
final class ServerBarSaver {
    enum Outcome {
        case saved
        /// What the account has is shown again.
        case refused(String)
        /// It waits for the next time there is a connection.
        case notReached
    }

    var unsaved: ServerBar { kept.change }
    private var kept: UnsavedServerBar { didSet { if kept != oldValue { keep(kept) } } }
    private var saving: Task<String?, Never>?
    private var keep: (UnsavedServerBar) -> Void
    private let send: (ServerBar) async -> Outcome

    /// `send` gets one part at a time.
    init(kept: UnsavedServerBar, keep: @escaping (UnsavedServerBar) -> Void, send: @escaping (ServerBar) async -> Outcome) {
        self.kept = kept
        self.keep = keep
        self.send = send
    }

    /// Makes a change, and sends it with whatever still waits. Gives the
    /// server's reason if it refused something.
    @discardableResult
    func save(_ change: ServerBar = ServerBar()) -> Task<String?, Never> {
        kept.change = unsaved.changed(by: change)
        if let saving { return saving }
        let now = Task { await sendAll() }
        saving = now
        return now
    }

    private func sendAll() async -> String? {
        defer { saving = nil }
        var reason: String?
        while !unsaved.isEmpty {
            let part = unsaved.guildOrder.map { ServerBar(guildOrder: $0) } ?? ServerBar(guildFolders: unsaved.guildFolders)
            let outcome = await send(part)
            if case .notReached = outcome {
                kept.unanswered = (kept.unanswered.filter { $0 != part } + [part]).suffix(20)
                break
            }
            // Changed again meanwhile: that is what goes next.
            let rest = unsaved.without(part)
            if case .refused(let why) = outcome, rest != unsaved { reason = why }
            kept = UnsavedServerBar(change: rest, unanswered: kept.unanswered.filter {
                ($0.guildOrder == nil) != (part.guildOrder == nil)
            })
        }
        return reason
    }

    /// The account's bar was changed. Elsewhere, that is later than what waits
    /// here. But it can be a change from here coming back: the one on its way,
    /// or an older one whose answer was lost.
    func follow(_ change: ServerBar) {
        guard saving == nil else { return }
        let elsewhere = kept.unanswered.reduce(change) { $0.without($1) }
        let waiting = unsaved.without(change)
        kept.change = ServerBar(guildOrder: elsewhere.guildOrder == nil ? waiting.guildOrder : nil,
                                guildFolders: elsewhere.guildFolders == nil ? waiting.guildFolders : nil)
    }

    /// Whoever it was for is signed out.
    func stop() {
        keep = { _ in }
        kept = UnsavedServerBar()
    }
}
