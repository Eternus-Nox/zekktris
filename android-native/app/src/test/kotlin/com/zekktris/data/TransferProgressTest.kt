package com.zekktris.data

import com.zekktris.data.TransferProgress.Phase
import com.zekktris.data.TransferProgress.Upload
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Upload / download progress (TransferProgress.kt): each attachment's share
 *  of the multipart body (the same estimate web makes), the words the bubble
 *  shows (iOS TransferText's), and the throttle. */
class TransferProgressTest {
    private fun near(expected: List<Float>, actual: List<Float>) {
        assertEquals(expected.size, actual.size)
        expected.zip(actual).forEach { (e, a) -> assertEquals(e.toDouble(), a.toDouble(), 1e-4) }
    }

    private val mb = 1024L * 1024

    // ── Each part's share ────────────────────────────────────────────────────

    @Test fun partsFillInBodyOrder() {
        // 1000 bytes of parts in a 1100-byte body: 100 of headers/boundaries.
        val sizes = listOf(100L, 300L, 600L)
        near(listOf(0f, 0f, 0f), TransferProgress.partFractions(sizes, 0, 1100))
        // Half the body: scaled to 500 of the parts' 1000 → the first two
        // done, the third a sixth of the way.
        near(listOf(1f, 1f, 100f / 600), TransferProgress.partFractions(sizes, 550, 1100))
        near(listOf(1f, 1f, (1099 * 1000.0 / 1100 - 400).toFloat() / 600), TransferProgress.partFractions(sizes, 1099, 1100))
        // The whole body: everything done, past it too.
        near(listOf(1f, 1f, 1f), TransferProgress.partFractions(sizes, 1100, 1100))
        near(listOf(1f, 1f, 1f), TransferProgress.partFractions(sizes, 5000, 1100))
    }

    @Test fun nothingMovesUntilTheTotalIsKnown() {
        near(listOf(0f, 0f), TransferProgress.partFractions(listOf(10L, 20L), 15, null))
        near(listOf(0f, 0f), TransferProgress.partFractions(listOf(10L, 20L), 15, 0))
        assertEquals(emptyList<Float>(), TransferProgress.partFractions(emptyList(), 10, 100))
    }

    @Test fun anEmptyPartIsDoneOnceReached() {
        near(listOf(0f, 0f), TransferProgress.partFractions(listOf(0L, 100L), 0, 100))
        near(listOf(1f, 0.01f), TransferProgress.partFractions(listOf(0L, 100L), 1, 100))
    }

    @Test fun aBodySmallerThanItsPartsCountsThePartsAlone() {
        // Can't happen on the wire; the estimate stays in 0..1 regardless.
        near(listOf(0.75f, 0f), TransferProgress.partFractions(listOf(100L, 100L), 75, 150))
    }

    // ── Words ────────────────────────────────────────────────────────────────

    @Test fun bytesInTheTotalsUnit() {
        assertEquals("0 B", TransferProgress.bytes(0))
        assertEquals("1023 B", TransferProgress.bytes(1023))
        assertEquals("1 KB", TransferProgress.bytes(1024))
        assertEquals("980 KB", TransferProgress.bytes(980 * 1024))
        assertEquals("1.0 MB", TransferProgress.bytes(mb))
        assertEquals("29.1 MB", TransferProgress.bytes((29.1 * mb).toLong()))
        assertEquals("1.5 GB", TransferProgress.bytes(1536 * mb))
        // Both numbers in the total's unit, never "980 KB of 1.2 MB".
        assertEquals("12.3 of 29.1 MB", TransferProgress.bytesPair((12.3 * mb).toLong(), (29.1 * mb).toLong()))
        assertEquals("1.0 of 1.2 MB", TransferProgress.bytesPair(980 * 1024, (1.2 * mb).toLong()))
        assertEquals("200 of 512 KB", TransferProgress.bytesPair(200 * 1024, 512 * 1024))
        // Never more done than there is.
        assertEquals("2.0 of 2.0 MB", TransferProgress.bytesPair(3 * mb, 2 * mb))
    }

    @Test fun percentagesRoundDown() {
        assertEquals(0, TransferProgress.percent(0f))
        assertEquals(99, TransferProgress.percent(0.999f))
        assertEquals(100, TransferProgress.percent(1f))
        assertEquals(100, TransferProgress.percent(1.5f))
        assertEquals(33, TransferProgress.percentOf(1, 3))
        assertEquals(100, TransferProgress.percentOf(3, 3))
        assertNull(TransferProgress.percentOf(5, null))
        assertNull(TransferProgress.percentOf(5, 0))
    }

    @Test fun theFooterSaysWhereTheSendIs() {
        assertEquals("Preparing…", TransferProgress.uploadStatus(Upload()))
        assertEquals("Preparing 42%…", TransferProgress.uploadStatus(Upload(prepared = 0.427f)))
        assertEquals("Encrypting…", TransferProgress.uploadStatus(Upload(phase = Phase.Encrypting, step = 1, steps = 1)))
        assertEquals("Encrypting 2/3…", TransferProgress.uploadStatus(Upload(phase = Phase.Encrypting, step = 2, steps = 3)))
        assertEquals(
            "Uploading 42% · 12.3 of 29.1 MB",
            TransferProgress.uploadStatus(
                Upload(phase = Phase.Uploading, sentBytes = (12.3 * mb).toLong(), totalBytes = (29.1 * mb).toLong()),
            ),
        )
        assertEquals("Uploading…", TransferProgress.uploadStatus(Upload(phase = Phase.Uploading, sentBytes = 10)))
        assertEquals("Processing…", TransferProgress.uploadStatus(Upload(phase = Phase.Processing)))
    }

    @Test fun aFileRowSaysItsOwnShare() {
        val u = Upload(
            phase = Phase.Uploading, sentBytes = 6 * mb, totalBytes = 12 * mb,
            perFile = listOf(1f, 0.5f), fileSizes = listOf(2 * mb, 10 * mb),
        )
        assertEquals("Uploading 100% · 2.0 of 2.0 MB", TransferProgress.fileUploadStatus(u, 0))
        assertEquals("Uploading 50% · 5.0 of 10.0 MB", TransferProgress.fileUploadStatus(u, 1))
        // No size known for it: the percentage alone.
        assertEquals("Uploading 0%", TransferProgress.fileUploadStatus(u, 2))
        // Any other phase reads as the footer does.
        assertEquals("Processing…", TransferProgress.fileUploadStatus(u.copy(phase = Phase.Processing), 1))
    }

    @Test fun downloads() {
        assertEquals("Downloading…", TransferProgress.downloadStatus(0, null))
        assertEquals("Downloading · 2 KB", TransferProgress.downloadStatus(2048, null))
        assertEquals("Downloading 42% · 15.0 of 35.0 MB", TransferProgress.downloadStatus(15 * mb, 35 * mb))
        assertEquals(0.5f, TransferProgress.downloadFraction(50, 100)!!, 1e-6f)
        assertEquals(1f, TransferProgress.downloadFraction(150, 100)!!, 1e-6f)
        assertNull(TransferProgress.downloadFraction(50, null))
        assertNull(TransferProgress.downloadFraction(50, 0))
    }

    // ── The send ─────────────────────────────────────────────────────────────

    @Test fun fractionAndCancelFollowThePhase() {
        assertNull(Upload().fraction)
        assertNull(Upload(phase = Phase.Encrypting).fraction)
        assertEquals(0.25f, Upload(phase = Phase.Uploading, sentBytes = 50, totalBytes = 200).fraction!!, 1e-6f)
        assertNull(Upload(phase = Phase.Uploading, sentBytes = 50).fraction)
        assertEquals(1f, Upload(phase = Phase.Processing).fraction!!, 1e-6f)
        // Cancel until the whole body is up; the server may be storing it after.
        assertTrue(Upload().canCancel)
        assertTrue(Upload(phase = Phase.Encrypting).canCancel)
        assertTrue(Upload(phase = Phase.Uploading).canCancel)
        assertFalse(Upload(phase = Phase.Processing).canCancel)
        // A file's own share, clamped; one it has no reading for is 0.
        val u = Upload(perFile = listOf(0.3f, 2f))
        assertEquals(0.3f, u.fileFraction(0), 1e-6f)
        assertEquals(1f, u.fileFraction(1), 1e-6f)
        assertEquals(0f, u.fileFraction(5), 1e-6f)
    }

    @Test fun aSendThatIsStillWaitingForItsFilesSaysSo() {
        assertEquals("Loading 3/10…", TransferProgress.uploadStatus(Upload(phase = Phase.Loading, step = 3, steps = 10)))
        assertEquals("Loading…", TransferProgress.uploadStatus(Upload(phase = Phase.Loading, step = 0, steps = 1)))
        assertNull(Upload(phase = Phase.Loading, step = 3, steps = 10).fraction)
        assertTrue(Upload(phase = Phase.Loading).canCancel)
    }

    @Test fun theThrottlePublishesTenTimesASecondInOnePercentSteps() {
        // The first reading always shows.
        assertTrue(TransferProgress.shouldPublish(null, 0, 0f, 0))
        // Too small a step, or too soon.
        assertFalse(TransferProgress.shouldPublish(0.5f, 1_000, 0.505f, 1_200))
        assertFalse(TransferProgress.shouldPublish(0.5f, 1_000, 0.52f, 1_050))
        assertTrue(TransferProgress.shouldPublish(0.5f, 1_000, 0.52f, 1_100))
        // The end shows at once, once.
        assertTrue(TransferProgress.shouldPublish(0.995f, 1_000, 1f, 1_001))
        assertFalse(TransferProgress.shouldPublish(1f, 1_000, 1f, 2_000))
        // A restart from byte 0 (a 401 replay) shows at once.
        assertTrue(TransferProgress.shouldPublish(0.8f, 1_000, 0.1f, 1_001))
    }

    @Test fun localUrlsAreNeverServerUrls() {
        assertEquals("zk-upload://abc/2", TransferProgress.localUrl("abc", 2))
        assertTrue(TransferProgress.isLocalUrl("zk-upload://abc/0"))
        assertFalse(TransferProgress.isLocalUrl("/cdn/attachments/1/a.png"))
        assertFalse(TransferProgress.isLocalUrl(null))
    }
}
