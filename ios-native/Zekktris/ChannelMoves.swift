import CoreGraphics
import Foundation

/// Dragging in the channel list: what a finger is over, and what letting go
/// there changes. The web app (lib/useChannelDragReorder.ts) and the Android
/// app (data/ChannelMoves.kt) follow the same rule.
struct ChannelMoves {
    /// A channel or a category. Threads have no place in the list.
    struct Item: Equatable {
        let id: String
        var isCategory = false
        /// A channel's category, nil for those outside of any.
        var parentId: String?
        var position = 0
    }

    /// What a finger is over: the upper or lower half of a row or heading, or
    /// the end of a category (nil: of the channels outside of any).
    enum Spot: Equatable {
        case on(String, upper: Bool)
        case end(String?)
    }

    enum Target: Equatable {
        case before(String)
        /// Of a category: behind all that is in it.
        case after(String)
        case into(String)
        case last(String?)
    }

    /// How a target is shown: a line at this height, or the heading lights up.
    enum Mark: Equatable {
        case line(CGFloat)
        case heading(String)
    }

    /// A row that gets another place: its index among those next to it.
    struct Change: Equatable {
        let id: String
        let position: Int
        /// It goes to another category (nil: out of all of them).
        var moved = false
        var parentId: String?

        /// As the server takes it. Null is "out of all categories"; without the
        /// field the channel stays in its category.
        var json: [String: Any] {
            var json: [String: Any] = ["id": id, "position": position]
            if moved { json["parentId"] = parentId ?? NSNull() }
            return json
        }
    }

    typealias Span = ClosedRange<CGFloat>

    /// So much of a heading's top is the end of the group before it.
    static let gap: CGFloat = 12

    private let categories: [Item]
    private let channels: [Item]
    private let collapsed: Set<String>

    init(_ items: [Item], collapsed: Set<String> = []) {
        let sorted = items.sorted(by: Self.standsBefore)
        categories = sorted.filter(\.isCategory)
        channels = sorted.filter { !$0.isCategory }
        self.collapsed = collapsed
    }

    static func standsBefore(_ a: Item, _ b: Item) -> Bool {
        (a.position, a.id.utf8.count, a.id) < (b.position, b.id.utf8.count, b.id)
    }

    /// Whether the channels that are in both stand in the same order, each in the same category.
    func stands(like other: ChannelMoves) -> Bool {
        func order(_ one: ChannelMoves, _ other: ChannelMoves) -> [[String?]] {
            let all = one.channels(in: nil) + one.categories.flatMap { [$0] + one.channels(in: $0.id) }
            return all.filter { other.item($0.id) != nil }.map { [$0.id, $0.parentId] }
        }
        return order(self, other) == order(other, self)
    }

    private func item(_ id: String) -> Item? {
        categories.first { $0.id == id } ?? channels.first { $0.id == id }
    }

    private func channels(in category: String?) -> [Item] {
        channels.filter { $0.parentId == category }
    }

    private func shown(in category: String?) -> [Item] {
        category.map(collapsed.contains) == true ? [] : channels(in: category)
    }

    // MARK: Where the finger is

    static func away(_ y: CGFloat, from span: Span) -> CGFloat {
        max(span.lowerBound - y, y - span.upperBound, 0)
    }

    /// The nearest of what is shown. `spans`: where each row and heading stands.
    func spot(at y: CGFloat, spans: [String: Span]) -> Spot? {
        var nearest: Spot?
        var least = CGFloat.infinity
        func consider(_ span: Span, _ spot: @autoclosure () -> Spot) {
            let away = Self.away(y, from: span)
            guard away < least else { return }
            least = away
            nearest = spot()
        }
        func consider(rowsIn category: String?) {
            for row in shown(in: category) {
                if let span = spans[row.id] { consider(span, .on(row.id, upper: y < span.middle)) }
            }
        }
        consider(rowsIn: nil)
        var before: String?
        for heading in categories {
            if let span = spans[heading.id] {
                let text = min(span.lowerBound + Self.gap, span.upperBound)
                consider(span.lowerBound...text, .end(before))
                consider(text...span.upperBound, .on(heading.id, upper: y < (text...span.upperBound).middle))
            }
            consider(rowsIn: heading.id)
            before = heading.id
        }
        return nearest
    }

    func mark(for target: Target, spans: [String: Span]) -> Mark? {
        switch target {
        case .into(let category):
            return .heading(category)
        case .before(let id):
            guard let top = spans[id]?.lowerBound else { return nil }
            return .line(categories.contains { $0.id == id } ? top + Self.gap / 2 : top)
        case .after(let id):
            // Its last rows may be out of sight, where none has a place.
            let rows = shown(in: id)
            let end = rows.isEmpty ? spans[id] : rows.reversed().lazy.compactMap { spans[$0.id] }.first
            return end.map { .line($0.upperBound) }
        case .last(let category):
            if let last = shown(in: category).last { return spans[last.id].map { .line($0.upperBound) } }
            if let category { return .heading(category) }
            return categories.first.flatMap { spans[$0.id] }.map { .line($0.lowerBound) }
        }
    }

    // MARK: Letting go

    func target(moving id: String, over spot: Spot) -> Target? {
        guard let source = item(id) else { return nil }
        if source.isCategory { return target(ofCategory: id, over: spot) }
        switch spot {
        case .end(let category):
            return .last(category)
        case .on(let row, let upper):
            if row == id { return nil }
            if categories.contains(where: { $0.id == row }) { return .into(row) }
            return upper ? .before(row) : .after(row)
        }
    }

    /// A category stays whole: it goes before another one, or behind all that is in it.
    private func target(ofCategory id: String, over spot: Spot) -> Target? {
        let category: String?
        var above = false
        switch spot {
        case .end(let end):
            category = end
        case .on(let row, let upper):
            guard let row = item(row) else { return nil }
            category = row.isCategory ? row.id : row.parentId
            above = row.isCategory && upper
        }
        guard let category else {
            guard let first = categories.first, first.id != id else { return nil }
            return .before(first.id)
        }
        if category == id { return nil }
        return above ? .before(category) : .after(category)
    }

    /// The rows that get another place.
    func changes(moving id: String, to target: Target) -> [Change] {
        guard let source = item(id) else { return [] }
        let parent: String?
        var neighbour: String?
        var offset = 0
        switch target {
        case .into(let category): parent = category
        case .last(let category): parent = category
        case .before(let row): (parent, neighbour) = (item(row)?.parentId, row)
        case .after(let row): (parent, neighbour, offset) = (item(row)?.parentId, row, 1)
        }
        // Gone meanwhile.
        if let wanted = neighbour ?? parent, item(wanted) == nil { return [] }

        var group = (source.isCategory ? categories : channels(in: parent)).filter { $0.id != id }
        let index = neighbour.flatMap { row in group.firstIndex { $0.id == row } }
        group.insert(source, at: index.map { $0 + offset } ?? group.count)
        if source.isCategory || source.parentId == parent { return numbered(group) }

        return numbered(channels(in: source.parentId).filter { $0.id != id })
            + numbered(group, arriving: id, in: parent)
    }

    private func numbered(_ group: [Item], arriving: String? = nil, in parent: String? = nil) -> [Change] {
        group.enumerated().compactMap { index, item in
            if item.id == arriving { return Change(id: item.id, position: index, moved: true, parentId: parent) }
            return item.position == index ? nil : Change(id: item.id, position: index)
        }
    }
}

private extension ClosedRange<CGFloat> {
    var middle: CGFloat { (lowerBound + upperBound) / 2 }
}
