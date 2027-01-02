package com.zekktris.data

import org.junit.Assert.assertEquals
import org.junit.Test

class MessageStylesTest {
    /** What somebody reads: each style as <marker text>, all the rest as it is. */
    private fun read(text: String): String = buildString {
        val open = LinkedHashSet<String>()
        var i = 0
        while (i < text.length) {
            val marker = MessageStyles.at(text, i, open)
            if (marker == null) { append(text[i]); i++; continue }
            if (open.remove(marker)) append('>') else { open += marker; append("<$marker ") }
            i += marker.length
        }
        append("…".repeat(open.size))
    }

    @Test fun `a style ends at its second marker`() {
        assertEquals("<** bold> plain", read("**bold** plain"))
        assertEquals("<* a> b <_ c> d <~~ e> f <|| g> h <__ i> j", read("*a* b _c_ d ~~e~~ f ||g|| h __i__ j"))
        assertEquals("<** a> and <** b>", read("**a** and **b**"))
        assertEquals("<** bold>", read("**bold**"))
    }

    @Test fun `a shrug keeps both arms`() {
        assertEquals(SHRUG, read(SHRUG))
        assertEquals("<** no idea $SHRUG> <_ at all>", read("**no idea $SHRUG** _at all_"))
        assertEquals("_no end $SHRUG", read("_no end $SHRUG"))
        assertEquals("<_ an end $SHRUG>", read("_an end ${SHRUG}_"))
    }

    @Test fun `styles in styles`() {
        assertEquals("<** a <* b> c> d", read("**a *b* c** d"))
        assertEquals("<* a <** b> c> d", read("*a **b** c* d"))
        assertEquals("<** <* both>> d", read("***both*** d"))
        assertEquals("<** a <* b>> d", read("**a *b*** d"))
        assertEquals("<* a <_ b> c> d", read("*a _b_ c* d"))
    }

    @Test fun `signs that are only signs`() {
        for (text in listOf("2 * 3 * 4", "**open", "*a **open", "a * b", "****", "||||", "~~", "my_file_name.txt", "a_b _c", "*", "_", "5 * 3 = 15*")) {
            assertEquals(text, read(text))
        }
        assertEquals("*a <** b> plain", read("*a **b** plain"))
        assertEquals("<_ my_file> x", read("_my_file_ x"))
    }
}
