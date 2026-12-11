package com.zekktris.voice

import com.zekktris.AppState
import com.zekktris.data.model.VoiceState
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * Ringback — what the CALLER hears while a 1:1 call rings out, and when.
 * Pure: the tone as PCM and the decisions as functions of state, with no
 * Android types, so RingbackTest checks both on the JVM. [VoiceSounds] plays
 * the PCM; AppStore's collector drives it from [shouldRingback].
 *
 * The tone is the cross-platform spec (web lib/sounds.ts, iOS
 * CallRingback.swift), synthesized like every other call sound here — no
 * audio assets:
 *
 *   440 Hz + 480 Hz summed, a 1.2 s burst (50 ms linear attack, 100 ms
 *   linear release), then 2.8 s of silence: one 4.0 s period, looped until
 *   stopped. [PEAK_PER_PARTIAL] per partial.
 *
 * Rendered once as a 4 s mono 16-bit loop at 16 kHz (about 128 KB; the
 * content is under 500 Hz, and a static track at 44.1 kHz would be ~353 KB).
 * The burst starts and ends at zero and the loop ends in silence, so the
 * loop point can't click.
 *
 * When ([callingOut] / [shouldRingback]): only on the device that placed the
 * call (the one whose LiveKit room it is — answering a call has the caller in
 * it already), only in a DM of type "dm" (a group DM never rings on the
 * server, so a ringback there would promise a ring nobody hears), only once
 * the server accepted the join (it fires the ring push inside the join), with
 * no other person's voice state in the call and nobody seen in it during this
 * call (the latch: a peer who answered and then hung up must not re-ring the
 * caller while the auto-hangup runs), voice available, the room connected,
 * and not deafened (deafen means no audio at all).
 */
object Ringback {
    const val LOW_HZ = 440.0
    const val HIGH_HZ = 480.0
    const val BURST_MS = 1_200
    const val PERIOD_MS = 4_000
    const val ATTACK_MS = 50
    const val RELEASE_MS = 100

    /** Per partial, so the sum peaks at twice this where the two beat in
     *  phase. Web's soft 0.06, raised a little for a phone speaker. */
    const val PEAK_PER_PARTIAL = 0.08

    const val SAMPLE_RATE = 16_000

    /** The ringback starts this long after the room connects, so it follows
     *  the CONNECT chime rather than playing over it. */
    const val START_DELAY_MS = 250L

    /** Nobody answered: the caller hangs up by itself ("No answer") — longer
     *  than the callee's own 45 s ring, so the ring always ends first there.
     *  The server records a missed call for a solo leave. */
    const val CAP_MS = 60_000L

    /** One [PERIOD_MS] loop as mono 16-bit PCM at [sampleRate]. */
    fun render(sampleRate: Int = SAMPLE_RATE): ShortArray {
        val total = sampleRate * PERIOD_MS / 1000
        val burst = sampleRate * BURST_MS / 1000
        val attack = (sampleRate * ATTACK_MS / 1000).coerceAtLeast(1)
        val release = (sampleRate * RELEASE_MS / 1000).coerceAtLeast(1)
        val out = ShortArray(total)
        val low = 2.0 * PI * LOW_HZ / sampleRate
        val high = 2.0 * PI * HIGH_HZ / sampleRate
        for (i in 0 until burst) {
            // Linear in, linear out; zero at both ends of the burst.
            val env = min(1.0, i.toDouble() / attack) * min(1.0, (burst - i).toDouble() / release)
            val v = (sin(low * i) + sin(high * i)) * PEAK_PER_PARTIAL * env * Short.MAX_VALUE
            out[i] = v.toInt().coerceIn(-32768, 32767).toShort()
        }
        // [burst, total) stays zero: the 2.8 s gap.
        return out
    }

    /**
     * The outgoing "Calling…" state, as the call screen shows it: this
     * device's call is in a DM of [dmType] "dm" (null: not a DM we know), no
     * one else is in it ([peerInCall]) or was during this call ([peerSeen]),
     * and the call can still connect (voice available, the connection not
     * failed). The ringback adds the connection itself and deafen
     * ([shouldRingback]).
     */
    fun callingOut(
        dmType: String?,
        peerInCall: Boolean,
        peerSeen: Boolean,
        tokenMissing: Boolean,
        connFailed: Boolean,
    ): Boolean = dmType == "dm" && !peerInCall && !peerSeen && !tokenMissing && !connFailed

    /** Ringing out audibly: [callingOut], the LiveKit room [connected], and
     *  not [deafened]. */
    fun shouldRingback(callingOut: Boolean, connected: Boolean, deafened: Boolean): Boolean =
        callingOut && connected && !deafened

    /** Whether anyone but [meId] has a voice state in [channelId]. */
    fun peerInCall(channelId: String, meId: String?, voiceStates: Collection<VoiceState>): Boolean =
        voiceStates.any { it.channelId == channelId && it.userId != meId }

    /**
     * The "peer seen in this call" latch after a roster change: the call's
     * channel once anyone else has been in it, kept until the call ends (the
     * store clears it then). [current] stays when it already names
     * [activeChannelId]; a latch for an older call never carries over.
     */
    fun peerSeenLatch(
        current: String?,
        activeChannelId: String?,
        meId: String?,
        voiceStates: Collection<VoiceState>,
    ): String? = when {
        activeChannelId == null -> null
        current == activeChannelId -> current
        peerInCall(activeChannelId, meId, voiceStates) -> activeChannelId
        else -> null
    }

    // ── The app's state ──────────────────────────────────────────────────────

    /** [callingOut] for [state]'s active call. */
    fun callingOut(state: AppState): Boolean {
        val cid = state.activeVoiceChannelId ?: return false
        val dm = state.dms.firstOrNull { it.id == cid }
        return callingOut(
            dmType = dm?.type,
            peerInCall = peerInCall(cid, state.me?.id, state.voiceStates.values),
            peerSeen = state.callPeerSeenChannelId == cid,
            tokenMissing = state.voiceTokenMissing,
            connFailed = state.voiceConn == VoiceManager.ConnState.Failed,
        )
    }

    /** [shouldRingback] for [state]. */
    fun shouldRingback(state: AppState): Boolean = shouldRingback(
        callingOut = callingOut(state),
        connected = state.voiceConn == VoiceManager.ConnState.Connected,
        deafened = state.selfDeafened,
    )

    /** The call [CAP_MS] runs for: the active channel while [callingOut] and
     *  the room is up (a reconnect doesn't restart the clock; deafen doesn't
     *  stop it — the call is still unanswered), else null. */
    fun ringingOutChannel(state: AppState): String? {
        val up = state.voiceConn == VoiceManager.ConnState.Connected ||
            state.voiceConn == VoiceManager.ConnState.Reconnecting
        return state.activeVoiceChannelId?.takeIf { up && callingOut(state) }
    }
}
