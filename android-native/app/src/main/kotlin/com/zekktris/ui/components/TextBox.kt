package com.zekktris.ui.components

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue

/**
 * A text field's words and its cursor. Words that are put in from elsewhere (a
 * name picked after "@", an emoji, a message to edit) have the cursor behind
 * them. A field that only knows its words leaves it where it was: what is typed
 * next lands inside the name.
 */
class TextBox(words: String) {
    var value by mutableStateOf(behind(words))

    var text: String
        get() = value.text
        set(words) { if (words != value.text) value = behind(words) }

    private fun behind(words: String) = TextFieldValue(words, TextRange(words.length))
}
