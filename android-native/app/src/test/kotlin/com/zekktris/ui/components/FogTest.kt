package com.zekktris.ui.components

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.hypot
import kotlin.math.min

/** The fog over hidden words, and the spots where it is wiped away. */
class FogTest {
    private val lines = listOf(Rect(40f, 0f, 240f, 18f), Rect(0f, 18f, 31f, 36f))

    private data class Seen(val x: Float, val y: Float, val bright: Float)

    private fun Fog.at(time: Double) = buildList { dots(time) { x, y, _, bright -> add(Seen(x, y, bright)) } }

    @Test fun `its dots stay on their lines and come and go softly`() {
        val fog = Fog(lines, 2_400)
        var before = fog.at(800_000_000.0)
        assertEquals((200 * 18 + 31 * 18) / 9, before.size)
        for (frame in 1..200) {
            val now = fog.at(800_000_000 + frame / 30.0)
            for ((dot, was) in now.zip(before)) {
                assertTrue("$dot", lines.any { dot.x > it.left - 0.01f && dot.x < it.right + 0.01f && dot.y > it.top - 0.01f && dot.y < it.bottom + 0.01f })
                assertTrue(dot.bright in 0f..0.9f)
                // One that is elsewhere at once is too faint to be seen doing it.
                if (hypot(dot.x - was.x, dot.y - was.y) > 1) assertTrue(min(dot.bright, was.bright) < 0.15f)
            }
            before = now
        }
        assertEquals(fog.at(5.0), fog.at(5.0))
    }

    @Test fun `a long text has no more dots than it can bear`() {
        for (most in listOf(600, 2_400)) {
            val dots = Fog((0 until 80).map { Rect(0f, 18f * it, 330f, 18f * it + 18) }, most).count
            assertEquals(most.toFloat(), dots.toFloat(), 80f)
        }
    }

    @Test fun `nothing is left where it is wiped and all elsewhere`() {
        val holes = listOf(Hole(Offset(50f, 9f), 20f), Hole(Offset(70f, 9f), 20f))
        assertEquals(0f, Wipe.left(57f, 9f, holes))
        assertEquals(1f, Wipe.left(91f, 9f, holes))
        assertTrue(Wipe.left(84f, 9f, holes) in 0.3f..0.7f)
    }

    @Test fun `opens all of it and closes again`() {
        val from = Offset(60f, 9f)
        val whole = Wipe.whole(lines, from)
        val wipe = Wipe(0, listOf(Offset(10f, 20f), from))
        assertEquals(listOf(Wipe.REACH, Wipe.REACH), wipe.holes(100.0).map { it.radius })
        val opens = wipe.copy(move = Wipe.Move.Opens(whole, 100.0))
        assertEquals(1f, Wipe.left(240f, 0f, opens.holes(100.0)))
        for (corner in listOf(Offset(240f, 0f), Offset(0f, 36f))) assertEquals(0f, Wipe.left(corner.x, corner.y, opens.holes(100.43)))
        val closes = Wipe(0, listOf(from), Wipe.Move.Closes(whole, 100.0))
        assertEquals(0f, Wipe.left(240f, 0f, closes.holes(100.0)))
        assertEquals(0, closes.holes(100.61).size)
        assertEquals(Wipe.REACH / 2, closes.copy(move = Wipe.Move.Fades(100.0)).holes(100 + Wipe.FADING / 2).single().radius, 0.01f)
    }

    @Test fun `how much is wiped`() {
        assertEquals(0f, Wipe.share(lines, emptyList()))
        assertEquals(1f, Wipe.share(lines, (0..240 step 9).flatMap { listOf(Offset(it.toFloat(), 9f), Offset(it.toFloat(), 27f)) }))
        assertEquals(0.18f, Wipe.share(lines, listOf(Offset(140f, 9f))), 0.05f)
    }

    @Test fun `there is time to read`() {
        assertEquals(listOf(5.0, 10.0, 60.0), listOf(0, 50, 4_000).map(Wipe::stays))
    }
}
