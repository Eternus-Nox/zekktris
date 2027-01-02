package com.zekktris.data

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.Serializable
import java.time.Duration
import java.time.Instant
import java.util.Locale

// Admin > Storage: what the server answers, what the page says, and in which
// order answers count. No screen in here, so all of it is tested
// (AdminStorageTest). The iPhone's is AdminStorage.swift, the website's
// apps/web/src/lib/adminStorage.ts.

// ── What the server answers ──────────────────────────────────────────────────

/** Every answer also tells how old its numbers are. An older server measures
 *  each time it is asked, and sends neither. */
interface StorageMeasured {
    /** Null: never yet. */
    val measuredAt: String?
    val measuring: Boolean?
}

interface StorageRow { val id: String }

/** One page of a list. */
interface StoragePage<R : StorageRow> : StorageMeasured {
    val page: Int
    val pageSize: Int
    val total: Int
    val rows: List<R>
}

@Serializable
data class StorageOverview(
    val storage: Storage,
    override val measuredAt: String? = null,
    override val measuring: Boolean? = null,
) : StorageMeasured {
    @Serializable data class Storage(val onDisk: OnDisk)
    @Serializable data class Amount(val bytes: Long = 0, val files: Int = 0)
    @Serializable data class OnDisk(
        val totalBytes: Long = 0, val totalCount: Int = 0,
        val unusedBytes: Long = 0, val unusedCount: Int = 0,
        /** By [StorageKind.key]; together they are the total. */
        val kinds: Map<String, Amount> = emptyMap(),
    )
}

/** One server or person. */
@Serializable
data class StorageWeight(
    override val id: String,
    val name: String = "",
    /** People only. */
    val handle: String? = null,
    val imageUrl: String? = null,
    /** Servers only. */
    val members: Int? = null,
    val isBot: Boolean = false,
    val bytes: Long = 0,
    val files: Int = 0,
    val lastActiveAt: String? = null,
    /** Messages of the last 30 days. */
    val messages30d: Int = 0,
    /** Deleted, but files are still on the disk. */
    val gone: Boolean = false,
) : StorageRow

@Serializable
data class StorageWeights(
    override val page: Int,
    override val pageSize: Int,
    /** Rows, bytes and files of all that fits the search. */
    override val total: Int,
    val bytes: Long = 0,
    val files: Int = 0,
    /** The heaviest of all, whatever is searched for. */
    val largestBytes: Long = 0,
    override val rows: List<StorageWeight> = emptyList(),
    override val measuredAt: String? = null,
    override val measuring: Boolean? = null,
) : StoragePage<StorageWeight>

@Serializable
data class StorageItem(
    override val id: String,
    val filename: String? = null,
    val format: String? = null,
    val compressed: Boolean? = null,
    val category: String = "",
    val sizeBytes: Long = 0,
    val mtimeMs: Double? = null,
    val referenced: Boolean = true,
) : StorageRow

@Serializable
data class StorageListing(
    val items: List<StorageItem> = emptyList(),
    override val page: Int = 1,
    override val pageSize: Int = 50,
    override val total: Int = 0,
    /** Of what fits the filters. */
    val filteredBytes: Long = 0,
    /** Of the whole instance, whatever the filters. */
    val unusedBytes: Long = 0,
    val unusedCount: Int = 0,
    /** By [StorageKind.key], of the server or person asked for. */
    val categoryCounts: Map<String, Int> = emptyMap(),
    override val measuredAt: String? = null,
    override val measuring: Boolean? = null,
) : StoragePage<StorageItem> {
    override val rows: List<StorageItem> get() = items
}

@Serializable data class StorageGcResult(val scanned: Int = 0, val deleted: Int = 0)
@Serializable data class StorageCompression(val changed: Boolean = false, val beforeBytes: Long = 0, val afterBytes: Long = 0)

// ── What is asked for ────────────────────────────────────────────────────────

/** One way to sort a list. [key] is the server's word. */
interface StorageSort { val key: String; val label: String }

enum class StorageWeightSort(override val key: String, override val label: String) : StorageSort {
    Largest("largest", "Largest first"),
    Smallest("smallest", "Smallest first"),
    Active("active", "Most active"),
    Quiet("quiet", "Longest quiet"),
}

enum class StorageFileSort(override val key: String, override val label: String) : StorageSort {
    Largest("size", "Largest first"),
    Smallest("smallest", "Smallest first"),
    Newest("recent", "Newest first"),
}

/**
 * [label] is on the chips above the files, and on a file; [inOverview] in the
 * overview, where unused files have a number of their own.
 */
enum class StorageKind(val key: String, val label: String, val inOverview: String?) {
    Attachment("attachment", "Attachments", "Message files"),
    Avatar("avatar", "Avatars", "Avatars"),
    Banner("banner", "Banners", "Banners"),
    Emoji("emoji", "Emoji", "Custom emojis"),
    Sticker("sticker", "Stickers", "Stickers"),
    Other("other", "Other", "Other pictures"),
    Unused("unused", "Unused", null);

    companion object {
        fun of(key: String): StorageKind? = entries.find { it.key == key }
    }
}

enum class StorageSide(val key: String) { Servers("servers"), Users("users") }

data class StorageWeightQuery(
    val of: StorageSide,
    val sort: StorageWeightSort = StorageWeightSort.Largest,
    val search: String = "",
)

data class StorageFileQuery(
    val owner: Owner? = null,
    /** Null: all. */
    val kind: StorageKind? = null,
    val sort: StorageFileSort = StorageFileSort.Largest,
    val search: String = "",
) {
    /** Whose files are shown. */
    data class Owner(val of: StorageSide, val id: String, val name: String)

    /** Everything of this one: a kind or a name looked for before would hide
     *  some of it. */
    fun allOf(owner: Owner) = StorageFileQuery(owner = owner, sort = sort)
}

// ── What the page says ───────────────────────────────────────────────────────

object StorageText {
    fun number(n: Int): String = String.format(Locale.US, "%,d", n)

    /** "1 file", "1,204 files" */
    fun counted(n: Int, one: String): String = "${number(n)} $one${if (n == 1) "" else "s"}"

    fun bytes(n: Long): String = TransferProgress.bytes(n)

    /** What lies on the disk, by kind: only what is there. */
    fun kinds(kinds: Map<String, StorageOverview.Amount>): List<Pair<String, String>> =
        StorageKind.entries.mapNotNull { kind ->
            val amount = kinds[kind.key]?.takeIf { it.files > 0 } ?: return@mapNotNull null
            kind.inOverview?.let { it to "${number(amount.files)} · ${bytes(amount.bytes)}" }
        }

    /** The number on a chip above the files. "All" is their sum: one server's
     *  or person's, if one is chosen. */
    fun filesOf(kind: StorageKind?, counts: Map<String, Int>): Int =
        if (kind == null) counts.values.sum() else counts[kind.key] ?: 0

    fun instant(iso: String?): Instant? = iso?.let { runCatching { Instant.parse(it) }.getOrNull() }

    private val spans =
        listOf(365 * 86_400L to "year", 30 * 86_400L to "month", 86_400L to "day", 3_600L to "hour", 60L to "minute")

    /** "5 minutes ago". A clock that runs ahead of the server's says "just now". */
    fun ago(then: Instant, now: Instant): String {
        val past = Duration.between(then, now).seconds
        val (seconds, name) = spans.find { past >= it.first } ?: return "just now"
        return counted((past / seconds).toInt(), name) + " ago"
    }

    fun measured(status: StorageMeasurement, now: Instant): String =
        instant(status.measuredAt)?.let { "Measured ${ago(it, now)}" } ?: "Not measured yet"

    /** Behind the name: "@sam", or "12 members". */
    fun who(row: StorageWeight): String? = when {
        !row.handle.isNullOrEmpty() -> "@" + row.handle.removePrefix("@")
        row.gone -> null
        else -> row.members?.let { counted(it, "member") }
    }

    /** Under the bar. [isMeasured]: before the first measurement nobody knows
     *  the files, and the messages are counted together with them. */
    fun about(row: StorageWeight, isMeasured: Boolean, now: Instant): String = buildList {
        if (isMeasured) add(counted(row.files, "file"))
        if (!row.gone) {
            add(instant(row.lastActiveAt)?.let { "active ${ago(it, now)}" } ?: "never active")
            if (isMeasured) add("${counted(row.messages30d, "message")} in 30 days")
        }
    }.joinToString(" · ")

    /** How much of the bar is full. Little is still to be seen, nothing isn't. */
    fun share(bytes: Long, largest: Long): Float =
        if (bytes <= 0 || largest <= 0) 0f else (bytes.toDouble() / largest).coerceIn(0.01, 1.0).toFloat()

    /**
     * Newer uploads sit under a random key, so the server sends "<key>/<name>":
     * only the name means anything to a reader. It keeps to itself what
     * somebody sent in a direct chat, and says so only where one person's files
     * are listed.
     */
    fun name(item: StorageItem, owner: StorageFileQuery.Owner?): String {
        val full = item.filename
        if (full.isNullOrEmpty()) return if (owner?.of == StorageSide.Users) "File from a direct chat" else "(unnamed)"
        return full.substringAfterLast('/').ifEmpty { full }
    }

    fun deleteQuestion(item: StorageItem, owner: StorageFileQuery.Owner?): String =
        if (item.filename.isNullOrEmpty()) "Delete this file?" else "Delete “${name(item, owner)}”?"

    fun deleteWarning(item: StorageItem): String =
        if (item.referenced) "It is still in use. Where it is shown it will be missing." else "Nothing uses it."

    fun compressed(result: StorageCompression): String =
        if (!result.changed) "Already as small as it gets"
        else "Saved ${bytes(result.beforeBytes - result.afterBytes)}: ${bytes(result.beforeBytes)} is now ${bytes(result.afterBytes)}"
}

// ── Which answers count ──────────────────────────────────────────────────────

/** Answers don't always come in the order of their questions. One counts only
 *  if none to a later question was taken before it. */
class AnswerOrder {
    private var asked = 0
    private var taken = 0

    /** Asks: keep the number for the answer. */
    fun ask(): Int = ++asked

    /** Whether to take the answer to this question. */
    fun take(question: Int): Boolean {
        if (question < taken) return false
        taken = question
        return true
    }

    /** Whether nothing was asked since. */
    fun isLast(question: Int): Boolean = question == asked
}

data class StorageMeasurement(val measuredAt: String?, val measuring: Boolean) {
    /** Whether the numbers are from a later measurement than [before]. */
    fun isNewerThan(before: StorageMeasurement): Boolean {
        val now = StorageText.instant(measuredAt) ?: return false
        return StorageText.instant(before.measuredAt)?.let { now > it } ?: true
    }
}

/** How old the numbers are, and whether the server measures again right now. */
class StorageMeter {
    /** Null: no answer yet, or a server that doesn't say. */
    var status by mutableStateOf<StorageMeasurement?>(null)
        private set

    /** Goes up when there are new numbers: what is shown is asked for again. */
    var version by mutableIntStateOf(0)
        private set
    private val order = AnswerOrder()

    /** The newest that came, for which the page was loaded. */
    private var newest: StorageMeasurement? = null

    /** Asks, and looks in the answer how old its numbers are. */
    suspend fun <T : StorageMeasured> noting(ask: suspend () -> T): T {
        val question = order.ask()
        return ask().also { note(question, it) }
    }

    private fun note(question: Int, answer: StorageMeasured) {
        val measuring = answer.measuring ?: return
        if (!order.take(question)) return
        val now = StorageMeasurement(answer.measuredAt, measuring)
        status = now
        val before = newest
        if (before != null && !now.isNewerThan(before)) return
        newest = now
        if (before != null) version++
    }

    /** Somebody asked for new numbers, or that failed. What was asked before
     *  this doesn't know of it yet. */
    fun say(measuring: Boolean) {
        order.take(order.ask())
        status = StorageMeasurement(status?.measuredAt, measuring)
    }
}

object StoragePages {
    enum class Wanted { All, More }

    /** Which pages to ask for. With "Show more" the last open one comes along
     *  again: whoever left the front of the list meanwhile moved the others up,
     *  and the one between the two pages would be in neither. */
    fun toAsk(open: Int, wanted: Wanted): IntRange =
        if (wanted == Wanted.More) maxOf(1, open)..open + 1 else 1..maxOf(1, open)

    /** The rows of all pages. While numbers change, a row can slip onto the next
     *  page: it is listed once. */
    fun <R : StorageRow> rows(pages: List<StoragePage<R>>): List<R> = pages.flatMap { it.rows }.distinctBy { it.id }

    fun hasMore(pages: List<StoragePage<*>>): Boolean {
        val last = pages.lastOrNull() ?: return false
        return last.rows.isNotEmpty() && last.page * last.pageSize < last.total
    }
}

/** A list that grows by "Show more". What is on the screen stays there until the
 *  answer to the newest question is in. */
class StorageList<Q : Any, R : StorageRow, P : StoragePage<R>>(first: Q, private val fetch: suspend (Q, Int) -> P) {
    var query by mutableStateOf(first)
    var pages by mutableStateOf(emptyList<P>())
        private set

    /** What the pages answer. */
    private var answered by mutableStateOf(first)
    var loading by mutableStateOf<StoragePages.Wanted?>(null)
        private set

    /** [of]: what was asked for when it went wrong. */
    class Problem(val of: StoragePages.Wanted, val error: Exception)
    var problem by mutableStateOf<Problem?>(null)
        private set
    private val order = AnswerOrder()

    val rows: List<R> get() = StoragePages.rows(pages)

    /** The rows are those of an earlier question. */
    val isBehind: Boolean get() = answered != query
    val hasMore: Boolean get() = !isBehind && StoragePages.hasMore(pages)

    suspend fun load(wanted: StoragePages.Wanted) {
        val query = query
        val before = if (isBehind) emptyList() else pages
        // New numbers while somebody waits for more: then that page as well.
        val waitsForMore = loading == StoragePages.Wanted.More && !isBehind
        val numbers = StoragePages.toAsk(before.size + if (waitsForMore && wanted == StoragePages.Wanted.All) 1 else 0, wanted)
        val mine = order.ask()
        loading = if (waitsForMore) StoragePages.Wanted.More else wanted
        problem = null
        try {
            val answers = coroutineScope { numbers.map { async { fetch(query, it) } }.awaitAll() }
            if (!order.isLast(mine)) return
            pages = before.take(numbers.first - 1) + answers
            answered = query
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!order.isLast(mine)) return
            problem = Problem(if (waitsForMore) StoragePages.Wanted.More else wanted, e)
        }
        loading = null
    }
}
