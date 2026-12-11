package com.zekktris.data

/**
 * Voice notes on the wire — what every platform agrees on for the one
 * multipart part a voice message carries (payload_json's `voiceMessage`
 * holds the plaintext duration and waveform beside it). Pure, so
 * VoiceNotesTest checks it on the JVM.
 *
 * In an E2EE DM the clip is encrypted with the DM key before it leaves the
 * device (iv‖ct‖tag, like every encrypted attachment), named
 * "<inner name>.zke", and the receiver decrypts it in memory to play it.
 */
object VoiceNotes {
    /** The server refuses a `durationSeconds` outside 1..300, plaintext or
     *  encrypted: the recorder stops itself here. */
    const val MAX_SECONDS = 300
    const val MAX_MS = MAX_SECONDS * 1000L

    /**
     * The Content-Type a voice part DECLARES — encrypted ones included,
     * unlike every other encrypted file (octet-stream). Every server stores
     * a .zke as application/octet-stream whatever was declared, so this
     * reveals nothing; but servers older than 2026-12-08 refuse a voice part
     * that doesn't declare an audio type ("audio/…"), and that check is why
     * no encrypted voice note was ever delivered before. Don't "fix" it back
     * to octet-stream.
     */
    const val PART_TYPE = "audio/mp4"

    /** An encrypted clip's wire name: its inner name plus ".zke"
     *  ("vm-123.m4a" → "vm-123.m4a.zke"); the receiver reads the inner one. */
    fun encryptedName(innerName: String): String = "$innerName.zke"

    /** The part for a recorded clip: as recorded, or — with [encrypted] — the
     *  already-encrypted [bytes] under [encryptedName]. */
    fun part(filename: String, bytes: ByteArray, encrypted: Boolean): ApiClient.UploadFilePart =
        ApiClient.UploadFilePart(
            filename = if (encrypted) encryptedName(filename) else filename,
            mime = PART_TYPE,
            bytes = bytes,
        )

    /** A clip's duration as the server accepts it (1..[MAX_SECONDS]). */
    fun clampSeconds(seconds: Int): Int = seconds.coerceIn(1, MAX_SECONDS)
}
