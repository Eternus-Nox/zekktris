package com.zekktris.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Telling "confirm your email address first" apart, and what a resend says (EmailVerification.kt). */
class EmailVerificationTest {
    @Test fun theCodeMatchesWhateverTheStatusAndReason() {
        assertTrue(EmailVerification.isNotVerifiedRefusal(403, "EMAIL_NOT_VERIFIED", "Verify your email address first, then accept the request."))
        assertTrue(EmailVerification.isNotVerifiedRefusal(403, "EMAIL_NOT_VERIFIED", null))
        // The code is the server's word for it, whatever status a proxy or a
        // later server puts it under.
        assertTrue(EmailVerification.isNotVerifiedRefusal(400, "EMAIL_NOT_VERIFIED", "Something else"))
    }

    @Test fun aServerFromBeforeTheCodeIsMatchedByItsReason() {
        // Exactly what acceptChildInitiatedLink sent before the code existed.
        assertTrue(EmailVerification.isNotVerifiedRefusal(403, "FORBIDDEN", "Verify your email address first, then accept the request."))
        assertTrue(EmailVerification.isNotVerifiedRefusal(403, null, "Please verify your email to continue"))
    }

    @Test fun otherRefusalsAreNotIt() {
        // A different 403 from the same route.
        assertFalse(EmailVerification.isNotVerifiedRefusal(403, "FORBIDDEN", "Minors cannot supervise other accounts"))
        // The wording on anything but a 403 isn't enough.
        assertFalse(EmailVerification.isNotVerifiedRefusal(400, "BAD_REQUEST", "Verify your email address first"))
        assertFalse(EmailVerification.isNotVerifiedRefusal(403, null, null))
        assertFalse(EmailVerification.isNotVerifiedRefusal(429, "RATE_LIMITED", "Too many requests"))
    }

    @Test fun onlyAServerRefusalCanBeIt() {
        assertTrue(EmailVerification.isNotVerifiedRefusal(ApiException(403, "Verify your email address first, then accept the request.", "EMAIL_NOT_VERIFIED")))
        assertFalse(EmailVerification.isNotVerifiedRefusal(ApiException(404, "Not found", "NOT_FOUND")))
        assertFalse(EmailVerification.isNotVerifiedRefusal(java.io.IOException("Verify your email address first")))
        assertFalse(EmailVerification.isNotVerifiedRefusal(null))
    }

    @Test fun notConfirmedShowsOnlyWhenTheServerAsksAndTheAccountHasNot() {
        assertTrue(EmailVerification.showNotConfirmed(required = true, emailVerified = false))
        assertFalse(EmailVerification.showNotConfirmed(required = true, emailVerified = true))
        // A server that can't send mail never asks: nothing to confirm.
        assertFalse(EmailVerification.showNotConfirmed(required = false, emailVerified = false))
        // Not knowing (an older server, a failed fetch) is no alarm.
        assertFalse(EmailVerification.showNotConfirmed(required = null, emailVerified = false))
        assertFalse(EmailVerification.showNotConfirmed(required = true, emailVerified = null))
    }

    @Test fun aResendSaysItWentOrTheServersReason() {
        assertEquals(EmailVerification.ResendResult(true, EmailVerification.SENT), EmailVerification.resendResult(null))
        // Already confirmed, or no mail on this server: the server's own words.
        assertEquals(
            EmailVerification.ResendResult(false, "Your email address is already confirmed."),
            EmailVerification.resendResult(ApiException(400, "Your email address is already confirmed.", "BAD_REQUEST")),
        )
        // The rate limit's reason is a bare "Too many requests": say what to do.
        assertEquals(
            EmailVerification.ResendResult(false, EmailVerification.TOO_SOON),
            EmailVerification.resendResult(ApiException(429, "Too many requests", "RATE_LIMITED")),
        )
        // No answer at all.
        assertEquals(
            EmailVerification.ResendResult(false, EmailVerification.UNREACHABLE),
            EmailVerification.resendResult(java.net.SocketTimeoutException("timeout")),
        )
        // A refusal without a usable reason still says something.
        assertEquals(
            EmailVerification.ResendResult(false, EmailVerification.SEND_FAILED),
            EmailVerification.resendResult(ApiException(500, " ")),
        )
    }
}
