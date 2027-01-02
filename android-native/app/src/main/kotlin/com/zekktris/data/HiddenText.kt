package com.zekktris.data

/**
 * Hidden words in a message: ||like these||, or a whole text with /spoiler. In
 * a chat they lie under a fog (HiddenWords.kt); where only a line of the
 * message is shown, they are left out.
 *
 * Which words those are is decided as in packages/shared/src/hiddenText.ts,
 * whose cases are in the tests here, too.
 */
object HiddenText {
    /**
     * Stands for a hidden place while the marks around it are read. What a
     * message itself has of this sign goes: it means nothing to anybody.
     */
    const val SIGN = '\uF8FC'

    private val bars = Regex("\\|(?=\\||\\z)")
    private const val NOTHING = " \t\n\r|"

    /** What /spoiler writes. Bars in the words themselves would end the fog in the middle of them. */
    fun hiding(words: String): String = "||${words.replace(bars, "|\u200B")}||"

    /** The text where only a line of it is shown. */
    fun without(text: String): String {
        val places = places(text)
        if (places.isEmpty()) return text
        var at = 0
        return buildString {
            for (place in places) {
                append(text, at, place.first).append("[hidden]")
                at = place.last + 1
            }
            append(text, at, text.length)
        }
    }

    /** What stands around the hidden words, with a [SIGN] for each place, and the words of each. */
    fun apart(text: String): Pair<String, List<String>> {
        val places = places(text)
        if (places.isEmpty()) return text to emptyList()
        fun plain(from: Int, to: Int) = text.substring(from, to).replace(SIGN.toString(), "")
        var at = 0
        val around = buildString {
            for (place in places) {
                append(plain(at, place.first)).append(SIGN)
                at = place.last + 1
            }
            append(plain(at, text.length))
        }
        return around to places.map { plain(it.first + 2, it.last - 1) }
    }

    /** From the first bar to the last one. */
    fun places(text: String): List<IntRange> {
        val places = mutableListOf<IntRange>()
        var at = 0
        while (at < text.length) {
            val codeEnd = codeEnd(text, at)
            if (codeEnd != null) {
                at = codeEnd
            } else if (!text.startsWith("||", at)) {
                at++
            } else {
                // Something besides spaces, line ends and bars has to stand
                // between them. Without an end, nothing further on has one.
                val words = (at + 2 until text.length).firstOrNull { text[it] !in NOTHING } ?: break
                val end = text.indexOf("||", words + 1)
                if (end < 0) break
                places += at..end + 1
                at = end + 2
            }
        }
        return places
    }

    /** Bars in code are bars: where the code ends that begins there. */
    private fun codeEnd(text: String, at: Int): Int? {
        if (text[at] != '`') return null
        if (text.startsWith("```", at)) text.indexOf("```", at + 3).let { if (it >= 0) return it + 3 }
        if (at + 1 >= text.length || text[at + 1] == '`') return null
        return text.indexOf('`', at + 2).takeIf { it >= 0 }?.plus(1)
    }
}
