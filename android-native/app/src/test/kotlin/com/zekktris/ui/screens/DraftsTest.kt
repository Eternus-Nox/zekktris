package com.zekktris.ui.screens

import org.junit.Assert.assertEquals
import org.junit.Test

class DraftsTest {
    @Test
    fun `what a send gave back is above what has been typed since`() {
        assertEquals("one\ntwo", Drafts.above("one", "two"))
        assertEquals("one", Drafts.above("one", " "))
        assertEquals("two", Drafts.above("", "two"))
        assertEquals("the same words once", "one", Drafts.above("one", "one"))
        assertEquals("", Drafts.above("", ""))
    }
}
