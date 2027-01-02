package com.zekktris.ui.screens

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.setValue
import com.zekktris.AppStore
import com.zekktris.data.AnswerOrder
import com.zekktris.data.ApiException
import com.zekktris.data.StorageFileQuery
import com.zekktris.data.StorageItem
import com.zekktris.data.StorageList
import com.zekktris.data.StorageListing
import com.zekktris.data.StorageMeter
import com.zekktris.data.StorageOverview
import com.zekktris.data.StoragePages
import com.zekktris.data.StorageSide
import com.zekktris.data.StorageText
import com.zekktris.data.StorageWeight
import com.zekktris.data.StorageWeightQuery
import com.zekktris.data.StorageWeights
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal typealias WeightList = StorageList<StorageWeightQuery, StorageWeight, StorageWeights>
internal typealias FileList = StorageList<StorageFileQuery, StorageItem, StorageListing>

/** The server's own sentence, if it is one. */
internal fun Exception.reason(): String = (this as? ApiException)?.message ?: "The server can't be reached."

/** Admin > Storage: what the page has loaded, and what somebody does with it. */
internal class StorageDesk(private val store: AppStore, private val scope: CoroutineScope) {
    enum class Part { Servers, Users, Files }

    /** What became of something. */
    data class News(val text: String, val isBad: Boolean)

    var part by mutableStateOf(Part.Servers)
    val meter = StorageMeter()
    val servers = weights(StorageSide.Servers)
    val users = weights(StorageSide.Users)
    val files = FileList(StorageFileQuery()) { query, page ->
        meter.noting { store.adminCall { adminStorageItems(query, page) } }
    }
    var disk by mutableStateOf<StorageOverview.OnDisk?>(null)
        private set
    var diskProblem by mutableStateOf<String?>(null)
        private set

    /** Being compressed or deleted right now. */
    var busy by mutableStateOf(emptySet<String>())
        private set
    var isSweeping by mutableStateOf(false)
        private set
    var news by mutableStateOf<News?>(null)

    /** An older server only knows the files. */
    var knowsOwners by mutableStateOf(true)
        private set
    private val diskOrder = AnswerOrder()

    val shownPart: Part get() = if (knowsOwners) part else Part.Files
    val isMeasuring: Boolean get() = meter.status?.measuring == true
    val isFirstTime: Boolean get() = isMeasuring && meter.status?.measuredAt == null

    private fun weights(of: StorageSide) = WeightList(StorageWeightQuery(of)) { query, page ->
        meter.noting { store.adminCall { adminStorageWeights(query, page) } }
    }

    // ── Loading ──

    fun load(list: StorageList<*, *, *>, wanted: StoragePages.Wanted) {
        scope.launch { fill(list, wanted) }
    }

    private suspend fun fill(list: StorageList<*, *, *>, wanted: StoragePages.Wanted) {
        list.load(wanted)
        if (list !== files && (list.problem?.error as? ApiException)?.status == 404) knowsOwners = false
    }

    suspend fun loadShown() = fill(
        when (shownPart) {
            Part.Servers -> servers
            Part.Users -> users
            Part.Files -> files
        },
        StoragePages.Wanted.All,
    )

    fun loadDisk() {
        val mine = diskOrder.ask()
        diskProblem = null
        scope.launch {
            try {
                val answer = meter.noting { store.adminCall { adminStorage() } }
                if (!diskOrder.take(mine)) return@launch
                disk = answer.storage.onDisk
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (diskOrder.isLast(mine)) diskProblem = e.reason()
            }
        }
    }

    /** Everything on the page. */
    fun tryAgain() {
        scope.launch { loadAgain() }
    }

    private suspend fun loadAgain() {
        loadDisk()
        loadShown()
    }

    /** Looks at a list in another way. */
    fun <Q : Any> show(list: StorageList<Q, *, *>, query: Q) {
        if (query == list.query) return
        list.query = query
        load(list, StoragePages.Wanted.All)
    }

    fun showFiles(row: StorageWeight, side: StorageSide) {
        // (Loaded when the part changes.)
        files.query = files.query.allOf(StorageFileQuery.Owner(side, row.id, row.name))
        part = Part.Files
    }

    // ── Measuring ──

    fun measureAgain() {
        meter.say(measuring = true)
        scope.launch {
            try {
                store.adminCall { adminMeasureStorage() }
                // An answer from before it began may have come meanwhile.
                meter.say(measuring = true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                meter.say(measuring = false)
                news = News(e.reason(), isBad = true)
            }
        }
    }

    /** Asks every three seconds whether the new numbers are there. */
    suspend fun watchMeasuring() {
        while (isMeasuring) {
            delay(3_000)
            try {
                meter.noting { store.adminCall { adminStorageWeights(StorageWeightQuery(StorageSide.Servers), 1) } }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // The next one may do better.
            }
        }
    }

    // ── Files ──

    /** [work] answers what to say about it. (A file stays marked as busy until
     *  the list without it is there.) */
    private suspend fun run(work: suspend () -> String) {
        try {
            news = News(work(), isBad = false)
            loadAgain()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            news = News(e.reason(), isBad = true)
            // It came into use since, or is gone: show that.
            if ((e as? ApiException)?.status in listOf(404, 409)) loadAgain()
        }
    }

    private fun work(item: StorageItem, work: suspend () -> String) {
        if (item.id in busy) return
        busy += item.id
        scope.launch {
            run(work)
            busy -= item.id
        }
    }

    fun compress(item: StorageItem) = work(item) {
        StorageText.compressed(store.adminCall { adminCompressStorageItem(item.id) })
    }

    fun delete(item: StorageItem) = work(item) {
        store.adminCall { adminDeleteStorageItem(item.id, shownUnused = !item.referenced) }
        "File deleted"
    }

    fun cleanUpUnused() {
        if (isSweeping) return
        isSweeping = true
        scope.launch {
            run { "Removed ${StorageText.counted(store.adminCall { adminStorageGc() }.deleted, "unused file")}" }
            isSweeping = false
        }
    }
}

/** What is still shown after the phone was turned. */
internal fun deskSaver(store: AppStore, scope: CoroutineScope) = listSaver<StorageDesk, String>(
    save = { desk -> listOf(desk.part.name) + desk.files.query.owner?.let { listOf(it.of.name, it.id, it.name) }.orEmpty() },
    restore = { kept ->
        StorageDesk(store, scope).apply {
            part = StorageDesk.Part.valueOf(kept[0])
            if (kept.size > 1) files.query = StorageFileQuery(StorageFileQuery.Owner(StorageSide.valueOf(kept[1]), kept[2], kept[3]))
        }
    },
)
