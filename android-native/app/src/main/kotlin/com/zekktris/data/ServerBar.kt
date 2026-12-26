package com.zekktris.data

import com.zekktris.data.model.ServerBar
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable

/*
 * The server bar: the order of the servers, and the folders some of them are
 * in. Both are the account's, on all its devices (iOS ServerBar.swift, web
 * lib/guildOrder.ts and lib/railMoves.ts).
 */

/** A change is a bar with null for the part that stays. */
val ServerBar.isEmpty: Boolean get() = guildOrder == null && guildFolders == null

fun ServerBar.changedBy(change: ServerBar) =
    ServerBar(change.guildOrder ?: guildOrder, change.guildFolders ?: guildFolders)

/** Without the parts that are the same in [other]. */
fun ServerBar.without(other: ServerBar) =
    ServerBar(guildOrder.takeIf { it != other.guildOrder }, guildFolders.takeIf { it != other.guildFolders })

/** A server, or the heading of a folder, whose servers follow it. */
data class ServerBarRow(
    val id: String,
    val isFolder: Boolean = false,
    /** The folder a server is in. */
    val folder: String? = null,
)

/** As a list. [servers]: all there are. Those the order doesn't know come
 *  last. A folder stands where its first server does, with all of them in its
 *  own order. */
fun ServerBar.rows(servers: List<String>): List<ServerBarRow> {
    val all = servers.toSet()
    val folderOf = guildFolders.orEmpty().flatMap { f -> f.guildIds.map { it to f } }.toMap()
    val rows = mutableListOf<ServerBarRow>()
    val shown = mutableSetOf<String>()
    for (id in guildOrder.orEmpty().filter { it in all } + servers) {
        if (id in shown) continue
        val folder = folderOf[id]
        val together = folder?.guildIds?.filter { it in all && folderOf[it] == folder } ?: listOf(id)
        if (folder != null) rows += ServerBarRow(folder.id, isFolder = true)
        rows += together.map { ServerBarRow(it, folder = folder?.id) }
        shown += together
    }
    return rows
}

/**
 * These rows after dragging one of them: to before the row that is at [to] now.
 *
 * Between two servers of a folder, or below its heading, a server is in that
 * folder; at its end only if it was before. A folder takes its servers along,
 * and never goes into another one.
 */
fun List<ServerBarRow>.moving(from: Int, to: Int): List<ServerBarRow> {
    val row = this[from]
    val block = if (row.isFolder) listOf(row) + drop(from + 1).takeWhile { it.folder == row.id } else listOf(row)
    val rest = take(from) + drop(from + block.size)
    var place = minOf(if (to <= from) to else maxOf(from, to - block.size), rest.size)
    if (row.isFolder) {
        while (place < rest.size && rest[place].folder != null) place++
        return rest.take(place) + block + rest.drop(place)
    }
    val above = rest.getOrNull(place - 1)
    val folder = if (above?.isFolder == true) above.id else above?.folder
    val stays = above?.isFolder == true || row.folder == folder || (place < rest.size && rest[place].folder == folder)
    return rest.take(place) + row.copy(folder = folder.takeIf { stays }) + rest.drop(place)
}

/** What is different with the servers as in [rows]. A folder goes with its last server. */
fun ServerBar.changeTo(rows: List<ServerBarRow>): ServerBar {
    val servers = rows.filterNot { it.isFolder }
    val ids = servers.map { it.id }
    val shown = ids.toSet()
    val folders = guildFolders.orEmpty().map { f ->
        // One that isn't shown (it was left) stays, behind the others.
        f.copy(guildIds = servers.filter { it.folder == f.id }.map { it.id } + f.guildIds.filterNot { it in shown })
    }.filter { it.guildIds.isNotEmpty() }
    return ServerBar(
        guildOrder = ids.takeIf { it != guildOrder?.filter { id -> id in shown } },
        guildFolders = folders.takeIf { it != guildFolders.orEmpty() },
    )
}

/** What was changed of the server bar on this device and isn't the account's
 *  yet, as it is kept. */
@Serializable
data class UnsavedServerBar(
    val change: ServerBar = ServerBar(),
    /** Parts that were sent and got no answer: the account may have them. */
    val unanswered: List<ServerBar> = emptyList(),
)

/**
 * Brings what was changed here to the account. Until then it is shown instead
 * of what the account has, so no answer to something older makes the bar jump
 * back, and goes to the server one request at a time. All of it on one thread.
 */
class ServerBarSaver(
    private val scope: CoroutineScope,
    kept: UnsavedServerBar,
    private val keep: (UnsavedServerBar) -> Unit,
    /** Gets one part at a time. */
    private val send: suspend (ServerBar) -> Outcome,
) {
    sealed interface Outcome {
        data object Saved : Outcome
        /** What the account has is shown again. */
        data class Refused(val reason: String) : Outcome
        /** It waits for the next time there is a connection. */
        data object NotReached : Outcome
    }

    var kept = kept
        private set(value) {
            if (value == field) return
            field = value
            if (!stopped) keep(value)
        }
    val unsaved: ServerBar get() = kept.change
    private var saving: CompletableDeferred<String?>? = null
    private var stopped = false

    /** Makes a change, and sends it with whatever still waits. Gives the
     *  server's reason if it refused something. */
    fun save(change: ServerBar = ServerBar()): CompletableDeferred<String?> {
        kept = kept.copy(change = unsaved.changedBy(change))
        saving?.let { return it }
        val now = CompletableDeferred<String?>()
        saving = now
        scope.launch { sendAll(now) }
        return now
    }

    private suspend fun sendAll(now: CompletableDeferred<String?>) {
        var reason: String? = null
        try {
            while (!unsaved.isEmpty) {
                val part = unsaved.guildOrder?.let { ServerBar(guildOrder = it) } ?: ServerBar(guildFolders = unsaved.guildFolders)
                val outcome = send(part)
                if (outcome == Outcome.NotReached) {
                    kept = kept.copy(unanswered = (kept.unanswered - part + part).takeLast(20))
                    break
                }
                // Changed again meanwhile: that is what goes next.
                val rest = unsaved.without(part)
                if (outcome is Outcome.Refused && rest != unsaved) reason = outcome.reason
                kept = UnsavedServerBar(rest, kept.unanswered.filter { (it.guildOrder == null) != (part.guildOrder == null) })
            }
        } finally {
            saving = null
            now.complete(reason)
        }
    }

    /** The account's bar was changed. Elsewhere, that is later than what waits
     *  here. But it can be a change from here coming back: the one on its way,
     *  or an older one whose answer was lost. */
    fun follow(change: ServerBar) {
        if (saving != null) return
        val elsewhere = kept.unanswered.fold(change) { news, sent -> news.without(sent) }
        val waiting = unsaved.without(change)
        kept = kept.copy(change = ServerBar(
            waiting.guildOrder.takeIf { elsewhere.guildOrder == null },
            waiting.guildFolders.takeIf { elsewhere.guildFolders == null },
        ))
    }

    /** Whoever it was for is signed out. */
    fun stop() {
        stopped = true
        kept = UnsavedServerBar()
    }
}
