package com.zekktris.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The new encrypted-chat password rule (E2EEPassword.kt): a 10-character
 *  minimum (the same on web and iOS) and its plain-words hint. */
class E2EEPasswordTest {
    @Test fun minimumIsTenCharacters() {
        assertEquals(10, E2EEPassword.MIN_LENGTH)
        assertFalse(E2EEPassword.isLongEnough(""))
        assertFalse(E2EEPassword.isLongEnough("abcd")) // the old 4-character floor
        assertFalse(E2EEPassword.isLongEnough("123456789"))
        assertTrue(E2EEPassword.isLongEnough("1234567890"))
        assertTrue(E2EEPassword.isLongEnough("correct horse battery staple"))
    }

    @Test fun hintWording() {
        assertEquals("Use at least 10 characters", E2EEPassword.TOO_SHORT)
        assertEquals("Use at least 10 characters", E2EEPassword.hint("a"))
        assertEquals("Use at least 10 characters", E2EEPassword.hint("123456789"))
    }

    @Test fun noHintForAnEmptyOrLongEnoughPassword() {
        assertNull(E2EEPassword.hint(""))
        assertNull(E2EEPassword.hint("1234567890"))
    }
}
