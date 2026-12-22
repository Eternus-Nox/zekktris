package com.zekktris.data

/**
 * Confirming the account's email address, as this app meets it.
 *
 * A server that can send mail asks every account to confirm its address, and
 * holds back the few things that rest on owning it until then. Accepting a
 * child's request to supervise them is one: the child found this account by
 * its address, so only someone who has proven they hold that inbox may accept
 * (POST /family/child-requests/:id/accept answers 403 EMAIL_NOT_VERIFIED).
 *
 * The link the server mails opens the web app, where the person signs in to
 * confirm (the server only confirms an address for its own signed-in
 * account), so all this app can do is send the link again
 * (POST /auth/resend-verification) and say what to do with it.
 */
object EmailVerification {
    /** The server's error code for "confirm your email address first". */
    const val NOT_VERIFIED_CODE = "EMAIL_NOT_VERIFIED"

    /** Shown where accepting a child's request was refused for it. */
    const val CONFIRM_TO_ACCEPT =
        "Confirm your email address first: we'll send you a link. Open it, sign in, and come back to accept."

    const val SENT = "Sent. Check your inbox (and spam)."
    const val TOO_SOON = "You've asked for a few emails already. Try again in a few minutes."
    const val SEND_FAILED = "Couldn't send the email. Try again later."
    const val UNREACHABLE = "Couldn't reach the server. Check your connection and try again."

    /**
     * Whether a refusal means "confirm your email address first". Matches the
     * code, or a 403 whose reason asks for it: servers from before the code
     * existed send only the reason ("Verify your email address first, then
     * accept the request.").
     */
    fun isNotVerifiedRefusal(status: Int, code: String?, message: String?): Boolean =
        code == NOT_VERIFIED_CODE ||
            (status == 403 && message?.contains("verify your email", ignoreCase = true) == true)

    fun isNotVerifiedRefusal(error: Throwable?): Boolean =
        error is ApiException && isNotVerifiedRefusal(error.status, error.code, error.message)

    /**
     * Whether Settings should mark the address "Not confirmed": only on a
     * server that asks for confirmation (one that can't send mail never can),
     * and only when the account says it hasn't been. Not knowing either (an
     * older server, a fetch that failed) shows nothing rather than a false
     * alarm.
     */
    fun showNotConfirmed(required: Boolean?, emailVerified: Boolean?): Boolean =
        required == true && emailVerified == false

    /** What to tell the person after they asked for a fresh link. */
    data class ResendResult(val sent: Boolean, val message: String)

    /**
     * The answer to a resend, in words: [SENT] when it went out, otherwise the
     * server's own reason (the address is already confirmed, the server can't
     * send mail). A rate limit is said plainly, since its reason is only
     * "Too many requests", and a request that never got an answer says so.
     */
    fun resendResult(error: Throwable?): ResendResult = when {
        error == null -> ResendResult(true, SENT)
        error is ApiException && error.status == 429 -> ResendResult(false, TOO_SOON)
        error is ApiException -> ResendResult(false, error.message?.takeIf { it.isNotBlank() } ?: SEND_FAILED)
        else -> ResendResult(false, UNREACHABLE)
    }
}
