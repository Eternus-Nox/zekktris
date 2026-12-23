package com.zekktris.ui.components

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The size of a banner (Banner.kt). They are 16:9 pictures, and one with a
 *  frame shows it when any of it is cut off. */
class BannerTest {
    private fun near(expected: Dp, actual: Dp) = assertEquals(expected.value, actual.value, 0.01f)

    @Test
    fun `on a phone it is as wide as its place and all of it is there`() {
        // Small to large, the whole width or what the server bar leaves of it.
        for ((width, window) in listOf(320 to 533, 360 to 640, 411 to 891, 430 to 932, 339 to 891)) {
            near((width * 9 / 16f).dp, bannerHeight(width.dp, window.dp))
        }
    }

    @Test
    fun `where it would fill the screen it is lower and still whole`() {
        // A tablet both ways, a folding phone; a phone on its side, half of a
        // split screen.
        val places = listOf(1280 to 800 to 280, 800 to 1280 to 280, 852 to 883 to 280, 891 to 411 to 164, 411 to 420 to 168)
        for ((place, height) in places) {
            val (width, window) = place
            assertEquals("$width x $window", height.toFloat(), bannerHeight(width.dp, window.dp).value, 0.5f)
            assertTrue("$width x $window", bannerHeight(width.dp, window.dp) * (16 / 9f) < width.dp)
        }
    }
}
