package com.zekktris.data

import com.zekktris.ChannelOrderEntry
import com.zekktris.data.ChannelMoves.Landing
import com.zekktris.data.ChannelMoves.Mark
import com.zekktris.data.ChannelMoves.Span
import com.zekktris.data.ChannelMoves.Spot
import com.zekktris.data.model.Channel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The tables are those of the web app (channelReorder.test.ts). */
class ChannelMovesTest {
    private fun channel(id: String, position: Int?, category: String?) =
        Channel(id = id, type = "guild_text", position = position, parentId = category)

    private fun category(id: String, position: Int) = Channel(id = id, type = "guild_category", position = position)

    // t1, t2 outside of any category, then A (c1, c2), an empty B, and C (c3).
    private val channels = listOf(
        channel("t1", 0, null),
        channel("t2", 1, null),
        category("A", 0),
        channel("c1", 0, "A"),
        channel("c2", 1, "A"),
        category("B", 1),
        category("C", 2),
        channel("c3", 0, "C"),
    )
    private val moves = ChannelMoves(channels)

    /** The list as it reads: a category with its channels in brackets. */
    private fun reads(channels: List<Channel>): String {
        val moves = ChannelMoves(channels)
        fun ids(category: String?) = moves.within(category).joinToString(" ") { it.id }
        return (listOf(ids(null)) + moves.categories.map { "${it.id}(${ids(it.id)})" }).filter { it.isNotEmpty() }.joinToString(" ")
    }

    private fun after(source: String, spot: Spot): String {
        val landing = moves.landing(moves[source]!!, spot)
        val changes = landing?.let { moves.changes(moves[source]!!, it) }.orEmpty().associateBy { it.id }
        return reads(channels.map { ch ->
            val change = changes[ch.id] ?: return@map ch
            ch.copy(position = change.position, parentId = if (change.moved) change.parentId else ch.parentId)
        })
    }

    private fun upper(id: String) = Spot.On(id, upper = true)
    private fun lower(id: String) = Spot.On(id, upper = false)

    private class Case(val what: String, val source: String, val spot: Spot, val reads: String)

    private fun check(vararg cases: Case) = cases.forEach { assertEquals(it.what, it.reads, after(it.source, it.spot)) }

    @Test
    fun `where a channel goes`() = check(
        Case("above a row", "c3", upper("c2"), "t1 t2 A(c1 c3 c2) B() C()"),
        Case("below a row", "c3", lower("c2"), "t1 t2 A(c1 c2 c3) B() C()"),
        Case("on a heading", "c1", upper("B"), "t1 t2 A(c2) B(c1) C(c3)"),
        Case("on the heading of its own category", "c1", lower("A"), "t1 t2 A(c2 c1) B() C(c3)"),
        Case("at the end of a category", "t1", Spot.End("A"), "t2 A(c1 c2 t1) B() C(c3)"),
        Case("between those outside", "c2", lower("t1"), "t1 c2 t2 A(c1) B() C(c3)"),
        Case("at the end of those outside", "c2", Spot.End(null), "t1 t2 c2 A(c1) B() C(c3)"),
        Case("on itself", "c1", lower("c1"), "t1 t2 A(c1 c2) B() C(c3)"),
    )

    @Test
    fun `where a category goes`() = check(
        Case("before another, on the upper half of its heading", "C", upper("A"), "t1 t2 C(c3) A(c1 c2) B()"),
        Case("behind it, on the lower half", "C", lower("A"), "t1 t2 A(c1 c2) C(c3) B()"),
        Case("behind it, on any of its channels", "C", upper("c1"), "t1 t2 A(c1 c2) C(c3) B()"),
        Case("behind it, at its end", "A", Spot.End("C"), "t1 t2 B() C(c3) A(c1 c2)"),
        Case("before all, on a channel outside", "C", lower("t1"), "t1 t2 C(c3) A(c1 c2) B()"),
        Case("before all, above them", "B", Spot.End(null), "t1 t2 B() A(c1 c2) C(c3)"),
        Case("nowhere, on its own channels", "A", upper("c2"), "t1 t2 A(c1 c2) B() C(c3)"),
        Case("nowhere, as the first one on a channel outside", "A", upper("t1"), "t1 t2 A(c1 c2) B() C(c3)"),
    )

    @Test
    fun `only the rows that get another place are sent`() {
        fun changes(source: String, landing: Landing) = moves.changes(moves[source]!!, landing)

        assertEquals(
            listOf(ChannelOrderEntry("c2", 0), ChannelOrderEntry("c1", 1)),
            changes("c2", Landing.Before("c1")),
        )
        // Only what was dragged names its category.
        assertEquals(
            listOf(ChannelOrderEntry("c2", 0), ChannelOrderEntry("c1", 1, null, moved = true), ChannelOrderEntry("t2", 2)),
            changes("c1", Landing.After("t1")),
        )
        assertEquals(listOf(ChannelOrderEntry("c3", 0, "B", moved = true)), changes("c3", Landing.Into("B")))
        assertEquals(emptyList<ChannelOrderEntry>(), changes("c1", Landing.Before("c2")))
        assertEquals(emptyList<ChannelOrderEntry>(), changes("t1", Landing.Before("t2")))
    }

    @Test
    fun `nothing moves to a place that is gone meanwhile`() {
        val gone = listOf(Landing.Before("c9"), Landing.After("c9"), Landing.Into("Z"), Landing.Last("Z"))
        gone.forEach { assertEquals("$it", emptyList<ChannelOrderEntry>(), moves.changes(moves["c1"]!!, it)) }
        assertEquals(emptyList<ChannelOrderEntry>(), moves.changes(moves["A"]!!, Landing.After("Z")))
    }

    @Test
    fun `whether two lists show the same order`() {
        fun same(other: List<Channel>) = moves.sameOrder(ChannelMoves(other)).also {
            assertEquals("either way round", it, ChannelMoves(other).sameOrder(moves))
        }
        assertTrue(same(channels.reversed()))
        assertTrue("other numbers", same(channels.map { it.copy(position = it.position!! * 3 + 1) }))
        assertTrue("only one of them has it", same(channels.drop(1)))
        assertTrue("only one of them has it", same(channels + channel("t0", 0, null)))
        assertFalse("two changed places", same(channels.map { if (it.id == "t1") it.copy(position = 2) else it }))
        assertFalse("another category", same(channels.map { if (it.id == "c3") it.copy(parentId = "B") else it }))
        assertFalse("categories changed places", same(channels.map { if (it.id == "B") it.copy(position = 3) else it }))
    }

    @Test
    fun `the order they stand in`() {
        assertEquals("9 10 11 A()", reads(listOf(category("A", 0), channel("10", 1, null), channel("9", 1, null), channel("11", 1, null))))
        assertEquals("no position is the first one", "7 8", reads(listOf(channel("8", 1, null), channel("7", null, null))))
        val thread = Channel(id = "5", type = "public_thread", parentId = "c1", position = 0)
        assertEquals("a thread isn't in the list", reads(channels), reads(channels + thread))
    }

    // As on the screen, with a heading's gap of 12: B is empty, C collapsed.
    private val spans = mapOf(
        "t1" to Span(8f, 38f), "t2" to Span(38f, 68f),
        "A" to Span(68f, 100f), "c1" to Span(100f, 130f), "c2" to Span(130f, 160f),
        "B" to Span(160f, 192f),
        "C" to Span(192f, 224f),
    )

    private fun ChannelMoves.at(y: Float, spans: Map<String, Span> = this@ChannelMovesTest.spans) = spot(y, spans, gap = 12f)

    @Test
    fun `what a finger is over`() {
        assertEquals("above all", upper("t1"), moves.at(0f))
        assertEquals(upper("t2"), moves.at(52f))
        assertEquals(lower("t2"), moves.at(54f))
        assertEquals("the gap above a heading", Spot.End(null), moves.at(79f))
        assertEquals(upper("A"), moves.at(81f))
        assertEquals(lower("A"), moves.at(91f))
        assertEquals(Spot.End("A"), moves.at(171f))
        assertEquals("also behind an empty category", Spot.End("B"), moves.at(200f))
        assertEquals("below all", lower("C"), moves.at(900f))
        assertNull(moves.at(50f, spans = emptyMap()))
    }

    @Test
    fun `out of all categories when nothing is outside yet`() {
        val moves = ChannelMoves(channels.filterNot { it.id == "t1" || it.id == "t2" })
        assertEquals(Spot.End(null), moves.at(0f, spans - "t1" - "t2"))
        assertEquals(Mark.Line(68f), moves.mark(Landing.Last(null), spans - "t1" - "t2", gap = 12f))
    }

    @Test
    fun `how a landing is shown`() {
        fun mark(landing: Landing) = moves.mark(landing, spans, gap = 12f)
        assertEquals(Mark.Line(38f), mark(Landing.Before("t2")))
        assertEquals(Mark.Line(38f), mark(Landing.After("t1")))
        assertEquals(Mark.Line(68f), mark(Landing.Last(null)))
        assertEquals(Mark.Line(160f), mark(Landing.Last("A")))
        assertEquals(Mark.Heading("A"), mark(Landing.Into("A")))
        assertEquals("nothing to be seen of it", Mark.Heading("C"), mark(Landing.Last("C")))
        // The same place, and the same line.
        assertEquals(Mark.Line(166f), mark(Landing.After("A")))
        assertEquals(Mark.Line(166f), mark(Landing.Before("B")))
        assertEquals("behind a collapsed one", Mark.Line(230f), mark(Landing.After("C")))
    }
}
