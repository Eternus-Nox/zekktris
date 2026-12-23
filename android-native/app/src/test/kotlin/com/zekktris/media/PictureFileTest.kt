package com.zekktris.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What goes up for a profile picture, a server picture or a banner just as it
 *  was picked, and how large the rest is made (PictureFile.kt). */
class PictureFileTest {
    private fun hex(s: String) = s.filterNot { it.isWhitespace() }.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private fun ascii(s: String) = s.toByteArray(Charsets.ISO_8859_1)
    private fun number(n: Long) = hex("%08x".format(n))

    private fun chunk(name: String, data: ByteArray, size: Long = data.size.toLong()) =
        number(size) + ascii(name) + data + number(0)

    private fun png(vararg chunks: ByteArray) =
        chunks.fold(hex("89504e470d0a1a0a") + chunk("IHDR", hex("00000020 00000020 08 02 00 00 00"))) { all, c -> all + c }

    private fun webp(rest: ByteArray) = ascii("RIFF") + number(0) + ascii("WEBP") + rest
    private fun extendedWebp(flags: Int, rest: ByteArray = ByteArray(0)) =
        webp(ascii("VP8X") + hex("0a000000") + byteArrayOf(flags.toByte()) + ByteArray(9) + rest)

    private val pixels = chunk("IDAT", ByteArray(40) { it.toByte() })
    private val frames = chunk("acTL", number(4) + number(0))

    /** The start of an animated WebP as the server makes it, and of an APNG
     *  from ffmpeg. */
    private val webpFromServer = hex(
        "52494646 b4030000 57454250 56503858 0a000000 02000000 17000017 0000414e" +
            "494d0600 0000ffff ffff0000 414e4d46 8c010000 00000000 00001700 00170000",
    )
    private val apng = hex(
        "89504e47 0d0a1a0a 0000000d 49484452 00000020 00000020 08020000 00fc18ed a3000000 09704859 73000000 01000000" +
            "01004f25 c4d60000 00086163 544c0000 00040000 00007ccd 66d00000 001a6663 544c0000",
    )

    private fun format(file: ByteArray) = PictureFile.of(file)?.format
    private fun moves(file: ByteArray) = PictureFile.of(file)!!.moves

    @Test
    fun `a picture is told by how it starts`() {
        assertEquals(PictureFormat.Gif, format(ascii("GIF89a") + ByteArray(20)))
        assertEquals(PictureFormat.Gif, format(ascii("GIF87a")))
        assertEquals(PictureFormat.Jpeg, format(hex("ffd8ffe0 00104a46 4946")))
        assertEquals(PictureFormat.Png, format(png(pixels)))
        for (kind in listOf("VP8 ", "VP8L", "VP8X")) assertEquals(PictureFormat.WebP, format(webp(ascii(kind) + ByteArray(20))))
    }

    /** Whatever the phone calls them: a photo from a Samsung or an iPhone is
     *  often a HEIC under the name of a JPEG. */
    @Test
    fun `what the server does not take is none of them`() {
        for (other in listOf("\u0000\u0000\u0000\u0024ftypheic", "\u0000\u0000\u0000\u001cftypavif", "BM\u0000\u0000", "<svg xmlns=", "RIFF\u0000\u0000\u0000\u0000WAVE", "GIF", "")) {
            assertNull(other, PictureFile.of(ascii(other)))
        }
    }

    @Test
    fun `one that moves is known`() {
        assertTrue(moves(ascii("GIF89a") + ByteArray(20)))
        assertTrue(moves(webpFromServer))
        assertTrue(moves(apng))
        // A colour profile comes before the word that it moves.
        assertTrue(moves(extendedWebp(0x22, ascii("ICCP") + ByteArray(3000) + ascii("ANIM"))))
        assertTrue(moves(png(chunk("iCCP", ByteArray(6000)), frames, pixels)))
    }

    @Test
    fun `a still one is not taken for one that moves`() {
        assertFalse(moves(hex("ffd8ffe0 00104a46 4946")))
        for (kind in listOf("VP8 ", "VP8L")) assertFalse(moves(webp(ascii(kind) + ByteArray(20) { -1 })))
        // See-through, with a profile, with what the camera wrote.
        assertFalse(moves(extendedWebp(0x10 or 0x20 or 0x08)))
        assertFalse(moves(png(chunk("iCCP", ByteArray(6000)), pixels)))
        assertFalse("one frame", moves(png(chunk("acTL", number(1) + number(0)), pixels)))
        assertFalse("among the pixels", moves(png(pixels, frames)))
    }

    @Test
    fun `a file that stops early or gives a wrong size is still answered`() {
        for (file in listOf(webpFromServer, apng, png(frames, pixels), extendedWebp(2))) {
            for (size in 0..file.size) PictureFile.of(file.copyOf(size))
        }
        for (size in listOf(0xffffffffL, 0x7fffffffL, 0x80000000L)) {
            assertFalse(moves(png(chunk("tEXt", ByteArray(4), size), frames)))
        }
    }

    // ── What goes up as it was picked ────────────────────────────────────────

    private val still = PictureFile(PictureFormat.Png, moves = false)
    private val moving = PictureFile(PictureFormat.WebP, moves = true)
    private val mb = 1024 * 1024

    @Test
    fun `a still picture goes up as it is unless it is large`() {
        // The owner's own art, and a photo from a phone.
        assertTrue(still.goesUpAsItIs(3_387_849, 1254, 1254))
        assertTrue(still.goesUpAsItIs(2_991_448, 1672, 941))
        assertTrue(still.goesUpAsItIs(5 * mb, 4080, 3060))
        assertTrue(still.goesUpAsItIs(8 * mb, 4096, 4096))
        assertFalse(still.goesUpAsItIs(8 * mb + 1, 1254, 1254))
        assertFalse(still.goesUpAsItIs(mb, 4097, 100))
        assertFalse(still.goesUpAsItIs(mb, 100, 4097))
        // Its size can't be read.
        assertFalse(still.goesUpAsItIs(mb, -1, -1))
    }

    @Test
    fun `one that moves always goes up as it is`() {
        assertTrue(moving.goesUpAsItIs(24 * mb, 6000, 6000))
        assertTrue(moving.goesUpAsItIs(1000, -1, -1))
    }

    /** Servers from before 2027 go by the ending of the name. */
    @Test
    fun `the name and the type go with the file`() {
        assertEquals(
            listOf("jpg image/jpeg", "png image/png", "webp image/webp", "gif image/gif"),
            PictureFormat.entries.map { "${it.ending} ${it.mime}" },
        )
    }

    // ── The rest is made smaller ─────────────────────────────────────────────

    @Test
    fun `a large photo ends at the edge asked for and is never in memory whole`() {
        val edge = MediaPrep.SPOT_MAX_EDGE
        // 100 megapixels, 200, a screenshot of a long page, one just too large.
        for ((width, height) in listOf(12240 to 8160, 8160 to 12240, 16320 to 12240, 1080 to 30000, 5759 to 5759, 4097 to 3073)) {
            val sample = sampleSize(width, height, edge)
            val (w, h) = width / sample to height / sample
            assertTrue("$width x $height read as $w x $h", maxOf(w, h) in edge until edge * 2)
            val (madeWidth, madeHeight) = noLongerThan(edge, w, h)
            assertEquals(edge, maxOf(madeWidth, madeHeight))
            assertEquals("the same shape", width.toDouble() / height, madeWidth.toDouble() / madeHeight, 0.002)
        }
    }

    @Test
    fun `nothing is made larger`() {
        assertEquals(1, sampleSize(800, 600, 2880))
        assertEquals(800 to 600, noLongerThan(2880, 800, 600))
        assertEquals(2880 to 2880, noLongerThan(2880, 2880, 2880))
        assertEquals(2880 to 1, noLongerThan(2880, 12000, 1))
    }
}
