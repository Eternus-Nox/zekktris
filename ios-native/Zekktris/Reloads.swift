/// Loads something again whenever it may have changed; the newest answer
/// counts. The screen shows changes of our own before the server has them, so
/// what was asked for before such a change was through may be older than the
/// screen. It is asked for again then.
@MainActor
final class Reloads<Loaded: Sendable> {
    private let load: @MainActor () async throws -> Loaded
    private let show: @MainActor (Loaded) -> Void
    private var asked = 0
    private var shown = 0

    /// Changes of our own: on their way, and through.
    private var pending = 0
    private var through = 0
    private var lastChange: Task<Void, Never>?
    /// What the server has, while some are on their way.
    private var saved: Loaded?
    /// Changes of others that the screen has.
    private var heard = 0

    init(load: @escaping @MainActor () async throws -> Loaded, show: @escaping @MainActor (Loaded) -> Void) {
        self.load = load
        self.show = show
    }

    var isSaving: Bool { pending > 0 }

    /// Shows what there is now, with all changes of our own.
    func reload() async throws {
        asked += 1
        let mine = asked
        var tries = 0
        while true {
            tries += 1
            let before = through, others = heard
            let loaded = try await load()
            // Where others go on changing it, the third answer will do.
            if pending == 0, through == before, heard == others || tries >= 3 {
                if mine > shown {
                    shown = mine
                    show(loaded)
                }
                return
            }
            await lastChange?.value
        }
    }

    /// The screen has a change of somebody else's. An answer on its way may be older.
    func changed() { heard += 1 }

    /// Sends a change of our own, one after the other: each was made on top of
    /// the last. The screen shows it already; when the last one on its way
    /// fails, what the server has is shown again. A `reload` has to follow.
    func save<Answer: Sendable>(_ change: @escaping @MainActor (Loaded) -> Loaded, of shown: Loaded,
                                send: @escaping @MainActor () async throws -> Answer) async throws -> Answer {
        if pending == 0 { saved = shown }
        pending += 1
        let before = lastChange
        let saving = Task {
            await before?.value
            defer {
                pending -= 1
                through += 1
            }
            do {
                let answer = try await send()
                saved = saved.map(change)
                return answer
            } catch {
                if pending == 1, let saved { show(saved) }
                throw error
            }
        }
        lastChange = Task { _ = await saving.result }
        return try await saving.value
    }
}
