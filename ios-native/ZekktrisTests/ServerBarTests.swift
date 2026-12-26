import XCTest

/// The same bar and the same cases as Android's ServerBarTest.
final class ServerBarTests: XCTestCase {
    private let games = GuildFolder(id: "fldr_games", name: "Games", color: "#5865f2", guildIds: ["c", "d", "e"])
    private let work = GuildFolder(id: "fldr_work", name: "Work", color: nil, guildIds: ["g"])
    private let servers = ["a", "b", "c", "d", "e", "f", "g"]
    private var bar: ServerBar { ServerBar(guildOrder: servers, guildFolders: [games, work]) }

    /// a b [c d e] f [g]
    private func text(_ rows: [ServerBar.Row]) -> String {
        rows.enumerated().map { i, row in
            let last = row.folder != nil && (i + 1 == rows.count || rows[i + 1].folder != row.folder)
            return row.isFolder ? "[" : row.id + (last ? "]" : "")
        }.joined(separator: " ").replacingOccurrences(of: "[ ", with: "[")
    }

    /// Moves the row with this id to stand before the row at `to`, and gives
    /// the bar once it is saved like that.
    private func moving(_ id: String, before other: String?, of bar: ServerBar? = nil) -> (text: String, change: ServerBar) {
        let bar = bar ?? self.bar
        let rows = bar.rows(servers)
        let to = other.map { o in rows.firstIndex { $0.id == o }! } ?? rows.count
        let moved = ServerBar.moving(rows, from: rows.firstIndex { $0.id == id }!, to: to)
        let change = bar.change(to: moved)
        return (text(bar.changed(by: change).rows(servers)), change)
    }

    func testTheRows() {
        XCTAssertEqual(text(bar.rows(servers)), "a b [c d e] f [g]")
        // Nothing saved yet: as the server lists them.
        XCTAssertEqual(text(ServerBar().rows(servers)), "a b c d e f g")
        // One just joined comes last, one that was left is gone, with its folder.
        XCTAssertEqual(text(bar.rows(["a", "b", "c", "e", "f", "new"])), "a b [c e] f new")
        // A folder is where its first server is, and has an order of its own.
        XCTAssertEqual(text(ServerBar(guildOrder: ["a", "e", "b", "c", "d", "f", "g"], guildFolders: [games]).rows(servers)), "a [c d e] b f g")
        XCTAssertEqual(text(ServerBar(guildOrder: ["f", "a"], guildFolders: []).rows(servers)), "f a b c d e g")
    }

    func testAServerAmongThoseOutsideOfFolders() {
        XCTAssertEqual(moving("b", before: "a").text, "b a [c d e] f [g]")
        XCTAssertEqual(moving("a", before: "fldr_games").text, "b a [c d e] f [g]")
        XCTAssertEqual(moving("f", before: "a").text, "f a b [c d e] [g]")
        // Only the order changed.
        XCTAssertNil(moving("b", before: "a").change.guildFolders)
        XCTAssertEqual(moving("b", before: "a").change.guildOrder, ["b", "a", "c", "d", "e", "f", "g"])
    }

    func testAServerGoesIntoAFolder() {
        XCTAssertEqual(moving("a", before: "d").text, "b [c a d e] f [g]")
        XCTAssertEqual(moving("a", before: "c").text, "b [a c d e] f [g]")
        XCTAssertEqual(moving("f", before: "e").text, "a b [c d f e] [g]")
        XCTAssertEqual(moving("a", before: "d").change.guildFolders?.first?.guildIds, ["c", "a", "d", "e"])
        // Below its last one is behind it.
        XCTAssertEqual(moving("a", before: "f").text, "b [c d e] a f [g]")
        XCTAssertEqual(moving("a", before: nil).text, "b [c d e] f [g] a")
        // Below the name is in it, whatever it has.
        XCTAssertEqual(moving("a", before: "g").text, "b [c d e] f [a g]")
    }

    func testAServerWithinItsFolder() {
        XCTAssertEqual(moving("c", before: "e").text, "a b [d c e] f [g]")
        XCTAssertEqual(moving("e", before: "c").text, "a b [e c d] f [g]")
        // At its lower edge it stays in.
        XCTAssertEqual(moving("c", before: "f").text, "a b [d e c] f [g]")
        XCTAssertEqual(moving("c", before: "f").change.guildFolders?.first?.guildIds, ["d", "e", "c"])
    }

    func testAServerGoesOutOfItsFolder() {
        XCTAssertEqual(moving("d", before: "a").text, "d a b [c e] f [g]")
        XCTAssertEqual(moving("c", before: "fldr_games").text, "a b c [d e] f [g]")
        XCTAssertEqual(moving("d", before: "fldr_work").text, "a b [c e] f d [g]")
        XCTAssertEqual(moving("d", before: "g").text, "a b [c e] f [d g]")
        // The folder goes with its last one.
        XCTAssertEqual(moving("g", before: "a").text, "g a b [c d e] f")
        XCTAssertEqual(moving("g", before: "a").change.guildFolders?.map(\.id), ["fldr_games"])
        XCTAssertEqual(moving("g", before: "fldr_work").text, "a b [c d e] f g")
    }

    func testAWholeFolder() {
        XCTAssertEqual(moving("fldr_games", before: "a").text, "[c d e] a b f [g]")
        XCTAssertEqual(moving("fldr_games", before: nil).text, "a b f [g] [c d e]")
        // Never into another one.
        XCTAssertEqual(moving("fldr_work", before: "d").text, "a b [c d e] [g] f")
        XCTAssertEqual(moving("fldr_work", before: "fldr_games").text, "a b [g] [c d e] f")
        // Onto itself: nothing happens.
        let rows = bar.rows(servers), own = rows.firstIndex { $0.id == "fldr_games" }!
        for to in own...(own + 4) { XCTAssertEqual(ServerBar.moving(rows, from: own, to: to), rows) }
        XCTAssertNil(moving("fldr_games", before: "a").change.guildFolders)
    }

    /// Whatever is dropped where: the page shows what was saved, and nothing is lost or doubled.
    func testEveryMove() {
        for start in [bar, ServerBar(), ServerBar(guildOrder: ["e", "a", "g", "b"], guildFolders: [work, games])] {
            let rows = start.rows(servers)
            for from in rows.indices {
                for to in 0...rows.count {
                    let moved = ServerBar.moving(rows, from: from, to: to)
                    let after = start.changed(by: start.change(to: moved)).rows(servers)
                    // Without the name of a folder that is empty now.
                    let shown = moved.filter { row in !row.isFolder || moved.contains { $0.folder == row.id } }
                    XCTAssertEqual(after, shown, "\(from) to \(to)")
                    XCTAssertEqual(after.filter { !$0.isFolder }.map(\.id).sorted(), servers)
                    if to == from || to == from + 1 { XCTAssertEqual(moved, rows, "\(from) to \(to)") }
                }
            }
        }
    }

    func testAServerThatIsNotShownStaysInItsFolder() {
        let without = servers.filter { $0 != "d" }
        let rows = bar.rows(without)
        let change = bar.change(to: ServerBar.moving(rows, from: 0, to: rows.firstIndex { $0.id == "c" }!))
        XCTAssertEqual(change.guildFolders?.first?.guildIds, ["a", "c", "e", "d"])
        XCTAssertEqual(change.guildFolders?.last, work)
    }

    func testReadingAMessage() {
        let folder: [String: Any] = ["id": "fldr_work", "name": "Work", "color": NSNull(), "guildIds": ["g"]]
        XCTAssertEqual(ServerBar.read(["guildOrder": ["b", "a"]]), ServerBar(guildOrder: ["b", "a"]))
        XCTAssertEqual(ServerBar.read(["guildFolders": [folder]]), ServerBar(guildFolders: [work]))
        XCTAssertEqual(ServerBar.read(["guildOrder": NSNull(), "guildFolders": [Any]()]), ServerBar(guildFolders: []))
        XCTAssertTrue(ServerBar.read(nil).isEmpty)
    }
}

/// A server that answers when told to.
@MainActor
final class ServerBarSaverTests: XCTestCase {
    private var sent: [ServerBar] = []
    private var shown: [ServerBar] = []
    private var answers: [CheckedContinuation<ServerBarSaver.Outcome, Never>] = []

    private var kept = UnsavedServerBar()

    private func saver(_ change: ServerBar? = nil) -> ServerBarSaver {
        if let change { kept.change = change }
        return ServerBarSaver(kept: kept, keep: { self.kept = $0; self.shown.append($0.change) }, send: { part in
            self.sent.append(part)
            return await withCheckedContinuation { self.answers.append($0) }
        })
    }
    private func order(_ ids: String...) -> ServerBar { ServerBar(guildOrder: ids) }
    private let folders = ServerBar(guildFolders: [GuildFolder(id: "fldr_work", name: "Work", color: nil, guildIds: ["a"])])

    private func answer(_ outcome: ServerBarSaver.Outcome) async {
        for _ in 0..<50 where answers.isEmpty { await Task.yield() }
        guard !answers.isEmpty else { return XCTFail("nothing was sent") }
        answers.removeFirst().resume(returning: outcome)
        for _ in 0..<20 { await Task.yield() }
    }

    func testShownAtOnceAndSentPartByPart() async {
        let saver = saver()
        let saving = saver.save(order("b", "a").changed(by: folders))
        XCTAssertEqual(saver.unsaved, order("b", "a").changed(by: folders))
        await answer(.saved)
        XCTAssertEqual(saver.unsaved, folders)
        await answer(.saved)
        XCTAssertTrue(saver.unsaved.isEmpty)
        XCTAssertEqual(sent, [order("b", "a"), folders])
        let refusal = await saving.value
        XCTAssertNil(refusal)
    }

    func testOnlyTheNewestGoesNext() async {
        let saver = saver()
        saver.save(order("1"))
        for _ in 0..<50 where answers.isEmpty { await Task.yield() }
        saver.save(order("2"))
        saver.save(order("3"))
        // The first one coming back, or an older change of another device.
        saver.follow(order("1"))
        XCTAssertEqual(saver.unsaved, order("3"))
        await answer(.saved)
        XCTAssertEqual(saver.unsaved, order("3"))
        await answer(.saved)
        XCTAssertEqual(sent, [order("1"), order("3")])
        XCTAssertTrue(saver.unsaved.isEmpty)
    }

    func testARefusalIsToldAndNotKept() async {
        let saver = saver()
        let saving = saver.save(order("1").changed(by: folders))
        await answer(.refused("No."))
        XCTAssertEqual(saver.unsaved, folders)
        await answer(.saved)
        let refusal = await saving.value
        XCTAssertEqual(refusal, "No.")
        XCTAssertTrue(saver.unsaved.isEmpty)
    }

    func testTheRefusalOfAnOlderOneSaysNothing() async {
        let saver = saver()
        let saving = saver.save(order("1"))
        for _ in 0..<50 where answers.isEmpty { await Task.yield() }
        saver.save(order("2"))
        await answer(.refused("No."))
        await answer(.saved)
        let refusal = await saving.value
        XCTAssertNil(refusal)
        XCTAssertEqual(sent, [order("1"), order("2")])
    }

    func testWithoutAConnectionItWaits() async {
        let saver = saver(order("1"))
        saver.save(folders)
        await answer(.notReached)
        XCTAssertEqual(saver.unsaved, order("1").changed(by: folders))
        XCTAssertTrue(answers.isEmpty)
        // Connected again.
        saver.save()
        await answer(.saved)
        await answer(.saved)
        XCTAssertEqual(sent, [order("1"), order("1"), folders])
        XCTAssertTrue(saver.unsaved.isEmpty)
    }

    func testChangedElsewhereMeanwhile() {
        let saver = saver(order("1").changed(by: folders))
        saver.follow(ServerBar())
        XCTAssertEqual(saver.unsaved, order("1").changed(by: folders))
        saver.follow(order("2"))
        XCTAssertEqual(saver.unsaved, folders)
        saver.save()
        XCTAssertEqual(saver.unsaved, folders)
    }

    func testAnOlderChangeFromHereIsNoNews() async {
        let saver = saver()
        saver.save(order("1"))
        await answer(.notReached)
        saver.save(order("2").changed(by: folders))
        await answer(.notReached)
        // They had got there. The newest still has to.
        saver.follow(order("1"))
        XCTAssertEqual(saver.unsaved, order("2").changed(by: folders))
        saver.follow(order("2"))
        XCTAssertEqual(saver.unsaved, folders)
        saver.save(order("3"))
        await answer(.saved)
        await answer(.notReached)
        saver.save(order("4"))
        await answer(.notReached)
        // Long answered: this one is from elsewhere.
        saver.follow(order("1"))
        XCTAssertEqual(saver.unsaved, folders)
    }

    func testNorAfterTheAppWasClosedMeanwhile() async throws {
        let before = saver()
        before.save(order("1"))
        await answer(.notReached)
        before.save(order("2"))
        await answer(.notReached)
        kept = try JSONDecoder().decode(UnsavedServerBar.self, from: JSONEncoder().encode(kept))
        let saver = saver()
        saver.follow(order("1"))
        XCTAssertEqual(saver.unsaved, order("2"))
        saver.follow(order("3"))
        XCTAssertTrue(saver.unsaved.isEmpty)
    }

    func testNothingIsShownOrSentAfterASignOut() async {
        let saver = saver()
        saver.save(order("1").changed(by: folders))
        for _ in 0..<50 where answers.isEmpty { await Task.yield() }
        let before = shown.count
        saver.stop()
        await answer(.saved)
        XCTAssertEqual(sent, [order("1")])
        XCTAssertEqual(shown.count, before)
    }
}
