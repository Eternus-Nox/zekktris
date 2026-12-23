package com.zekktris.media

import kotlin.math.max
import kotlin.math.roundToInt

/** The kinds of picture the server takes. */
enum class PictureFormat(val ending: String, val mime: String) {
    Jpeg("jpg", "image/jpeg"),
    Png("png", "image/png"),
    WebP("webp", "image/webp"),
    Gif("gif", "image/gif"),
}

/**
 * What a picked file is, going by how it starts. What the phone says it is can
 * be wrong, and the server doesn't go by it either.
 *
 * No Android classes in this file: PictureFileTest runs without a phone.
 */
data class PictureFile(val format: PictureFormat, val moves: Boolean) {

    /**
     * Whether it goes up for a profile, a server or a banner exactly as it was
     * picked. One that moves always does: encoded again it would stand still.
     * A still one does unless it is large. The server would take that too, but
     * servers from before 2027 stop here, and it is a lot to send for a small
     * spot.
     */
    fun goesUpAsItIs(bytes: Int, width: Int, height: Int): Boolean =
        moves || (bytes <= STILL_MAX_BYTES && width in 1..STILL_MAX_EDGE && height in 1..STILL_MAX_EDGE)

    companion object {
        const val STILL_MAX_BYTES = 8 * 1024 * 1024
        const val STILL_MAX_EDGE = 4096

        /** The most the server takes, moving or not. */
        const val MAX_MB = 25

        /** Null: something else, like the HEIC photos of many phones. Every GIF
         *  counts as moving: one that doesn't is rare. */
        fun of(file: ByteArray): PictureFile? = when {
            file.has(0, "GIF87a") || file.has(0, "GIF89a") -> PictureFile(PictureFormat.Gif, moves = true)
            file.has(0, "RIFF") && file.has(8, "WEBP") -> PictureFile(PictureFormat.WebP, webpMoves(file))
            file.has(0, "\u0089PNG\r\n\u001a\n") -> PictureFile(PictureFormat.Png, pngMoves(file))
            file.has(0, "\u00ff\u00d8\u00ff") -> PictureFile(PictureFormat.Jpeg, moves = false)
            else -> null
        }

        /** An extended WebP lists what is in it, frames included. */
        private fun webpMoves(file: ByteArray) =
            file.has(12, "VP8X") && file.size > 20 && file[20].toInt() and 0x02 != 0

        /** One that moves says how many frames it has before its first pixels.
         *  Behind any colour profile, so not always near the start. */
        private fun pngMoves(file: ByteArray): Boolean {
            var at = 8L
            while (at + 12 <= file.size) {
                val chunk = at.toInt()
                if (file.has(chunk + 4, "acTL")) return file.uint32(chunk + 8) > 1
                if (file.has(chunk + 4, "IDAT")) return false
                at += 12 + file.uint32(chunk)
            }
            return false
        }

        private fun ByteArray.has(at: Int, text: String) =
            size >= at + text.length && text.indices.all { this[at + it].toInt() and 0xff == text[it].code }

        private fun ByteArray.uint32(at: Int): Long =
            (0..3).fold(0L) { n, i -> n shl 8 or (this[at + i].toLong() and 0xff) }
    }
}

/**
 * How many pixels BitmapFactory is to make one of (a power of two), so that the
 * longest side of [width] x [height] comes out at [edge] or more, but at less
 * than twice that. A photo of 100 megapixels is never in memory as a whole.
 */
internal fun sampleSize(width: Int, height: Int, edge: Int): Int {
    var sample = 1
    while (max(width, height) / (sample * 2) >= edge) sample *= 2
    return sample
}

/** [width] x [height] in the same shape with no side longer than [edge]. */
internal fun noLongerThan(edge: Int, width: Int, height: Int): Pair<Int, Int> {
    val longest = max(width, height)
    if (longest <= edge) return width to height
    val scale = edge.toFloat() / longest
    return max(1, (width * scale).roundToInt()) to max(1, (height * scale).roundToInt())
}
