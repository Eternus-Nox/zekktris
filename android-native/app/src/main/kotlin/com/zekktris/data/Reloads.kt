package com.zekktris.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Loads something again whenever it may have changed, one request at a time:
 * all who ask while one is on its way share the next. The screen shows changes
 * of our own before the server has them, so what was asked for before such a
 * change was through may be older than the screen, and isn't shown. All of it
 * on one thread.
 */
class Reloads<T : Any>(
    private val scope: CoroutineScope,
    private val load: suspend () -> T?,
    private val show: (T) -> Unit,
) {
    private val loading = Mutex()
    private val saving = Mutex()

    /** Waits for the one that is on its way. */
    private var next: Deferred<T?>? = null

    /** Changes of our own: on their way, and through. */
    private var pending = 0
    private var through = 0

    /** What the server has, while some are on their way. */
    private var saved: T? = null

    val isSaving get() = pending > 0

    /** Shows what there is now. Null if it couldn't be loaded, or if a change of our own came in between. */
    suspend fun reload(): T? {
        // Lazy: on the main thread it would begin before it is the [next] one.
        val shared = next ?: scope.async(start = CoroutineStart.LAZY) {
            loading.withLock {
                next = null
                val before = through
                load()?.takeIf { pending == 0 && through == before }?.also(show)
            }
        }.also { next = it }
        return shared.await()
    }

    /**
     * Sends a change of our own, one after the other: each was made on top of
     * the last. The screen, which had [before], shows it already; when the last
     * one on its way fails, what the server has is shown again. A [reload] has
     * to follow.
     */
    suspend fun <R> save(before: T?, change: (T) -> T, send: suspend () -> R): R {
        if (pending == 0) saved = before
        pending++
        try {
            return saving.withLock { send().also { saved = saved?.let(change) } }
        } catch (e: Exception) {
            if (pending == 1) saved?.let(show)
            throw e
        } finally {
            pending--
            through++
        }
    }
}
