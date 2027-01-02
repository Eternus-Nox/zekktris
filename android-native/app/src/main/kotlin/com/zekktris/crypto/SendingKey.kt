package com.zekktris.crypto

import com.zekktris.data.model.Channel

/** Something can't be sent. The message says why, to the user. */
open class NotSent(why: String) : Exception(why)

/** Only another text helps. */
class TooLong : NotSent("This message is too long for an encrypted chat.")

/**
 * The key that what goes to a chat has to be encrypted with; null: the chat
 * isn't encrypted. Everything that sends asks this, last thing before the
 * request.
 *
 * The other side can turn encryption on while this app hears nothing of it, and
 * a chat that isn't on our list may be one that hasn't loaded. (A list that had
 * failed to load once meant that what was typed in an encrypted chat went to
 * the server readable.) So nothing goes out readable because of what the app
 * knew earlier: only if [isUpToDate], which finds out, says that this still
 * holds.
 *
 * [chat] is what our lists say of it, [key] the key this device has for it (and
 * checks against [chat]).
 */
suspend fun sendingKey(chat: () -> Channel?, key: () -> ByteArray?, isUpToDate: suspend () -> Boolean): ByteArray? {
    if (chat()?.isDM == false) return null // A server's channel, or a thread.
    val isKnown = chat()?.isE2EE == true || isUpToDate()
    val isEncrypted = chat()?.isE2EE
    if (isEncrypted != false) {
        key()?.let { return it }
        if (isEncrypted == true) throw NotSent("Unlock this conversation first.")
    }
    // On no list: not a direct chat.
    if (isKnown) return null
    throw NotSent("Couldn't reach the server. Check your connection and try again.")
}

/**
 * What stood on a notification that somebody answers: who wrote ([title]), and
 * in which channel or group ([place]), if it said so.
 *
 * Both come from the server, and so does the number of the chat. One that lies
 * could put "Anna" over the number of an open channel, and what was meant for an
 * encrypted chat would go there for all to read. So an answer goes out readable
 * only to a chat that was named.
 */
data class Shown(val title: String?, val place: String?) {
    /** [chat]: null if it is on none of our lists, so a server's channel. */
    fun names(chat: Channel?): Boolean = when (chat?.type) {
        "dm" -> title != null && title == chat.recipients?.firstOrNull()?.bestName
        "group_dm" -> place == (chat.name ?: "Group")
        else -> place?.startsWith("#") == true
    }
}

/** [text] as it goes up. */
fun seal(text: String, key: ByteArray?): String {
    if (key == null || text.isEmpty()) return text
    val sealed = E2EE.encrypt(text, key) ?: throw NotSent("Encryption failed.")
    // The server's limit. Encrypted, a text is a good third longer.
    return if (sealed.length <= 4000) sealed else throw TooLong()
}
