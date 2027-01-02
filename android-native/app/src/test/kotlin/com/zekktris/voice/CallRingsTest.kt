package com.zekktris.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CallRingsTest {
    private var now = 1_000_000L
    private val rings = CallRings { now }
    private val chat = "12"

    @Test fun ringsWhateverElseGoesOn() {
        assertTrue(rings.isNew(chat, mine = null))
        rings.declining += "8"
        rings.answering = "9"
        assertTrue(rings.isNew(chat, mine = "7"))
    }

    /** Answered on the computer, or begun there: what the other one does next
     *  (they answer, they mute themselves) is no call to this phone. */
    @Test fun doesNotRingForACallOnAnotherDevice() = assertFalse(rings.isNew(chat, mine = chat))

    @Test fun doesNotRingOnceMoreWhileItIsAnswered() {
        rings.answering = chat
        assertFalse(rings.isNew(chat, mine = null))
    }

    @Test fun doesNotRingWhileTheServerHearsThatItWasDeclined() {
        rings.declining += chat
        assertFalse(rings.isNew(chat, mine = null))
        rings.declining -= chat
        assertTrue(rings.isNew(chat, mine = null))
    }

    @Test fun declinesTheCallThatRingsAndNotOneBeforeIt() {
        assertNull(rings.tokenFor(chat))
        rings.came(chat, "first")
        now += 20_000
        assertEquals("first", rings.tokenFor(chat))
        assertNull(rings.tokenFor("7"))
        rings.came(chat, "second")
        now += 59_999
        assertEquals("second", rings.tokenFor(chat))
        now += 1
        assertNull(rings.tokenFor(chat))
    }
}
