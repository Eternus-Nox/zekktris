import CoreGraphics

/// Where the messages of a chat stand, worked out from measured heights: no
/// view, and no guess. (The list that shows them is ChatList.)
///
/// Rows stand on a canvas of their own, y growing downwards. A row's y never
/// changes because rows were put in above it or below it: older ones get
/// smaller y's, newer ones larger. That is what keeps the messages on the
/// screen where they are while history loads.
///
/// Only a run of neighbours has places, starting from the row the list landed
/// on and growing both ways as rows are measured. A row without a measured
/// height has no place, and the reader can't scroll to where it isn't yet.
struct ChatColumn {
    struct Place: Equatable {
        let id: String
        var y: CGFloat
        var height: CGFloat
        var end: CGFloat { y + height }
    }

    /// The room between two rows.
    static let gap: CGFloat = 2

    /// Every loaded row, oldest first.
    private(set) var ids: [String] = []
    private var numbers: [String: Int] = [:]
    private var heights: [String: CGFloat] = [:]
    /// The rows that have a place, and which of `ids` the first of them is.
    private(set) var places: [Place] = []
    private(set) var first = 0

    var top: CGFloat { places.first?.y ?? 0 }
    var end: CGFloat { places.last?.end ?? 0 }
    /// The oldest, or the newest, loaded row has its place.
    var reachesOldest: Bool { !places.isEmpty && first == 0 }
    var reachesNewest: Bool { !places.isEmpty && first + places.count == ids.count }

    /// The next row up, and down, that has no place yet.
    var nextAbove: String? { !places.isEmpty && first > 0 ? ids[first - 1] : nil }
    var nextBelow: String? {
        let next = first + places.count
        return !places.isEmpty && next < ids.count ? ids[next] : nil
    }

    func number(of id: String) -> Int? { numbers[id] }
    func height(of id: String) -> CGFloat? { heights[id] }

    /// The place of the `number`th loaded row.
    func place(at number: Int) -> Place? {
        let i = number - first
        return places.indices.contains(i) ? places[i] : nil
    }

    func place(of id: String) -> Place? { numbers[id].flatMap(place(at:)) }

    // MARK: Giving places

    /// Start anew with one row at `y`, then take in the neighbours whose
    /// heights are known.
    mutating func start(with id: String, at y: CGFloat, height: CGFloat) {
        guard let number = numbers[id] else { return }
        heights[id] = height
        first = number
        places = [Place(id: id, y: y, height: height)]
        takeInKnownRows()
    }

    /// Give the next row up its place, now that it is measured.
    mutating func addAbove(height: CGFloat) {
        guard let id = nextAbove else { return }
        heights[id] = height
        places.insert(Place(id: id, y: top - Self.gap - height, height: height), at: 0)
        first -= 1
        takeInKnownRows()
    }

    /// Give the next row down its place, now that it is measured.
    mutating func addBelow(height: CGFloat) {
        guard let id = nextBelow else { return }
        heights[id] = height
        places.append(Place(id: id, y: end + Self.gap, height: height))
        takeInKnownRows()
    }

    /// Rows measured before get their places again without a view.
    private mutating func takeInKnownRows() {
        while let id = nextBelow, let height = heights[id] {
            places.append(Place(id: id, y: end + Self.gap, height: height))
        }
        var above: [Place] = []
        var y = top
        while first > 0, let height = heights[ids[first - 1]] {
            first -= 1
            y -= Self.gap + height
            above.append(Place(id: ids[first], y: y, height: height))
        }
        if !above.isEmpty { places.insert(contentsOf: above.reversed(), at: 0) }
    }

    /// Move the whole canvas.
    mutating func shift(by more: CGFloat) {
        for i in places.indices { places[i].y += more }
    }

    /// Forget every height and place (another width, another text size).
    mutating func forgetHeights() {
        heights = [:]
        places = []
        first = 0
    }

    // MARK: Changes

    /// A row has another height. `still` is the number of the row that keeps
    /// its top: rows before it give way upwards, it and the rows after it
    /// downwards. Without one, the end of the chat keeps its place and
    /// everything gives way upwards.
    mutating func resize(_ id: String, to height: CGFloat, still: Int?) {
        heights[id] = height
        guard let number = numbers[id], place(at: number) != nil else { return }
        let i = number - first
        let more = height - places[i].height
        guard more != 0 else { return }
        places[i].height = height
        if let still, number >= still {
            for j in places.indices where j > i { places[j].y += more }
        } else {
            for j in places.indices where j <= i { places[j].y -= more }
        }
    }

    /// Other rows: a page of history, an arrival, a deletion, another window.
    /// `renamed` says which row goes on under which new id (a sent message's
    /// placeholder, once the server has answered). The first row of `keeping`
    /// that is still there keeps its place and the others line up with it.
    /// False when none of them is left: there is nothing to line up with.
    mutating func setRows(_ new: [String], renamed: [String: String] = [:], keeping: [String]) -> Bool {
        let old = self
        for (from, to) in renamed {
            if let height = heights.removeValue(forKey: from) { heights[to] = height }
        }
        ids = []
        ids.reserveCapacity(new.count)
        numbers = Dictionary(minimumCapacity: new.count)
        // The store keeps ids unique; a second row under the same id could
        // only be drawn on top of the first.
        for id in new where numbers[id] == nil {
            numbers[id] = ids.count
            ids.append(id)
        }
        places = []
        first = 0
        for id in keeping {
            let now = renamed[id] ?? id
            guard numbers[now] != nil, let place = old.place(of: id) else { continue }
            start(with: now, at: place.y, height: place.height)
            break
        }
        return !places.isEmpty
    }

    // MARK: Looking

    /// The number of the first placed row that ends below `y`.
    func number(at y: CGFloat) -> Int? {
        guard !places.isEmpty else { return nil }
        var low = 0, high = places.count
        while low < high {
            let middle = (low + high) / 2
            if places[middle].end > y { high = middle } else { low = middle + 1 }
        }
        return low < places.count ? first + low : nil
    }

    /// The numbers of the placed rows that show between `from` and `to`.
    func numbers(from: CGFloat, to: CGFloat) -> Range<Int> {
        guard let start = number(at: from) else { return first + places.count ..< first + places.count }
        var next = start
        while let place = place(at: next), place.y < to { next += 1 }
        return start..<next
    }

    /// The row that stays where it is when others change their height: the one
    /// across the middle of the screen. Those above it give way upwards, those
    /// below it downwards, so no more than half of the screen ever moves.
    func still(from: CGFloat, to: CGFloat) -> Int? {
        guard !places.isEmpty else { return nil }
        return number(at: (from + to) / 2) ?? first + places.count - 1
    }

    /// The first row that begins on the screen, or the one that fills it.
    func topmost(from: CGFloat, to: CGFloat) -> Int? {
        guard let start = number(at: from), let place = place(at: start) else { return nil }
        if place.y >= from { return start }
        if let next = self.place(at: start + 1), next.y < to { return start + 1 }
        return start
    }
}
