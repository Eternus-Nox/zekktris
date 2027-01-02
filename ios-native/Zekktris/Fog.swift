import SwiftUI

/// The fog over hidden words: fine dots that come, drift a little and go. They
/// are worked out anew for every picture, so nothing has to be remembered.
struct Fog {
    /// Where the words are, line by line.
    let boxes: [CGRect]

    struct Dot: Equatable {
        let place: CGPoint
        let size: Double
        /// Up to 0.9. Comes and goes softly.
        let bright: Double
    }

    /// One for so many square points, and never more than so many in all.
    static let room = 9.0, most = 2_400.0

    /// At a time in seconds.
    func dots(at time: Double) -> [Dot] {
        let all = boxes.reduce(0) { $0 + $1.width * $1.height } / Self.room
        let thin = min(1, Self.most / max(all, 1))
        var n: UInt32 = 0
        return boxes.flatMap { box in
            (0..<Int((box.width * box.height / Self.room * thin).rounded())).map { _ in
                n += 1
                return Self.dot(n, in: box, at: time)
            }
        }
    }

    private static func dot(_ n: UInt32, in box: CGRect, at time: Double) -> Dot {
        let seed = n &* 2_654_435_761
        var dice = Dice(seed: seed)
        let life = dice.next(0.7, 2), since = time + dice.next(0, life)
        // Every time it is over, it begins again elsewhere.
        let times = (since / life).rounded(.down), age = since / life - times
        dice = Dice(seed: seed ^ (UInt32(truncatingIfNeeded: Int(times)) &* 2_246_822_519))
        let way = dice.next(0, 2 * .pi), far = dice.next(3, 12) * life
        /// Never out of its line.
        func drift(_ by: Double, from: ClosedRange<CGFloat>) -> Double {
            let start = dice.next(from.lowerBound, from.upperBound), most = (from.upperBound - from.lowerBound) / 2
            let by = min(max(by, -most), most)
            return start + age * (from.contains(start + by) ? by : -by)
        }
        let x = drift(cos(way) * far, from: box.minX...box.maxX), y = drift(sin(way) * far, from: box.minY...box.maxY)
        return Dot(place: CGPoint(x: x, y: y), size: dice.next(0.9, 1.8), bright: dice.next(0.25, 0.9) * sin(.pi * age))
    }
}

/// Where a hidden place is wiped clear.
struct Wipe: Equatable {
    enum Move: Equatable {
        case rests
        /// From the last spot on, over all of it.
        case opens(whole: CGFloat, since: Date)
        /// The fog comes back, from the edges to the last spot.
        case closes(whole: CGFloat, since: Date)
        /// It comes back where too little was wiped.
        case fades(since: Date)
    }

    let place: Int
    var spots: [CGPoint]
    var move = Move.rests

    /// As far as a finger clears. Within `clearPart` of it nothing is left at
    /// all, from there on more and more.
    static let reach: CGFloat = 28, clearPart: CGFloat = 0.4
    static let opening = 0.42, closing = 0.6, fading = 0.3
    /// How many spots there are at most: each one costs something to draw.
    static let most = 60
    /// So much of it wiped is all of it.
    static let enough = 0.5

    /// How far each spot reaches now, and the last one.
    func reach(at time: Date) -> (each: CGFloat, last: CGFloat) {
        func part(_ since: Date, _ seconds: Double) -> CGFloat { min(1, max(0, time.timeIntervalSince(since) / seconds)) }
        func square(_ x: CGFloat) -> CGFloat { x * x }
        switch move {
        case .rests: return (Self.reach, Self.reach)
        case .opens(let whole, let since): return (Self.reach, Self.reach + whole * square(part(since, Self.opening)))
        case .closes(let whole, let since): return (0, whole * square(1 - part(since, Self.closing)))
        case .fades(let since):
            let left = Self.reach * (1 - part(since, Self.fading))
            return (left, left)
        }
    }

    /// The spots as circles.
    func holes(at time: Date) -> [(middle: CGPoint, radius: CGFloat)] {
        let reach = reach(at: time)
        return spots.indices.map { (spots[$0], $0 == spots.count - 1 ? reach.last : reach.each) }.filter { $0.1 > 0 }
    }

    /// How much fog is left at a point: 0 where it is wiped away, 1 elsewhere.
    static func left(at point: CGPoint, _ holes: [(middle: CGPoint, radius: CGFloat)]) -> Double {
        holes.reduce(1) { left, hole in
            guard left > 0 else { return 0 }
            let away = hypot(hole.middle.x - point.x, hole.middle.y - point.y) / hole.radius
            return left * min(1, max(0, (away - clearPart) / (1 - clearPart)))
        }
    }

    /// How large a circle around a point clears all of it, in spite of its soft edge.
    static func whole(_ boxes: [CGRect], from point: CGPoint) -> CGFloat {
        let corners = boxes.flatMap { box in [box.minX, box.maxX].flatMap { x in [box.minY, box.maxY].map { hypot(x - point.x, $0 - point.y) } } }
        return (corners.max() ?? 1) / clearPart
    }

    /// How much of the boxes is clear, 0 to 1: looked at every few points.
    static func share(of boxes: [CGRect], _ spots: [CGPoint]) -> Double {
        let step: CGFloat = 6, near = reach * 0.75
        var all = 0, clear = 0
        for box in boxes {
            for y in stride(from: box.minY + step / 2, to: box.maxY, by: step) {
                for x in stride(from: box.minX + step / 2, to: box.maxX, by: step) {
                    all += 1
                    if spots.contains(where: { hypot($0.x - x, $0.y - y) <= near }) { clear += 1 }
                }
            }
        }
        return all == 0 ? 1 : Double(clear) / Double(all)
    }

    /// How long words stay clear, in seconds: time to read them, slowly.
    static func stays(letters: Int) -> Double { min(60, 5 + 0.1 * Double(letters)) }
}
