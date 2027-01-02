package com.zekktris.data

import com.zekktris.data.model.Channel
import com.zekktris.data.model.Message
import com.zekktris.data.model.PendingPoke
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pending pokes (Pokes.kt): the gateway payloads, the merge rules AppStore
 *  runs POKE / POKE_STATE / the DM list / our own messages through, and what
 *  the Mentions rows, the DM row's badge, the bar and the rail badge show. */
class PokesTest {
    private fun parse(s: String) = Json.parseToJsonElement(s)

    private fun pending(
        id: String,
        type: String = "poke",
        createdAt: String = "2026-12-08T10:00:00.000Z",
        count: Int = 1,
        seen: Boolean = false,
        initiatorId: String = "2",
        initiatorName: String? = null,
    ) = PendingPoke(
        id = id, pokeType = type, emoji = Pokes.variant(type).emoji, initiatorId = initiatorId,
        createdAt = createdAt, count = count, seen = seen, initiatorName = initiatorName,
    )

    private fun event(id: String?, type: String = "poke", createdAt: String? = "2026-12-08T11:00:00.000Z") =
        Pokes.Event(
            channelId = "100", pokeType = type, emoji = Pokes.variant(type).emoji, initiatorId = "2",
            initiatorName = "Alice", id = id, createdAt = createdAt,
        )

    // ── Variants ──────────────────────────────────────────────────────────

    /** Worded exactly like the server's POKE_VARIANTS (the push body) and
     *  the other apps. */
    @Test fun variantsMatchTheServer() {
        assertEquals(listOf("poke", "heart", "wave", "like", "fire"), Pokes.VARIANTS.map { it.type })
        assertEquals(listOf("👉", "❤️", "👋", "👍", "🔥"), Pokes.VARIANTS.map { it.emoji })
        assertEquals(
            listOf("poked you", "sent you a heart", "waved at you", "liked you", "sent you fire"),
            Pokes.VARIANTS.map { it.verb },
        )
        assertEquals("waved", Pokes.variant("wave").sentVerb)
        // A newer server's variant reads as a plain poke.
        assertEquals("poke", Pokes.variant("hug").type)
        assertEquals("poke", Pokes.variant(null).type)
    }

    @Test fun theBannerStaysUpAsLongAsOnEveryPlatform() {
        assertEquals(8_000L, Pokes.BANNER_MS)
    }

    // ── Gateway payloads ─────────────────────────────────────────────────

    @Test fun parsesAPokeEvent() {
        val e = Pokes.parseEvent(
            parse(
                """{"channel_id":"100","poke_type":"heart","emoji":"❤️","initiator_id":"2",
                   "initiator_name":"Alice","id":"9001","created_at":"2026-12-08T11:00:00.000Z"}""",
            ),
        )!!
        assertEquals("100", e.channelId)
        assertEquals("heart", e.pokeType)
        assertEquals("❤️", e.emoji)
        assertEquals("2", e.initiatorId)
        assertEquals("Alice", e.initiatorName)
        assertEquals("9001", e.id)
        assertEquals("2026-12-08T11:00:00.000Z", e.createdAt)
    }

    /** A server without poke_state sends no id / created_at. */
    @Test fun parsesAnOlderServersPokeEvent() {
        val e = Pokes.parseEvent(parse("""{"channel_id":"100","poke_type":"wave","initiator_id":"2"}"""))!!
        assertNull(e.id)
        assertNull(e.createdAt)
        assertEquals("👋", e.emoji)
        assertEquals("Someone", e.initiatorName)
        assertNull(Pokes.parseEvent(JsonNull))
    }

    @Test fun parsesPokeState() {
        val s = Pokes.parseState(
            parse(
                """{"channel_id":"100","pending":{"id":"9001","poke_type":"fire","emoji":"🔥","initiator_id":"2",
                   "created_at":"2026-12-08T11:00:00.000Z","count":3,"seen":true}}""",
            ),
        )!!
        assertEquals("100", s.channelId)
        val p = s.pending!!
        assertEquals("9001", p.id)
        assertEquals("fire", p.pokeType)
        assertEquals("🔥", p.emoji)
        assertEquals("2", p.initiatorId)
        assertEquals(3, p.count)
        assertTrue(p.seen)
    }

    @Test fun pokeStateNullMeansNothingPending() {
        assertNull(Pokes.parseState(parse("""{"channel_id":"100","pending":null}"""))!!.pending)
        // No channel, or a pending poke with no id: nothing to place.
        assertNull(Pokes.parseState(parse("""{"pending":null}""")))
        assertNull(Pokes.parseState(parse("""{"channel_id":"100","pending":{"poke_type":"poke"}}""")))
        // A count out of range is held to the server's 1..6.
        val p = Pokes.parseState(parse("""{"channel_id":"1","pending":{"id":"5","count":40}}"""))!!.pending!!
        assertEquals(6, p.count)
        assertEquals("👉", p.emoji)
        assertFalse(p.seen)
    }

    // ── Merge rules ──────────────────────────────────────────────────────

    @Test fun aNewPokeIsPendingAndUnseen() {
        val p = Pokes.afterPoke(null, event("9001"), "2026-12-08T12:00:00Z", "local-x")
        assertEquals("9001", p.id)
        assertEquals(1, p.count)
        assertFalse(p.seen)
        assertEquals("2026-12-08T11:00:00.000Z", p.createdAt)
        assertEquals("Alice", p.initiatorName)
    }

    @Test fun anotherPokeCountsUpAndIsUnseenAgain() {
        val seen = pending("9001", count = 2, seen = true)
        val p = Pokes.afterPoke(seen, event("9002", type = "heart"), "now", "local-x")
        assertEquals("9002", p.id)
        assertEquals("heart", p.pokeType)
        assertEquals(3, p.count)
        assertFalse(p.seen)
        // The server keeps six.
        assertEquals(6, Pokes.afterPoke(pending("1", count = 6), event("9"), "now", "x").count)
    }

    /** The DM list got there first, or a resume replayed the event. */
    @Test fun aPokeAlreadyKnownChangesNothing() {
        val known = pending("9001", count = 2, seen = true)
        assertSame(known, Pokes.afterPoke(known, event("9001"), "now", "x"))
        // An older one than what we hold neither.
        assertSame(known, Pokes.afterPoke(known, event("8999"), "now", "x"))
    }

    @Test fun anOlderServersPokeGetsALocalIdAndTheClock() {
        val p = Pokes.afterPoke(null, event(null, createdAt = null), "2026-12-08T12:00:00Z", "local-abc")
        assertEquals("local-abc", p.id)
        assertEquals("2026-12-08T12:00:00Z", p.createdAt)
    }

    @Test fun pokeStateSetsOrClears() {
        val cur = pending("9001", initiatorName = "Alice")
        assertNull(Pokes.afterState(cur, null))
        val seen = pending("9001", seen = true)
        val next = Pokes.afterState(cur, seen)!!
        assertTrue(next.seen)
        // The name a live POKE gave is kept.
        assertEquals("Alice", next.initiatorName)
        // A frame about an older poke than one already here leaves the newer.
        val newer = pending("9005")
        assertSame(newer, Pokes.afterState(newer, pending("9001", seen = true)))
    }

    private fun dm(id: String, pendingPoke: PendingPoke? = null, type: String = "dm") =
        Channel(id = id, type = type, pendingPoke = pendingPoke)

    @Test fun aListFromAPokeStateServerReplacesOurs() {
        val before = mapOf("1" to pending("10"), "2" to pending("20"))
        val dms = listOf(dm("1", pending("11", seen = true, count = 2)), dm("2"), dm("3", pending("30")))
        val next = Pokes.hydrate(before, before, dms, authoritative = true)
        assertEquals(setOf("1", "3"), next.keys)
        assertEquals("11", next["1"]!!.id)
        assertTrue(next["1"]!!.seen)
        // A group DM never has one.
        assertTrue(Pokes.hydrate(emptyMap(), emptyMap(), listOf(dm("9", pending("90"), "group_dm")), true).isEmpty())
    }

    /** A POKE or POKE_STATE that landed while the list was in flight is
     *  newer than the list. */
    @Test fun whatChangedDuringTheFetchStands() {
        val before = mapOf("1" to pending("10"))
        // POKE_STATE null on DM 1 and a new POKE on DM 2 while the list was out.
        val current = mapOf("2" to pending("20"))
        val dms = listOf(dm("1", pending("10")), dm("2"))
        assertEquals(mapOf("2" to pending("20")), Pokes.hydrate(current, before, dms, authoritative = true))
    }

    @Test fun anOlderServersListLeavesOursAlone() {
        val current = mapOf("1" to pending("local-1"))
        assertFalse(Pokes.authoritative(false, listOf(dm("1"))))
        assertEquals(current, Pokes.hydrate(current, current, listOf(dm("1")), Pokes.authoritative(false, listOf(dm("1")))))
        // A list carrying one speaks for the server even before READY.
        assertTrue(Pokes.authoritative(false, listOf(dm("1", pending("10")))))
        assertTrue(Pokes.authoritative(true, emptyList()))
    }

    @Test fun theListKeepsTheNameALivePokeGave() {
        val current = mapOf("1" to pending("10", initiatorName = "Alice"))
        val next = Pokes.hydrate(current, current, listOf(dm("1", pending("10", seen = true))), true)
        assertEquals("Alice", next["1"]!!.initiatorName)
        assertTrue(next["1"]!!.seen)
    }

    @Test fun seenKeepsItPending() {
        val p = pending("10")
        assertTrue(Pokes.seen(p).seen)
        assertEquals("10", Pokes.seen(p).id)
        val already = pending("10", seen = true)
        assertSame(already, Pokes.seen(already))
    }

    private fun msg(author: String, nonce: String?) =
        Message(id = "500", channelId = "100", createdAt = "2026-12-08T12:00:00Z", authorId = author, nonce = nonce)

    /** A live send answers; a scheduled message firing (no nonce) doesn't. */
    @Test fun ourLiveMessageAnswersIt() {
        assertTrue(Pokes.answeredBy(msg("1", "n-1"), meId = "1", isOneToOneDm = true))
        assertFalse(Pokes.answeredBy(msg("1", null), meId = "1", isOneToOneDm = true))
        assertFalse(Pokes.answeredBy(msg("2", "n-1"), meId = "1", isOneToOneDm = true))
        assertFalse(Pokes.answeredBy(msg("1", "n-1"), meId = "1", isOneToOneDm = false))
        assertFalse(Pokes.answeredBy(msg("1", "n-1"), meId = null, isOneToOneDm = true))
    }

    // ── What the UI shows ────────────────────────────────────────────────

    @Test fun rowsAreNewestFirstWithoutMutedDms() {
        val map = mapOf(
            "1" to pending("10", createdAt = "2026-12-08T09:00:00.000Z"),
            "2" to pending("20", createdAt = "2026-12-08T11:00:00.000Z"),
            "3" to pending("30", createdAt = "2026-12-08T10:00:00.000Z"),
        )
        assertEquals(listOf("2", "3", "1"), Pokes.rows(map) { false }.map { it.channelId })
        assertEquals(listOf("3", "1"), Pokes.rows(map) { it == "2" }.map { it.channelId })
    }

    @Test fun theRailBadgeIsTheNewestUnseen() {
        val map = mapOf(
            "1" to pending("10", type = "wave", createdAt = "2026-12-08T09:00:00.000Z"),
            "2" to pending("20", type = "fire", createdAt = "2026-12-08T11:00:00.000Z", seen = true),
        )
        assertEquals("👋", Pokes.railBadge(map) { false })
        assertNull(Pokes.railBadge(map) { it == "1" })
        assertNull(Pokes.railBadge(mapOf("2" to pending("20", seen = true))) { false })
    }

    @Test fun theBannerSkipsTheOpenDmTheListAndMutedOnes() {
        assertTrue(Pokes.showsBanner(openOnScreen = false, listOnScreen = false, muted = false))
        assertFalse(Pokes.showsBanner(openOnScreen = true, listOnScreen = false, muted = false))
        assertFalse(Pokes.showsBanner(openOnScreen = false, listOnScreen = true, muted = false))
        assertFalse(Pokes.showsBanner(openOnScreen = false, listOnScreen = false, muted = true))
    }

    @Test fun ages() {
        val t = java.time.Instant.parse("2026-12-08T12:00:00Z").toEpochMilli()
        assertEquals("now", Pokes.age("2026-12-08T11:59:30.000Z", t))
        assertEquals("5m", Pokes.age("2026-12-08T11:55:00.000Z", t))
        assertEquals("2h", Pokes.age("2026-12-08T10:00:00.000Z", t))
        assertEquals("3d", Pokes.age("2026-12-05T12:00:00.000Z", t))
        // A clock behind the server's reads as now, never negative.
        assertEquals("now", Pokes.age("2026-12-08T12:00:30.000Z", t))
        assertEquals("", Pokes.age("", t))
    }
}
