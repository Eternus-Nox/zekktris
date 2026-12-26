import XCTest

@MainActor
final class ReloadsTests: XCTestCase {
    /// Each request waits until it is answered here. (On the main actor, so
    /// that `settle` waits for all there is to do.)
    @MainActor private final class Server {
        var asked: [CheckedContinuation<String, Error>] = []

        func ask() async throws -> String {
            try await withCheckedThrowingContinuation { asked.append($0) }
        }
    }

    private let server = Server()
    private var shown: [String] = []
    private lazy var list = Reloads { [server] in try await server.ask() } show: { [unowned self] in shown.append($0) }

    private func settle() async {
        for _ in 0..<50 { await Task.yield() }
    }

    func testTheNewestAnswerCounts() async throws {
        let first = Task { try await list.reload() }
        await settle()
        let second = Task { try await list.reload() }
        await settle()
        server.asked[1].resume(returning: "new")
        try await second.value
        server.asked[0].resume(returning: "old")
        try await first.value
        XCTAssertEqual(shown, ["new"])
    }

    func testAFailedRequestShowsNothing() async throws {
        let failed = Task { try await list.reload() }
        await settle()
        server.asked[0].resume(throwing: URLError(.timedOut))
        let result = await failed.result
        XCTAssertThrowsError(try result.get())

        let next = Task { try await list.reload() }
        await settle()
        server.asked[1].resume(returning: "new")
        try await next.value
        XCTAssertEqual(shown, ["new"])
    }

    func testWhatWasAskedBeforeAChangeWasThroughIsAskedAgain() async throws {
        let change = Server()
        let before = Task { try await list.reload() }
        await settle()
        let saved = Task { [list] in try await list.save({ $0 }, of: "") { try await change.ask() } }
        await settle()
        XCTAssertTrue(list.isSaving)
        server.asked[0].resume(returning: "asked before it, answered while it is on its way")
        await settle()
        XCTAssertEqual(server.asked.count, 1, "waits for the change")

        let during = Task { try await list.reload() }
        await settle()
        change.asked[0].resume(returning: "yes")
        let answer = try await saved.value
        XCTAssertEqual(answer, "yes")
        XCTAssertFalse(list.isSaving)
        await settle()
        server.asked[1].resume(returning: "asked while it was on its way")
        await settle()
        XCTAssertEqual(shown, [])
        XCTAssertEqual(server.asked.count, 4)

        for request in server.asked[2...] { request.resume(returning: "with the change") }
        try await before.value
        try await during.value
        XCTAssertEqual(Set(shown), ["with the change"])
    }

    func testChangesGoOneAfterTheOtherAlsoAfterOneThatFailed() async {
        let change = Server()
        var sent: [Int] = []
        let saves = (0..<3).map { i in
            Task {
                try await list.save({ $0 }, of: "") {
                    sent.append(i)
                    return try await change.ask()
                }
            }
        }
        await settle()
        XCTAssertEqual(sent, [0])
        change.asked[0].resume(throwing: URLError(.badServerResponse))
        await settle()
        XCTAssertEqual(sent, [0, 1])
        XCTAssertTrue(list.isSaving)
        change.asked[1].resume(returning: "")
        await settle()
        change.asked[2].resume(returning: "")
        var saved: [Bool] = []
        for save in saves { saved.append((try? await save.value) != nil) }
        XCTAssertEqual(saved, [false, true, true])
        XCTAssertEqual(sent, [0, 1, 2])
        XCTAssertFalse(list.isSaving)
    }

    /// What is on the screen after two changes to "-" were made, "1" and then
    /// "2", and got these answers. (nil: none of them put anything back.)
    private func after(_ first: Result<String, Error>, _ second: Result<String, Error>) async -> String? {
        let change = Server()
        shown = []
        let saves = [(1, "-"), (2, "-1")].map { i, screen in
            Task { [list] in try await list.save({ $0 + "\(i)" }, of: screen) { try await change.ask() } }
        }
        await settle()
        for (i, answer) in [first, second].enumerated() {
            change.asked[i].resume(with: answer)
            await settle()
        }
        for save in saves { _ = await save.result }
        return shown.isEmpty ? nil : shown.joined(separator: " ")
    }

    func testAChangeThatFailsIsTakenBackOnceNoneIsOnItsWay() async {
        let lost = Result<String, Error>.failure(URLError(.networkConnectionLost)), saved = Result<String, Error>.success("")
        let both = await after(lost, lost), last = await after(saved, lost), first = await after(lost, saved), none = await after(saved, saved)
        XCTAssertEqual(both, "-")
        XCTAssertEqual(last, "-1")
        XCTAssertNil(first, "the reload after the second one tells")
        XCTAssertNil(none)
    }

    func testWhatOthersChangeMeanwhileIsInTheAnswer() async throws {
        let reload = Task { try await list.reload() }
        await settle()
        list.changed()
        server.asked[0].resume(returning: "from before it")
        await settle()
        XCTAssertEqual(shown, [])
        server.asked[1].resume(returning: "with it")
        try await reload.value
        XCTAssertEqual(shown, ["with it"])
    }

    func testTheThirdAnswerWillDoWhereOthersGoOnChanging() async throws {
        let reload = Task { try await list.reload() }
        for i in 0..<3 {
            await settle()
            list.changed()
            server.asked[i].resume(returning: "\(i)")
        }
        try await reload.value
        XCTAssertEqual(shown, ["2"])
        XCTAssertEqual(server.asked.count, 3)
    }

    func testAnOlderAnswerIsShownUntilTheNewerOneIsHere() async throws {
        let first = Task { try await list.reload() }
        await settle()
        let second = Task { try await list.reload() }
        await settle()
        server.asked[0].resume(returning: "old")
        try await first.value
        XCTAssertEqual(shown, ["old"])
        server.asked[1].resume(throwing: URLError(.timedOut))
        _ = await second.result
        XCTAssertEqual(shown, ["old"])
    }
}
