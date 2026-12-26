package com.zekktris.data

import java.util.Locale

/**
 * Upload / download progress — the pure part: the phases a send with
 * attachments moves through, each attachment's share of the one multipart
 * body, the words the bubble shows, and the throttle that keeps the UI to a
 * sensible rate. AppStore holds the live values in a flow of their own
 * (never in AppState: a tick there would recompose the whole chat), and
 * ChatScreen draws them. TransferProgressTest pins it.
 *
 * Every send stays ONE multipart POST exactly as before — the progress is
 * read off that request, so nothing changes on the wire and every server,
 * old or self-hosted, works the same.
 *
 * A send moves through, as on iOS (TransferProgress.swift) and web
 * (lib/transferProgress.ts), in the same words:
 *   Loading     Send was tapped before everything chosen had been read from
 *               the device ("Loading 3/10…"; web has it at once)
 *   Preparing   compressing / exporting ("Preparing 42%…" while a video
 *               export reports how far it is)
 *   Encrypting  E2EE only ("Encrypting 2/3…")
 *   Uploading   "Uploading 42% · 12.3 of 29.1 MB"
 *   Processing  every byte sent, waiting for the server (it makes thumbnails
 *               and stores the files) — indeterminate, and no Cancel any more
 * then it is sent (the echo replaces the bubble), failed, or cancelled.
 */
object TransferProgress {
    enum class Phase { Loading, Preparing, Encrypting, Uploading, Processing }

    /** One send's progress. */
    data class Upload(
        val phase: Phase = Phase.Preparing,
        /** Preparing: the video export's fraction when one reports it, else null. */
        val prepared: Float? = null,
        /** Encrypting [step] (1-based) of [steps]; Loading: [step] of them are
         *  here. */
        val step: Int = 0,
        val steps: Int = 0,
        /** Body bytes written so far, of [totalBytes] (null = unknown). */
        val sentBytes: Long = 0,
        val totalBytes: Long? = null,
        /** Each attachment's share sent, 0..1, in order ([partFractions]). */
        val perFile: List<Float> = emptyList(),
        /** Each attachment's size as uploaded (after compression, and
         *  encryption in an E2EE DM, its thumbnail included); empty until
         *  the body is built. */
        val fileSizes: List<Long> = emptyList(),
    ) {
        /** The whole body's fraction: while uploading when the size is known,
         *  1 once processing, else null (indeterminate). */
        val fraction: Float?
            get() = when (phase) {
                Phase.Uploading -> totalBytes?.takeIf { it > 0 }?.let { (sentBytes.toFloat() / it).coerceIn(0f, 1f) }
                Phase.Processing -> 1f
                else -> null
            }

        /** Attachment [index]'s own fraction, 0..1. */
        fun fileFraction(index: Int): Float = perFile.getOrNull(index)?.coerceIn(0f, 1f) ?: 0f

        /** Cancel is offered until the whole body is sent. After that the
         *  server may already be storing the message, and it can't tell a
         *  cancelled send from a finished one. */
        val canCancel: Boolean get() = phase != Phase.Processing
    }

    /** One reading from the request: [sent] body bytes of [total] (null =
     *  unknown), and each attachment's share ([partFractions]). */
    data class Reading(val sent: Long, val total: Long?, val perFile: List<Float>)

    /**
     * Each part's share of one multipart upload, 0..1, from the request's
     * byte count — the same estimate web makes (lib/transferProgress.ts
     * partFractions; iOS knows the exact ranges). [partSizes] are the parts
     * in body order (payload_json first, then each attachment); [sent] /
     * [total] are the whole body's, which also counts every part's headers
     * and the boundaries. Those aren't known part by part, so [sent] is
     * scaled down by the overhead's share before it is walked through the
     * parts' offsets: plenty for a ring. A part of size 0 counts as done once
     * the upload has reached it. All zeros until the total is known.
     */
    fun partFractions(partSizes: List<Long>, sent: Long, total: Long?): List<Float> {
        if (total == null || total <= 0) return partSizes.map { 0f }
        if (sent >= total) return partSizes.map { 1f }
        val content = partSizes.sumOf { it.coerceAtLeast(0) }
        val scaled = sent.coerceAtLeast(0).toDouble() * (minOf(content, total).toDouble() / total)
        var offset = 0L
        return partSizes.map { raw ->
            val size = raw.coerceAtLeast(0)
            val start = offset
            offset += size
            if (size == 0L) {
                if (scaled >= start && scaled > 0) 1f else 0f
            } else {
                ((scaled - start) / size).coerceIn(0.0, 1.0).toFloat()
            }
        }
    }

    /** A whole percentage, rounded down: 100 only once everything is there. */
    fun percent(fraction: Float): Int = (fraction.coerceIn(0f, 1f) * 100f).toInt()

    /** [done] of [total] as a whole percentage (rounded down); null while the
     *  total isn't known. */
    fun percentOf(done: Long, total: Long?): Int? {
        if (total == null || total <= 0) return null
        return (done.toDouble() / total * 100).toInt().coerceIn(0, 100)
    }

    /** The unit a byte count reads in: B and KB with no decimals, MB and GB
     *  with one (iOS TransferText's style). */
    private enum class ByteUnit(val divisor: Double, val label: String, val decimals: Int) {
        B(1.0, "B", 0),
        KB(1024.0, "KB", 0),
        MB(1024.0 * 1024, "MB", 1),
        GB(1024.0 * 1024 * 1024, "GB", 1);

        fun format(n: Long): String =
            String.format(Locale.ROOT, "%.${decimals}f", n.coerceAtLeast(0) / divisor)

        companion object {
            fun of(n: Long): ByteUnit = when {
                n >= GB.divisor -> GB
                n >= MB.divisor -> MB
                n >= KB.divisor -> KB
                else -> B
            }
        }
    }

    /** "29.1 MB" (iOS TransferText.bytes). */
    fun bytes(n: Long): String {
        val unit = ByteUnit.of(n)
        return "${unit.format(n)} ${unit.label}"
    }

    /** "12.3 of 29.1 MB": both numbers in the TOTAL's unit, so the pair reads
     *  at a glance (not "980 KB of 1.2 MB") — iOS TransferText.bytesPair. */
    fun bytesPair(done: Long, total: Long): String {
        val unit = ByteUnit.of(total)
        return "${unit.format(minOf(done, total))} of ${unit.format(total)} ${unit.label}"
    }

    /** The line under a sending bubble (iOS TransferText.uploadStatus). */
    fun uploadStatus(u: Upload): String = when (u.phase) {
        Phase.Loading -> if (u.steps > 1) "Loading ${u.step}/${u.steps}…" else "Loading…"
        Phase.Preparing -> u.prepared?.let { "Preparing ${percent(it)}%…" } ?: "Preparing…"
        Phase.Encrypting -> if (u.steps > 1) "Encrypting ${u.step.coerceIn(1, u.steps)}/${u.steps}…" else "Encrypting…"
        Phase.Uploading -> {
            val total = u.totalBytes
            val pct = percentOf(u.sentBytes, total)
            if (total == null || pct == null) "Uploading…" else "Uploading $pct% · ${bytesPair(u.sentBytes, total)}"
        }
        Phase.Processing -> "Processing…"
    }

    /** One attachment's line in a sending bubble (a video or document row):
     *  its own share while uploading, "Uploading 42% · 4.2 of 9.9 MB";
     *  otherwise the send's phase. */
    fun fileUploadStatus(u: Upload, index: Int): String {
        if (u.phase != Phase.Uploading) return uploadStatus(u)
        val pct = percent(u.fileFraction(index))
        val size = u.fileSizes.getOrNull(index)
        return if (size == null || size <= 0) {
            "Uploading $pct%"
        } else {
            "Uploading $pct% · ${bytesPair((size * u.fileFraction(index)).toLong(), size)}"
        }
    }

    /** A download's line: "Downloading 42% · 14.7 of 35.0 MB", or just the
     *  bytes so far when the server sent no length (iOS
     *  TransferText.downloadStatus). */
    fun downloadStatus(received: Long, expected: Long?): String {
        val pct = percentOf(received, expected)
        if (expected == null || pct == null) {
            return if (received > 0) "Downloading · ${bytes(received)}" else "Downloading…"
        }
        return "Downloading $pct% · ${bytesPair(received, expected)}"
    }

    /** A download's fraction, 0..1; null while the length is unknown. */
    fun downloadFraction(received: Long, expected: Long?): Float? =
        expected?.takeIf { it > 0 }?.let { (received.toDouble() / it).coerceIn(0.0, 1.0).toFloat() }

    /** At most this often… */
    const val MIN_INTERVAL_MS = 100L

    /** …and only for at least this much movement (1%). */
    const val MIN_STEP = 0.01f

    /**
     * Whether a progress reading is worth showing: the first one, the end,
     * a restart (a 401 replays the request from byte 0), or one that moved at
     * least [MIN_STEP] at least [MIN_INTERVAL_MS] after the last shown —
     * so the UI updates about ten times a second at most, in 1% steps.
     */
    fun shouldPublish(lastFraction: Float?, lastAtMs: Long, fraction: Float, nowMs: Long): Boolean = when {
        lastFraction == null -> true
        fraction >= 1f -> lastFraction < 1f
        fraction < lastFraction -> true
        else -> nowMs - lastAtMs >= MIN_INTERVAL_MS && fraction - lastFraction >= MIN_STEP
    }

    /** The scheme of an uploading bubble's attachment urls
     *  ("zk-upload://<nonce>/<i>", as on iOS): they stand for the device's
     *  own copy and are never fetched. */
    const val LOCAL_SCHEME = "zk-upload://"

    fun localUrl(nonce: String, index: Int): String = "$LOCAL_SCHEME$nonce/$index"

    fun isLocalUrl(url: String?): Boolean = url?.startsWith(LOCAL_SCHEME) == true
}
