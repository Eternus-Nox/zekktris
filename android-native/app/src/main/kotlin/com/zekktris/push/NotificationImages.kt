package com.zekktris.push

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import androidx.core.content.FileProvider
import androidx.core.graphics.drawable.toBitmap
import coil.imageLoader
import coil.request.ImageRequest
import coil.request.SuccessResult
import kotlinx.coroutines.CancellationException
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

/**
 * The photo on a message notification (the push's `imageUrl`, or on an E2EE
 * DM whose previews are on, `e2eeImageUrl`).
 *
 * Android 9+ draws a MessagingStyle message's picture inline, read by the
 * system from a content:// URI (MessagingStyle.Message.setData).
 * Where that URI points depends on what the photo is:
 *  - A PLAIN image — a public-read CDN thumbnail that the app's image cache
 *    keeps anyway — is written as a JPEG under <cacheDir>/notif_images/ and
 *    shared through the app's FileProvider, so the notification can still
 *    draw it after the process is gone.
 *  - A DECRYPTED E2EE image never touches disk: it is held in memory and
 *    served by [NotificationImageProvider]. When the process dies the system
 *    can't read it any more, and the notification keeps its text.
 * Android 8–8.1 can't draw it inline, so there it is the large icon instead.
 *
 * A conversation's photos go with its notifications (NotificationHelper
 * .clearForChannel), when a newer one replaces them, and when the key or the
 * session they came from goes ([drop]).
 */
object NotificationImages {
    /** Longest edge kept: the system draws it far smaller. */
    const val MAX_EDGE = 1024

    private const val DIR = "notif_images"

    /** Plain photos kept on disk at most, newest first. */
    private const val MAX_FILES = 24

    private const val SYSTEM_UI = "com.android.systemui"

    /** What a push names. */
    sealed interface Source {
        /** A plaintext image's absolute address. */
        data class Plain(val url: String) : Source

        /** An encrypted thumbnail: [load] fetches and decrypts it in memory
         *  (AppStore.decryptPushImage), null without the key. */
        class Encrypted(val load: suspend () -> ByteArray?) : Source
    }

    /** A photo ready to attach: the bitmap (the large icon before Android 9)
     *  and, from Android 9, where the system reads it. */
    class Ready(val bitmap: Bitmap, val uri: Uri?, val mime: String)

    /**
     * Fetch [source] for [channelId]'s notification, scaled to [MAX_EDGE].
     * Null when it can't be had (no key, a failed download, not an image).
     * The caller bounds the time; cancellation propagates.
     */
    suspend fun prepare(context: Context, channelId: String?, source: Source): Ready? {
        val owner = channelId ?: "none"
        val bitmap = try {
            when (source) {
                is Source.Plain -> loadPlain(context, source.url)
                is Source.Encrypted -> source.load()?.let { decodeBounded(it, MAX_EDGE) }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            null
        } ?: return null
        val mime = if (bitmap.hasAlpha()) "image/png" else "image/jpeg"
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return Ready(bitmap, null, mime)
        // This conversation's earlier photo belonged to the notification this
        // one replaces.
        drop(context, owner)
        val uri = runCatching {
            val bytes = encode(bitmap, mime)
            when (source) {
                is Source.Plain -> writeFile(context, owner, bytes, mime)
                is Source.Encrypted -> NotificationImageProvider.put(context, owner, bytes, mime)
            }
        }.getOrNull()
        uri?.let { u ->
            // The notification manager grants the notification UI a read of a
            // MessagingStyle message's URI itself; this covers builds where it
            // doesn't. Best-effort: a missing grant costs the picture, not the
            // notification.
            runCatching { context.grantUriPermission(SYSTEM_UI, u, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        }
        return Ready(bitmap, uri, mime)
    }

    /** Forget [channelId]'s photos — all of them for null: the in-memory
     *  decrypted ones and the plain files, and the system's read of each. */
    fun drop(context: Context, channelId: String?) {
        NotificationImageProvider.drop(context, channelId)
        val dir = File(context.cacheDir, DIR)
        val prefix = channelId?.let { "${safe(it)}-" }
        dir.listFiles()?.forEach { f ->
            if (prefix == null || f.name.startsWith(prefix)) deleteFile(context, f)
        }
    }

    /** Through the app's Coil loader (its disk cache already holds what the
     *  app shows). A software bitmap: it is re-encoded below. */
    private suspend fun loadPlain(context: Context, url: String): Bitmap? {
        val request = ImageRequest.Builder(context)
            .data(url)
            .allowHardware(false)
            .size(MAX_EDGE)
            .build()
        val result = context.imageLoader.execute(request) as? SuccessResult ?: return null
        return result.drawable.toBitmap()
    }

    /** Decode [bytes] no larger than [maxEdge] on the long edge (by whole
     *  halvings, so a huge image is never decoded at full size). Null if it
     *  isn't an image. */
    fun decodeBounded(bytes: ByteArray, maxEdge: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val longEdge = maxOf(bounds.outWidth, bounds.outHeight)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (longEdge / sample > maxEdge) sample *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
    }

    private fun encode(bitmap: Bitmap, mime: String): ByteArray = ByteArrayOutputStream().use { out ->
        if (mime == "image/png") bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        else bitmap.compress(Bitmap.CompressFormat.JPEG, 85, out)
        out.toByteArray()
    }

    private fun writeFile(context: Context, owner: String, bytes: ByteArray, mime: String): Uri {
        val dir = File(context.cacheDir, DIR).apply { mkdirs() }
        // Oldest out first, so the folder stays small however many arrive.
        dir.listFiles()?.sortedByDescending { it.lastModified() }?.drop(MAX_FILES - 1)
            ?.forEach { deleteFile(context, it) }
        val ext = if (mime == "image/png") "png" else "jpg"
        val file = File(dir, "${safe(owner)}-${UUID.randomUUID()}.$ext")
        file.writeBytes(bytes)
        return fileUri(context, file)
    }

    private fun deleteFile(context: Context, f: File) {
        runCatching { context.revokeUriPermission(fileUri(context, f), Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        runCatching { f.delete() }
    }

    private fun fileUri(context: Context, f: File): Uri =
        FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", f)

    /** Channel ids are snowflakes; anything else can't steer the path. */
    private fun safe(id: String) = id.filter { it.isLetterOrDigit() }.ifEmpty { "x" }
}
