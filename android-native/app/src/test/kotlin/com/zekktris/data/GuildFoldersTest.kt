package com.zekktris.data

import com.zekktris.data.model.GuildFolder
import com.zekktris.data.model.ServerBar
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GuildFoldersTest {
    private val games = GuildFolder("fldr_games", "Games", "#5865f2", listOf("1", "2"))
    private val work = GuildFolder("fldr_work", "Work", null, listOf("3"))

    /** The server refused every folder made on an iPhone, because a colour
     *  that is null was left out. Ours would have been too. */
    @Test
    fun `a folder is sent with its colour even without one`() {
        val body = GuildFolders.request(GuildFolders.create(emptyList(), "7", id = "fldr_abcd"))
        val folder = Json.parseToJsonElement(body.toString()).jsonObject["folders"]!!.jsonArray.single().jsonObject
        assertEquals(setOf("id", "name", "color", "guildIds"), folder.keys)
        assertEquals(JsonNull, folder["color"])
        assertEquals("""{"id":"fldr_abcd","name":"New Folder","color":null,"guildIds":["7"]}""", folder.toString())
    }

    @Test
    fun `new ids are ones the server takes`() {
        val id = GuildFolders.newId()
        assertTrue(id, Regex("^fldr_[A-Za-z0-9_-]{4,40}$").matches(id))
        assertNotEquals(id, GuildFolders.newId())
    }

    @Test
    fun `a server is in one folder at most and an empty folder goes`() {
        val all = listOf(games, work)
        assertEquals(listOf("fldr_games", "fldr_new1"), GuildFolders.create(all, "3", id = "fldr_new1").map { it.id })
        assertEquals(listOf(games.copy(guildIds = listOf("1", "2", "3"))), GuildFolders.add(all, "3", "fldr_games"))
        assertEquals(listOf(listOf("2"), listOf("3", "1")), GuildFolders.add(all, "1", "fldr_work").map { it.guildIds })
        assertEquals(listOf(games), GuildFolders.remove(all, "3"))
        assertEquals(all, GuildFolders.remove(all, "9"))
    }

    @Test
    fun `adding to a folder that is gone or has it changes nothing`() {
        val all = listOf(games, work)
        assertEquals(all, GuildFolders.add(all, "3", "fldr_deleted"))
        assertEquals(all, GuildFolders.add(all, "1", "fldr_games"))
    }

    @Test
    fun `renaming and deleting`() {
        val all = listOf(games, work)
        assertEquals(listOf("Games", "Job"), GuildFolders.rename(all, "fldr_work", "Job").map { it.name })
        assertEquals(listOf(work), GuildFolders.delete(all, "fldr_games"))
    }

    @Test
    fun `a name the server takes`() {
        assertEquals("Games", GuildFolders.usableName("  Games \n"))
        assertNull(GuildFolders.usableName("   "))
        assertEquals("a".repeat(40), GuildFolders.usableName("a".repeat(41)))
        // Not half an emoji (two units each).
        assertEquals("a" + "😀".repeat(19), GuildFolders.usableName("a" + "😀".repeat(20)))
    }

    @Test
    fun `reading what the gateway says`() {
        val json = Json { ignoreUnknownKeys = true }
        val bar = json.decodeFromString<ServerBar>(
            """{"guildFolders":[{"id":"fldr_work","name":"Work","color":null,"guildIds":["3"]}],"email":"x"}""",
        )
        assertEquals(listOf(work), bar.guildFolders)
        assertNull(bar.guildOrder)
    }
}
