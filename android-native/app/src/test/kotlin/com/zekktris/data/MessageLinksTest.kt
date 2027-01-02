package com.zekktris.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MessageLinksTest {
    private fun link(text: String, vararg markers: String) =
        MessageLinks.at(text, text.indexOf("http"), markers.toList())

    @Test fun `the sentence around a link is not part of it`() {
        val around = listOf("%s", "see %s.", "(%s)", "(%s).", "%s?!", "\"%s\"", "<%s>", "%s\nmore")
        for (text in around) assertEquals(text, "https://a.example/b", link(text.format("https://a.example/b")))
    }

    @Test fun `what is inside a link stays`() {
        for (text in listOf("https://a.example/B_(c)", "https://a.example/?q=1,2&r=a.b#c", "https://a.example/a_b_", "http://a.example:80/*")) {
            assertEquals(text, link(text))
        }
        assertEquals("https://a.example/B_(c)", link("(https://a.example/B_(c))"))
    }

    @Test fun `a style ends before its marker`() {
        assertEquals("https://a.example/b", link("**https://a.example/b.** more", "**"))
        assertEquals("https://a.example/b", link("*https://a.example/b*.", "*", "_"))
    }

    @Test fun `hidden words behind a link are not part of it`() {
        assertEquals("https://a.example/", link("https://a.example/${HiddenText.SIGN}c"))
    }

    @Test fun `no link`() {
        for (text in listOf("https://", "https://...", "http:/a.example")) assertNull(text, link(text))
        assertNull("only where it begins", MessageLinks.at("a https://a.example", 0))
    }

    @Test fun `an invite to this server`() {
        val here = "https://chat.example"
        assertEquals("abC-1_2", MessageLinks.inviteCode("$here/invite/abC-1_2", here))
        for (other in listOf("https://other.example/invite/abc", "$here.other.example/invite/abc", "$here/invite/", "$here/invite/a/b", "$here/terms")) {
            assertNull(other, MessageLinks.inviteCode(other, here))
        }
    }
}
