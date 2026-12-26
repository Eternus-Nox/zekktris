package com.zekktris.data

import kotlinx.coroutines.CompletableJob
import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll

/**
 * Texts that wait for the list of chats ([com.zekktris.crypto.sendingKey]) go
 * out one after the other, as they were written: the answers they wait for come
 * in as they like. For the main thread.
 */
class SendLine {
    class Place internal constructor(internal val chat: String) {
        internal val left: CompletableJob = Job()
    }

    private val places = mutableListOf<Place>()

    fun isAnyoneFor(chat: String): Boolean = places.any { it.chat == chat }

    /** A place behind all who are there for this [chat]. */
    fun join(chat: String): Place = Place(chat).also(places::add)

    /** Returns once all before [place] have left. */
    suspend fun turn(place: Place) =
        places.takeWhile { it !== place }.filter { it.chat == place.chat }.map { it.left }.joinAll()

    fun leave(place: Place) {
        places -= place
        place.left.complete()
    }
}
