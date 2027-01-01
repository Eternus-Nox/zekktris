import SwiftUI

/// A poke whose emoji rises through the open chat.
struct RisingPoke: Equatable {
    let channelId: String
    let pokeId: String
    let emoji: String
    let count: Int
    let start: Date
}

/// One emoji on its way up, like a balloon.
struct PokeBalloon: Equatable {
    /// Where across the width, 0 to 1.
    let across: Double
    let size: Double
    /// Seconds before it starts, and that it needs from below the bottom edge
    /// to above the top.
    let delay: Double
    let duration: Double
    /// How far to each side, and the seconds for there and back.
    let sway: Double
    let period: Double
    /// Where in its sway it begins, 0 to 1.
    let phase: Double

    struct Place: Equatable {
        let x: Double
        let y: Double
        /// Degrees.
        let tilt: Double
        let opacity: Double
    }

    /// The emojis of a poke that stands for `count`: the same ones for the
    /// same id. The small ones first: they are drawn behind the large ones.
    static func all(id: String, count: Int) -> [PokeBalloon] {
        var dice = Dice(seed: id)
        let n = min(10 + 4 * max(count, 1), 30)
        // A strip of the width for each, in mixed order, so that they don't
        // crowd on one side.
        var strips = Array(0..<n)
        for i in stride(from: n - 1, to: 0, by: -1) { strips.swapAt(i, Int(dice.next() * Double(i + 1))) }
        return strips.map { strip in
            PokeBalloon(across: (Double(strip) + dice.next()) / Double(n), size: dice.next(26, 54),
                        delay: dice.next(0, latest), duration: dice.next(2.6, slowest),
                        sway: dice.next(10, 28), period: dice.next(1.6, 2.6), phase: dice.next())
        }.sorted { $0.size < $1.size }
    }

    /// After this many seconds the last one is gone, whatever chance has drawn.
    static let longest = latest + slowest
    private static let latest = 1.4, slowest = 4.2

    /// Where it is after `t` seconds; nil before it starts and once it is gone.
    func place(at t: Double, in area: CGSize) -> Place? {
        let way = (t - delay) / duration
        guard way > 0, way < 1 else { return nil }
        let swing = sin(2 * .pi * ((t - delay) / period + phase))
        return Place(x: size / 2 + across * (area.width - size) + sway * swing,
                     y: area.height + size - way * (area.height + 2 * size),
                     tilt: 12 * swing * sway / 28,
                     opacity: min(1, (1 - way) * 7))
    }
}

/// The emojis of a poke, rising over the whole chat. Never in the way of a
/// touch, and nothing for a screen reader: the bar under the header says it.
struct PokeBalloonsView: View {
    let poke: RisingPoke
    private let balloons: [PokeBalloon]

    init(poke: RisingPoke) {
        self.poke = poke
        balloons = PokeBalloon.all(id: poke.pokeId, count: poke.count)
    }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 60)) { timeline in
            let t = timeline.date.timeIntervalSince(poke.start)
            Canvas { ctx, size in
                // Drawn at the largest size and made smaller, never the
                // other way round.
                let emoji = ctx.resolve(Text(poke.emoji).font(.system(size: 54)))
                for one in balloons {
                    guard let at = one.place(at: t, in: size) else { continue }
                    var place = ctx
                    place.opacity = at.opacity
                    place.translateBy(x: at.x, y: at.y)
                    place.rotate(by: .degrees(at.tilt))
                    place.scaleBy(x: one.size / 54, y: one.size / 54)
                    place.draw(emoji, at: .zero)
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
