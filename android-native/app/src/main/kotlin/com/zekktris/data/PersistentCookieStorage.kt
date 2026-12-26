package com.zekktris.data

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import io.ktor.client.plugins.cookies.AcceptAllCookiesStorage
import io.ktor.client.plugins.cookies.CookiesStorage
import io.ktor.http.Cookie
import io.ktor.http.CookieEncoding
import io.ktor.http.Url
import io.ktor.util.date.GMTDate
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

// A Ktor CookiesStorage that persists to DataStore so the httpOnly
// `zekktris_refresh` cookie survives app restarts. Without this the refresh
// endpoint 401s on relaunch and the user is forced to re-login.
//
// In-memory matching/expiry is delegated to Ktor's AcceptAllCookiesStorage; we
// snapshot its cookies for our host to disk after every mutation, and re-seed it
// on first use.
class PersistentCookieStorage(
    private val ds: DataStore<Preferences>,
) : CookiesStorage {

    @Volatile private var delegate = AcceptAllCookiesStorage()
    private val json = Json { ignoreUnknownKeys = true }
    private val mutex = Mutex()
    @Volatile private var loaded = false

    @Serializable
    private data class Stored(
        val name: String,
        val value: String,
        val domain: String,
        val path: String,
        val expiresMs: Long? = null,
    )

    /** A session that ended here without the server knowing of it. After
     *  [until] it is over there by itself. */
    @Serializable
    data class Ended(val cookie: String, val server: String, val until: Long)

    @Volatile private var unheard = emptyList<Ended>()

    private suspend fun ensureLoaded() {
        if (loaded) return
        mutex.withLock {
            if (loaded) return
            // A corrupt prefs file or disk-full makes DataStore's flow throw; if
            // that reached Ktor's cookie pipeline it would break EVERY request.
            // Degrade to a fresh (empty) jar instead.
            val saved = ds.data.catch { emit(emptyPreferences()) }.first()
            val now = System.currentTimeMillis()
            unheard = saved[ENDED]?.let { runCatching { json.decodeFromString<List<Ended>>(it) }.getOrNull() }
                .orEmpty().filter { it.until > now }
            val raw = saved[KEY]
            if (raw != null) {
                runCatching { json.decodeFromString<List<Stored>>(raw) }.getOrNull()?.forEach { s ->
                    if (s.expiresMs == null || s.expiresMs > now) {
                        val cookie = Cookie(
                            name = s.name,
                            value = s.value,
                            encoding = CookieEncoding.RAW,
                            domain = s.domain,
                            path = s.path,
                            expires = s.expiresMs?.let { GMTDate(it) },
                        )
                        delegate.addCookie(Url("${scheme()}://${s.domain}${s.path}"), cookie)
                    }
                }
            }
            loaded = true
        }
    }

    override suspend fun get(requestUrl: Url): List<Cookie> {
        ensureLoaded()
        return delegate.get(requestUrl)
    }

    override suspend fun addCookie(requestUrl: Url, cookie: Cookie) {
        ensureLoaded()
        mutex.withLock {
            delegate.addCookie(requestUrl, cookie)
            persist()
        }
    }

    /** The cookie this device stays signed in with. */
    suspend fun session(): String? {
        ensureLoaded()
        return current()
    }

    /** (An empty one is the server's way to take it back.) */
    private suspend fun current(): String? =
        delegate.get(refreshUrl()).firstOrNull { it.name == SESSION }?.value?.takeIf { it.isNotEmpty() }

    /** Forget them all, here and on the disk. What [session] was is [unheard] from then on. */
    suspend fun forget() {
        ensureLoaded()
        mutex.withLock {
            current()?.let(::noteEnded)
            delegate = AcceptAllCookiesStorage()
            runCatching { ds.edit { it.remove(KEY); keepUnheard(it) } }
        }
    }

    /** [session] was [cookie] until somebody signed in over it. */
    suspend fun replaced(cookie: String) = mutex.withLock {
        noteEnded(cookie)
        runCatching { ds.edit { keepUnheard(it) } }
    }

    private fun noteEnded(cookie: String) {
        unheard += Ended(cookie, Config.API_BASE_URL, System.currentTimeMillis() + SESSION_LIFE_MS)
    }

    suspend fun unheard(): List<Ended> {
        ensureLoaded()
        return unheard
    }

    /** The server knows of [ended] now. */
    suspend fun heard(ended: Ended) {
        mutex.withLock {
            unheard -= ended
            runCatching { ds.edit { keepUnheard(it) } }
        }
    }

    private fun keepUnheard(prefs: MutablePreferences) {
        if (unheard.isEmpty()) prefs.remove(ENDED) else prefs[ENDED] = json.encodeToString(unheard)
    }

    private suspend fun persist() {
        // get() filters out expired/deleted cookies, so a logout (Max-Age=0)
        // cookie is naturally dropped from what we write to disk.
        val cookies = delegate.get(refreshUrl())
        val stored = cookies.map { c ->
            // zekktris_refresh is set via Max-Age (no Expires), so derive expiry
            // from maxAge when Expires is absent — else it persists as a
            // never-expiring session cookie. Guard >0 (0/null = unset).
            val ma = c.maxAge
            val expiresMs = c.expires?.timestamp
                ?: if (ma != null && ma > 0) System.currentTimeMillis() + ma * 1000L else null
            Stored(
                name = c.name,
                value = c.value,
                domain = (c.domain ?: Config.host).trimStart('.').lowercase(),
                path = c.path ?: "/",
                expiresMs = expiresMs,
            )
        }
        // A failed persist (e.g. disk-full) must not abort the request that just
        // succeeded server-side (login would report failure though the session
        // was issued). Best-effort only.
        runCatching { ds.edit { it[KEY] = json.encodeToString(stored) } }
    }

    override fun close() = delegate.close()

    private fun refreshUrl() = Url(Config.API_BASE_URL + "/auth/refresh")

    /** The current server's scheme — a home-network server may be plain http. */
    private fun scheme() = if (Config.serverOrigin.startsWith("http://")) "http" else "https"

    companion object {
        /** As the server calls it (apps/api/src/auth/cookies.ts). */
        const val SESSION = "zekktris_refresh"
        private const val SESSION_LIFE_MS = 30L * 24 * 60 * 60 * 1000
        private val KEY = stringPreferencesKey("cookie_jar")
        private val ENDED = stringPreferencesKey("ended_sessions")
    }
}
