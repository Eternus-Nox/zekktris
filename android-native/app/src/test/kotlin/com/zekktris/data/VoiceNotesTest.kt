package com.zekktris.data

import com.zekktris.crypto.E2EE
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/** Voice notes on the wire (VoiceNotes.kt): the part a clip goes up as —
 *  plain or encrypted — and the server's 1..300 s range. */
class VoiceNotesTest {
    private val clip = ByteArray(4_096) { (it * 31 + 7).toByte() }
    private val key = ByteArray(32) { (it + 1).toByte() }

    @Test fun aPlainClipGoesUpAsRecorded() {
        val part = VoiceNotes.part("vm-1.m4a", clip, encrypted = false)
        assertEquals("vm-1.m4a", part.filename)
        assertEquals("audio/mp4", part.mime)
        assertArrayEquals(clip, part.bytes)
    }

    /** An encrypted clip is "<inner name>.zke" and still DECLARES audio/mp4:
     *  servers from before 2026-12-08 refuse a voice part that doesn't
     *  declare an audio type, and every server stores a .zke as
     *  octet-stream whatever it declared. */
    @Test fun anEncryptedClipIsZkeDeclaredAsAudio() {
        val enc = E2EE.encryptBytes(clip, key)
        assertNotNull(enc)
        val part = VoiceNotes.part("vm-1.m4a", enc!!, encrypted = true)
        assertEquals("vm-1.m4a.zke", part.filename)
        assertEquals("audio/mp4", part.mime)
        // The receiver reads the inner name back by dropping the suffix.
        assertEquals("vm-1.m4a", part.filename.removeSuffix(".zke"))
        // iv(12) ‖ ciphertext ‖ tag(16), the same wire as every encrypted
        // attachment, and only the DM key opens it.
        assertEquals(clip.size + 12 + 16, part.bytes.size)
        assertArrayEquals(clip, E2EE.decryptBytes(part.bytes, key))
        assertNull(E2EE.decryptBytes(part.bytes, ByteArray(32) { 9 }))
    }

    @Test fun durationsStayInTheServersRange() {
        assertEquals(300, VoiceNotes.MAX_SECONDS)
        assertEquals(300_000L, VoiceNotes.MAX_MS)
        assertEquals(1, VoiceNotes.clampSeconds(0))
        assertEquals(1, VoiceNotes.clampSeconds(-5))
        assertEquals(1, VoiceNotes.clampSeconds(1))
        assertEquals(42, VoiceNotes.clampSeconds(42))
        assertEquals(300, VoiceNotes.clampSeconds(300))
        assertEquals(300, VoiceNotes.clampSeconds(301))
    }
}
