package com.zekktris.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SendLineTest {
    @Test
    fun `texts go out in the order they were written, whenever their answers come`() = runBlocking {
        val line = SendLine()
        val out = mutableListOf<String>()
        val answers = List(6) { CompletableDeferred<Boolean>() }
        val sends = listOf("a1", "a2", "a3", "b1", "a4", "a5").mapIndexed { i, text ->
            val place = line.join(text.take(1))
            launch {
                try {
                    if (!answers[i].await()) return@launch // couldn't ask: not sent
                    line.turn(place)
                    yield()
                    out += text
                } finally {
                    line.leave(place)
                }
            }
        }
        assertTrue(line.isAnyoneFor("a"))
        for (i in listOf(4, 3, 1, 5)) { answers[i].complete(true); repeat(5) { yield() } }
        assertEquals("the other chat doesn't wait", listOf("b1"), out)
        answers[2].complete(false)
        repeat(5) { yield() }
        assertEquals(listOf("b1"), out)
        answers[0].complete(true)
        sends.joinAll()
        assertEquals(listOf("b1", "a1", "a2", "a4", "a5"), out)
        assertFalse(line.isAnyoneFor("a"))
    }
}
