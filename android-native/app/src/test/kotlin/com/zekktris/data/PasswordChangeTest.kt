package com.zekktris.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.fail
import org.junit.Test

/** A password change puts this device's push registration back (PasswordChange.kt). */
class PasswordChangeTest {
    @Test fun aChangedPasswordRegistersPushAfterTheServerAnswered() = runBlocking {
        val events = mutableListOf<String>()
        val error = PasswordChange.changeThenRegisterPush(
            change = { events += "change" },
            registerPush = { events += "register" },
        )
        assertNull(error)
        // After, never before: the server drops the registrations while it
        // changes the password, so an earlier one would be dropped with them.
        assertEquals(listOf("change", "register"), events)
    }

    @Test fun aRefusedChangeRegistersNothing() = runBlocking {
        var registered = 0
        val refusal = ApiException(401, "Invalid credentials", "INVALID_CREDENTIALS")
        val error = PasswordChange.changeThenRegisterPush(
            change = { throw refusal },
            registerPush = { registered++ },
        )
        assertSame(refusal, error)
        assertEquals(0, registered)
    }

    @Test fun anAnswerThatGotLostMayHaveBeenAYes() = runBlocking {
        for (failure in listOf(java.io.IOException("timeout"), ApiException(502, "Bad gateway"))) {
            var registered = 0
            val error = PasswordChange.changeThenRegisterPush(
                change = { throw failure },
                registerPush = { registered++ },
            )
            assertSame(failure, error)
            assertEquals(1, registered)
        }
    }

    @Test fun cancellationIsPassedOnAndRegistersNothing() = runBlocking {
        var registered = 0
        try {
            PasswordChange.changeThenRegisterPush(
                change = { throw CancellationException("left") },
                registerPush = { registered++ },
            )
            fail("cancellation was swallowed")
        } catch (e: CancellationException) {
            assertEquals("left", e.message)
        }
        assertEquals(0, registered)
    }
}
