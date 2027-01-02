package com.zekktris.data

/** An animation that can be switched off: Settings › Appearance › Animations.
 *  Kept on this device under [key], as "on" or "off". */
enum class Motion(val key: String) {
    /** A poke's emoji rises through the chat. */
    Pokes("zk.motion.pokes"),

    /** The Zekk Pet breathes, blinks and hops. */
    Pet("zk.motion.pet"),

    /** The fog over hidden words drifts. */
    Fog("zk.motion.fog");

    companion object {
        /** On unless switched off. Where the system asks for less motion it
         *  begins switched off, and can be switched on. */
        fun plays(kept: String?, lessMotion: Boolean): Boolean = kept?.let { it == "on" } ?: !lessMotion
    }
}

/** Chance that comes out the same for the same seed (mulberry32, as on iOS
 *  and the website), so what is drawn from it can be worked out anew for
 *  every picture instead of being remembered. */
class Dice(seed: Int) {
    private var state = seed

    /** A seed from an id (FNV-1a). */
    constructor(seed: String) : this(
        seed.toByteArray().fold(0x811C9DC5.toInt()) { hash, byte -> (hash xor (byte.toInt() and 0xFF)) * 16_777_619 },
    )

    /** From here on as if made anew from that seed. */
    fun again(seed: Int) { state = seed }

    /** The next throw: 0 up to, but not, 1. */
    fun next(): Double {
        state += 0x6D2B79F5
        var t = (state xor (state ushr 15)) * (state or 1)
        t = t xor (t + (t xor (t ushr 7)) * (t or 61))
        return (t xor (t ushr 14)).toUInt().toDouble() / 4_294_967_296.0
    }

    fun next(from: Double, to: Double): Double = from + (to - from) * next()
}
