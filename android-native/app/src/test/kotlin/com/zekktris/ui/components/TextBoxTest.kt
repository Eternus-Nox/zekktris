package com.zekktris.ui.components

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.junit.Assert.assertEquals
import org.junit.Test

class TextBoxTest {
    @Test
    fun `words put in from elsewhere have the cursor behind them`() {
        val box = TextBox("half typed")
        assertEquals(TextRange(10), box.value.selection)
        box.value = TextFieldValue("hey @an", TextRange(7))
        box.text = "hey <@123> "
        assertEquals("hey <@123> ", box.value.text)
        assertEquals(TextRange(11), box.value.selection)
        box.text = ""
        assertEquals(TextFieldValue(""), box.value)
        box.text = "hey @an" // Back from a send that failed: not where it once was.
        assertEquals(TextFieldValue("hey @an", TextRange(7)), box.value)
    }

    @Test
    fun `what is typed keeps its cursor`() {
        val box = TextBox("")
        val typed = TextFieldValue("one two", TextRange(3), TextRange(0, 3))
        box.value = typed
        assertEquals("one two", box.text)
        box.text = "one two"
        assertEquals(typed, box.value)
    }
}
