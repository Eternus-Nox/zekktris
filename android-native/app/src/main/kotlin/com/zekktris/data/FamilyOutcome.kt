package com.zekktris.data

/**
 * How a Parental Controls write (request, accept, decline, remove) ended, for
 * the screen to act on.
 *
 * These answers used to be dropped: the app refreshed the lists either way, so
 * a refused request or accept looked like a button that did nothing.
 */
sealed interface FamilyOutcome {
    data object Done : FamilyOutcome

    /** Accepting a child's request needs a confirmed email address first (see
     *  [EmailVerification]); the screen explains and offers to send the link. */
    data object ConfirmEmailFirst : FamilyOutcome

    /** Refused for any other reason. [message] is the server's own reason
     *  ("That account already has the maximum of 2 guardians"), shown as is. */
    data class Refused(val message: String) : FamilyOutcome

    companion object {
        const val FAILED = "Couldn't update parental controls. Try again."

        /** The outcome of a write that threw [error], or succeeded (null). */
        fun of(error: Throwable?): FamilyOutcome = when {
            error == null -> Done
            EmailVerification.isNotVerifiedRefusal(error) -> ConfirmEmailFirst
            error is ApiException -> Refused(error.message?.takeIf { it.isNotBlank() } ?: FAILED)
            // No answer at all (offline, a timeout): nothing from the server to show.
            else -> Refused(EmailVerification.UNREACHABLE)
        }
    }
}
