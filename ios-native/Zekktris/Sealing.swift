import Foundation

/// Something can't be sent. It says why, to the user.
struct NotSent: LocalizedError, Equatable {
    let errorDescription: String?

    init(_ why: String) { errorDescription = why }

    static let locked = NotSent("Unlock this conversation first.")
    static let tooLong = NotSent("This message is too long for an encrypted chat.")
    static let unknown = NotSent("Couldn't reach the server. Check your connection and try again.")
    static let signedOut = NotSent("You have signed out.")
}

/// How what is sent to a chat has to go. Everything that sends asks this, last
/// thing before the request.
enum Sealing {
    /// The key to encrypt it with; nil: the chat isn't encrypted.
    ///
    /// The other side can turn encryption on while this app hears nothing of it.
    /// So nothing goes out readable because of what the app knew earlier: only
    /// if `isUpToDate`, which finds out, says that this still holds.
    @MainActor
    static func key(
        isEncrypted: () -> Bool, key: () -> Data?, isUpToDate: () async -> Bool
    ) async throws -> Data? {
        if !isEncrypted() {
            let isKnown = await isUpToDate()
            if !isEncrypted() {
                if isKnown { return nil }
                throw NotSent.unknown
            }
        }
        guard let key = key() else { throw NotSent.locked }
        return key
    }

    /// `text` as it goes up.
    static func seal(_ text: String, with key: Data?) throws -> String {
        guard let key, !text.isEmpty else { return text }
        guard let sealed = E2EE.encrypt(text, key: key) else { throw NotSent("Encryption failed.") }
        // The server's limit. Encrypted, a text is a good third longer.
        guard sealed.count <= 4000 else { throw NotSent.tooLong }
        return sealed
    }
}

/// Whether a list from the server can still be believed. While the app is
/// connected it hears of every change; what changed while it wasn't, only a new
/// list says. `connection` is a number that changes whenever the connection
/// comes or goes.
struct ListAge {
    typealias Request = (number: Int, connection: Int)

    private(set) var requests = 0
    private var answered: Request?

    mutating func ask(connection: Int) -> Request {
        requests += 1
        return (requests, connection)
    }

    mutating func answer(_ request: Request) { answered = request }

    mutating func forget() { answered = nil }

    func isUpToDate(isConnected: Bool, connection: Int) -> Bool {
        isConnected && answered?.connection == connection
    }

    /// Whether the list was asked for after so many `requests`.
    func isNewer(than requests: Int) -> Bool { (answered?.number ?? 0) > requests }
}

/// Loads something once for all who ask while it loads.
@MainActor
final class SharedLoad {
    private var task: Task<Void, Never>?
    private var number = 0

    func join(_ load: @escaping @MainActor () async -> Void) async {
        if let task { return await task.value }
        number += 1
        let mine = number
        let task = Task {
            await load()
            // Before anyone who waited goes on: they may want a newer one, and
            // must not be handed this one again.
            if number == mine { self.task = nil }
        }
        self.task = task
        await task.value
    }

    /// Nobody joins the one that is on its way any more.
    func abandon() {
        number += 1
        task = nil
    }
}

/// What has to wait goes on one after the other, in the order it came.
@MainActor
final class Line {
    private var places: [(number: Int, name: String)] = []
    private var waiting: [Int: CheckedContinuation<Void, Never>] = [:]
    private var last = 0

    func isAnyone(in name: String) -> Bool { places.contains { $0.name == name } }

    /// A place behind all who are in the line of this name.
    func place(in name: String) -> Int {
        last += 1
        places.append((last, name))
        return last
    }

    /// Returns once all before it have left.
    func turn(of place: Int) async {
        if !isFirst(place) { await withCheckedContinuation { waiting[place] = $0 } }
    }

    func leave(_ place: Int) {
        places.removeAll { $0.number == place }
        for next in waiting.keys where isFirst(next) { waiting.removeValue(forKey: next)?.resume() }
    }

    private func isFirst(_ place: Int) -> Bool {
        guard let name = places.first(where: { $0.number == place })?.name else { return true }
        return places.first { $0.name == name }?.number == place
    }
}
