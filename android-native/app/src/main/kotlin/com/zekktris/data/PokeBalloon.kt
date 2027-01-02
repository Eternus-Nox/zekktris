package com.zekktris.data

import kotlin.math.PI
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/** A poke whose emoji rises through the open chat. [start]: [PetMotion.now]. */
data class RisingPoke(
    val channelId: String,
    val pokeId: String,
    val emoji: String,
    val count: Int,
    val start: Double,
)

/** One emoji on its way up, like a balloon. Lengths are dp; the numbers are
 *  those of iOS and the website. */
data class PokeBalloon(
    /** Where across the width, 0 to 1. */
    val across: Double,
    val size: Double,
    /** Seconds before it starts, and that it needs from below the bottom edge
     *  to above the top. */
    val delay: Double,
    val duration: Double,
    /** How far to each side, and the seconds for there and back. */
    val sway: Double,
    val period: Double,
    /** Where in its sway it begins, 0 to 1. */
    val phase: Double,
) {
    /** Its middle; [tilt] in degrees. */
    data class Place(val x: Double, val y: Double, val tilt: Double, val opacity: Double)

    /** Where it is after [t] seconds; null before it starts and once it is gone. */
    fun place(t: Double, width: Double, height: Double): Place? {
        val way = (t - delay) / duration
        if (way <= 0 || way >= 1) return null
        val swing = sin(2 * PI * ((t - delay) / period + phase))
        return Place(
            x = size / 2 + across * (width - size) + sway * swing,
            y = height + size - way * (height + 2 * size),
            tilt = 12 * swing * sway / 28,
            opacity = min(1.0, (1 - way) * 7),
        )
    }

    companion object {
        private const val LATEST = 1.4
        private const val SLOWEST = 4.2

        /** After this many seconds the last one is gone, whatever chance has drawn. */
        const val LONGEST = LATEST + SLOWEST

        /** The emojis of a poke that stands for [count]: the same ones for the
         *  same id. The small ones first: they are drawn behind the large ones. */
        fun all(id: String, count: Int): List<PokeBalloon> {
            val dice = Dice(id)
            val n = min(10 + 4 * max(count, 1), 30)
            // A strip of the width for each, in mixed order, so that they
            // don't crowd on one side.
            val strips = (0 until n).toMutableList()
            for (i in n - 1 downTo 1) {
                val other = (dice.next() * (i + 1)).toInt()
                strips[i] = strips[other].also { strips[other] = strips[i] }
            }
            return strips.map { strip ->
                PokeBalloon(
                    across = (strip + dice.next()) / n, size = dice.next(26.0, 54.0),
                    delay = dice.next(0.0, LATEST), duration = dice.next(2.6, SLOWEST),
                    sway = dice.next(10.0, 28.0), period = dice.next(1.6, 2.6), phase = dice.next(),
                )
            }.sortedBy { it.size }
        }
    }
}
