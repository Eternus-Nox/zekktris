package com.zekktris.ui.components

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.text.buildAnnotatedString
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** What of a text is covered, and what a finger does to it. */
class CoverTest {
    private val text = buildAnnotatedString {
        append("a ")
        for ((place, words) in listOf("one", "two").withIndex()) {
            pushStringAnnotation(HIDDEN, place.toString()); append(words); pop()
            append(" b ")
        }
    }

    private fun Cover.tapOn(place: Int) { begin(place, Offset.Zero); tap() }

    @Test fun `a tap clears one place, and only what is clear is read out`() = runBlocking {
        val cover = Cover(text, this, 1f)
        assertEquals("a hidden text b hidden text b ", cover.said())
        cover.tapOn(0)
        assertTrue("not before it is open", cover.covers(2))
        delay(600)
        assertEquals(setOf(0), cover.clear)
        assertEquals("a one b hidden text b ", cover.said())
        assertFalse(cover.covers(2))
        assertTrue(cover.covers(8))
        coroutineContext.cancelChildren()
    }

    @Test fun `going on with the next leaves the first one open`() = runBlocking {
        val cover = Cover(text, this, 1f)
        cover.tapOn(0)
        delay(50)
        cover.tapOn(1)
        assertEquals(setOf(0), cover.clear)
        delay(600)
        assertEquals(setOf(0, 1), cover.clear)
        assertEquals(null, cover.wipe)
        coroutineContext.cancelChildren()
    }

    @Test fun `two taps on the same one are one`() = runBlocking {
        val cover = Cover(text, this, 1f)
        cover.tapOn(0)
        delay(50)
        cover.tapOn(0)
        assertEquals(setOf(0), cover.clear)
        assertEquals(null, cover.wipe)
        coroutineContext.cancelChildren()
    }

    @Test fun `a finger that scrolls or rests clears nothing`() = runBlocking {
        val cover = Cover(text, this, 1f)
        cover.begin(1, Offset.Zero)
        cover.end(wasWiping = false)
        delay(500)
        assertEquals(emptySet<Int>(), cover.clear)
        assertEquals(null, cover.wipe)
        coroutineContext.cancelChildren()
    }
}
