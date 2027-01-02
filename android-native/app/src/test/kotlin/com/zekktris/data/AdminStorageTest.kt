package com.zekktris.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.time.Instant

/** Admin > Storage: what it says, which pages it asks for, and which answers
 *  count. The website's are in apps/web/test/adminStorage.test.ts. */
class AdminStorageTest {
    private val now = Instant.parse("2026-12-27T12:00:00Z")
    private fun before(minutes: Double): String = now.minusSeconds((minutes * 60).toLong()).toString()

    private val sam = StorageWeight(id = "1", name = "Sam")

    private fun page(number: Int, ids: List<String>, total: Int, measuredAt: String? = null, name: String = "Sam") = StorageWeights(
        page = number, pageSize = 2, total = total, rows = ids.map { StorageWeight(id = it, name = name) }, measuredAt = measuredAt, measuring = false,
    )

    private fun file(name: String?, used: Boolean = true) =
        StorageItem(id = "7", filename = name, category = "attachment", sizeBytes = 1, referenced = used)

    @Test fun `choosing a server shows all its files`() {
        val owner = StorageFileQuery.Owner(StorageSide.Servers, "1", "Harbour")
        val before = StorageFileQuery(kind = StorageKind.Unused, sort = StorageFileSort.Newest, search = "cat")
        assertEquals(StorageFileQuery(owner = owner, sort = StorageFileSort.Newest), before.allOf(owner))
    }

    // ── Texts ──

    @Test fun `the kinds that are there, in order, and unused elsewhere`() {
        val kinds = StorageText.kinds(
            mapOf(
                "sticker" to StorageOverview.Amount(2048, 1), "attachment" to StorageOverview.Amount(5L shl 20, 1204),
                "avatar" to StorageOverview.Amount(0, 0), "unused" to StorageOverview.Amount(900, 3),
            ),
        )
        assertEquals(listOf("Message files" to "1,204 · 5.0 MB", "Stickers" to "1 · 2 KB"), kinds)
    }

    @Test fun `the number on a chip, and All is their sum`() {
        val counts = mapOf("attachment" to 4, "avatar" to 1, "other" to 2, "unused" to 3)
        assertEquals(4, StorageText.filesOf(StorageKind.Attachment, counts))
        assertEquals(0, StorageText.filesOf(StorageKind.Banner, counts))
        assertEquals(10, StorageText.filesOf(null, counts))
    }

    @Test fun `how long ago`() {
        fun ago(minutes: Double) = StorageText.ago(Instant.parse(before(minutes)), now)
        assertEquals("just now", ago(0.5))
        assertEquals("1 minute ago", ago(1.0))
        assertEquals("59 minutes ago", ago(59.9))
        assertEquals("2 hours ago", ago(120.0))
        assertEquals("3 days ago", ago(60.0 * 24 * 3))
        assertEquals("2 months ago", ago(60.0 * 24 * 65))
        assertEquals("2 years ago", ago(60.0 * 24 * 800))
        assertEquals("the server's clock is ahead", "just now", ago(-5.0))
    }

    @Test fun `how old the numbers are`() {
        assertEquals("Not measured yet", StorageText.measured(StorageMeasurement(null, true), now))
        assertEquals("Measured 5 minutes ago", StorageText.measured(StorageMeasurement(before(5.0), false), now))
    }

    @Test fun `who it is`() {
        assertEquals("@sam", StorageText.who(sam.copy(handle = "sam")))
        assertEquals("@sam", StorageText.who(sam.copy(handle = "@sam")))
        assertEquals("1 member", StorageText.who(sam.copy(members = 1)))
        assertNull(StorageText.who(sam.copy(members = 0, gone = true)))
        assertNull(StorageText.who(sam))
    }

    @Test fun `what stands under the bar`() {
        val one = sam.copy(files = 204, messages30d = 31, lastActiveAt = before(120.0))
        assertEquals("204 files · active 2 hours ago · 31 messages in 30 days", StorageText.about(one, true, now))
        assertEquals("nobody knows the numbers yet", "active 2 hours ago", StorageText.about(one, false, now))
        assertEquals("1 file · never active · 0 messages in 30 days", StorageText.about(sam.copy(files = 1), true, now))
        assertEquals("2 files", StorageText.about(sam.copy(files = 2, gone = true), true, now))
    }

    @Test fun `the bar`() {
        assertEquals(0.25f, StorageText.share(50, 200))
        assertEquals("it grew since the heaviest was found", 1f, StorageText.share(300, 200))
        assertEquals("a little is still to be seen", 0.01f, StorageText.share(1, 1_000_000_000))
        assertEquals(0f, StorageText.share(0, 200))
        assertEquals(0f, StorageText.share(0, 0))
    }

    @Test fun `what a file is called`() {
        val person = StorageFileQuery.Owner(StorageSide.Users, "1", "Sam")
        assertEquals("holiday.png", StorageText.name(file("k3y/holiday.png"), person))
        assertEquals("old.png", StorageText.name(file("old.png"), null))
        assertEquals("File from a direct chat", StorageText.name(file(null), person))
        assertEquals("(unnamed)", StorageText.name(file(null), null))
    }

    @Test fun `the question before a file goes`() {
        assertEquals("Delete “x.png”?", StorageText.deleteQuestion(file("k3y/x.png"), null))
        assertEquals("Delete this file?", StorageText.deleteQuestion(file(null), null))
        assertEquals("It is still in use. Where it is shown it will be missing.", StorageText.deleteWarning(file("x.png")))
        assertEquals("Nothing uses it.", StorageText.deleteWarning(file("x.png", used = false)))
    }

    @Test fun `what compressing did`() {
        assertEquals("Saved 2.0 MB: 3.0 MB is now 1.0 MB", StorageText.compressed(StorageCompression(true, 3L shl 20, 1L shl 20)))
        assertEquals("Already as small as it gets", StorageText.compressed(StorageCompression(false, 5, 5)))
    }

    // ── Pages ──

    @Test fun `a row that slipped onto the next page is listed once`() {
        val rows = StoragePages.rows(listOf(page(1, listOf("a", "b"), 4, name = "first"), page(2, listOf("b", "c"), 4)))
        assertEquals(listOf("a", "b", "c"), rows.map { it.id })
        assertEquals("first", rows[1].name)
    }

    @Test fun `whether there are more`() {
        assertFalse(StoragePages.hasMore(emptyList()))
        assertTrue(StoragePages.hasMore(listOf(page(1, listOf("a", "b"), 3))))
        assertFalse(StoragePages.hasMore(listOf(page(1, listOf("a", "b"), 3), page(2, listOf("c"), 3))))
        assertFalse("it would be asked for again and again", StoragePages.hasMore(listOf(page(1, emptyList(), 3))))
    }

    @Test fun `show more leaves nobody out who moved up between two pages`() {
        assertEquals(1..1, StoragePages.toAsk(0, StoragePages.Wanted.All))
        assertEquals(1..3, StoragePages.toAsk(3, StoragePages.Wanted.All))
        assertEquals(4..5, StoragePages.toAsk(4, StoragePages.Wanted.More))
        // The first page was "a", "b". Then "a" went to the end.
        val now = listOf("b", "c", "d", "a")
        val answers = StoragePages.toAsk(1, StoragePages.Wanted.More).map { page(it, now.subList(it * 2 - 2, it * 2), 4) }
        assertEquals(now, StoragePages.rows(answers).map { it.id })
    }

    // ── Which answers count ──

    @Test fun `a late answer doesn't replace a newer one`() {
        val order = AnswerOrder()
        val first = order.ask()
        val second = order.ask()
        assertFalse(order.isLast(first))
        assertTrue(order.take(second))
        assertFalse(order.take(first))
        assertTrue(order.take(order.ask()))
    }

    @Test fun `the meter asks again for later numbers only`() = runBlocking {
        val meter = StorageMeter()
        val old = page(1, emptyList(), 0, before(5.0))
        val new = page(1, emptyList(), 0, before(1.0))
        meter.noting { old }
        assertEquals("that is what the page has loaded already", 0, meter.version)
        meter.noting { new }
        assertEquals(1, meter.version)
        // Two servers that measured at different times: no end otherwise.
        meter.noting { old }
        meter.noting { new }
        assertEquals(1, meter.version)
    }

    @Test fun `an answer from before measuring began doesn't end it`() = runBlocking {
        val meter = StorageMeter()
        val old = page(1, emptyList(), 0, before(5.0))
        meter.noting { old }
        meter.noting { meter.say(measuring = true); old }
        assertEquals(StorageMeasurement(before(5.0), true), meter.status)
    }

    @Test fun `an older server says nothing of its numbers`() = runBlocking {
        val meter = StorageMeter()
        val disk = """{"storage":{"attachments":{"count":1,"totalBytes":2},"onDisk":{"totalBytes":2,"totalCount":1,"unusedBytes":0,"unusedCount":0}}}"""
        val answer = meter.noting { Json { ignoreUnknownKeys = true }.decodeFromString<StorageOverview>(disk) }
        assertNull(meter.status)
        assertEquals(1, answer.storage.onDisk.totalCount)
    }

    /** Answers when the test says so. */
    private class Server {
        class Question(val query: StorageWeightQuery, val page: Int) { val answer = CompletableDeferred<StorageWeights>() }

        val asked = mutableListOf<Question>()
        suspend fun ask(query: StorageWeightQuery, page: Int): StorageWeights = Question(query, page).also { asked += it }.answer.await()
        suspend fun questions(count: Int) {
            repeat(1000) { if (asked.size < count) yield() }
            assertEquals(count, asked.size)
        }
    }

    private fun listOf(server: Server) =
        StorageList<StorageWeightQuery, StorageWeight, StorageWeights>(StorageWeightQuery(StorageSide.Servers), server::ask)

    @Test fun `the list shows the answer to the newest question`() = runBlocking {
        val server = Server()
        val list = listOf(server)
        val first = launch { list.load(StoragePages.Wanted.All) }
        server.questions(1)
        list.query = list.query.copy(search = "b")
        val second = launch { list.load(StoragePages.Wanted.All) }
        server.questions(2)
        assertEquals("b", server.asked[1].query.search)
        server.asked[1].answer.complete(page(1, listOf("b"), 1))
        second.join()
        server.asked[0].answer.complete(page(1, listOf("a", "b"), 2))
        first.join()
        assertEquals(listOf("b"), list.rows.map { it.id })
        assertFalse(list.isBehind)
    }

    @Test fun `new numbers don't take back "Show more"`() = runBlocking {
        val server = Server()
        val list = listOf(server)
        val first = launch { list.load(StoragePages.Wanted.All) }
        server.questions(1)
        server.asked[0].answer.complete(page(1, listOf("a", "b"), 3))
        first.join()
        val more = launch { list.load(StoragePages.Wanted.More) }
        server.questions(3)
        val all = launch { list.load(StoragePages.Wanted.All) }
        server.questions(5)
        server.asked.drop(1).forEach { it.answer.complete(page(it.page, if (it.page == 1) listOf("a", "b") else listOf("c"), 3)) }
        more.join()
        all.join()
        assertEquals(listOf("a", "b", "c"), list.rows.map { it.id })
        assertNull(list.loading)
    }

    @Test fun `what is shown stays until the answer is there, and when it fails`() = runBlocking {
        val server = Server()
        val list = listOf(server)
        val first = launch { list.load(StoragePages.Wanted.All) }
        server.questions(1)
        server.asked[0].answer.complete(page(1, listOf("a", "b"), 3))
        first.join()
        val more = launch { list.load(StoragePages.Wanted.More) }
        server.questions(3)
        assertEquals(listOf(1, 2), server.asked.drop(1).map { it.page })
        assertEquals(listOf("a", "b"), list.rows.map { it.id })
        assertEquals(StoragePages.Wanted.More, list.loading)
        server.asked.drop(1).forEach { it.answer.completeExceptionally(IOException("gone")) }
        more.join()
        assertEquals(listOf("a", "b"), list.rows.map { it.id })
        assertEquals(StoragePages.Wanted.More, list.problem?.of)
        assertNull(list.loading)
    }
}
