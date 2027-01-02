package com.zekktris.crypto

import com.zekktris.data.model.Channel
import com.zekktris.data.model.PublicUser
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test

/** What goes to an encrypted chat never goes readable, whatever the app knows
 *  at that moment. */
class SendingKeyTest {
    private val key = ByteArray(32) { 7 }
    private val plain = Channel(id = "1", type = "dm", e2eeEnabled = false)
    private val encrypted = Channel(id = "1", type = "dm", e2eeEnabled = true, e2eeSalt = "s", e2eeVerifier = "v")

    /** Sends with [known] on our list and [stored] on this device; finding out
     *  how things are brings [listed] (null: no such chat), or fails. */
    private class Case(
        var known: Channel?, val stored: ByteArray?, val listed: Channel? = known, val answers: Boolean = true,
    ) {
        var asked = 0
        fun send() = runBlocking {
            sendingKey({ known }, { stored }) { asked++; if (answers) known = listed; answers }
        }
    }

    private fun refusal(case: Case) = assertThrows(NotSent::class.java) { case.send() }.message

    @Test
    fun `an encrypted chat, and a server's channel, need no asking`() {
        for ((case, expected) in listOf(
            Case(encrypted, key) to key,
            Case(Channel(id = "1", type = "guild_text", guildId = "2"), null) to null,
            Case(Channel(id = "1", type = "public_thread", parentId = "2"), null) to null,
        )) {
            assertSame(expected, case.send())
            assertEquals(0, case.asked)
        }
        val locked = Case(encrypted, null)
        assertEquals("Unlock this conversation first.", refusal(locked))
        assertEquals(0, locked.asked)
    }

    @Test
    fun `any other goes by how things are now`() {
        for (known in listOf(plain, Channel(id = "1", type = "dm"), null)) { // an older server doesn't say
            assertSame(key, Case(known, key, listed = encrypted).send())
            assertEquals("Unlock this conversation first.", refusal(Case(known, null, listed = encrypted)))
            assertNull(Case(known, null, listed = plain).send())
            assertNull("its encryption has ended", Case(known, key, listed = plain).send())
            assertNull("a thread is in no list", Case(known, null, listed = null).send())
            assertSame("closed, or gone: but it was encrypted", key, Case(known, key, listed = null).send())
            assertEquals(1, Case(known, null, listed = plain).also { it.send() }.asked)
        }
    }

    @Test
    fun `without an answer it goes encrypted or not at all`() {
        val unknown = "Couldn't reach the server. Check your connection and try again."
        assertSame(key, Case(null, key, answers = false).send())
        assertEquals(unknown, refusal(Case(null, null, answers = false)))
        assertEquals(unknown, refusal(Case(plain, null, answers = false)))
        assertEquals(unknown, refusal(Case(plain, key, answers = false)))
    }

    @Test
    fun `a send that was stopped meanwhile doesn't go on`() {
        assertThrows(CancellationException::class.java) {
            runBlocking { sendingKey({ null }, { key }) { throw CancellationException("stopped") } }
        }
    }

    @Test
    fun `a notification names the chat it is from, or it doesn't`() {
        val bob = Channel(id = "1", type = "dm", recipients = listOf(PublicUser(id = "5", username = "bob", displayName = "Bob")))
        val family = Channel(id = "2", type = "group_dm", name = "Family", recipients = bob.recipients)
        val unnamed = Channel(id = "3", type = "group_dm", recipients = bob.recipients)
        val general = Channel(id = "4", type = "guild_text", guildId = "9", name = "general")
        for ((shown, chat, isNamed) in listOf(
            Triple(Shown("Bob", null), bob, true),
            Triple(Shown("Anna", null), bob, false),
            Triple(Shown("New message", null), bob, false),
            Triple(Shown(null, null), bob, false), // from before this version
            Triple(Shown("Bob", null), bob.copy(recipients = null), false),
            Triple(Shown(null, null), bob.copy(recipients = null), false),
            Triple(Shown("Bob", "Family"), family, true),
            Triple(Shown("Bob", null), family, false),
            Triple(Shown("Bob", "Friends"), family, false),
            Triple(Shown("Bob", "Group"), unnamed, true),
            Triple(Shown("Bob", "#general"), general, true),
            Triple(Shown("Bob", null), general, false),
            Triple(Shown("Bob", "#general"), null, true), // its server was never opened here
            Triple(Shown("Bob", "Family"), null, false),
            Triple(Shown("Bob", null), null, false),
        )) assertEquals("$shown ${chat?.type}", isNamed, shown.names(chat))
    }

    @Test
    fun `text goes up sealed, and no longer than the server takes`() {
        assertEquals("hello", seal("hello", null))
        assertEquals("a message of photos alone", "", seal("", key))
        val sealed = seal("hello", key)
        assertEquals("hello", E2EE.decrypt(sealed, key))
        assertEquals(3997, seal("a".repeat(2963), key).length)
        assertThrows(TooLong::class.java) { seal("a".repeat(2964), key) }
        assertEquals(4000, seal("a".repeat(4000), null).length)
    }
}
