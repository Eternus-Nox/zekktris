package com.zekktris.ui.screens

import org.junit.Assert.assertEquals
import org.junit.Test

class SessionLabelTest {
    private val chrome = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36"

    @Test fun `the desktop app is called by its name`() {
        assertEquals("Zekktris on Windows", sessionLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) $chrome zekktris-desktop/2.0.0"))
        assertEquals("Zekktris on macOS", sessionLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/26.2 Safari/605.1.15 zekktris-desktop/2.0.0"))
        assertEquals("Zekktris on Linux", sessionLabel("Mozilla/5.0 (X11; Linux x86_64) $chrome zekktris-desktop/2.0.0"))
        assertEquals("Zekktris (desktop app)", sessionLabel("zekktris-desktop/2.0.0"))
    }

    @Test fun `the others keep their names`() {
        assertEquals("Zekktris app", sessionLabel("Zekktris/17 CFNetwork/1568.100.1 Darwin/24.0.0"))
        assertEquals("Windows", sessionLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) $chrome"))
        assertEquals("Unknown device", sessionLabel(null))
    }
}
