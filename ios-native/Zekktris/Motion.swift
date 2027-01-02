import SwiftUI

/// An animation that can be switched off: Settings › Appearance › Animations.
/// Kept on this device, as "on" or "off".
enum Motion: String {
    /// A poke's emoji rises through the chat.
    case pokes = "zk.motion.pokes"
    /// The Zekk Pet breathes, blinks and hops.
    case pet = "zk.motion.pet"
    /// The fog over hidden words drifts.
    case fog = "zk.motion.fog"

    /// On unless switched off. Where the system asks for less motion it
    /// begins switched off, and can be switched on.
    static func plays(kept: String?, lessMotion: Bool) -> Bool {
        kept.map { $0 == "on" } ?? !lessMotion
    }
}

/// Whether an animation plays, for a view: `@MotionSetting(.pet) private var
/// petMoves`. `$petMoves` is its switch.
@propertyWrapper
struct MotionSetting: DynamicProperty {
    @AppStorage private var kept: String?
    @Environment(\.accessibilityReduceMotion) private var lessMotion

    init(_ motion: Motion) { _kept = AppStorage(motion.rawValue) }

    var wrappedValue: Bool { Motion.plays(kept: kept, lessMotion: lessMotion) }
    var projectedValue: Binding<Bool> {
        Binding(get: { wrappedValue }, set: { kept = $0 ? "on" : "off" })
    }
}

/// Chance that comes out the same for the same seed (mulberry32, which fits
/// in a line of JavaScript or Kotlin too), so what is drawn from it can be
/// worked out anew for every picture instead of being remembered.
struct Dice {
    private var state: UInt32

    init(seed: UInt32) { state = seed }

    /// A seed from an id (FNV-1a).
    init(seed: String) {
        state = seed.utf8.reduce(2_166_136_261) { ($0 ^ UInt32($1)) &* 16_777_619 }
    }

    /// The next throw: 0 up to, but not, 1.
    mutating func next() -> Double {
        state = state &+ 0x6D2B_79F5
        var t = (state ^ (state >> 15)) &* (state | 1)
        t ^= t &+ ((t ^ (t >> 7)) &* (t | 61))
        return Double(t ^ (t >> 14)) / 4_294_967_296
    }

    mutating func next(_ from: Double, _ to: Double) -> Double { from + (to - from) * next() }
}
