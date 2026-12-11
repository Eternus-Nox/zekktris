package com.zekktris.push

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.FileNotFoundException
import java.util.UUID

/**
 * Serves the photo of an E2EE message notification to the system FROM
 * MEMORY. A decrypted attachment never touches disk (the rule every E2EE
 * media path keeps — DecryptedMediaCache, ApiClient.fetchBytes), so the
 * notification's image can't be a file: it is a JPEG/PNG held here under a
 * random token and streamed through a pipe whenever the system reads
 * content://<package>.notifimages/<token>.
 *
 * Not exported. The system reads an entry only through the read grant that
 * comes with the notification (NotificationManager grants a MessagingStyle
 * message's data URI to the notification UI, and [NotificationImages] grants
 * it to SystemUI as well). Entries go with their conversation's notifications
 * (NotificationHelper.clearForChannel), when the key or session they came from
 * goes, and past a small budget, oldest first. When the process dies they die
 * with it: the system then gets nothing to read, and the notification keeps
 * its text.
 */
class NotificationImageProvider : ContentProvider() {

    override fun onCreate(): Boolean = true

    override fun getType(uri: Uri): String? = entry(uri)?.mime

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw SecurityException("Read-only")
        val e = entry(uri) ?: throw FileNotFoundException(uri.toString())
        val (read, write) = ParcelFileDescriptor.createPipe()
        // The reader (the notification UI) drains the pipe while this writes;
        // a reader that stops early just ends the write with EPIPE.
        Thread({
            runCatching { ParcelFileDescriptor.AutoCloseOutputStream(write).use { it.write(e.bytes) } }
        }, "notif-image").start()
        return read
    }

    /** Name and size, for a reader that asks (OpenableColumns). */
    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? {
        val e = entry(uri) ?: return null
        val cols = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        val ext = if (e.mime == "image/png") "png" else "jpg"
        return MatrixCursor(cols, 1).apply {
            addRow(cols.map { c ->
                when (c) {
                    OpenableColumns.DISPLAY_NAME -> "photo.$ext"
                    OpenableColumns.SIZE -> e.bytes.size.toLong()
                    else -> null
                }
            })
        }
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

    private fun entry(uri: Uri): Entry? {
        val token = uri.lastPathSegment ?: return null
        return synchronized(entries) { entries[token] }
    }

    private class Entry(val channelId: String, val bytes: ByteArray, val mime: String)

    companion object {
        /** Entries kept at most, and their bytes: a handful of notifications'
         *  photos (each ≤ 1024px, mostly a 480px thumbnail). */
        private const val MAX_ENTRIES = 16
        private const val MAX_BYTES = 8L * 1024 * 1024

        /** token → entry, oldest first. */
        private val entries = LinkedHashMap<String, Entry>()

        private fun authority(context: Context) = "${context.packageName}.notifimages"

        private fun uriFor(context: Context, token: String): Uri =
            Uri.Builder().scheme("content").authority(authority(context)).appendPath(token).build()

        /** Hold [bytes] for [channelId]'s notification; the URI the system reads it at. */
        fun put(context: Context, channelId: String, bytes: ByteArray, mime: String): Uri {
            val token = UUID.randomUUID().toString()
            val evicted = mutableListOf<String>()
            synchronized(entries) {
                entries[token] = Entry(channelId, bytes, mime)
                var total = entries.values.sumOf { it.bytes.size.toLong() }
                val it = entries.entries.iterator()
                while ((entries.size > MAX_ENTRIES || total > MAX_BYTES) && it.hasNext()) {
                    val oldest = it.next()
                    if (oldest.key == token) break
                    total -= oldest.value.bytes.size
                    evicted += oldest.key
                    it.remove()
                }
            }
            evicted.forEach { revoke(context, it) }
            return uriFor(context, token)
        }

        /** Forget [channelId]'s photos (all of them for null). */
        fun drop(context: Context, channelId: String?) {
            val gone = synchronized(entries) {
                val keys = entries.filterValues { channelId == null || it.channelId == channelId }.keys.toList()
                keys.forEach { entries.remove(it) }
                keys
            }
            gone.forEach { revoke(context, it) }
        }

        private fun revoke(context: Context, token: String) {
            runCatching {
                context.revokeUriPermission(uriFor(context, token), android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }
    }
}
