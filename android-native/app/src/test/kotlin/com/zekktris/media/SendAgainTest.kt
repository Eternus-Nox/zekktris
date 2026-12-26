package com.zekktris.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class SendAgainTest {
    private fun file() = PendingFile("content://1") { PendingFile.Missing(PendingFile.Loss.Unreadable) }

    @Test
    fun `it is the same send only while the text box holds exactly that`() {
        val (one, two) = file() to file()
        val sent = SendAgain("n", "Look at this", listOf(one, two), replyToId = "7")
        assertTrue(sent.isIn("Look at this", listOf(one, two), "7"))
        assertTrue("goes out trimmed", sent.isIn("Look at this\n", listOf(one, two), "7"))

        assertFalse("other words", sent.isIn("Look at that", listOf(one, two), "7"))
        assertFalse("one taken out", sent.isIn("Look at this", listOf(one), "7"))
        assertFalse("another order", sent.isIn("Look at this", listOf(two, one), "7"))
        assertFalse("the same picture chosen again", sent.isIn("Look at this", listOf(one, file()), "7"))
        assertFalse("no reply any more", sent.isIn("Look at this", listOf(one, two), null))
        assertFalse("a reply to another", sent.isIn("Look at this", listOf(one, two), "8"))
    }

    @Test
    fun `a text is the same send after the app has been closed`() {
        val sent = SendAgain("n", "On my way\nor so", emptyList(), replyToId = "7")
        val read = SendAgain.read(sent.written()!!)!!
        assertEquals("n", read.nonce)
        assertEquals("7", read.replyToId)
        assertTrue(read.isIn("On my way\nor so", emptyList(), "7"))
        assertNull(SendAgain.read(SendAgain("n", "Hi", emptyList(), null).written()!!)!!.replyToId)
        assertNull("its files are gone by then", SendAgain("n", "Look", listOf(file()), null).written())
        assertNull(SendAgain.read("something else"))
    }

    @Test
    fun `two sends in one text box are a new message`() {
        val (one, two) = file() to file()
        val first = Unsent(listOf(one), "a", "7", SendAgain("n", "a", listOf(one), "7"))
        assertSame("n", first.again?.nonce)
        val both = first + Unsent(listOf(two), "b", null, SendAgain("m", "b", listOf(two), null))
        assertEquals(listOf(one, two), both.files)
        assertNull(both.again)
        assertNull(both.replyToId)
    }
}
