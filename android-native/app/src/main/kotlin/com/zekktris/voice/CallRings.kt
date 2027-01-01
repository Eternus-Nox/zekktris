package com.zekktris.voice

import java.util.concurrent.ConcurrentHashMap

/**
 * A private call that rings on this device, or has just been answered here:
 * what AppStore has to remember so that it rings once, and not for a call that
 * somebody is in, or has done with, already (iOS: CallRings.swift). [now] also
 * counts while the phone sleeps.
 */
class CallRings(private val now: () -> Long) {
    private class Token(val text: String, val since: Long)

    private val tokens = ConcurrentHashMap<String, Token>()

    /** Being declined. Until the server has heard of it whoever calls is still
     *  there, and the next word about them would ring once more. */
    val declining: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /** Answered, and not joined yet: the app is being opened, or asks for the
     *  microphone. Null as soon as the call is over, or joining it would call
     *  them back. */
    @Volatile var answering: String? = null

    /** What came with a ring, to decline it with (ApiClient.declineCall). */
    fun came(channelId: String, token: String) {
        tokens[channelId] = Token(token, now())
    }

    /** That of an earlier call would do nothing: none rings for this long. */
    fun tokenFor(channelId: String): String? =
        tokens[channelId]?.takeIf { now() - it.since < Ringback.CAP_MS }?.text

    /** Whether somebody else being in the chat [channelId] is a new call.
     *  [mine] is where the server has the person, on any of their devices: if
     *  that is the same chat, they have answered over there, or it was they
     *  who called. */
    fun isNew(channelId: String, mine: String?): Boolean =
        channelId != mine && channelId != answering && channelId !in declining
}
