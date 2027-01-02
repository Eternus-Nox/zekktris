package com.zekktris.ui.components

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** What people see of a message's text. The website's are in apps/web/test/markdown.test.ts. */
class MessageContentTest {
    private val emoji = linkedMapOf<String, String>()

    private fun read(text: String): AnnotatedString {
        val plain = messageBlocks(text).single() as Block.Plain
        return buildInline(plain.text, plain.hidden, Color.Cyan, { kind, id -> "$kind$id" }, { "https://example.com/$it.png".takeIf { _ -> it == "wave" } }, emoji)
    }

    private fun AnnotatedString.all(tag: String) = getStringAnnotations(tag, 0, length).map { it.item to text.substring(it.start, it.end) }

    @Test fun `code on one line keeps every word`() {
        assertEquals(listOf(Block.Code("let a = 1")), messageBlocks("```let a = 1```"))
        assertEquals(listOf(Block.Code("code")), messageBlocks("```code```"))
        assertEquals(listOf(Block.Code("var a;")), messageBlocks("```c#\nvar a;\n```"))
    }

    @Test fun `hidden words are marked, each place for itself`() {
        val text = read("so **very ||bold|| ones** and ||:wave: https://example.com/a||, https://example.com/||b||")
        assertEquals("so very bold ones and :wave: https://example.com/a, https://example.com/b", text.text)
        assertEquals(listOf("0" to "bold", "1" to ":wave: https://example.com/a", "2" to "b"), text.all(HIDDEN))
        assertEquals(listOf("https://example.com/a", "https://example.com/"), text.all("link").map { it.first })
        assertEquals(setOf("wave"), emoji.keys)
        val bold = text.spanStyles.filter { it.item.fontWeight == FontWeight.Bold }.joinToString("") { text.text.substring(it.start, it.end) }
        assertTrue(bold, "bold" in bold && "very" in bold && "so" !in bold)
    }

    @Test fun `code in hidden words stays on their line`() {
        val text = read("||a `b` ```c```||")
        assertEquals("a b \nc", text.text)
        assertEquals(listOf("b", "c"), text.spanStyles.filter { it.item.fontFamily == FontFamily.Monospace }.map { text.text.substring(it.start, it.end) })
    }

    @Test fun `hidden words go to the block they stand in`() {
        assertEquals(
            listOf(Block.Plain("a \uF8FC ", listOf("b")), Block.Code("||c||"), Block.Plain(" \uF8FC", listOf("d"))),
            messageBlocks("a ||b|| ```||c||``` ||d||"),
        )
    }
}
