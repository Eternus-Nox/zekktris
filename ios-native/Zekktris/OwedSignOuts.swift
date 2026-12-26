import Foundation

/// The sessions that ended on this phone and the server doesn't know of yet.
/// Until it does, each goes on there, and with it the pushes to this phone,
/// whoever has it by then.
///
/// Foundation only, so the unit tests compile it in (project.yml).
@MainActor
final class OwedSignOuts {
    struct Owed: Codable, Equatable {
        /// What the server knows the session by: its refresh cookie.
        let cookie: String
        /// The API of the server it was at.
        let server: String
        let since: Date
    }

    /// The server ends one by itself that nobody has used for this long.
    static let life: TimeInterval = 30 * 86_400

    private let load: () -> String?
    private let save: (String?) -> Void
    private let tell: (Owed) async -> Bool
    private let wait: (Double) async -> Void
    private var telling: Task<Void, Never>?

    /// `tell`: whether the server knows of it now. `wait`: some seconds.
    init(
        load: @escaping () -> String?, save: @escaping (String?) -> Void, tell: @escaping (Owed) async -> Bool,
        wait: @escaping (Double) async -> Void = { try? await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) }
    ) {
        self.load = load
        self.save = save
        self.tell = tell
        self.wait = wait
    }

    private(set) var owed: [Owed] {
        get {
            let kept = load().flatMap { try? JSONDecoder().decode([Owed].self, from: Data($0.utf8)) } ?? []
            return kept.filter { $0.since.timeIntervalSinceNow > -Self.life }
        }
        set {
            save(newValue.isEmpty ? nil : (try? JSONEncoder().encode(newValue)).map { String(decoding: $0, as: UTF8.self) })
        }
    }

    func add(cookie: String, server: String) {
        owed.append(Owed(cookie: cookie, server: server, since: Date()))
    }

    /// Tell the servers, again and again until they know of all: `done`.
    @discardableResult
    func settle(done: @escaping @MainActor () -> Void) -> Task<Void, Never>? {
        telling?.cancel()
        telling = owed.isEmpty ? nil : Task {
            var pause = 10.0
            while !Task.isCancelled {
                for one in owed where await tell(one) { owed.removeAll { $0 == one } }
                if owed.isEmpty { return done() }
                await wait(pause)
                pause = min(pause * 2, 300)
            }
        }
        return telling
    }
}
