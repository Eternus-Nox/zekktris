package com.zekktris.data

import com.zekktris.data.model.Channel
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * How far our list of chats can be believed when it says that a chat isn't
 * encrypted. While we are connected we hear of every change; what changed while
 * we weren't, only a new list says. And what we hear while a list is on its way
 * is newer than that list.
 */
class ChatListAge {
    /** For a list: in which connection ([Gateway.connection]) it was asked for,
     *  and what we had heard by then. */
    class Request internal constructor(internal val connection: Int, internal val heard: Int)

    private val heard = AtomicInteger()
    private val heardOf = ConcurrentHashMap<String, Int>()
    @Volatile private var connection: Int? = null

    fun ask(connection: Int) = Request(connection, heard.get())

    /** We hear of a change to chat [id]. Called before our list has it. */
    fun hear(id: String) {
        heardOf[id] = heard.incrementAndGet()
    }

    /** [list], the answer to [request], with what is newer in [ours]. */
    fun merge(request: Request, list: List<Channel>, ours: List<Channel>): List<Channel> = list.map { chat ->
        if ((heardOf[chat.id] ?: 0) <= request.heard) return@map chat
        val newer = ours.firstOrNull { it.id == chat.id } ?: return@map chat
        chat.copy(
            e2eeEnabled = newer.e2eeEnabled,
            e2eeSalt = newer.e2eeSalt,
            e2eeVerifier = newer.e2eeVerifier,
            e2eePurgeProofSet = newer.e2eePurgeProofSet,
        )
    }

    /** The answer to [request] is our list now. */
    fun answer(request: Request) {
        connection = request.connection
    }

    /** It is known to be wrong. */
    fun forget() {
        connection = null
    }

    fun isUpToDate(isConnected: Boolean, connection: Int): Boolean = isConnected && this.connection == connection
}
