package com.zekktris.data

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

// How the Zekk Pet moves and where it stands in the chat: numbers only, no
// Android types (ui/components/ZekkPet.kt draws it, ChatPet.kt puts it over
// the messages). iOS and the website use the same numbers.

/** How the pet is held at one moment. Lengths are units of its 100-unit box;
 *  tilt and stretch are about the ground it stands on. */
data class PetPose(
    val x: Double = 0.0,
    val y: Double = 0.0,
    /** Degrees, clockwise. */
    val tilt: Double = 0.0,
    val wide: Double = 1.0,
    val tall: Double = 1.0,
    /** Degrees its front is turned to the right: a glance, or all the way round. */
    val turn: Double = 0.0,
    /** 0 the eyes are open, 1 closed. */
    val lids: Double = 0.0,
    /** Seconds, for the Z that rise from a sleeping pet; 0: they stand still. */
    val sleep: Double = 0.0,
) {
    /** Both at once. Of two hops, the higher one. */
    fun and(other: PetPose) = PetPose(
        x = x + other.x, y = min(y, other.y), tilt = tilt + other.tilt,
        wide = wide * other.wide, tall = tall * other.tall,
        turn = turn + other.turn, lids = max(lids, other.lids), sleep = max(sleep, other.sleep),
    )
}

/** Something the pet does once. */
enum class PetAct(val seconds: Double) {
    Hop(0.6), Look(2.2), Wiggle(0.9), Spin(1.2),

    /** Somebody poked. */
    Shake(0.7),

    /** Somebody stroked it. */
    Squash(0.15);

    fun pose(after: Double): PetPose {
        val u = after / seconds
        if (u <= 0 || u >= 1) return PetPose()
        return when (this) {
            Hop -> {
                // Down, up, and down a little again as it lands.
                val tall = PetMotion.along(u, 0.0 to 1.0, 0.2 to 0.88, 0.35 to 1.07, 0.7 to 1.02, 0.82 to 0.92, 1.0 to 1.0)
                PetPose(
                    y = if (u > 0.2 && u < 0.8) -15 * sin(PI * (u - 0.2) / 0.6) else 0.0,
                    tall = tall, wide = 1 + (1 - tall) * 0.7,
                )
            }
            Look -> PetPose(
                turn = PetMotion.along(u, 0.0 to 0.0, 0.15 to -32.0, 0.4 to -32.0, 0.6 to 32.0, 0.85 to 32.0, 1.0 to 0.0),
            )
            Wiggle -> PetPose(tilt = 8 * sin(6 * PI * u) * sin(PI * u))
            Spin -> PetPose(turn = PetMotion.along(u, 0.0 to 0.0, 1.0 to 360.0))
            Shake -> {
                val x = 4 * sin(10 * PI * u) * (1 - u)
                PetPose(x = x, tilt = 1.5 * x)
            }
            Squash -> PetPose(wide = 1 + 0.04 * sin(PI * u), tall = 1 - 0.06 * sin(PI * u))
        }
    }

    companion object {
        /** What it does by itself now and then. */
        val IDLE = listOf(Hop, Look, Wiggle, Spin)
    }
}

/** An act and when it began, in seconds of [PetMotion.now]. */
data class PetReaction(val act: PetAct, val start: Double)

object PetMotion {
    /** An egg wobbles, a sleeping pet breathes, the others bob and do things. */
    enum class Kind { Egg, Asleep, Awake }

    fun kind(stage: ZekkPet.Stage, mood: ZekkPet.Mood): Kind = when {
        mood == ZekkPet.Mood.Asleep -> Kind.Asleep
        stage == ZekkPet.Stage.Egg -> Kind.Egg
        else -> Kind.Awake
    }

    /** The clock everything here goes by, in seconds. */
    fun now(): Double = System.currentTimeMillis() / 1000.0

    /** The pet at [t] seconds: by the clock alone, and its [reaction]. */
    fun pose(kind: Kind, t: Double, reaction: PetReaction? = null): PetPose {
        val pose = when (kind) {
            // Once every 3 s, still the rest of the time.
            Kind.Egg -> PetPose(tilt = along(t % 3, 0.0 to 0.0, 0.18 to -4.0, 0.36 to 4.0, 0.54 to -4.0, 0.72 to 0.0))
            Kind.Asleep -> {
                val breath = 1 + 0.015 * (1 - cos(2 * PI * t / 3.2))
                PetPose(wide = breath, tall = breath, sleep = t)
            }
            Kind.Awake -> {
                val (act, elapsed) = idleAct(t)
                PetPose(y = -2 * cos(2 * PI * t / 2.4), lids = lids(t)).and(act.pose(elapsed))
            }
        }
        return if (reaction != null && reacts(kind, reaction.act)) pose.and(reaction.act.pose(t - reaction.start)) else pose
    }

    /** Whether it answers what happens in the chat. A sleeping one only wakes
     *  from a poke, for a moment. */
    fun reacts(kind: Kind, act: PetAct): Boolean = kind != Kind.Asleep || act != PetAct.Hop

    // ── Blinking, and a small act now and then ────────────────────────────

    private const val BLINK_SECONDS = 0.2

    /** A blink in every 4.5 s, begun within the first 1.5 of them: 3 to 6 s
     *  lie between two. */
    fun lids(t: Double): Double {
        val since = elapsed(t, every = 4.5, within = 1.5)
        return if (since > 0 && since < BLINK_SECONDS) sin(PI * since / BLINK_SECONDS) else 0.0
    }

    /** An act in every 9 s, begun within the first 3: 6 to 12 s lie between
     *  two. All four come before one comes again, in an order of chance. */
    fun idleAct(t: Double): Pair<PetAct, Double> {
        val n = (t / 9).toInt()
        val acts = PetAct.IDLE.size
        val dice = Dice((n / acts) xor 0x5A17)
        val first = (dice.next() * acts).toInt()
        val step = if (dice.next() < 0.5) 1 else acts - 1
        return PetAct.IDLE[(first + step * (n % acts)) % acts] to elapsed(t, every = 9.0, within = 3.0)
    }

    /** Seconds since the beginning that chance gave to this stretch of time
     *  (negative before it). */
    private fun elapsed(t: Double, every: Double, within: Double): Double {
        val n = floor(t / every)
        return t - n * every - Dice(n.toInt()).next(0.0, within)
    }

    /** The value at [u] on the way through [keys] (when, value), eased between
     *  each two. */
    fun along(u: Double, vararg keys: Pair<Double, Double>): Double {
        val next = keys.indexOfFirst { it.first > u }
        if (next < 0) return keys.last().second
        if (next == 0) return keys.first().second
        val (from, a) = keys[next - 1]
        val (to, b) = keys[next]
        return a + (b - a) * (1 - cos(PI * (u - from) / (to - from))) / 2
    }
}

/** Where the pet stands over the messages: on which side, and how far up. One
 *  place for all chats, kept on this device. Lengths are dp. */
data class PetSpot(
    val onRight: Boolean = true,
    /** 0 the lowest place, 1 the highest. */
    val up: Float = HOME_UP,
) {
    data class At(val x: Float, val y: Float)

    /** The pet's middle in an area as large as the messages. */
    fun centre(width: Float, height: Float): At {
        val rows = rows(height)
        val columns = columns(width)
        return At(
            if (onRight) columns.endInclusive else columns.start,
            rows.endInclusive - up.coerceIn(0f, 1f) * (rows.endInclusive - rows.start),
        )
    }

    companion object {
        const val SIZE = 76f

        /** Where it begins: in the upper part of the chat, which the owner asked for.
         *  Its middle is then at about 85 % of the chat's height. */
        const val HOME_UP = 0.9f

        /** From the edge of the messages, at the side and at the top. */
        const val EDGE = 8f

        /** Below the lowest place: the down arrow, whether it shows or not,
         *  with 8 dp of air (36 for its disc, which stands 2 above the text
         *  box). So the arrow, "Sent" and the newest message stay free. */
        const val BELOW = 46f

        /** A finger that has moved less than this has tapped. */
        const val DRAG_FROM = 6f

        /** Room for the pet at all: none between a keyboard and the top of a
         *  phone held sideways. */
        fun fits(width: Float, height: Float): Boolean = height >= SIZE + EDGE + BELOW && width >= 2 * SIZE

        /** Held at ([x], [y]): it stays over the messages. */
        fun held(x: Float, y: Float, width: Float, height: Float) = At(x.coerceIn(columns(width)), y.coerceIn(rows(height)))

        /** Let go at ([x], [y]): the nearer side, at that height. */
        fun letGo(x: Float, y: Float, width: Float, height: Float): PetSpot {
            val rows = rows(height)
            val at = held(x, y, width, height)
            val room = rows.endInclusive - rows.start
            return PetSpot(onRight = at.x >= width / 2, up = if (room > 0) (rows.endInclusive - at.y) / room else 0f)
        }

        private fun rows(height: Float): ClosedFloatingPointRange<Float> {
            val top = EDGE + SIZE / 2
            return top..max(top, height - BELOW - SIZE / 2)
        }

        private fun columns(width: Float): ClosedFloatingPointRange<Float> {
            val left = EDGE + SIZE / 2
            return left..max(left, width - left)
        }
    }
}
