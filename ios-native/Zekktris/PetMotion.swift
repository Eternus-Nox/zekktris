import CoreGraphics
import Foundation

// How the Zekk Pet moves and where it stands in the chat: numbers only, no
// view (ZekkPet.swift draws it, ChatPet.swift puts it over the messages). The
// website and Android use the same numbers.

/// How the pet is held at one moment. Lengths are units of its 100-unit box;
/// tilt and stretch are about the ground it stands on.
struct PetPose: Equatable {
    var x = 0.0
    var y = 0.0
    /// Degrees, clockwise.
    var tilt = 0.0
    var wide = 1.0
    var tall = 1.0
    /// Degrees its front is turned to the right: a glance, or all the way round.
    var turn = 0.0
    /// 0 the eyes are open, 1 closed.
    var lids = 0.0
    /// Seconds, for the Z that rise from a sleeping pet; nil: they stand still.
    var sleep: Double?

    /// Both at once. Of two hops, the higher one.
    func and(_ other: PetPose) -> PetPose {
        PetPose(x: x + other.x, y: min(y, other.y), tilt: tilt + other.tilt,
                wide: wide * other.wide, tall: tall * other.tall,
                turn: turn + other.turn, lids: max(lids, other.lids), sleep: sleep ?? other.sleep)
    }
}

/// Something the pet does once.
enum PetAct: CaseIterable {
    case hop, look, wiggle, spin
    /// Somebody poked.
    case shake
    /// Somebody stroked it.
    case squash

    /// What it does by itself now and then.
    static let idle: [PetAct] = [.hop, .look, .wiggle, .spin]

    var seconds: Double {
        switch self {
        case .hop: return 0.6
        case .look: return 2.2
        case .wiggle: return 0.9
        case .spin: return 1.2
        case .shake: return 0.7
        case .squash: return 0.15
        }
    }

    func pose(after elapsed: Double) -> PetPose {
        let u = elapsed / seconds
        guard u > 0, u < 1 else { return PetPose() }
        var p = PetPose()
        switch self {
        case .hop:
            // Down, up, and down a little again as it lands.
            p.tall = PetMotion.along([(0, 1), (0.2, 0.88), (0.35, 1.07), (0.7, 1.02), (0.82, 0.92), (1, 1)], u)
            p.wide = 1 + (1 - p.tall) * 0.7
            if u > 0.2, u < 0.8 { p.y = -15 * sin(.pi * (u - 0.2) / 0.6) }
        case .look:
            p.turn = PetMotion.along([(0, 0), (0.15, -32), (0.4, -32), (0.6, 32), (0.85, 32), (1, 0)], u)
        case .wiggle:
            p.tilt = 8 * sin(6 * .pi * u) * sin(.pi * u)
        case .spin:
            p.turn = PetMotion.along([(0, 0), (1, 360)], u)
        case .shake:
            p.x = 4 * sin(10 * .pi * u) * (1 - u)
            p.tilt = 1.5 * p.x
        case .squash:
            p.wide = 1 + 0.04 * sin(.pi * u)
            p.tall = 1 - 0.06 * sin(.pi * u)
        }
        return p
    }
}

/// An act and when it began.
struct PetReaction: Equatable {
    let act: PetAct
    let start: Date
}

enum PetMotion {
    /// An egg wobbles, a sleeping pet breathes, the others bob and do things.
    enum Kind { case egg, asleep, awake }

    /// The pet at `t` seconds, by the clock alone.
    static func pose(_ kind: Kind, at t: Double) -> PetPose {
        var p = PetPose()
        switch kind {
        case .egg:
            // Once every 3 s, still the rest of the time.
            p.tilt = along([(0, 0), (0.18, -4), (0.36, 4), (0.54, -4), (0.72, 0)], t.truncatingRemainder(dividingBy: 3))
        case .asleep:
            p.wide = 1 + 0.015 * (1 - cos(2 * .pi * t / 3.2))
            p.tall = p.wide
            p.sleep = t
        case .awake:
            p.y = -2 * cos(2 * .pi * t / 2.4)
            p.lids = lids(at: t)
            let now = idleAct(at: t)
            p = p.and(now.act.pose(after: now.elapsed))
        }
        return p
    }

    /// Whether it answers what happens in the chat. A sleeping one only wakes
    /// from a poke, for a moment.
    static func reacts(_ kind: Kind, _ act: PetAct) -> Bool { kind != .asleep || act != .hop }

    // MARK: Blinking, and a small act now and then

    static let blinkSeconds = 0.2

    /// A blink in every 4.5 s, begun within the first 1.5 of them: 3 to 6 s
    /// lie between two.
    static func lids(at t: Double) -> Double {
        let since = elapsed(at: t, every: 4.5, within: 1.5)
        return since > 0 && since < blinkSeconds ? sin(.pi * since / blinkSeconds) : 0
    }

    /// An act in every 9 s, begun within the first 3: 6 to 12 s lie between
    /// two. All four come before one comes again, in an order of chance.
    static func idleAct(at t: Double) -> (act: PetAct, elapsed: Double) {
        let n = Int(t / 9), acts = PetAct.idle.count
        var dice = Dice(seed: UInt32(truncatingIfNeeded: n / acts) ^ 0x5A17)
        let first = Int(dice.next() * Double(acts)), step = dice.next() < 0.5 ? 1 : acts - 1
        return (PetAct.idle[(first + step * (n % acts)) % acts], elapsed(at: t, every: 9, within: 3))
    }

    /// Seconds since the beginning that chance gave to this stretch of time
    /// (negative before it).
    private static func elapsed(at t: Double, every length: Double, within: Double) -> Double {
        let n = floor(t / length)
        var dice = Dice(seed: UInt32(truncatingIfNeeded: Int(n)))
        return t - n * length - dice.next(0, within)
    }

    /// The value at `u` on the way through `keys`, eased between each two.
    static func along(_ keys: [(at: Double, value: Double)], _ u: Double) -> Double {
        guard let next = keys.firstIndex(where: { $0.at > u }), next > 0 else {
            return u < keys[0].at ? keys[0].value : keys[keys.count - 1].value
        }
        let a = keys[next - 1], b = keys[next]
        let eased = (1 - cos(.pi * (u - a.at) / (b.at - a.at))) / 2
        return a.value + (b.value - a.value) * eased
    }
}

/// Where the pet stands over the messages: on which side, and how far up. One
/// place for all chats, kept on this device.
struct PetSpot: Equatable {
    /// Where it begins: in the upper part of the chat, which the owner asked for.
    /// Its middle is then at about 85 % of the chat's height.
    static let homeUp = 0.9
    /// 0 the lowest place, 1 the highest.
    var up = PetSpot.homeUp
    var onRight = true

    static let size: CGFloat = 76
    /// From the edge of the messages, at the side and at the top.
    static let edge: CGFloat = 8
    /// Below the lowest place: the down arrow, whether it shows or not, with
    /// 8 points of air (36 for its disc, which stands 2 above the text box).
    /// So the arrow, "Sent" and the newest message stay free.
    static let below: CGFloat = 46
    /// A finger that has moved less than this has tapped.
    static let dragFrom: CGFloat = 6

    /// Room for the pet at all: none between a keyboard and the top of a
    /// phone held sideways.
    static func fits(_ area: CGSize) -> Bool {
        area.height >= size + edge + below && area.width >= 2 * size
    }

    /// The pet's middle in an area as large as the messages.
    func centre(in area: CGSize) -> CGPoint {
        let rows = Self.rows(area), columns = Self.columns(area)
        return CGPoint(x: onRight ? columns.upperBound : columns.lowerBound,
                       y: rows.upperBound - min(max(up, 0), 1) * (rows.upperBound - rows.lowerBound))
    }

    /// Held at `point`: it stays over the messages.
    static func held(at point: CGPoint, in area: CGSize) -> CGPoint {
        let rows = rows(area), columns = columns(area)
        return CGPoint(x: min(max(point.x, columns.lowerBound), columns.upperBound),
                       y: min(max(point.y, rows.lowerBound), rows.upperBound))
    }

    /// Let go at `point`: the nearer side, at that height.
    init(letGoAt point: CGPoint, in area: CGSize) {
        let rows = Self.rows(area), at = Self.held(at: point, in: area)
        let room = rows.upperBound - rows.lowerBound
        up = room > 0 ? (rows.upperBound - at.y) / room : 0
        onRight = at.x >= area.width / 2
    }

    private static func rows(_ area: CGSize) -> ClosedRange<CGFloat> {
        let top = edge + size / 2
        return top...max(top, area.height - below - size / 2)
    }

    private static func columns(_ area: CGSize) -> ClosedRange<CGFloat> {
        let left = edge + size / 2
        return left...max(left, area.width - left)
    }

    // MARK: Kept on the device

    private static let sideKey = "zk.pet.side", upKey = "zk.pet.up"

    init() {}

    init(from kept: UserDefaults) {
        // Nothing kept is not the lowest place.
        up = kept.object(forKey: Self.upKey) as? Double ?? Self.homeUp
        onRight = kept.string(forKey: Self.sideKey) != "left"
    }

    func keep(in kept: UserDefaults) {
        kept.set(up, forKey: Self.upKey)
        kept.set(onRight ? "right" : "left", forKey: Self.sideKey)
    }
}
