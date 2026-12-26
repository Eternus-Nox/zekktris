package com.zekktris.media

import androidx.compose.ui.unit.IntSize
import com.zekktris.data.ApiClient.UploadFilePart
import com.zekktris.media.PendingFile.Arriving
import com.zekktris.media.PendingFile.Companion.readUpTo
import com.zekktris.media.PendingFile.Companion.whileWanted
import com.zekktris.media.PendingFile.Here
import com.zekktris.media.PendingFile.Loss
import com.zekktris.media.PendingFile.Missing
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingFileTest {
    private val photo = UploadFilePart("a.webp", "image/webp", byteArrayOf(1, 2, 3))

    private suspend fun settle() = repeat(20) { yield() }

    @Test
    fun `it shows at once, says what it is, and is here in the end`() = runBlocking {
        val bytes = CompletableDeferred<PendingFile.State>()
        val file = PendingFile("content://1") { about("a.heic", "image/heic"); bytes.await() }
        assertEquals(Arriving(null, null), file.state.value)
        assertEquals("content://1", file.picture)
        assertNull(file.part)

        val reading = launch { file.read() }
        settle()
        assertEquals(Arriving("a.heic", "image/heic"), file.state.value)
        assertEquals("drawn from the device meanwhile", "content://1", file.picture)

        bytes.complete(Here(photo))
        reading.join()
        assertSame(photo, file.part)
        assertSame(photo.bytes, file.picture)
        assertEquals("a.webp" to "image/webp", file.state.value.run { name to mime })
        file.drop()
        assertSame("what is here stays", photo, file.part)
    }

    @Test
    fun `it is read only once`() = runBlocking {
        var reads = 0
        val file = PendingFile("") { reads++; yield(); Here(photo) }
        repeat(3) { launch { file.read() } }
        settle()
        file.read()
        assertEquals(1, reads)
    }

    @Test
    fun `its picture is decoded once, before its bytes are here, and shown from then on`() = runBlocking {
        val bytes = CompletableDeferred<PendingFile.State>()
        val decoded = CompletableDeferred<IntSize?>()
        val from = mutableListOf<Any>()
        val file = PendingFile("content://1") { about("a.heic", "image/heic"); bytes.await() }
        val drawing = launch { file.draw { from += it; decoded.await() } }
        settle()
        assertEquals("what it is comes first", emptyList<Any>(), from)
        val reading = launch { file.read() }
        settle()
        assertEquals(listOf<Any>("content://1"), from)
        assertNull(file.drawn.value)
        decoded.complete(IntSize(540, 720))
        drawing.join()
        assertEquals(IntSize(540, 720), file.drawn.value)
        assertTrue(file.isArriving)
        bytes.complete(Here(photo))
        reading.join()
        assertEquals(1, from.size)
    }

    @Test
    fun `what isn't a photo isn't opened for a picture`() = runBlocking {
        val document = PendingFile("content://2") { Here(UploadFilePart("a.pdf", "application/pdf", byteArrayOf(1))) }
        document.read()
        document.draw { error("opened") }
        assertEquals(IntSize.Zero, document.drawn.value)

        val broken = PendingFile("content://3") { Here(photo) }
        broken.read()
        broken.draw { null }
        assertEquals("nothing to wait for", IntSize.Zero, broken.drawn.value)
    }

    @Test
    fun `one whose source has gone is drawn from its bytes`() = runBlocking {
        val bytes = CompletableDeferred<PendingFile.State>()
        val from = mutableListOf<Any>()
        val file = PendingFile("file://capture") { about("a.jpg", "image/jpeg"); bytes.await() }
        val reading = launch { file.read() }
        val drawing = launch { file.draw { from += it; if (it is ByteArray) IntSize(3, 4) else null } }
        settle()
        assertNull(file.drawn.value)
        bytes.complete(Here(photo))
        joinAll(reading, drawing)
        assertEquals(IntSize(3, 4), file.drawn.value)
        assertEquals(listOf<Any>("file://capture", photo.bytes), from)

        val lost = PendingFile("file://capture") { about("a.jpg", "image/jpeg"); Missing(Loss.Unreadable) }
        lost.read()
        lost.draw { null }
        assertEquals(IntSize.Zero, lost.drawn.value)
    }

    @Test
    fun `one that is not wanted any more stops loading`() = runBlocking {
        var ended = false
        val file = PendingFile("") {
            about("a.mp4", "video/mp4")
            try { awaitCancellation() } finally { ended = true }
        }
        val reading = launch { file.read() }
        settle()
        file.drop()
        assertEquals(Missing(Loss.NotWanted, "a.mp4", "video/mp4"), file.state.value)
        reading.join()
        assertTrue(ended)
        assertNull("the user took it away: nothing to say", PendingFile.note(listOf(file)))

        val before = PendingFile("") { try { yield(); Here(photo) } finally { ended = true } }
        ended = false
        before.drop()
        before.read()
        assertTrue("a camera capture has to go even then", ended)
        assertTrue(before.isMissing)
    }

    @Test
    fun `one that hangs in another app holds nobody up`() = runBlocking {
        val letGo = CountDownLatch(1)
        val file = PendingFile("") { withContext(Dispatchers.IO) { letGo.await() }; Here(photo) }
        val reading = launch { file.read() }
        settle()
        file.drop()
        withTimeout(5_000) { file.settled() }
        assertTrue("still in there", reading.isActive)
        letGo.countDown()
        reading.join()
        assertTrue(file.isMissing)
    }

    @Test
    fun `a stream that nothing comes from ends with those who want it`() = runBlocking {
        // Blocks until it is closed, like a pipe.
        class Hanging : InputStream() {
            val closed = CountDownLatch(1)
            override fun read(): Int { closed.await(); throw IOException("closed") }
            override fun close() = closed.countDown()
        }
        val stream = Hanging()
        val file = PendingFile("") { withContext(Dispatchers.IO) { stream.whileWanted { stream.read(); Here(photo) } } }
        val reading = launch { file.read() }
        settle()
        assertTrue(file.isArriving)
        file.drop()
        withTimeout(5_000) { reading.join() }
        assertEquals(Missing(Loss.NotWanted), file.state.value)

        val read = object : ByteArrayInputStream(byteArrayOf(7)) {
            var isClosed = false
            override fun close() { isClosed = true }
        }
        assertEquals(7, read.whileWanted { read.read() })
        assertTrue(read.isClosed)
    }

    @Test
    fun `no way out leaves it arriving for ever`() = runBlocking {
        suspend fun after(load: suspend PendingFile.() -> PendingFile.State) =
            PendingFile("") { about("a.jpg", "image/jpeg"); load() }.also { it.read() }.state.value
        assertEquals(Missing(Loss.Unreadable, "a.jpg", "image/jpeg"), after { throw IOException() })
        assertEquals(Missing(Loss.Unreadable, "a.jpg", "image/jpeg"), after { throw SecurityException() })
        assertEquals(Missing(Loss.NoMemory, "a.jpg", "image/jpeg"), after { throw OutOfMemoryError() })

        val file = PendingFile("") { CompletableDeferred<PendingFile.State>().await() }
        val reading = launch { file.read() }
        settle()
        reading.cancelAndJoin()
        assertEquals(Missing(Loss.NotWanted), file.state.value)
    }

    @Test
    fun `what is said of the missing`() = runBlocking {
        suspend fun lost(loss: Loss, name: String? = null, mime: String = "image/jpeg") =
            PendingFile("") { name?.let { about(it, mime) }; Missing(loss) }.also { it.read() }
        val here = PendingFile("") { Here(photo) }.also { it.read() }
        assertNull(PendingFile.note(emptyList()))
        assertNull(PendingFile.note(listOf(here)))
        assertEquals("Couldn't read 1 photo.", PendingFile.note(listOf(here, lost(Loss.Unreadable, "204.jpg"))))
        assertEquals("Couldn't read 2 photos.", PendingFile.note(List(2) { lost(Loss.Unreadable, "204.jpg") }))
        assertEquals("Couldn't read notes.txt.", PendingFile.note(listOf(lost(Loss.Unreadable, "notes.txt", "text/plain"))))
        assertEquals("Couldn't read 1 file.", PendingFile.note(listOf(lost(Loss.Unreadable))))
        assertEquals(
            "1 video is over 100 MB, so it wasn't added. Couldn't read 2 files.",
            PendingFile.note(listOf(lost(Loss.Unreadable, "a.jpg"), lost(Loss.TooBig, "b.mp4", "video/mp4"), lost(Loss.Unreadable))),
        )
        assertEquals("2 videos are over 100 MB, so they weren't added.", PendingFile.note(List(2) { lost(Loss.TooBig, "b.mp4", "video/mp4") }))
        assertEquals("There isn't enough memory for b.zip.", PendingFile.note(listOf(lost(Loss.NoMemory, "b.zip", "application/zip"))))
        assertEquals("A message holds at most 10 attachments, so 1 was left out.", PendingFile.leftOut(1))
        assertEquals("A message holds at most 10 attachments, so 3 were left out.", PendingFile.leftOut(3))
    }

    @Test
    fun `a stream is read to its end, up to the most a file may be`() {
        val bytes = ByteArray(200_000) { it.toByte() }
        // Whatever its provider says of its length: nothing, the truth, too
        // little, too much.
        for (likely in listOf(-1L, 200_000L, 70_000L, 199_999L, 1L shl 40)) {
            assertArrayEquals(bytes, ByteArrayInputStream(bytes).readUpTo(200_000, likely))
            assertArrayEquals(bytes, ByteArrayInputStream(bytes).readUpTo(1_000_000, likely))
            assertNull(ByteArrayInputStream(bytes).readUpTo(199_999, likely))
            assertArrayEquals(ByteArray(0), ByteArrayInputStream(ByteArray(0)).readUpTo(200_000, likely))
        }

        // A provider that doesn't know how much there is, and hands it out in bits.
        val drops = object : InputStream() {
            var at = 0
            override fun read() = if (at < bytes.size) bytes[at++].toInt() and 0xff else -1
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (at >= bytes.size) return -1
                val n = minOf(len, 777, bytes.size - at)
                bytes.copyInto(b, off, at, at + n)
                at += n
                return n
            }
        }
        assertArrayEquals(bytes, drops.readUpTo(200_000, -1))
        // An endless one ends all the same.
        assertNull(object : InputStream() {
            override fun read() = 1
            override fun read(b: ByteArray, off: Int, len: Int) = len
        }.readUpTo(1_000_000, -1))
    }

    @Test
    fun `so many at a time, but one that takes long holds nobody up`() = runBlocking {
        val began = mutableListOf<Int>()
        val ends = List(5) { CompletableDeferred<Unit>() }
        suspend fun CoroutineScope.begin(turns: Turns) = ends.indices.map { n -> launch { turns.take { began += n; ends[n].await() } } }
            .also { settle() }

        val patient = begin(Turns(2, patienceMs = 60_000))
        assertEquals(listOf(0, 1), began)
        ends[1].complete(Unit)
        settle()
        assertEquals("one at a time moves up", listOf(0, 1, 2), began)
        patient[0].cancelAndJoin()
        settle()
        assertEquals("for one that was stopped too", listOf(0, 1, 2, 3), began)
        ends.forEach { it.complete(Unit) }
        patient.joinAll()

        began.clear()
        val hanging = Turns(2, patienceMs = 300)
        val hangs = List(3) { launch { hanging.take { began += it; awaitCancellation() } } }
        settle()
        withTimeout(5_000) { hanging.take { began += 3 } }
        assertEquals(listOf(0, 1, 2, 3), began)
        hangs.forEach { it.cancelAndJoin() }
        // Nobody's turn has been given on twice.
        began.clear()
        val again = List(3) { launch { hanging.take { began += it; awaitCancellation() } } }
        settle()
        assertEquals(listOf(0, 1), began)
        again.forEach { it.cancelAndJoin() }
    }
}
