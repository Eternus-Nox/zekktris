package com.zekktris.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Which words of a message are hidden. */
class HiddenTextTest {
    /** The cases of the website and both servers: what a message says, and what of it is shown where hidden words are left out. */
    @Test fun `leaves out what the others hide`() {
        val cases = Json.parseToJsonElement(File("../../packages/shared/test/hidden-text.json").readText()).jsonArray
        assertTrue(cases.size > 25)
        for (case in cases) {
            val (text, shown) = case.jsonArray.map { it.jsonPrimitive.content }
            assertEquals(text, shown, HiddenText.without(text))
        }
    }

    @Test fun `is quick with a text made to take long`() {
        for ((piece, times) in listOf("|| " to 40_000, "||a " to 40_001, "`" to 100_001, "``` " to 30_001, "||`a" to 30_000)) {
            val text = piece.repeat(times)
            val began = System.nanoTime()
            HiddenText.places(text)
            assertTrue(piece, System.nanoTime() - began < 1_000_000_000)
        }
    }

    @Test fun `the command hides all of it`() {
        for (words in listOf("the cook", "a||b", "a|||b||||c", "|a|", "`a`||b", "a ||b|| c", "a|")) {
            val text = HiddenText.hiding(words)
            assertEquals("[hidden]", HiddenText.without(text))
            assertEquals(words, HiddenText.apart(text).second.single().replace("\u200B", ""))
        }
        assertEquals("||it was the cook||", SlashCommands.transform("/spoiler it was the cook", "Ann"))
    }

    @Test fun `takes the words out`() {
        assertEquals("a \uF8FC c \uF8FC" to listOf("b", "d e"), HiddenText.apart("a ||b|| c ||d e||\uF8FC"))
    }
}
