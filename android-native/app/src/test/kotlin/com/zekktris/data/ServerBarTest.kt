package com.zekktris.data

import com.zekktris.data.model.GuildFolder
import com.zekktris.data.model.ServerBar
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The same bar and the same cases as the iPhone's ServerBarTests. */
class ServerBarTest {
    private val games = GuildFolder("fldr_games", "Games", "#5865f2", listOf("c", "d", "e"))
    private val work = GuildFolder("fldr_work", "Work", null, listOf("g"))
    private val servers = listOf("a", "b", "c", "d", "e", "f", "g")
    private val bar = ServerBar(servers, listOf(games, work))

    /** a b [c d e] f [g] */
    private fun text(rows: List<ServerBarRow>) = rows.mapIndexed { i, row ->
        val last = row.folder != null && rows.getOrNull(i + 1)?.folder != row.folder
        if (row.isFolder) "[" else row.id + if (last) "]" else ""
    }.joinToString(" ").replace("[ ", "[")

    /** Moves this row to stand before the other one: the change, and the bar once it is saved. */
    private fun moving(id: String, before: String?): Pair<String, ServerBar> {
        val rows = bar.rows(servers)
        val to = before?.let { b -> rows.indexOfFirst { it.id == b } } ?: rows.size
        val change = bar.changeTo(rows.moving(rows.indexOfFirst { it.id == id }, to))
        return text(bar.changedBy(change).rows(servers)) to change
    }

    @Test
    fun theRows() {
        assertEquals("a b [c d e] f [g]", text(bar.rows(servers)))
        // Nothing saved yet: as the server lists them.
        assertEquals("a b c d e f g", text(ServerBar().rows(servers)))
        // One just joined comes last, one that was left is gone, with its folder.
        assertEquals("a b [c e] f new", text(bar.rows(listOf("a", "b", "c", "e", "f", "new"))))
        // A folder is where its first server is, and has an order of its own.
        assertEquals("a [c d e] b f g", text(ServerBar(listOf("a", "e", "b", "c", "d", "f", "g"), listOf(games)).rows(servers)))
        assertEquals("f a b c d e g", text(ServerBar(listOf("f", "a"), emptyList()).rows(servers)))
    }

    @Test
    fun aServerAmongThoseOutsideOfFolders() {
        assertEquals("b a [c d e] f [g]", moving("b", "a").first)
        assertEquals("b a [c d e] f [g]", moving("a", "fldr_games").first)
        assertEquals("f a b [c d e] [g]", moving("f", "a").first)
        // Only the order changed.
        assertEquals(ServerBar(guildOrder = listOf("b", "a", "c", "d", "e", "f", "g")), moving("b", "a").second)
    }

    @Test
    fun aServerGoesIntoAFolder() {
        assertEquals("b [c a d e] f [g]", moving("a", "d").first)
        assertEquals("b [a c d e] f [g]", moving("a", "c").first)
        assertEquals("a b [c d f e] [g]", moving("f", "e").first)
        assertEquals(listOf("c", "a", "d", "e"), moving("a", "d").second.guildFolders?.first()?.guildIds)
        // Below its last one is behind it.
        assertEquals("b [c d e] a f [g]", moving("a", "f").first)
        assertEquals("b [c d e] f [g] a", moving("a", null).first)
        // Below the name is in it, whatever it has.
        assertEquals("b [c d e] f [a g]", moving("a", "g").first)
    }

    @Test
    fun aServerWithinItsFolder() {
        assertEquals("a b [d c e] f [g]", moving("c", "e").first)
        assertEquals("a b [e c d] f [g]", moving("e", "c").first)
        // At its lower edge it stays in.
        assertEquals("a b [d e c] f [g]", moving("c", "f").first)
        assertEquals(listOf("d", "e", "c"), moving("c", "f").second.guildFolders?.first()?.guildIds)
    }

    @Test
    fun aServerGoesOutOfItsFolder() {
        assertEquals("d a b [c e] f [g]", moving("d", "a").first)
        assertEquals("a b c [d e] f [g]", moving("c", "fldr_games").first)
        assertEquals("a b [c e] f d [g]", moving("d", "fldr_work").first)
        assertEquals("a b [c e] f [d g]", moving("d", "g").first)
        // The folder goes with its last one.
        assertEquals("g a b [c d e] f", moving("g", "a").first)
        assertEquals(listOf(games), moving("g", "a").second.guildFolders)
        assertEquals("a b [c d e] f g", moving("g", "fldr_work").first)
    }

    @Test
    fun aWholeFolder() {
        assertEquals("[c d e] a b f [g]", moving("fldr_games", "a").first)
        assertEquals("a b f [g] [c d e]", moving("fldr_games", null).first)
        // Never into another one.
        assertEquals("a b [c d e] [g] f", moving("fldr_work", "d").first)
        assertEquals("a b [g] [c d e] f", moving("fldr_work", "fldr_games").first)
        // Onto itself: nothing happens.
        val rows = bar.rows(servers)
        val own = rows.indexOfFirst { it.id == "fldr_games" }
        for (to in own..own + 4) assertEquals(rows, rows.moving(own, to))
        assertNull(moving("fldr_games", "a").second.guildFolders)
    }

    /** Whatever is dropped where: the page shows what was saved, and nothing is lost or doubled. */
    @Test
    fun everyMove() {
        for (start in listOf(bar, ServerBar(), ServerBar(listOf("e", "a", "g", "b"), listOf(work, games)))) {
            val rows = start.rows(servers)
            for (from in rows.indices) for (to in 0..rows.size) {
                val moved = rows.moving(from, to)
                val after = start.changedBy(start.changeTo(moved)).rows(servers)
                // Without the name of a folder that is empty now.
                assertEquals("$from to $to", moved.filter { row -> !row.isFolder || moved.any { it.folder == row.id } }, after)
                assertEquals(servers, after.filterNot { it.isFolder }.map { it.id }.sorted())
                if (to == from || to == from + 1) assertEquals("$from to $to", rows, moved)
            }
        }
    }

    @Test
    fun aServerThatIsNotShownStaysInItsFolder() {
        val rows = bar.rows(servers - "d")
        val change = bar.changeTo(rows.moving(0, rows.indexOfFirst { it.id == "c" }))
        assertEquals(listOf("a", "c", "e", "d"), change.guildFolders?.first()?.guildIds)
        assertEquals(work, change.guildFolders?.last())
    }

    // ---- saving: a server that answers when told to

    private val sent = mutableListOf<ServerBar>()
    private val shown = mutableListOf<ServerBar>()
    private val answers = ArrayDeque<CompletableDeferred<ServerBarSaver.Outcome>>()
    private val saved = ServerBarSaver.Outcome.Saved
    private val notReached = ServerBarSaver.Outcome.NotReached
    private val refused = ServerBarSaver.Outcome.Refused("No.")
    private val folders = ServerBar(guildFolders = listOf(work))
    private fun order(vararg ids: String) = ServerBar(guildOrder = ids.toList())

    private var kept = UnsavedServerBar()
    private fun CoroutineScope.saver(change: ServerBar = kept.change) = ServerBarSaver(
        this, kept.copy(change = change), { kept = it; shown += it.change },
    ) { part ->
        sent += part
        CompletableDeferred<ServerBarSaver.Outcome>().also { answers += it }.await()
    }

    private suspend fun settle() = repeat(10) { yield() }
    private suspend fun answer(outcome: ServerBarSaver.Outcome) {
        settle()
        answers.removeFirst().complete(outcome)
        settle()
    }

    @Test
    fun shownAtOnceAndSentPartByPart() = runBlocking {
        val saver = saver()
        val saving = saver.save(order("b", "a").changedBy(folders))
        assertEquals(listOf(order("b", "a").changedBy(folders)), shown)
        answer(saved)
        assertEquals(folders, saver.unsaved)
        answer(saved)
        assertTrue(saver.unsaved.isEmpty)
        assertEquals(listOf(order("b", "a"), folders), sent)
        assertNull(saving.await())
    }

    @Test
    fun onlyTheNewestGoesNext() = runBlocking {
        val saver = saver()
        saver.save(order("1"))
        settle()
        saver.save(order("2"))
        saver.save(order("3"))
        // The first one coming back, or an older change of another device.
        saver.follow(order("1"))
        assertEquals(order("3"), saver.unsaved)
        answer(saved)
        assertEquals(order("3"), saver.unsaved)
        answer(saved)
        assertEquals(listOf(order("1"), order("3")), sent)
        assertTrue(saver.unsaved.isEmpty)
    }

    @Test
    fun aRefusalIsToldAndNotKept() = runBlocking {
        val saver = saver()
        val saving = saver.save(order("1").changedBy(folders))
        answer(refused)
        assertEquals(folders, saver.unsaved)
        answer(saved)
        assertEquals("No.", saving.await())
        assertTrue(saver.unsaved.isEmpty)
    }

    @Test
    fun theRefusalOfAnOlderOneSaysNothing() = runBlocking {
        val saver = saver()
        val saving = saver.save(order("1"))
        settle()
        saver.save(order("2"))
        answer(refused)
        answer(saved)
        assertNull(saving.await())
        assertEquals(listOf(order("1"), order("2")), sent)
    }

    @Test
    fun withoutAConnectionItWaits() = runBlocking {
        val saver = saver(order("1"))
        saver.save(folders)
        answer(notReached)
        assertEquals(order("1").changedBy(folders), saver.unsaved)
        assertTrue(answers.isEmpty())
        // Connected again.
        saver.save()
        answer(saved)
        answer(saved)
        assertEquals(listOf(order("1"), order("1"), folders), sent)
        assertTrue(saver.unsaved.isEmpty)
    }

    @Test
    fun changedElsewhereMeanwhile() = runBlocking {
        val saver = saver(order("1").changedBy(folders))
        saver.follow(ServerBar())
        assertEquals(order("1").changedBy(folders), saver.unsaved)
        saver.follow(order("2"))
        assertEquals(folders, saver.unsaved)
    }

    @Test
    fun anOlderChangeFromHereIsNoNews() = runBlocking {
        val saver = saver()
        saver.save(order("1"))
        answer(notReached)
        saver.save(order("2").changedBy(folders))
        answer(notReached)
        // They had got there. The newest still has to.
        saver.follow(order("1"))
        assertEquals(order("2").changedBy(folders), saver.unsaved)
        saver.follow(order("2"))
        assertEquals(folders, saver.unsaved)
        saver.save(order("3"))
        answer(saved)
        answer(notReached)
        saver.save(order("4"))
        answer(notReached)
        // Long answered: this one is from elsewhere.
        saver.follow(order("1"))
        assertEquals(folders, saver.unsaved)
    }

    @Test
    fun norAfterTheAppWasClosedMeanwhile() = runBlocking {
        val before = saver()
        before.save(order("1"))
        answer(notReached)
        before.save(order("2"))
        answer(notReached)
        kept = Json.decodeFromString(Json.encodeToString(kept))
        val saver = saver()
        saver.follow(order("1"))
        assertEquals(order("2"), saver.unsaved)
        saver.follow(order("3"))
        assertTrue(saver.unsaved.isEmpty)
    }

    @Test
    fun nothingIsShownOrSentAfterASignOut() = runBlocking {
        val saver = saver()
        saver.save(order("1").changedBy(folders))
        settle()
        val before = shown.size
        saver.stop()
        answer(saved)
        assertEquals(listOf(order("1")), sent)
        assertEquals(before, shown.size)
    }
}
