package com.zekktris.data

/** What /shrug writes. Its signs are no marks. */
const val SHRUG = "¯\\_(ツ)_/¯"

/** Bold, italic and the like in the text of a message: where one begins and where it ends. */
object MessageStyles {
    /** The long ones first: `**` is not two `*`. */
    private val markers = listOf("**", "__", "~~", "||", "*", "_")

    /**
     * The marker at [at] that begins a style or ends one, or null: then the signs there are only text.
     * [open]: the styles it stands in. One begins only if it also ends, with something in between.
     */
    fun at(text: String, at: Int, open: Set<String>): String? = if (isShrugs(text, at)) null else markers.firstOrNull { marker ->
        text.startsWith(marker, at) && if (marker in open) canEnd(text, at, marker) else begins(text, at, marker)
    }

    private fun begins(text: String, at: Int, marker: String): Boolean {
        val inside = at + marker.length
        val single = marker.length == 1
        if (single && (inside >= text.length || text[inside].isWhitespace() || text[inside] == marker[0])) return false
        if (marker == "_" && at > 0 && text[at - 1].isLetterOrDigit()) return false
        var end = text.indexOf(marker, inside + 1)
        while (end >= 0) {
            val double = single && text.startsWith(marker + marker, end)
            if (!double && canEnd(text, end, marker)) return true
            end = text.indexOf(marker, end + if (double) 2 else 1)
        }
        return false
    }

    /** A _ inside a word is only a _, as in the name of a file. */
    private fun canEnd(text: String, at: Int, marker: String): Boolean =
        !isShrugs(text, at) && (marker != "_" || at + 1 >= text.length || !text[at + 1].isLetterOrDigit())

    /** Whether the _ there is one of the two hands in [SHRUG]. */
    private fun isShrugs(text: String, at: Int): Boolean =
        text[at] == '_' && (text.startsWith(SHRUG, at - SHRUG.indexOf('_')) || text.startsWith(SHRUG, at - SHRUG.lastIndexOf('_')))
}
