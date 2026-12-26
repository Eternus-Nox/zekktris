package com.zekktris.media

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.compose.ui.unit.IntSize
import com.zekktris.data.ApiClient.UploadFilePart
import java.io.File
import java.io.InputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withContext

/**
 * Something in the composer that goes out with the next message (iOS
 * PendingAttachment). It shows the moment it is chosen, drawn from the device;
 * its bytes are read, and a photo made smaller, behind that. The pictures used
 * to wait for the last one of them. Send doesn't wait for the bytes either:
 * the send does (AppStore.sendMessageWithFiles).
 */
class PendingFile(
    /** What it can be drawn from: a Coil model. */
    private val source: Any,
    /** Ends with the file or without it; cancelled when nobody wants it any more. */
    private val load: suspend PendingFile.() -> State,
) {
    sealed interface State {
        val name: String?
        val mime: String?
    }

    data class Arriving(override val name: String? = null, override val mime: String? = null) : State

    class Here(val part: UploadFilePart) : State {
        override val name get() = part.filename
        override val mime get() = part.mime
    }

    data class Missing(
        val loss: Loss,
        override val name: String? = null,
        override val mime: String? = null,
    ) : State

    enum class Loss { TooBig, NoMemory, Unreadable, NotWanted }

    private val _state = MutableStateFlow<State>(Arriving())
    val state: StateFlow<State> = _state.asStateFlow()
    private val isRead = AtomicBoolean()
    private val isDrawn = AtomicBoolean()

    val isArriving: Boolean get() = state.value is Arriving
    val isMissing: Boolean get() = state.value is Missing

    /** What goes up, once it is here. */
    val part: UploadFilePart? get() = (state.value as? Here)?.part

    /** A send has had it, and came to nothing: it isn't given up with the chat. */
    @Volatile var wasSent = false

    /** What to draw it from now. */
    val picture: Any get() = part?.bytes ?: source

    /** What Coil remembers its picture by. */
    val key = "chosen ${chosen.incrementAndGet()}"

    private val _drawn = MutableStateFlow<IntSize?>(null)

    /** Its picture's size, once Coil has it and it can be shown; Zero: there is
     *  none to be had. */
    val drawn: StateFlow<IntSize?> = _drawn.asStateFlow()

    /** Decodes its picture, once for every place that shows it (the composer,
     *  the sending bubble, the sent message). [decode] says its size, or null
     *  if it couldn't. */
    suspend fun draw(decode: suspend (Any) -> IntSize?) {
        if (!isDrawn.compareAndSet(false, true)) return
        val isPhoto = state.first { it.mime != null || it !is Arriving }.mime?.startsWith("image/") == true
        suspend fun from(it: Any) = drawing.take { if (isMissing) null else decode(it) }
        var size = if (isPhoto) from(source) else null
        if (isPhoto && size == null) {
            // The source went before its turn here came (a camera capture goes
            // once it has been read): from the bytes, then.
            settled()
            size = part?.let { from(it.bytes) }
        }
        _drawn.value = size ?: IntSize.Zero
    }

    /** Loads it, the first time this is asked. (An app that hands out a file
     *  can keep us even after nobody wants it any more: wait for [settled].) */
    suspend fun read() {
        if (!isRead.compareAndSet(false, true)) return
        try {
            coroutineScope {
                val loading = launch(start = CoroutineStart.UNDISPATCHED) { settle(load()) }
                settled()
                loading.cancel()
            }
        } catch (e: OutOfMemoryError) {
            settle(Missing(Loss.NoMemory))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            settle(Missing(Loss.Unreadable))
        } finally {
            drop()
        }
    }

    /** Returns when it is here, or known to be missing. */
    suspend fun settled() {
        state.first { it !is Arriving }
    }

    /** Nobody wants it any more (once it is here, that changes nothing). */
    fun drop() = settle(Missing(Loss.NotWanted))

    /** [load] knows what it is before it has the bytes. */
    fun about(name: String, mime: String) = settle(Arriving(name, mime))

    private fun settle(new: State) = _state.update { now ->
        when {
            now !is Arriving -> now
            new is Missing -> new.copy(name = now.name, mime = now.mime)
            else -> new
        }
    }

    companion object {
        private val chosen = AtomicInteger()

        /** The server's MAX_FILES_PER_MESSAGE. */
        const val MOST = 10

        /** The server's default MAX_UPLOAD_SIZE_MB. For a whole message too: a
         *  request much larger than that doesn't get through every proxy. */
        const val MAX_MB = 100
        const val MAX_BYTES = MAX_MB * 1024 * 1024

        /** In the whole app: a photo fresh from the camera roll is 8–25 MB,
         *  and is in memory until it has been made smaller. */
        private val reading = Turns(2)
        private val drawing = Turns(4)

        /** What to say of those that couldn't be had; null: nothing. */
        fun note(missing: List<PendingFile>): String? {
            val lost = missing.mapNotNull { it.state.value as? Missing }.groupBy { it.loss }
            return listOfNotNull(
                lost[Loss.TooBig]?.let {
                    val (are, they) = if (it.size == 1) "is" to "it wasn't" else "are" to "they weren't"
                    "${inWords(it)} $are over $MAX_MB MB, so $they added."
                },
                lost[Loss.NoMemory]?.let { "There isn't enough memory for ${inWords(it)}." },
                lost[Loss.Unreadable]?.let { "Couldn't read ${inWords(it)}." },
            ).joinToString(" ").ifEmpty { null }
        }

        /** "2 photos", "1 video"; a document by its name. (The photo picker
         *  hands over numbers for names.) */
        private fun inWords(files: List<Missing>): String {
            val kinds = files.map { it.mime?.substringBefore('/') }.toSet()
            val kind = when (kinds.singleOrNull()) { "image" -> "photo"; "video" -> "video"; else -> "file" }
            val name = files.singleOrNull()?.name
            return if (kind == "file" && name != null) name else "${files.size} $kind${if (files.size == 1) "" else "s"}"
        }

        /** … and of [count] more than a message has room for. */
        fun leftOut(count: Int): String =
            "A message holds at most $MOST attachments, so $count ${if (count == 1) "was" else "were"} left out."

        /** What the photo picker, the file picker or another app's share sheet
         *  hands over. */
        fun of(ctx: Context, uri: Uri): PendingFile {
            val app = ctx.applicationContext
            return PendingFile(uri) { withContext(Dispatchers.IO) { load(app, uri) } }
        }

        /** What the camera wrote for us. It is a full-size PLAINTEXT photo: it
         *  goes as soon as it has been read, or isn't wanted. */
        fun ofCapture(ctx: Context, uri: Uri): PendingFile {
            val app = ctx.applicationContext
            return PendingFile(uri) {
                try {
                    withContext(Dispatchers.IO) { load(app, uri) }
                } finally {
                    withContext(NonCancellable + Dispatchers.IO) { deleteCapture(app, uri) }
                }
            }
        }

        /** NOTE: File(uri.path) is NOT the file — a FileProvider URI's path is
         *  "/captures/<name>", which would be under the filesystem's root. */
        fun deleteCapture(ctx: Context, uri: Uri) {
            val name = uri.lastPathSegment ?: return
            runCatching { File(File(ctx.cacheDir, "captures"), name).delete() }
        }

        /**
         * Photos are made smaller HERE rather than when they are sent, and that
         * is a memory fix, not a speed one: a message holds ten, and the send
         * then has the original, the smaller copy, the ciphertext and a
         * plaintext copy of each at the same time, while the composer keeps the
         * originals for another try. Ten 20 MB photos killed the process
         * ("crashes when uploading photos"). This way what is held is the
         * ~1920 px WebP that goes up anyway, a few hundred KB. Doing it again
         * at send time is harmless: MediaPrep keeps a re-encode only when it
         * comes out smaller. Videos arrive whole; their export happens at send
         * time.
         */
        private suspend fun PendingFile.load(ctx: Context, uri: Uri): State {
            val files = ctx.contentResolver
            val mime = files.getType(uri) ?: "application/octet-stream"
            var name = "upload"
            var size = -1L
            files.query(uri, null, null, null, null)?.use { c ->
                val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                if (c.moveToFirst()) {
                    if (nameIdx >= 0) name = c.getString(nameIdx) ?: name
                    if (sizeIdx >= 0 && !c.isNull(sizeIdx)) size = c.getLong(sizeIdx)
                }
            }
            // Give a name-less URI an extension so the server (which types by
            // extension) renders it correctly rather than as a generic download.
            if (!name.contains('.')) {
                MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { name = "$name.$it" }
            }
            about(name, mime)
            if (size > MAX_BYTES) return Missing(Loss.TooBig)
            // Opened at once, not in its turn: what another app shares can't be
            // opened any more when the page it was shared to has closed.
            val opened = files.openInputStream(uri) ?: return Missing(Loss.Unreadable)
            return opened.whileWanted {
                reading.take {
                    val bytes = opened.readUpTo(MAX_BYTES, size) ?: return@take Missing(Loss.TooBig)
                    val small = if (!mime.startsWith("image/")) null else runCatching {
                        MediaPrep.prepareAll(ctx, listOf(MediaPrep.Input(bytes, name, mime))).firstOrNull()
                    }.getOrNull()
                    Here(if (small == null) UploadFilePart(name, mime, bytes) else UploadFilePart(small.filename, small.mime, small.bytes))
                }
            }
        }

        /** Like `use`. Cancelled, it is closed at once: that ends a read which
         *  would wait for ever. */
        internal suspend fun <T> InputStream.whileWanted(block: suspend () -> T): T = coroutineScope {
            val closing = launch(start = CoroutineStart.UNDISPATCHED) {
                try { awaitCancellation() } finally { runCatching { close() } }
            }
            try { block() } finally { closing.cancel() }
        }

        /** All of it, or null: it is longer than [most] (its provider need not
         *  have known). In memory once, not twice, if it is as long as [likely]:
         *  a video can take half of what there is. */
        internal fun InputStream.readUpTo(most: Int, likely: Long): ByteArray? {
            var bytes = ByteArray(likely.coerceIn(64 * 1024, most.toLong()).toInt())
            var n = 0
            while (true) {
                if (n == bytes.size) {
                    val next = read()
                    if (next < 0) return bytes
                    if (n == most) return null
                    bytes = bytes.copyOf((n * 2L).coerceAtMost(most.toLong()).toInt())
                    bytes[n++] = next.toByte()
                }
                val more = read(bytes, n, bytes.size - n)
                if (more < 0) return bytes.copyOf(n)
                n += more
            }
        }
    }
}

/**
 * So many at a time. But one that takes long lets the next begin all the same:
 * a cloud may have to send it first, which can take minutes or for ever, and
 * those after it may be on the device.
 */
internal class Turns(atOnce: Int, private val patienceMs: Long = 3_000) {
    private val free = Semaphore(atOnce)

    suspend fun <T> take(work: suspend () -> T): T {
        free.acquire()
        val isOver = AtomicBoolean()
        fun next() {
            if (isOver.compareAndSet(false, true)) free.release()
        }
        return coroutineScope {
            val late = launch { delay(patienceMs); next() }
            try { work() } finally { late.cancel(); next() }
        }
    }
}

/**
 * What a send that came to nothing gives back: its chat's text box has it again,
 * before what has been chosen and typed there since. The page it was sent from
 * can be gone by then, so it waits in the store (AppState.unsent), and the words
 * on the device (Drafts.giveBack), for the app can be gone too.
 */
class Unsent(
    val files: List<PendingFile>,
    val text: String,
    val replyToId: String? = null,
    val again: SendAgain? = null,
) {
    /** Two of them are one new message. */
    operator fun plus(later: Unsent) = Unsent(files + later.files, "")
}

/**
 * A send that came to nothing as far as this phone knows: only its answer can
 * have been lost. As long as the text box holds exactly that, Send repeats its
 * [nonce], and the server answers with the message it has instead of posting it
 * twice. Anything changed makes it another message (iOS ComposerResend).
 */
class SendAgain(val nonce: String, private val text: String, private val files: List<PendingFile>, val replyToId: String?) {
    fun isIn(text: String, files: List<PendingFile>, replyToId: String?): Boolean =
        text.trim() == this.text.trim() && files == this.files && replyToId == this.replyToId

    /** For the time after the app has been closed: by then its files are gone,
     *  so only one without any. */
    fun written(): String? = if (files.isEmpty()) "$nonce\n${replyToId.orEmpty()}\n$text" else null

    companion object {
        fun read(written: String): SendAgain? {
            val (nonce, replyToId, text) = written.split("\n", limit = 3).takeIf { it.size == 3 } ?: return null
            return SendAgain(nonce, text, emptyList(), replyToId.ifEmpty { null })
        }
    }
}
