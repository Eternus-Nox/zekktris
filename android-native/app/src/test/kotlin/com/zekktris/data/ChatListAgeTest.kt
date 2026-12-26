package com.zekktris.data

import com.zekktris.data.model.Channel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatListAgeTest {
    private val age = ChatListAge()
    private fun plain(id: String) = Channel(id = id, type = "dm", e2eeEnabled = false)
    private fun encrypted(id: String) = Channel(id = id, type = "dm", e2eeEnabled = true, e2eeSalt = "s", e2eeVerifier = "v")

    @Test
    fun `a list is believed for as long as the connection lasts it was asked for in`() {
        assertFalse(age.isUpToDate(isConnected = true, connection = 0))
        val first = age.ask(connection = 0) // before there is one
        age.answer(first)
        assertFalse(age.isUpToDate(isConnected = false, connection = 0))
        assertFalse(age.isUpToDate(isConnected = true, connection = 1))
        val second = age.ask(connection = 1)
        assertFalse("no answer yet", age.isUpToDate(isConnected = true, connection = 1))
        age.answer(second)
        assertTrue(age.isUpToDate(isConnected = true, connection = 1))
        assertFalse(age.isUpToDate(isConnected = false, connection = 1))
        assertFalse("we were away", age.isUpToDate(isConnected = true, connection = 2))
        age.answer(age.ask(connection = 2))
        age.forget()
        assertFalse(age.isUpToDate(isConnected = true, connection = 2))
    }

    @Test
    fun `what we hear while a list is on its way is newer`() {
        age.hear("1")
        val request = age.ask(connection = 1)
        assertEquals("heard before", listOf(plain("1")), age.merge(request, listOf(plain("1")), listOf(encrypted("1"))))
        age.hear("2")
        age.hear("3")
        val list = listOf(plain("1"), plain("2").copy(lastMessageId = "9"), encrypted("3"), plain("4"))
        val ours = listOf(encrypted("1"), encrypted("2"), plain("3"), encrypted("4"))
        assertEquals(
            listOf(plain("1"), encrypted("2").copy(lastMessageId = "9"), plain("3"), plain("4")),
            age.merge(request, list, ours),
        )
        assertEquals("closed meanwhile", listOf(plain("2")), age.merge(request, listOf(plain("2")), emptyList()))
        assertEquals("asked for since", list, age.merge(age.ask(connection = 1), list, ours))
    }
}
