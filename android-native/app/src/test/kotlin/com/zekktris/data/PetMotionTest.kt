package com.zekktris.data

import kotlin.math.abs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** PetMotion.kt, PokeBalloon.kt and Motion.kt. Mirrors iOS PetMotionTests. */
class PetMotionTest {
    /** An afternoon, looked at ten times a second. */
    private val moments = (0 until 100_000).map { 1_800_000_000 + it / 10.0 }

    private fun waits(on: (Double) -> Boolean): List<Double> {
        val starts = moments.zipWithNext().filter { (before, now) -> !on(before) && on(now) }.map { it.second }
        return starts.zipWithNext { a, b -> b - a }
    }

    @Test fun itBlinksEveryThreeToSixSeconds() {
        val waits = waits { PetMotion.lids(it) > 0 }
        assertTrue(waits.size > 1_500)
        assertTrue(waits.min() > 2.8 && waits.max() < 6.2)
    }

    @Test fun itDoesSomethingEverySixToTwelveSecondsAllFourInTurn() {
        val waits = waits { t -> PetMotion.idleAct(t).let { (act, elapsed) -> elapsed > 0 && elapsed < act.seconds } }
        assertTrue(waits.min() > 5.8 && waits.max() < 12.2)
        for (round in 0 until 50) {
            val four = (0 until 4).map { PetMotion.idleAct(1_800_000_000.0 + round * 36 + it * 9 + 0.5).first }
            assertEquals(PetAct.IDLE.toSet(), four.toSet())
        }
    }

    @Test fun everyActBeginsAndEndsAtRest() {
        for (act in PetAct.entries) {
            assertEquals(PetPose(), act.pose(0.0))
            assertEquals(PetPose(), act.pose(act.seconds))
            assertNotEquals("$act", PetPose(), act.pose(act.seconds * 0.3))
        }
    }

    @Test fun aHopLeavesTheGroundAndASpinGoesAllTheWayRound() {
        assertTrue(PetAct.Hop.pose(0.3).y < -10)
        assertEquals(180.0, PetAct.Spin.pose(0.6).turn, 0.001)
    }

    @Test fun anEggOnlyWobblesAndASleeperOnlyBreathes() {
        for (t in moments.take(1_000)) {
            val egg = PetMotion.pose(PetMotion.Kind.Egg, t)
            assertEquals(PetPose(tilt = egg.tilt), egg)
            assertTrue(abs(egg.tilt) <= 4)
            val asleep = PetMotion.pose(PetMotion.Kind.Asleep, t)
            assertEquals(PetPose(wide = asleep.wide, tall = asleep.wide, sleep = t), asleep)
        }
    }

    @Test fun aSleepingPetMindsNoMessageButAPoke() {
        val t = moments[0]
        fun pose(kind: PetMotion.Kind, act: PetAct?) = PetMotion.pose(kind, t, act?.let { PetReaction(it, t - 0.2) })
        val asleep = PetMotion.Kind.Asleep
        assertEquals(pose(asleep, null), pose(asleep, PetAct.Hop))
        assertNotEquals(pose(asleep, null), pose(asleep, PetAct.Shake))
        assertNotEquals(pose(PetMotion.Kind.Egg, null), pose(PetMotion.Kind.Egg, PetAct.Hop))
    }

    @Test fun whatKindOfMotionAPetHas() {
        for (stage in ZekkPet.Stage.entries) assertEquals(PetMotion.Kind.Asleep, PetMotion.kind(stage, ZekkPet.Mood.Asleep))
        assertEquals(PetMotion.Kind.Egg, PetMotion.kind(ZekkPet.Stage.Egg, ZekkPet.Mood.Happy))
        assertEquals(PetMotion.Kind.Awake, PetMotion.kind(ZekkPet.Stage.Baby, ZekkPet.Mood.Grumpy))
    }

    // ── Its place over the messages ───────────────────────────────────────

    private val w = 393f
    private val h = 600f

    @Test fun itBeginsAtTheRightInTheUpperPart() {
        val at = PetSpot().centre(w, h)
        assertEquals(w - 8 - PetSpot.SIZE / 2, at.x, 0f)
        assertEquals(0.85f, 1 - at.y / h, 0.01f)
    }

    @Test fun itsLowestPlaceIsAboveTheDownArrow() {
        assertEquals(h - 46, PetSpot(up = 0f).centre(w, h).y + PetSpot.SIZE / 2, 0f)
        assertEquals(8f, PetSpot(up = 1f).centre(w, h).y - PetSpot.SIZE / 2, 0f)
    }

    @Test fun letGoItGoesToTheNearerSideAtThatHeight() {
        val left = PetSpot.letGo(190f, 300f, w, h)
        assertFalse(left.onRight)
        assertEquals(46f, left.centre(w, h).x, 0f)
        assertEquals(300f, left.centre(w, h).y, 0.01f)
        assertTrue(PetSpot.letGo(200f, 300f, w, h).onRight)
    }

    @Test fun itStaysInsideWhateverTheKeyboardLeaves() {
        val high = PetSpot.letGo(390f, -50f, w, h)
        assertEquals(1f, high.up, 0f)
        assertEquals(46f, high.centre(w, 200f).y, 0f)
        assertEquals(0f, PetSpot.letGo(390f, 9_000f, w, h).up, 0f)
        assertEquals(PetSpot.At(46f, 116f), PetSpot.held(-20f, 9_000f, w, 200f))
        assertTrue(PetSpot.fits(w, 200f))
        assertFalse(PetSpot.fits(800f, 100f))
    }

    // ── The emojis of a poke ──────────────────────────────────────────────

    private val id = "198273645561823233"

    @Test fun morePokesMoreBalloonsButNeverMoreThanThirty() {
        assertEquals(listOf(14, 18, 30, 30), listOf(1, 2, 5, 6).map { PokeBalloon.all(id, it).size })
    }

    @Test fun theSamePokeDrawsTheSameBalloons() {
        assertEquals(PokeBalloon.all(id, 3), PokeBalloon.all(id, 3))
        assertNotEquals(PokeBalloon.all(id, 3), PokeBalloon.all("198273645561823234", 3))
    }

    @Test fun theNumbersAllAppsShare() {
        for (n in 0 until 200) {
            val all = PokeBalloon.all("$n", 2)
            for (b in all) {
                assertTrue(b.size in 26.0..54.0)
                assertTrue(b.delay in 0.0..1.4)
                assertTrue(b.duration in 2.6..4.2)
                assertTrue(b.sway in 10.0..28.0)
                assertTrue(b.period in 1.6..2.6)
            }
            // One in each strip of the width.
            assertEquals(all.indices.toSet(), all.map { (it.across * all.size).toInt() }.toSet())
        }
    }

    @Test fun itRisesFromBelowTheEdgeToAboveTheTopAndFades() {
        val b = PokeBalloon(across = 0.5, size = 40.0, delay = 1.0, duration = 3.0, sway = 28.0, period = 2.0, phase = 0.0)
        assertNull(b.place(1.0, 393.0, 852.0))
        assertNull(b.place(4.0, 393.0, 852.0))
        val first = b.place(1.001, 393.0, 852.0)!!
        val last = b.place(3.999, 393.0, 852.0)!!
        assertTrue(first.y - 20 > 852)
        assertTrue(last.y + 20 < 0)
        assertEquals(1.0, first.opacity, 0.0)
        assertTrue(last.opacity < 0.01)
        val middle = b.place(2.5, 393.0, 852.0)!!
        assertEquals(426.0, middle.y, 0.01)
        assertEquals(393 / 2.0 - 28, middle.x, 0.01)
        assertEquals(-12.0, middle.tilt, 0.01)
    }

    // ── Motion ────────────────────────────────────────────────────────────

    @Test fun anAnimationPlaysUnlessSwitchedOffOrTheSystemAsksForLess() {
        assertTrue(Motion.plays(null, lessMotion = false))
        assertFalse(Motion.plays(null, lessMotion = true))
        assertTrue(Motion.plays("on", lessMotion = true))
        assertFalse(Motion.plays("off", lessMotion = false))
    }

    /** iOS and the website throw the same dice. */
    @Test fun theDiceOfAllApps() {
        val dice = Dice(1)
        for (expected in listOf(0.6270739405881613, 0.002735721180215478, 0.5274470399599522)) {
            assertEquals(expected, dice.next(), 1e-12)
        }
    }
}
