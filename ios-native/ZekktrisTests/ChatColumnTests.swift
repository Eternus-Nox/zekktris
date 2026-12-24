import XCTest

/// Where a chat's messages stand (ChatColumn).
final class ChatColumnTests: XCTestCase {
    /// A column with rows "0", "1", … that all have places from `root` on.
    private func column(_ heights: [CGFloat], root: Int = 0, at y: CGFloat = 0) -> ChatColumn {
        var column = ChatColumn()
        _ = column.setRows(heights.indices.map(String.init), keeping: [])
        column.start(with: String(root), at: y, height: heights[root])
        while let id = column.nextBelow { column.addBelow(height: heights[Int(id)!]) }
        while let id = column.nextAbove { column.addAbove(height: heights[Int(id)!]) }
        return column
    }

    func testRowsStandUnderEachOther() {
        let column = column([10, 20, 30], root: 1, at: 100)
        XCTAssertEqual(column.places, [
            .init(id: "0", y: 88, height: 10), .init(id: "1", y: 100, height: 20), .init(id: "2", y: 122, height: 30),
        ])
        XCTAssertTrue(column.reachesOldest)
        XCTAssertTrue(column.reachesNewest)
    }

    func testAnOlderPageMovesNothing() {
        var column = column([10, 20, 30])
        XCTAssertTrue(column.setRows(["a", "b", "0", "1", "2"], keeping: ["1"]))
        XCTAssertEqual(column.places.map(\.y), [0, 12, 34])
        XCTAssertFalse(column.reachesOldest)
        column.addAbove(height: 100)
        column.addAbove(height: 50)
        XCTAssertEqual(column.places.map(\.y), [-154, -102, 0, 12, 34])
        XCTAssertTrue(column.reachesOldest)
        XCTAssertEqual(column.first, 0)
    }

    func testNewRowsGoBelow() {
        var column = column([10, 20])
        XCTAssertTrue(column.setRows(["0", "1", "2"], keeping: ["1"]))
        XCTAssertEqual(column.nextBelow, "2")
        column.addBelow(height: 5)
        XCTAssertEqual(column.places.map(\.y), [0, 12, 34])
    }

    func testARowThatIsGoneClosesUpTowardsTheKeptOne() {
        var column = column([10, 20, 30, 40])
        XCTAssertTrue(column.setRows(["0", "1", "3"], keeping: ["1"]))
        XCTAssertEqual(column.place(of: "3")?.y, 34)
        XCTAssertEqual(column.place(of: "1")?.y, 12)
        XCTAssertTrue(column.setRows(["0", "3"], keeping: ["1", "3"]))
        XCTAssertEqual(column.place(of: "3")?.y, 34)
        XCTAssertEqual(column.place(of: "0")?.y, 22)
    }

    func testAPlaceholderBecomesTheMessageWhereItStands() {
        var column = column([10, 20])
        XCTAssertTrue(column.setRows(["0", "99"], renamed: ["1": "99"], keeping: ["1"]))
        XCTAssertEqual(column.place(of: "99"), .init(id: "99", y: 12, height: 20))
        XCTAssertNil(column.place(of: "1"))
    }

    func testOtherRowsAltogether() {
        var column = column([10, 20])
        XCTAssertFalse(column.setRows(["a", "b"], keeping: ["0", "1"]))
        XCTAssertTrue(column.places.isEmpty)
        XCTAssertNil(column.nextAbove)
        XCTAssertNil(column.nextBelow)
    }

    func testAKnownRowIsNotMeasuredTwice() {
        var column = column([10, 20, 30, 40], root: 3)
        column.start(with: "0", at: 0, height: 10)
        XCTAssertEqual(column.places.count, 4, "their heights were known")
        column.forgetHeights()
        XCTAssertTrue(column.places.isEmpty)
        column.start(with: "2", at: 0, height: 1)
        XCTAssertEqual(column.places.count, 1)
    }

    func testARowGrowsAwayFromTheOneThatStandsStill() {
        var column = column([10, 20, 30, 40])
        column.resize("0", to: 15, still: 1)
        XCTAssertEqual(column.places.map(\.y), [-5, 12, 34, 66])
        column.resize("1", to: 25, still: 1)
        XCTAssertEqual(column.places.map(\.y), [-5, 12, 39, 71])
        column.resize("3", to: 50, still: nil)
        XCTAssertEqual(column.places.map(\.y), [-15, 2, 29, 61])
        XCTAssertEqual(column.end, 111)
        // The still row itself, when only what stands above its message went.
        column.resize("2", to: 10, still: 3)
        XCTAssertEqual(column.places.map(\.y), [5, 22, 49, 61])
    }

    func testTheRowThatStandsStill() {
        let column = column([100, 100, 300, 100])
        // The one across the middle of the screen, or the last one before it.
        XCTAssertEqual(column.still(from: 50, to: 250), 1)
        XCTAssertEqual(column.still(from: 0, to: 202), 1)
        XCTAssertEqual(column.still(from: 0, to: 198), 0)
        XCTAssertEqual(column.still(from: 250, to: 450), 2)
        XCTAssertEqual(column.still(from: 5000, to: 5200), 3)
        XCTAssertNil(ChatColumn().still(from: 0, to: 200))
    }

    func testTheTopmostRow() {
        let column = column([100, 100, 300, 100])
        // The first that begins on the screen …
        XCTAssertEqual(column.topmost(from: 50, to: 250), 1)
        XCTAssertEqual(column.topmost(from: 0, to: 200), 0)
        // … or the one that fills it.
        XCTAssertEqual(column.topmost(from: 250, to: 450), 2)
        XCTAssertEqual(column.topmost(from: 450, to: 650), 3)
        XCTAssertNil(column.topmost(from: 5000, to: 5200))
    }

    /// A photo that gets its size late moves at most half of the screen.
    func testNoMoreThanHalfOfTheScreenMoves() {
        var random = Numbers(state: 7)
        for _ in 0..<2000 {
            var column = column((0..<30).map { _ in CGFloat(Int.random(in: 20...400, using: &random)) })
            let top = CGFloat(Int.random(in: 0...Int(column.end) - 600, using: &random)), middle = top + 300
            let before = column.places
            let row = before[Int.random(in: column.numbers(from: top, to: top + 600), using: &random)]
            column.resize(row.id, to: CGFloat(Int.random(in: 20...600, using: &random)), still: column.still(from: top, to: top + 600))
            let moved = zip(before, column.places).filter { $0.id != row.id && $0.y != $1.y }.map(\.0)
            XCTAssert(moved.allSatisfy { $0.y >= middle } || moved.allSatisfy { $0.end <= middle })
        }
    }

    /// Thousands of random changes, each checked against the rules themselves.
    func testRandomChangesKeepTheRules() {
        for seed in 1...60 as ClosedRange<UInt64> {
            var random = Numbers(state: seed)
            var column = ChatColumn()
            var next = 0
            var truth: [String: CGFloat] = [:]
            func new() -> String { next += 1; return "r\(next)" }
            func height(_ id: String) -> CGFloat {
                if truth[id] == nil { truth[id] = CGFloat(Int.random(in: 1...900, using: &random)) / 3 }
                return truth[id]!
            }
            var ids = (0..<Int.random(in: 1...30, using: &random)).map { _ in new() }
            XCTAssertFalse(column.setRows(ids, keeping: []))
            let root = ids.randomElement(using: &random)!
            column.start(with: root, at: 0, height: height(root))

            for step in 0..<120 {
                let what = "seed \(seed), step \(step)"
                let before = column
                switch Int.random(in: 0..<10, using: &random) {
                case 0...2:
                    if let id = column.nextAbove { column.addAbove(height: height(id)) }
                case 3...4:
                    if let id = column.nextBelow { column.addBelow(height: height(id)) }
                case 5...6:
                    guard let place = column.places.randomElement(using: &random) else { break }
                    let number = column.number(of: place.id)!
                    let still = Bool.random(using: &random) ? Int.random(in: 0..<ids.count, using: &random) : nil
                    truth[place.id] = CGFloat(Int.random(in: 1...900, using: &random)) / 3
                    column.resize(place.id, to: height(place.id), still: still)
                    if let still, let was = before.place(at: still) {
                        XCTAssertEqual(column.place(at: still)?.y, was.y, what)
                    } else if still == nil {
                        XCTAssertEqual(column.end, before.end, accuracy: 0.001, what)
                    } else if let still {
                        // The still row has no place: whatever is on its side of
                        // the changed row stays.
                        let other = number < still ? before.places.last! : before.places.first!
                        if other.id != place.id {
                            XCTAssertEqual(column.place(of: other.id)!.y, other.y, accuracy: 0.001, what)
                        }
                    }
                default:
                    // Rows come and go, and one gets its real id.
                    var after = ids
                    var renamed: [String: String] = [:]
                    if Bool.random(using: &random) { after.insert(contentsOf: (0..<Int.random(in: 1...20, using: &random)).map { _ in new() }, at: 0) }
                    if Bool.random(using: &random) { after.append(contentsOf: (0..<Int.random(in: 1...5, using: &random)).map { _ in new() }) }
                    if Int.random(in: 0..<4, using: &random) == 0 { after.insert(new(), at: Int.random(in: 0...after.count, using: &random)) }
                    if Int.random(in: 0..<3, using: &random) == 0 { after.removeAll { _ in Int.random(in: 0..<6, using: &random) == 0 } }
                    if Int.random(in: 0..<4, using: &random) == 0, let i = after.indices.randomElement(using: &random), truth[after[i]] != nil {
                        let id = new()
                        renamed[after[i]] = id
                        truth[id] = truth[after[i]]
                        after[i] = id
                    }
                    if after.isEmpty { after = [new()] }
                    let keeping = column.places.map(\.id).shuffled(using: &random)
                    let kept = column.setRows(after, renamed: renamed, keeping: keeping)
                    let survivor = keeping.first { after.contains(renamed[$0] ?? $0) }
                    XCTAssertEqual(kept, survivor != nil, what)
                    if let survivor {
                        XCTAssertEqual(column.place(of: renamed[survivor] ?? survivor)?.y, before.place(of: survivor)?.y, what)
                    } else {
                        let id = after.randomElement(using: &random)!
                        column.start(with: id, at: 0, height: height(id))
                    }
                    ids = after
                }
                check(column, ids, truth, what)
            }
        }
    }

    private func check(_ column: ChatColumn, _ ids: [String], _ truth: [String: CGFloat], _ what: String) {
        XCTAssertEqual(column.ids, ids, what)
        XCTAssertFalse(column.places.isEmpty, what)
        for (i, place) in column.places.enumerated() {
            XCTAssertEqual(place.id, ids[column.first + i], what)
            XCTAssertEqual(place.height, truth[place.id], what)
            if i > 0 {
                XCTAssertEqual(place.y, column.places[i - 1].end + ChatColumn.gap, accuracy: 0.001, what)
            }
        }
        for y in stride(from: column.top - 50, through: column.end + 50, by: 37) {
            let plain = column.places.firstIndex { $0.end > y }.map { $0 + column.first }
            XCTAssertEqual(column.number(at: y), plain, what)
            let shown = column.places.indices.filter { column.places[$0].end > y && column.places[$0].y < y + 200 }
            XCTAssertEqual(Array(column.numbers(from: y, to: y + 200)), shown.map { $0 + column.first }, what)
        }
    }

    private struct Numbers: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }
    }
}
