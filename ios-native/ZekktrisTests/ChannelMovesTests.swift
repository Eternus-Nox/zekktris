import XCTest

/// The web app has the same tables (apps/web/test/channelReorder.test.ts).
final class ChannelMovesTests: XCTestCase {
    /// t1, t2 outside of any category, then A (c1, c2), an empty B, and C (c3).
    private let list = [
        ChannelMoves.Item(id: "t1", position: 0),
        ChannelMoves.Item(id: "t2", position: 1),
        ChannelMoves.Item(id: "A", isCategory: true, position: 0),
        ChannelMoves.Item(id: "c1", parentId: "A", position: 0),
        ChannelMoves.Item(id: "c2", parentId: "A", position: 1),
        ChannelMoves.Item(id: "B", isCategory: true, position: 1),
        ChannelMoves.Item(id: "C", isCategory: true, position: 2),
        ChannelMoves.Item(id: "c3", parentId: "C", position: 0),
    ]

    private func reads(_ items: [ChannelMoves.Item]) -> String {
        let sorted = items.sorted(by: ChannelMoves.standsBefore)
        func inside(_ category: String?) -> String {
            sorted.filter { !$0.isCategory && $0.parentId == category }.map(\.id).joined(separator: " ")
        }
        let categories = sorted.filter(\.isCategory).map { "\($0.id)(\(inside($0.id)))" }
        return ([inside(nil)] + categories).filter { !$0.isEmpty }.joined(separator: " ")
    }

    /// The list as it reads after letting go: a category with its channels in brackets.
    private func after(_ source: String, _ spot: ChannelMoves.Spot) -> String {
        let moves = ChannelMoves(list)
        guard let target = moves.target(moving: source, over: spot) else { return reads(list) }
        var items = list
        for change in moves.changes(moving: source, to: target) {
            let i = items.firstIndex { $0.id == change.id }!
            items[i].position = change.position
            if change.moved { items[i].parentId = change.parentId }
        }
        return reads(items)
    }

    private func upper(_ id: String) -> ChannelMoves.Spot { .on(id, upper: true) }
    private func lower(_ id: String) -> ChannelMoves.Spot { .on(id, upper: false) }

    func testAChannel() {
        XCTAssertEqual(after("c3", upper("c2")), "t1 t2 A(c1 c3 c2) B() C()", "above a row")
        XCTAssertEqual(after("c3", lower("c2")), "t1 t2 A(c1 c2 c3) B() C()", "below a row")
        XCTAssertEqual(after("c1", upper("B")), "t1 t2 A(c2) B(c1) C(c3)", "on a heading")
        XCTAssertEqual(after("c1", lower("A")), "t1 t2 A(c2 c1) B() C(c3)", "on the heading of its own category")
        XCTAssertEqual(after("t1", .end("A")), "t2 A(c1 c2 t1) B() C(c3)", "at the end of a category")
        XCTAssertEqual(after("c2", lower("t1")), "t1 c2 t2 A(c1) B() C(c3)", "between those outside")
        XCTAssertEqual(after("c2", .end(nil)), "t1 t2 c2 A(c1) B() C(c3)", "at the end of those outside")
        XCTAssertEqual(after("c1", lower("c1")), "t1 t2 A(c1 c2) B() C(c3)", "on itself")
    }

    func testACategory() {
        XCTAssertEqual(after("C", upper("A")), "t1 t2 C(c3) A(c1 c2) B()", "before another, on the upper half of its heading")
        XCTAssertEqual(after("C", lower("A")), "t1 t2 A(c1 c2) C(c3) B()", "behind it, on the lower half")
        XCTAssertEqual(after("C", upper("c1")), "t1 t2 A(c1 c2) C(c3) B()", "behind it, on any of its channels")
        XCTAssertEqual(after("A", .end("C")), "t1 t2 B() C(c3) A(c1 c2)", "behind it, at its end")
        XCTAssertEqual(after("C", lower("t1")), "t1 t2 C(c3) A(c1 c2) B()", "before all, on a channel outside")
        XCTAssertEqual(after("B", .end(nil)), "t1 t2 B() A(c1 c2) C(c3)", "before all, above them")
        XCTAssertEqual(after("A", upper("c2")), "t1 t2 A(c1 c2) B() C(c3)", "nowhere, on its own channels")
        XCTAssertEqual(after("A", upper("t1")), "t1 t2 A(c1 c2) B() C(c3)", "nowhere, as the first one on a channel outside")
    }

    /// Whoever isn't dragged keeps their category to themselves: it may have
    /// changed on the server meanwhile.
    func testOnlyWhatChangesIsSaved() {
        let moves = ChannelMoves(list)
        XCTAssertEqual(moves.changes(moving: "c1", to: .last(nil)), [
            .init(id: "c2", position: 0),
            .init(id: "c1", position: 2, moved: true, parentId: nil),
        ])
        XCTAssertEqual(moves.changes(moving: "t1", to: .into("A")), [
            .init(id: "t2", position: 0),
            .init(id: "t1", position: 2, moved: true, parentId: "A"),
        ])
        XCTAssertEqual(moves.changes(moving: "c1", to: .before("c2")), [])
    }

    func testWhatIsGoneMeanwhileChangesNothing() {
        let moves = ChannelMoves(list)
        XCTAssertNil(moves.target(moving: "gone", over: lower("t1")))
        for target in [ChannelMoves.Target.before("gone"), .after("gone"), .into("gone"), .last("gone")] {
            XCTAssertEqual(moves.changes(moving: "c1", to: target), [])
        }
        for target in [ChannelMoves.Target.before("c1"), .after("c1"), .into("A"), .last("A"), .last(nil)] {
            XCTAssertEqual(moves.changes(moving: "gone", to: target), [])
        }
    }

    func testTheEndOfACategoryIsNotItsHeading() {
        XCTAssertEqual(ChannelMoves(list).target(moving: "t1", over: .end("A")), .last("A"))
    }

    /// Nothing says which one is meant, but all apps have to show the same.
    func testChannelsWithTheSamePosition() {
        let same = ["10", "9", "8", "11"].map { ChannelMoves.Item(id: $0) }
        XCTAssertEqual(same.sorted(by: ChannelMoves.standsBefore).map(\.id), ["8", "9", "10", "11"])
    }

    /// Without the category the server leaves a channel where it is; null takes it out of all.
    func testAsTheServerTakesIt() {
        func json(_ change: ChannelMoves.Change) -> NSDictionary { change.json as NSDictionary }
        XCTAssertEqual(json(.init(id: "c1", position: 2)), ["id": "c1", "position": 2])
        XCTAssertEqual(json(.init(id: "c1", position: 2, moved: true, parentId: "B")), ["id": "c1", "position": 2, "parentId": "B"])
        XCTAssertEqual(json(.init(id: "c1", position: 2, moved: true)), ["id": "c1", "position": 2, "parentId": NSNull()])
    }

    // MARK: By height

    /// Rows of 30, headings of 40 whose first 12 are the gap above them.
    private let spans: [String: ChannelMoves.Span] = [
        "t1": 0...30, "t2": 30...60, "A": 60...100, "c1": 100...130, "c2": 130...160, "B": 160...200, "C": 200...240, "c3": 240...270,
    ]

    func testWhatIsUnderTheFinger() {
        let moves = ChannelMoves(list)
        let at = { moves.spot(at: $0, spans: self.spans) }
        XCTAssertEqual(at(-20), upper("t1"))
        XCTAssertEqual(at(20), lower("t1"))
        XCTAssertEqual(at(65), .end(nil))
        XCTAssertEqual(at(80), upper("A"))
        XCTAssertEqual(at(95), lower("A"))
        XCTAssertEqual(at(165), .end("A"))
        XCTAssertEqual(at(205), .end("B"))
        XCTAssertEqual(at(900), lower("c3"))
        XCTAssertNil(moves.spot(at: 10, spans: [:]))
        XCTAssertEqual(at(30), lower("t1"), "as near as the next one")
        XCTAssertEqual(at(15), lower("t1"), "in the very middle")
    }

    func testAHeadingThatIsOutOfSightOrLow() {
        let moves = ChannelMoves(list)
        var some = spans
        some["A"] = nil
        XCTAssertEqual(moves.spot(at: 165, spans: some), .end("A"), "its rows are still there")
        some["A"] = 60...66
        XCTAssertEqual(moves.spot(at: 63, spans: some), .end(nil))
    }

    func testAChannelLeavesAllCategoriesAboveTheFirstHeading() {
        let moves = ChannelMoves([list[2], list[3]])
        let spans: [String: ChannelMoves.Span] = ["A": 8...48, "c1": 48...78]
        XCTAssertEqual(moves.spot(at: 2, spans: spans), .end(nil))
        XCTAssertEqual(moves.mark(for: .last(nil), spans: spans), .line(8))
        XCTAssertEqual(moves.changes(moving: "c1", to: .last(nil)), [.init(id: "c1", position: 0, moved: true, parentId: nil)])
    }

    func testACollapsedCategoryHasNoRows() {
        let moves = ChannelMoves(list, collapsed: ["A"])
        // Where its rows stood before.
        XCTAssertEqual(moves.spot(at: 125, spans: spans), lower("A"))
        XCTAssertEqual(moves.mark(for: .last("A"), spans: spans), .heading("A"))
        XCTAssertEqual(moves.mark(for: .after("A"), spans: spans), .line(100))
    }

    func testHowTheTargetIsShown() {
        let moves = ChannelMoves(list)
        XCTAssertEqual(moves.mark(for: .before("c2"), spans: spans), .line(130))
        XCTAssertEqual(moves.mark(for: .after("c2"), spans: spans), .line(160))
        XCTAssertEqual(moves.mark(for: .into("B"), spans: spans), .heading("B"))
        XCTAssertEqual(moves.mark(for: .last(nil), spans: spans), .line(60))
        XCTAssertEqual(moves.mark(for: .last("B"), spans: spans), .heading("B"))
        // A category goes in the middle of the gap, or behind all that is in the other one.
        XCTAssertEqual(moves.mark(for: .before("C"), spans: spans), .line(206))
        XCTAssertEqual(moves.mark(for: .after("A"), spans: spans), .line(160))
    }

    func testTheEndOfACategoryIsOutOfSight() {
        let moves = ChannelMoves(list)
        var some = spans
        some["c2"] = nil
        XCTAssertEqual(moves.mark(for: .after("A"), spans: some), .line(130))
        some["A"] = nil
        XCTAssertEqual(moves.mark(for: .after("A"), spans: some), .line(130))
        some["c1"] = nil
        XCTAssertNil(moves.mark(for: .after("A"), spans: some))
        for target in [ChannelMoves.Target.before("c2"), .after("c2"), .last("A")] {
            XCTAssertNil(moves.mark(for: target, spans: some))
        }
    }

    /// The web app has the same (apps/web/test/channelLists.test.ts, sameOrder).
    func testWhetherTwoListsStandAlike() {
        func like(_ change: (inout [ChannelMoves.Item]) -> Void) -> Bool {
            var other = list
            change(&other)
            return ChannelMoves(list).stands(like: ChannelMoves(other)) && ChannelMoves(other).stands(like: ChannelMoves(list))
        }
        XCTAssertTrue(like { $0.reverse() })
        XCTAssertTrue(like { items in items.indices.forEach { items[$0].position = items[$0].position * 7 + 3 } }, "other numbers, the same order")
        XCTAssertTrue(like { $0.remove(at: 0) }, "what is in one of them only")
        XCTAssertTrue(like { $0.removeAll { $0.id == "A" || $0.parentId == "A" } })
        XCTAssertFalse(like { $0[0].position = 2 }, "two outside changed places")
        XCTAssertFalse(like { $0[4].position = -1 }, "two in a category did")
        XCTAssertFalse(like { $0[5].position = 5 }, "two categories did")
        XCTAssertFalse(like { $0[7].parentId = "B" }, "a channel is in another category")
        XCTAssertFalse(like { $0[4].parentId = nil }, "a channel is outside")
        XCTAssertFalse(like { items in
            items.removeAll { $0.id == "c1" || $0.id == "A" }
            (items[2].parentId, items[2].position) = (nil, 2)
        }, "it is, and its category is in one of them only")
    }
}
