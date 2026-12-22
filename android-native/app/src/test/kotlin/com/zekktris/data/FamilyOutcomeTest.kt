package com.zekktris.data

import org.junit.Assert.assertEquals
import org.junit.Test

/** What Parental Controls hears back from a family write (FamilyOutcome.kt). */
class FamilyOutcomeTest {
    @Test fun successIsDone() {
        assertEquals(FamilyOutcome.Done, FamilyOutcome.of(null))
    }

    @Test fun anUnconfirmedAddressAsksForConfirmationRatherThanAToast() {
        // The current server: the code.
        assertEquals(
            FamilyOutcome.ConfirmEmailFirst,
            FamilyOutcome.of(ApiException(403, "Verify your email address first, then accept the request.", "EMAIL_NOT_VERIFIED")),
        )
        // A server from before the code: the 403 and its reason.
        assertEquals(
            FamilyOutcome.ConfirmEmailFirst,
            FamilyOutcome.of(ApiException(403, "Verify your email address first, then accept the request.", "FORBIDDEN")),
        )
    }

    @Test fun anyOtherRefusalCarriesTheServersReason() {
        assertEquals(
            FamilyOutcome.Refused("That account already has the maximum of 2 guardians"),
            FamilyOutcome.of(ApiException(400, "That account already has the maximum of 2 guardians", "BAD_REQUEST")),
        )
        assertEquals(
            FamilyOutcome.Refused("Minors cannot supervise other accounts"),
            FamilyOutcome.of(ApiException(403, "Minors cannot supervise other accounts", "FORBIDDEN")),
        )
        assertEquals(FamilyOutcome.Refused(FamilyOutcome.FAILED), FamilyOutcome.of(ApiException(502, "")))
    }

    @Test fun noAnswerSaysSo() {
        assertEquals(
            FamilyOutcome.Refused(EmailVerification.UNREACHABLE),
            FamilyOutcome.of(java.io.IOException("unexpected end of stream")),
        )
    }
}
