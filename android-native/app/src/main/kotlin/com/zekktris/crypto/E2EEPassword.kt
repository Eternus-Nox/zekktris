package com.zekktris.crypto

/**
 * The length rule for a NEW encrypted-chat password (turning encryption on).
 *
 * The server keeps each DM's salt and verifier, so whoever holds the database
 * can test guesses offline at one key derivation each; only a longer password
 * makes that slow. Never check this when unlocking: a password chosen before
 * the rule existed (older apps took 4 characters) must keep opening its chat.
 *
 * Pure logic, no Android types. Web and iOS use the same minimum.
 */
object E2EEPassword {
    /** Shortest new password the app accepts. */
    const val MIN_LENGTH = 10

    /** Shown under the field while a new password is too short. */
    const val TOO_SHORT = "Use at least $MIN_LENGTH characters"

    /** Whether [password] may become a chat's new shared password. */
    fun isLongEnough(password: String): Boolean = password.length >= MIN_LENGTH

    /** What to show under the new-password field: nothing for an empty field
     *  (the disabled button says enough) or a long-enough password. */
    fun hint(password: String): String? =
        if (password.isEmpty() || isLongEnough(password)) null else TOO_SHORT
}
