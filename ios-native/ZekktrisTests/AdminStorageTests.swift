import XCTest

/// Admin → Storage: what it says, which pages it asks for, and which answers
/// count. The website's are in apps/web/test/adminStorage.test.ts.
final class AdminStorageTests: XCTestCase {
    private let now = ISO8601DateFormatter().date(from: "2026-12-27T12:00:00Z")!
    private func before(_ minutes: Double) -> String {
        now.addingTimeInterval(-minutes * 60).formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }

    private func row(_ id: String = "1", _ change: (inout StorageWeight) -> Void = { _ in }) -> StorageWeight {
        var row = StorageWeight(id: id, name: "Sam")
        change(&row)
        return row
    }

    private func page(_ number: Int, _ ids: [String], of total: Int, measuredAt: String? = nil, name: String = "Sam") -> StorageWeights {
        StorageWeights(page: number, pageSize: 2, total: total, bytes: 0, files: 0, largestBytes: 0,
                       rows: ids.map { row($0) { $0.name = name } }, measuredAt: measuredAt, measuring: false)
    }

    private func item(_ name: String?, used: Bool = true) -> StorageItem {
        StorageItem(id: "7", filename: name, category: "attachment", sizeBytes: 1, referenced: used)
    }

    func testChoosingAServerShowsAllItsFiles() {
        let owner = StorageFileQuery.Owner(of: .servers, id: "1", name: "Harbour")
        let before = StorageFileQuery(kind: .unused, sort: .recent, search: "cat")
        XCTAssertEqual(before.all(of: owner), StorageFileQuery(owner: owner, sort: .recent))
    }

    // MARK: Texts

    func testTheKindsThatAreThereInOrderAndUnusedElsewhere() {
        let kinds = StorageText.kinds([
            "sticker": .init(bytes: 2048, files: 1), "attachment": .init(bytes: 5 << 20, files: 1204),
            "avatar": .init(bytes: 0, files: 0), "unused": .init(bytes: 900, files: 3),
        ])
        XCTAssertEqual(kinds.map(\.name), ["Message files", "Stickers"])
        XCTAssertEqual(kinds.map(\.value), ["1,204 · 5.0 MB", "1 · 2 KB"])
    }

    func testTheNumberOnAChipAndAllIsTheirSum() {
        let counts = ["attachment": 4, "avatar": 1, "other": 2, "unused": 3]
        XCTAssertEqual(StorageText.files(of: .attachment, in: counts), 4)
        XCTAssertEqual(StorageText.files(of: .banner, in: counts), 0)
        XCTAssertEqual(StorageText.files(of: nil, in: counts), 10)
    }

    func testHowLongAgo() {
        func ago(_ minutes: Double) -> String { StorageText.ago(now.addingTimeInterval(-minutes * 60), now: now) }
        XCTAssertEqual(ago(0.5), "just now")
        XCTAssertEqual(ago(1), "1 minute ago")
        XCTAssertEqual(ago(59.9), "59 minutes ago")
        XCTAssertEqual(ago(120), "2 hours ago")
        XCTAssertEqual(ago(60 * 24 * 3), "3 days ago")
        XCTAssertEqual(ago(60 * 24 * 65), "2 months ago")
        XCTAssertEqual(ago(60 * 24 * 800), "2 years ago")
        XCTAssertEqual(ago(-5), "just now", "the server's clock is ahead")
    }

    func testHowOldTheNumbersAre() {
        XCTAssertEqual(StorageText.measured(.init(measuredAt: nil, measuring: true), now: now), "Not measured yet")
        XCTAssertEqual(StorageText.measured(.init(measuredAt: before(5), measuring: false), now: now), "Measured 5 minutes ago")
        XCTAssertNotNil(StorageText.date("2026-12-27T12:00:00Z"), "without fractions as well")
    }

    func testWhoItIs() {
        XCTAssertEqual(StorageText.who(row { $0.handle = "sam" }), "@sam")
        XCTAssertEqual(StorageText.who(row { $0.handle = "@sam" }), "@sam")
        XCTAssertEqual(StorageText.who(row { $0.members = 1 }), "1 member")
        XCTAssertNil(StorageText.who(row { $0.members = 0; $0.gone = true }))
        XCTAssertNil(StorageText.who(row()))
    }

    func testWhatStandsUnderTheBar() {
        let one = row { $0.files = 204; $0.messages30d = 31; $0.lastActiveAt = before(120) }
        XCTAssertEqual(StorageText.about(one, isMeasured: true, now: now), "204 files · active 2 hours ago · 31 messages in 30 days")
        XCTAssertEqual(StorageText.about(one, isMeasured: false, now: now), "active 2 hours ago", "nobody knows the numbers yet")
        XCTAssertEqual(StorageText.about(row { $0.files = 1 }, isMeasured: true, now: now), "1 file · never active · 0 messages in 30 days")
        XCTAssertEqual(StorageText.about(row { $0.files = 2; $0.gone = true }, isMeasured: true, now: now), "2 files")
    }

    func testTheBar() {
        XCTAssertEqual(StorageText.share(50, of: 200), 0.25)
        XCTAssertEqual(StorageText.share(300, of: 200), 1, "it grew since the heaviest was found")
        XCTAssertEqual(StorageText.share(1, of: 1_000_000_000), 0.01, "a little is still to be seen")
        XCTAssertEqual(StorageText.share(0, of: 200), 0)
        XCTAssertEqual(StorageText.share(0, of: 0), 0)
    }

    func testWhatAFileIsCalled() {
        let person = StorageFileQuery.Owner(of: .users, id: "1", name: "Sam")
        XCTAssertEqual(StorageText.name(of: item("k3y/holiday.png"), owner: person), "holiday.png")
        XCTAssertEqual(StorageText.name(of: item("old.png"), owner: nil), "old.png")
        XCTAssertEqual(StorageText.name(of: item(nil), owner: person), "File from a direct chat")
        XCTAssertEqual(StorageText.name(of: item(nil), owner: nil), "(unnamed)")
    }

    func testTheQuestionBeforeAFileGoes() {
        XCTAssertEqual(StorageText.deleteQuestion(item("k3y/x.png"), owner: nil), "Delete “x.png”?")
        XCTAssertEqual(StorageText.deleteQuestion(item(nil), owner: nil), "Delete this file?")
        XCTAssertEqual(StorageText.deleteWarning(item("x.png")), "It is still in use. Where it is shown it will be missing.")
        XCTAssertNotEqual(StorageText.deleteWarning(item("x.png", used: false)), StorageText.deleteWarning(item("x.png")))
    }

    func testWhatCompressingDid() {
        XCTAssertEqual(StorageText.compressed(.init(changed: true, beforeBytes: 3 << 20, afterBytes: 1 << 20)),
                       "Saved 2.0 MB: 3.0 MB is now 1.0 MB")
        XCTAssertEqual(StorageText.compressed(.init(changed: false, beforeBytes: 5, afterBytes: 5)), "Already as small as it gets")
    }

    // MARK: Pages

    func testARowThatSlippedOntoTheNextPageIsListedOnce() {
        let rows = StoragePages.rows(of: [page(1, ["a", "b"], of: 4, name: "first"), page(2, ["b", "c"], of: 4)])
        XCTAssertEqual(rows.map(\.id), ["a", "b", "c"])
        XCTAssertEqual(rows[1].name, "first")
    }

    func testWhetherThereAreMore() {
        XCTAssertFalse(StoragePages.hasMore([StorageWeights]()))
        XCTAssertTrue(StoragePages.hasMore([page(1, ["a", "b"], of: 3)]))
        XCTAssertFalse(StoragePages.hasMore([page(1, ["a", "b"], of: 3), page(2, ["c"], of: 3)]))
        XCTAssertFalse(StoragePages.hasMore([page(1, [], of: 3)]), "it would be asked for again and again")
    }

    func testShowMoreLeavesNobodyOutWhoMovedUpBetweenTwoPages() {
        XCTAssertEqual(StoragePages.toAsk(open: 0, .all), 1...1)
        XCTAssertEqual(StoragePages.toAsk(open: 3, .all), 1...3)
        XCTAssertEqual(StoragePages.toAsk(open: 4, .more), 4...5)
        // The first page was "a", "b". Then "a" went to the end.
        let now = ["b", "c", "d", "a"]
        let answers = StoragePages.toAsk(open: 1, .more).map { page($0, Array(now[($0 * 2 - 2)..<($0 * 2)]), of: 4) }
        XCTAssertEqual(StoragePages.rows(of: answers).map(\.id), now)
    }

    // MARK: Which answers count

    func testALateAnswerDoesNotReplaceANewerOne() {
        var order = AnswerOrder()
        let first = order.ask(), second = order.ask()
        XCTAssertFalse(order.isLast(first))
        XCTAssertTrue(order.take(second))
        XCTAssertFalse(order.take(first))
        XCTAssertTrue(order.take(order.ask()))
    }

    @MainActor func testTheMeterAsksAgainForLaterNumbersOnly() {
        let meter = StorageMeter()
        let old = page(1, [], of: 0, measuredAt: before(5)), new = page(1, [], of: 0, measuredAt: before(1))
        meter.note(meter.ask(), old)
        XCTAssertEqual(meter.version, 0, "that is what the page has loaded already")
        meter.note(meter.ask(), new)
        XCTAssertEqual(meter.version, 1)
        // Two servers that measured at different times: no end otherwise.
        meter.note(meter.ask(), old)
        meter.note(meter.ask(), new)
        XCTAssertEqual(meter.version, 1)
    }

    @MainActor func testAnAnswerFromBeforeMeasuringBeganDoesNotEndIt() {
        let meter = StorageMeter()
        meter.note(meter.ask(), page(1, [], of: 0, measuredAt: before(5)))
        let asked = meter.ask()
        meter.say(measuring: true)
        meter.note(asked, page(1, [], of: 0, measuredAt: before(5)))
        XCTAssertEqual(meter.status, .init(measuredAt: before(5), measuring: true))
    }

    @MainActor func testAnOlderServerSaysNothingOfItsNumbers() throws {
        let meter = StorageMeter()
        let disk = #"{"storage":{"attachments":{"count":1,"totalBytes":2},"onDisk":{"totalBytes":2,"totalCount":1,"unusedBytes":0,"unusedCount":0}}}"#
        let answer = try JSONDecoder().decode(StorageOverview.self, from: Data(disk.utf8))
        meter.note(meter.ask(), answer)
        XCTAssertNil(meter.status)
        XCTAssertEqual(answer.storage.onDisk.totalCount, 1)
    }

    /// Answers when the test says so.
    @MainActor private final class Server {
        var waiting: [(query: StorageWeightQuery, page: Int, answer: CheckedContinuation<StorageWeights, Error>)] = []
        func ask(_ query: StorageWeightQuery, _ page: Int) async throws -> StorageWeights {
            try await withCheckedThrowingContinuation { waiting.append((query, page, $0)) }
        }
        func questions(_ count: Int) async {
            for _ in 0..<1000 where waiting.count < count { await Task.yield() }
            XCTAssertEqual(waiting.count, count)
        }
    }

    @MainActor func testTheListShowsTheAnswerToTheNewestQuestion() async {
        let server = Server()
        let list = StorageList(StorageWeightQuery(of: .servers), fetch: server.ask)
        let first = Task { await list.load(.all) }
        await server.questions(1)
        list.show { $0.search = "b" }
        await server.questions(2)
        XCTAssertEqual(server.waiting[1].query.search, "b")
        server.waiting[1].answer.resume(returning: page(1, ["b"], of: 1))
        for _ in 0..<1000 where list.rows.isEmpty { await Task.yield() }
        server.waiting[0].answer.resume(returning: page(1, ["a", "b"], of: 2))
        await first.value
        XCTAssertEqual(list.rows.map(\.id), ["b"])
        XCTAssertFalse(list.isBehind)
    }

    @MainActor func testNewNumbersDoNotTakeBackShowMore() async {
        let server = Server()
        let list = StorageList(StorageWeightQuery(of: .servers), fetch: server.ask)
        let first = Task { await list.load(.all) }
        await server.questions(1)
        server.waiting[0].answer.resume(returning: page(1, ["a", "b"], of: 3))
        await first.value
        let more = Task { await list.load(.more) }
        await server.questions(3)
        let all = Task { await list.load(.all) }
        await server.questions(5)
        for one in server.waiting[1...] {
            one.answer.resume(returning: page(one.page, one.page == 1 ? ["a", "b"] : ["c"], of: 3))
        }
        await more.value
        await all.value
        XCTAssertEqual(list.rows.map(\.id), ["a", "b", "c"])
        XCTAssertNil(list.loading)
    }

    @MainActor func testWhatIsShownStaysUntilTheAnswerIsThereAndWhenItFails() async {
        let server = Server()
        let list = StorageList(StorageWeightQuery(of: .servers), fetch: server.ask)
        let first = Task { await list.load(.all) }
        await server.questions(1)
        server.waiting[0].answer.resume(returning: page(1, ["a", "b"], of: 3))
        await first.value
        let more = Task { await list.load(.more) }
        await server.questions(3)
        XCTAssertEqual(server.waiting[1...].map(\.page).sorted(), [1, 2])
        XCTAssertEqual(list.rows.map(\.id), ["a", "b"])
        XCTAssertEqual(list.loading, .more)
        for one in server.waiting[1...] { one.answer.resume(throwing: URLError(.timedOut)) }
        await more.value
        XCTAssertEqual(list.rows.map(\.id), ["a", "b"])
        XCTAssertEqual(list.problem?.of, .more)
        XCTAssertNil(list.loading)
    }
}
