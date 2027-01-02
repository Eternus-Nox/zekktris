package com.zekktris.data

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CopyIdsTest {
    private fun may(userId: String?, owner: String? = "1", admin: Boolean = false, rights: String? = null) =
        mayCopyIds(owner, userId, admin, rights)

    @Test fun `the owner, its administrators and admins of the instance`() {
        assertTrue(may("1"))
        assertTrue(may("2", rights = "1"))
        assertTrue(may("2", rights = "17179869183"))
        assertTrue(may("2", admin = true))
    }

    @Test fun `nobody else`() {
        assertFalse("all but the administrator's right", may("2", rights = "1367378414"))
        assertFalse("an older server doesn't say", may("2"))
        assertFalse(may("2", rights = "what"))
        assertFalse(may("2", owner = null))
        assertFalse(may(null, owner = null))
    }
}
