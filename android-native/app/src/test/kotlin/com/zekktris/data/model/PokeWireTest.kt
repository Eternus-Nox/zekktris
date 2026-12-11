package com.zekktris.data.model

import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pending pokes on the wire: the DM list's `pendingPoke`, GET …/pokes and
 *  READY's flag, as this app decodes them (same Json settings as ApiClient).
 *  A DM that fails to decode empties the whole DM list, so new, old and
 *  unknown shapes must all decode. */
class PokeWireTest {
    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false; coerceInputValues = true; isLenient = true }

    @Test fun aDmCarriesItsPendingPoke() {
        val ch = json.decodeFromString<Channel>(
            """{"id":"100","type":"dm","lastMessageId":"5","recipients":[{"id":"2","username":"alice"}],
               "pendingPoke":{"id":"9001","pokeType":"heart","emoji":"❤️","initiatorId":"2",
               "createdAt":"2026-12-08T11:00:00.000Z","count":2,"seen":false,"somethingNew":1}}""",
        )
        val p = ch.pendingPoke!!
        assertEquals("9001", p.id)
        assertEquals("heart", p.pokeType)
        assertEquals("❤️", p.emoji)
        assertEquals("2", p.initiatorId)
        assertEquals("2026-12-08T11:00:00.000Z", p.createdAt)
        assertEquals(2, p.count)
        assertFalse(p.seen)
        // Never on the wire.
        assertNull(p.initiatorName)
    }

    /** Nothing pending, or a server without poke_state: no field at all. */
    @Test fun aDmWithoutOneDecodes() {
        assertNull(json.decodeFromString<Channel>("""{"id":"100","type":"dm"}""").pendingPoke)
        assertNull(json.decodeFromString<Channel>("""{"id":"100","type":"dm","pendingPoke":null}""").pendingPoke)
        // A variant a newer server adds stays a plain string.
        val odd = json.decodeFromString<Channel>("""{"id":"1","type":"dm","pendingPoke":{"id":"7","pokeType":"hug"}}""")
        assertEquals("hug", odd.pendingPoke!!.pokeType)
        assertEquals(1, odd.pendingPoke!!.count)
    }

    @Test fun pokeHistoryCarriesUnreadAndSeen() {
        val w = json.decodeFromString<PokesWrap>(
            """{"unread":1,"pokes":[
                 {"id":"9","pokeType":"poke","initiatorId":"2","recipientId":"1","createdAt":"2026-12-08T11:00:00.000Z","seen":false,"initiatorName":"Alice"},
                 {"id":"8","pokeType":"wave","initiatorId":"2","recipientId":"1","createdAt":"2026-12-07T11:00:00.000Z","seen":true,"initiatorName":"Alice"}]}""",
        )
        assertEquals(1, w.unread)
        assertEquals(listOf(false, true), w.pokes.map { it.seen })
    }

    /** Servers older than the badge send neither. */
    @Test fun olderPokeHistoryDecodes() {
        val w = json.decodeFromString<PokesWrap>("""{"pokes":[{"id":"9","pokeType":"poke"}]}""")
        assertNull(w.unread)
        assertNull(w.pokes.single().seen)
    }

    @Test fun readyAdvertisesPokeState() {
        assertTrue(json.decodeFromString<ReadyFeatures>("""{"presence_activity":true,"zekk_pet":true,"poke_state":true}""").pokeState)
        assertFalse(json.decodeFromString<ReadyFeatures>("""{"presence_activity":true,"zekk_pet":true}""").pokeState)
    }
}
