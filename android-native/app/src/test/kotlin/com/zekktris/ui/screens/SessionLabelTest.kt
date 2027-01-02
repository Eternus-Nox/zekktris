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

    @Test fun `a phone app is called what it says`() {
        assertEquals("iPhone app 6.0", sessionLabel("Zekktris/18 CFNetwork/1568.100.1", "iphone/6.0.18"))
        assertEquals("iPad app 6.1", sessionLabel(null, "ipad/6.1.20; more=1"))
        assertEquals("Android app 5.0", sessionLabel("ktor-client", "android/5.0.8"))
        assertEquals("Android app 12", sessionLabel("ktor-client", "android/12"))
        assertEquals("Android app", sessionLabel("ktor-client", "android/beta"))
        // The website says it of every browser, and of the desktop app around it.
        for (app in listOf("web/20270102.0135", "", "iphone", "/", null)) {
            assertEquals("Windows", sessionLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) $chrome", app))
        }
    }

    @Test fun `the others keep their names`() {
        assertEquals("Zekktris app", sessionLabel("Zekktris/17 CFNetwork/1568.100.1 Darwin/24.0.0"))
        assertEquals("Windows", sessionLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) $chrome"))
        assertEquals("Unknown device", sessionLabel(null))
    }
}
