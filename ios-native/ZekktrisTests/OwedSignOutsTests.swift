import XCTest

// Host-less logic test: `Zekktris/OwedSignOuts.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// A sign-out counts on the phone at once, and the server is told until it
/// knows. When it couldn't be reached, it never heard of it: the last person's
/// notifications went on coming to a phone that somebody else had by then.
@MainActor
final class OwedSignOutsTests: XCTestCase {
    private var kept: String?
    private var asked: [String] = []
    private var waits: [Double] = []
    /// Of these the server doesn't hear.
    private var unreachable: Set<String> = []

    private func owed(whenWaiting: @escaping () -> Void = {}) -> OwedSignOuts {
        OwedSignOuts(
            load: { self.kept }, save: { self.kept = $0 },
            tell: { one in
                self.asked.append("\(one.server) \(one.cookie)")
                await Task.yield()
                return !self.unreachable.contains(one.server)
            },
            wait: { seconds in
                self.waits.append(seconds)
                whenWaiting()
                await Task.yield()
            }
        )
    }

    func testToldOnce() async {
        let ended = owed()
        ended.add(cookie: "a", server: "one")
        var done = 0
        await ended.settle { done += 1 }?.value
        XCTAssertEqual(asked, ["one a"])
        XCTAssertEqual(done, 1)
        XCTAssertNil(kept)
        XCTAssertNil(ended.settle { done += 1 }, "nothing is owed any more")
        XCTAssertEqual(done, 1)
    }

    func testToldUntilTheServerKnows() async {
        unreachable = ["one"]
        let ended = owed { if self.waits.count == 7 { self.unreachable = [] } }
        ended.add(cookie: "a", server: "one")
        ended.add(cookie: "b", server: "two")
        await ended.settle {}?.value
        XCTAssertEqual(asked.filter { $0 == "two b" }.count, 1)
        XCTAssertEqual(asked.filter { $0 == "one a" }.count, 8)
        XCTAssertEqual(waits, [10, 20, 40, 80, 160, 300, 300])
        XCTAssertNil(kept)
    }

    /// The app was closed before the server could be reached.
    func testTheNextLaunchGoesOn() async {
        owed().add(cookie: "a", server: "one")
        await owed().settle {}?.value
        XCTAssertEqual(asked, ["one a"])
    }

    /// The next person signs out, too, while the server is being told.
    func testOneMoreMeanwhile() async {
        let ended = owed()
        ended.add(cookie: "a", server: "one")
        let first = ended.settle {}
        await Task.yield()
        ended.add(cookie: "b", server: "one")
        await ended.settle {}?.value
        await first?.value
        XCTAssertEqual(Set(asked), ["one a", "one b"])
        XCTAssertNil(kept)
    }

    func testOnlyTheNewestRoundGoesOn() async {
        unreachable = ["one"]
        var done: [Int] = []
        let ended = owed { if self.waits.count == 3 { self.unreachable = [] } }
        ended.add(cookie: "a", server: "one")
        let first = ended.settle { done.append(1) }
        let second = ended.settle { done.append(2) }
        await first?.value
        await second?.value
        XCTAssertEqual(done, [2])
    }

    /// The server has ended it by itself long ago.
    func testForgottenAfterAMonth() async throws {
        let old = OwedSignOuts.Owed(cookie: "a", server: "one", since: Date(timeIntervalSinceNow: -31 * 86_400))
        kept = String(decoding: try JSONEncoder().encode([old]), as: UTF8.self)
        XCTAssertNil(owed().settle {})
    }
}
