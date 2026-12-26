package com.zekktris.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReloadsTest {
    /** Each request waits until it is answered here. */
    private class Server {
        val asked = mutableListOf<CompletableDeferred<String?>>()

        suspend fun ask(): String? = CompletableDeferred<String?>().also { asked += it }.await()
    }

    private val server = Server()
    private val shown = mutableListOf<String>()

    private suspend fun settle() = repeat(20) { yield() }

    @Test
    fun `all who ask while a request is on its way share the next one`() = runBlocking {
        val list = Reloads(this, server::ask) { shown += it }
        val first = async { list.reload() }
        settle()
        val others = List(30) { async { list.reload() } }
        settle()
        assertEquals("one at a time", 1, server.asked.size)

        server.asked[0].complete("old")
        settle()
        assertEquals(2, server.asked.size)
        server.asked[1].complete("new")

        assertEquals("old", first.await())
        assertEquals(List(30) { "new" }, others.awaitAll())
        assertEquals(2, server.asked.size)
        assertEquals(listOf("old", "new"), shown)
    }

    @Test
    fun `a failed request shows nothing and the next one is asked anew`() = runBlocking {
        val list = Reloads(this, server::ask) { shown += it }
        for (answer in listOf(null, "new")) {
            val reload = async { list.reload() }
            settle()
            server.asked.last().complete(answer)
            assertEquals(answer, reload.await())
        }
        assertEquals(listOf("new"), shown)
    }

    @Test
    fun `an answer from before a change of our own was through is not shown`() = runBlocking {
        val list = Reloads(this, server::ask) { shown += it }
        val saved = CompletableDeferred<Unit>()

        val before = async { list.reload() }
        settle()
        val change = launch { list.save("", { it }) { saved.await() } }
        settle()
        server.asked[0].complete("asked before it, answered while it is on its way")
        assertNull(before.await())

        val during = async { list.reload() }
        settle()
        saved.complete(Unit)
        change.join()
        server.asked[1].complete("asked while it was on its way")
        assertNull(during.await())

        val after = async { list.reload() }
        settle()
        server.asked[2].complete("saved")
        assertEquals("saved", after.await())
        assertEquals(listOf("saved"), shown)
    }

    @Test
    fun `changes are sent in the order they were made, also after one that failed`() = runBlocking {
        val list = Reloads(this, server::ask) { shown += it }
        val sent = mutableListOf<Int>()
        val answers = List(3) { CompletableDeferred<Unit>() }
        val changes = List(3) { i ->
            async { runCatching { list.save("", { it }) { sent += i; answers[i].await() } } }
        }
        settle()
        assertEquals(listOf(0), sent)
        answers[0].completeExceptionally(IllegalStateException("refused"))
        settle()
        assertEquals(listOf(0, 1), sent)
        assertEquals(true, list.isSaving)
        answers[1].complete(Unit)
        answers[2].complete(Unit)
        assertEquals(listOf(false, true, true), changes.awaitAll().map { it.isSuccess })
        assertEquals(listOf(0, 1, 2), sent)
        assertEquals(false, list.isSaving)
    }

    /** What is put back on the screen when two changes to "-" were made, "1" and then "2", and these went through. */
    private suspend fun putBack(first: Boolean, second: Boolean): List<String> = coroutineScope {
        val shown = mutableListOf<String>()
        val list = Reloads(this, server::ask) { shown += it }
        val answers = List(2) { CompletableDeferred<Unit>() }
        val changes = listOf("-", "-1").mapIndexed { i, screen ->
            async { runCatching { list.save(screen, { "$it${i + 1}" }) { answers[i].await() } } }
        }
        settle()
        for ((i, isSaved) in listOf(first, second).withIndex()) {
            if (isSaved) answers[i].complete(Unit) else answers[i].completeExceptionally(IllegalStateException("lost"))
            settle()
        }
        changes.awaitAll()
        shown
    }

    @Test
    fun `a change that fails is taken back once none is on its way`() = runBlocking {
        assertEquals("both lost", listOf("-"), putBack(first = false, second = false))
        assertEquals("only the first saved", listOf("-1"), putBack(first = true, second = false))
        assertEquals("the reload after the second one tells", emptyList<String>(), putBack(first = false, second = true))
        assertEquals(emptyList<String>(), putBack(first = true, second = true))
    }
}
