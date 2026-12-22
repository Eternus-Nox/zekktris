package com.zekktris.data

import com.zekktris.data.model.GuildFolder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.text.BreakIterator
import java.util.UUID

/**
 * What can be done with the folders on the server bar (iOS GuildFolders.swift,
 * web lib/guildFolders.ts). Each gives the whole new list, because that is
 * what the server takes. A server is in one folder at most, and a folder goes
 * when its last server does.
 */
object GuildFolders {
    /** The server counts them as Kotlin does. */
    const val LONGEST_NAME = 40

    fun newId(): String = "fldr_" + UUID.randomUUID().toString().replace("-", "").take(16)

    /** The name as it can be saved, null if nothing is left of it. */
    fun usableName(typed: String): String? {
        var name = typed.trim()
        if (name.length > LONGEST_NAME) {
            // Between two characters: never half an emoji.
            val cut = BreakIterator.getCharacterInstance().apply { setText(name) }
            name = name.take(cut.preceding(LONGEST_NAME + 1)).trim()
        }
        return name.ifEmpty { null }
    }

    fun create(all: List<GuildFolder>, guildId: String, name: String = "New Folder", id: String = newId()) =
        remove(all, guildId) + GuildFolder(id = id, name = name, guildIds = listOf(guildId))

    fun add(all: List<GuildFolder>, guildId: String, folderId: String): List<GuildFolder> {
        // Gone meanwhile (deleted on another device): the server stays where it is.
        val target = all.firstOrNull { it.id == folderId } ?: return all
        if (guildId in target.guildIds) return all
        return all.mapNotNull { f ->
            val others = f.guildIds - guildId
            f.copy(guildIds = if (f.id == folderId) others + guildId else others).takeIf { it.guildIds.isNotEmpty() }
        }
    }

    fun remove(all: List<GuildFolder>, guildId: String) =
        all.map { it.copy(guildIds = it.guildIds - guildId) }.filter { it.guildIds.isNotEmpty() }

    fun rename(all: List<GuildFolder>, folderId: String, name: String) =
        all.map { if (it.id == folderId) it.copy(name = name) else it }

    fun delete(all: List<GuildFolder>, folderId: String) = all.filterNot { it.id == folderId }

    /** The request. A folder without a colour says so: the app's JSON leaves
     *  nulls out, and servers from before 2027 refuse that. */
    fun request(all: List<GuildFolder>): JsonObject = buildJsonObject {
        put("folders", JsonArray(all.map { f ->
            buildJsonObject {
                put("id", JsonPrimitive(f.id))
                put("name", JsonPrimitive(f.name ?: "Folder"))
                put("color", f.color?.let(::JsonPrimitive) ?: JsonNull)
                put("guildIds", JsonArray(f.guildIds.map(::JsonPrimitive)))
            }
        }))
    }
}
