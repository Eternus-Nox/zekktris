package com.zekktris.ui.components

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import com.zekktris.data.Dice
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * The fog over hidden words: fine dots that come, drift a little and go. They
 * are worked out anew for every picture, so nothing has to be remembered.
 * [boxes]: where the words are, line by line, in dp. There are never more dots
 * than [most].
 */
class Fog(private val boxes: List<Rect>, most: Int) {
    private val thin = min(1f, most / max(1f, boxes.sumOf { (it.width * it.height / ROOM).toDouble() }.toFloat()))
    private val each = boxes.map { (it.width * it.height / ROOM * thin).roundToInt() }
    val count = each.sum()

    /** What is done with a dot: where it is, its size, and how bright: up to 0.9, and softly there and gone. */
    fun interface Draw {
        fun dot(x: Float, y: Float, size: Float, bright: Float)
    }

    /** The dots at a time in seconds. */
    fun dots(time: Double, draw: Draw) {
        val dot = Dot()
        var n = 0
        for (i in boxes.indices) repeat(each[i]) {
            n++
            dot.at(boxes[i], n, time)
            draw.dot(dot.x, dot.y, dot.size, dot.bright)
        }
    }

    /** One of them. (Used again for the next: there are thousands in every picture.) */
    private class Dot {
        var x = 0f
        var y = 0f
        var size = 0f
        var bright = 0f
        private val dice = Dice(0)
        private var age = 0.0

        fun at(box: Rect, n: Int, time: Double) {
            val seed = n * -1_640_531_535
            dice.again(seed)
            val life = dice.next(0.7, 2.0)
            val since = time + dice.next(0.0, life)
            // Every time it is over, it begins again elsewhere.
            val times = floor(since / life)
            age = since / life - times
            dice.again(seed xor (times.toLong().toInt() * -2_048_144_777))
            val way = dice.next(0.0, 2 * PI)
            val far = dice.next(3.0, 12.0) * life
            x = drift(cos(way) * far, box.left, box.right)
            y = drift(sin(way) * far, box.top, box.bottom)
            size = dice.next(0.9, 1.8).toFloat()
            bright = (dice.next(0.25, 0.9) * sin(PI * age)).toFloat()
        }

        /** Never out of its line. */
        private fun drift(by: Double, from: Float, to: Float): Float {
            val start = dice.next(from.toDouble(), to.toDouble())
            val most = (to - from) / 2.0
            val far = by.coerceIn(-most, most)
            return (start + age * (if (start + far in from.toDouble()..to.toDouble()) far else -far)).toFloat()
        }
    }

    companion object {
        /** One for so many square dp. */
        const val ROOM = 9f
    }
}

/** A round spot without fog. */
data class Hole(val middle: Offset, val radius: Float)

/** Where a hidden place is wiped clear. In dp, like the boxes; times in seconds. */
data class Wipe(val place: Int, val spots: List<Offset>, val move: Move = Move.Rests) {
    sealed interface Move {
        data object Rests : Move

        /** From the last spot on, over all of it. */
        data class Opens(val whole: Float, val since: Double) : Move

        /** The fog comes back, from the edges to the last spot. */
        data class Closes(val whole: Float, val since: Double) : Move

        /** It comes back where too little was wiped. */
        data class Fades(val since: Double) : Move
    }

    /** The spots as circles. */
    fun holes(time: Double): List<Hole> {
        fun part(since: Double, seconds: Double) = ((time - since) / seconds).coerceIn(0.0, 1.0).toFloat()
        val (each, last) = when (move) {
            Move.Rests -> REACH to REACH
            is Move.Opens -> REACH to REACH + move.whole * part(move.since, OPENING).let { it * it }
            is Move.Closes -> 0f to move.whole * (1 - part(move.since, CLOSING)).let { it * it }
            is Move.Fades -> (REACH * (1 - part(move.since, FADING))).let { it to it }
        }
        return spots.mapIndexed { n, spot -> Hole(spot, if (n == spots.lastIndex) last else each) }.filter { it.radius > 0 }
    }

    companion object {
        /** As far as a finger clears. Within [CLEAR_PART] of it nothing is left at all, from there on more and more. */
        const val REACH = 28f
        const val CLEAR_PART = 0.4f
        const val OPENING = 0.42
        const val CLOSING = 0.6
        const val FADING = 0.3

        /** How many spots there are at most: each one costs something to draw. */
        const val MOST = 60

        /** So much of it wiped is all of it. */
        const val ENOUGH = 0.5f

        /** How much fog is left at a point: 0 where it is wiped away, 1 elsewhere. */
        fun left(x: Float, y: Float, holes: List<Hole>): Float {
            var left = 1f
            for (hole in holes) {
                val away = hypot(hole.middle.x - x, hole.middle.y - y) / hole.radius
                left *= ((away - CLEAR_PART) / (1 - CLEAR_PART)).coerceIn(0f, 1f)
            }
            return left
        }

        /** How large a circle around a point clears all of it, in spite of its soft edge. */
        fun whole(boxes: List<Rect>, from: Offset): Float =
            (boxes.maxOfOrNull { box -> listOf(box.topLeft, box.topRight, box.bottomLeft, box.bottomRight).maxOf { (it - from).getDistance() } } ?: 1f) / CLEAR_PART

        /** How much of the boxes is clear, 0 to 1: looked at every few dp. */
        fun share(boxes: List<Rect>, spots: List<Offset>): Float {
            val step = 6f
            val near = REACH * 0.75f
            var all = 0
            var clear = 0
            for (box in boxes) {
                var y = box.top + step / 2
                while (y < box.bottom) {
                    var x = box.left + step / 2
                    while (x < box.right) {
                        all++
                        if (spots.any { hypot(it.x - x, it.y - y) <= near }) clear++
                        x += step
                    }
                    y += step
                }
            }
            return if (all == 0) 1f else clear.toFloat() / all
        }

        /** How long words stay clear, in seconds: time to read them, slowly. */
        fun stays(letters: Int): Double = min(60.0, 5 + 0.1 * letters)
    }
}
