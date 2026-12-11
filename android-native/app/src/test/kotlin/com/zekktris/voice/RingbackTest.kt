package com.zekktris.voice

import com.zekktris.AppState
import com.zekktris.data.model.Channel
import com.zekktris.data.model.SelfUser
import com.zekktris.data.model.VoiceState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.math.sqrt

/** The caller's ringback (Ringback.kt): the tone's cadence and level, and
 *  when it rings — 1:1 DMs only, never after the peer was seen, never
 *  deafened. */
class RingbackTest {
    private val pcm = Ringback.render()
    private val rate = Ringback.SAMPLE_RATE

    private fun window(fromSec: Double, toSec: Double) = pcm.copyOfRange((fromSec * rate).toInt(), (toSec * rate).toInt())

    private fun rms(samples: ShortArray): Double =
        sqrt(samples.sumOf { it.toDouble() * it } / samples.size.coerceAtLeast(1))

    // ── The tone ─────────────────────────────────────────────────────────────

    @Test fun oneFourSecondPeriodAtSixteenKilohertz() {
        assertEquals(16_000, rate)
        assertEquals(4 * 16_000, pcm.size)
        assertEquals(Ringback.PERIOD_MS, pcm.size * 1000 / rate)
    }

    @Test fun aOnePointTwoSecondBurstThenSilence() {
        // Sound from just after the attack to just before the release…
        assertTrue(rms(window(0.05, 1.15)) > 0.05 * Short.MAX_VALUE)
        // …and nothing after the burst: the 2.8 s gap, the loop's tail too.
        assertTrue(window(1.2, 4.0).all { it == 0.toShort() })
    }

    @Test fun startsAndEndsAtZeroSoTheLoopCannotClick() {
        assertEquals(0, pcm.first().toInt())
        assertEquals(0, pcm.last().toInt())
        // The burst's own edges ramp: tiny within the first and last ms.
        val ms = rate / 1000
        assertTrue(window(0.0, 0.001).all { abs(it.toInt()) < 0.01 * Short.MAX_VALUE })
        val end = Ringback.BURST_MS * ms
        assertTrue(pcm.copyOfRange(end - ms, end).all { abs(it.toInt()) < 0.01 * Short.MAX_VALUE })
    }

    @Test fun peakIsTwoPartialsAtTheSpecLevel() {
        val peak = pcm.maxOf { abs(it.toInt()) }
        val ceiling = 2 * Ringback.PEAK_PER_PARTIAL * Short.MAX_VALUE
        assertTrue("peak $peak over $ceiling", peak <= ceiling + 1)
        // 440 and 480 Hz beat at 40 Hz, so the pair reaches near the ceiling
        // within every 25 ms of the burst's flat part.
        assertTrue("peak $peak", peak > 0.9 * ceiling)
        assertEquals(440.0, Ringback.LOW_HZ, 0.0)
        assertEquals(480.0, Ringback.HIGH_HZ, 0.0)
    }

    @Test fun itRendersAtOtherRatesToo() {
        assertEquals(4 * 8_000, Ringback.render(8_000).size)
    }

    // ── When it rings ───────────────────────────────────────────────────────

    @Test fun callingOutTruthTable() {
        assertTrue(Ringback.callingOut("dm", peerInCall = false, peerSeen = false, tokenMissing = false, connFailed = false))
        // Group DMs never ring on the server, so no ringback / "Calling…".
        assertFalse(Ringback.callingOut("group_dm", peerInCall = false, peerSeen = false, tokenMissing = false, connFailed = false))
        // A guild voice channel, or a DM we don't know.
        assertFalse(Ringback.callingOut("guild_voice", peerInCall = false, peerSeen = false, tokenMissing = false, connFailed = false))
        assertFalse(Ringback.callingOut(null, peerInCall = false, peerSeen = false, tokenMissing = false, connFailed = false))
        // Answered.
        assertFalse(Ringback.callingOut("dm", peerInCall = true, peerSeen = false, tokenMissing = false, connFailed = false))
        // The peer answered and hung up: the latch keeps it from re-ringing.
        assertFalse(Ringback.callingOut("dm", peerInCall = false, peerSeen = true, tokenMissing = false, connFailed = false))
        // No voice server, or a failed connection: nothing to ring out on.
        assertFalse(Ringback.callingOut("dm", peerInCall = false, peerSeen = false, tokenMissing = true, connFailed = false))
        assertFalse(Ringback.callingOut("dm", peerInCall = false, peerSeen = false, tokenMissing = false, connFailed = true))
    }

    @Test fun ringbackNeedsTheRoomAndNoDeafen() {
        assertTrue(Ringback.shouldRingback(callingOut = true, connected = true, deafened = false))
        assertFalse(Ringback.shouldRingback(callingOut = true, connected = false, deafened = false))
        assertFalse(Ringback.shouldRingback(callingOut = true, connected = true, deafened = true))
        assertFalse(Ringback.shouldRingback(callingOut = false, connected = true, deafened = false))
    }

    private fun vs(user: String, channel: String?) = VoiceState(userId = user, channelId = channel)

    @Test fun theLatchHoldsForTheCallAndNeverCarriesOver() {
        val me = "1"
        // Nobody else yet: not seen.
        assertNull(Ringback.peerSeenLatch(null, "9", me, listOf(vs(me, "9"))))
        // The peer arrives: seen.
        assertEquals("9", Ringback.peerSeenLatch(null, "9", me, listOf(vs(me, "9"), vs("2", "9"))))
        // …and stays seen after they leave, for this call.
        assertEquals("9", Ringback.peerSeenLatch("9", "9", me, listOf(vs(me, "9"))))
        // Someone in ANOTHER channel doesn't count.
        assertNull(Ringback.peerSeenLatch(null, "9", me, listOf(vs(me, "9"), vs("2", "8"))))
        // A latch from an earlier call doesn't hold for this one.
        assertNull(Ringback.peerSeenLatch("8", "9", me, listOf(vs(me, "9"))))
        // No call, no latch.
        assertNull(Ringback.peerSeenLatch("9", null, me, listOf(vs("2", "9"))))
    }

    // ── Over the app's state ─────────────────────────────────────────────────

    private fun call(
        type: String = "dm",
        peerInCall: Boolean = false,
        seen: String? = null,
        conn: VoiceManager.ConnState = VoiceManager.ConnState.Connected,
        deafened: Boolean = false,
        tokenMissing: Boolean = false,
    ) = AppState(
        me = SelfUser(id = "1"),
        dms = listOf(Channel(id = "9", type = type)),
        activeVoiceChannelId = "9",
        voiceStates = buildMap {
            put("1", vs("1", "9"))
            if (peerInCall) put("2", vs("2", "9"))
        },
        callPeerSeenChannelId = seen,
        voiceConn = conn,
        selfDeafened = deafened,
        voiceTokenMissing = tokenMissing,
    )

    @Test fun overTheAppState() {
        assertTrue(Ringback.shouldRingback(call()))
        assertTrue(Ringback.callingOut(call(conn = VoiceManager.ConnState.Connecting)))
        // Calling out while connecting, but no tone until the room is up.
        assertFalse(Ringback.shouldRingback(call(conn = VoiceManager.ConnState.Connecting)))
        assertFalse(Ringback.shouldRingback(call(type = "group_dm")))
        assertFalse(Ringback.shouldRingback(call(peerInCall = true)))
        assertFalse(Ringback.shouldRingback(call(seen = "9")))
        assertFalse(Ringback.shouldRingback(call(deafened = true)))
        assertFalse(Ringback.shouldRingback(call(tokenMissing = true)))
        assertFalse(Ringback.callingOut(call(conn = VoiceManager.ConnState.Failed)))
        // No active call at all.
        assertFalse(Ringback.shouldRingback(AppState()))
        assertNull(Ringback.ringingOutChannel(AppState()))
    }

    @Test fun theCapClockRunsWhileRingingOut() {
        assertEquals("9", Ringback.ringingOutChannel(call()))
        // Deafen silences the tone, not the call: the clock keeps running.
        assertEquals("9", Ringback.ringingOutChannel(call(deafened = true)))
        // A reconnect doesn't restart it either.
        assertEquals("9", Ringback.ringingOutChannel(call(conn = VoiceManager.ConnState.Reconnecting)))
        // Not yet connected, answered, or a group DM: no clock.
        assertNull(Ringback.ringingOutChannel(call(conn = VoiceManager.ConnState.Connecting)))
        assertNull(Ringback.ringingOutChannel(call(peerInCall = true)))
        assertNull(Ringback.ringingOutChannel(call(seen = "9")))
        assertNull(Ringback.ringingOutChannel(call(type = "group_dm")))
        assertEquals(60_000L, Ringback.CAP_MS)
    }
}
