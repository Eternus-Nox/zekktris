package com.zekktris.data

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.emptyPreferences
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Collections
import kotlin.concurrent.thread
import kotlin.random.Random

/** A session that ends on this device is over here at once (ApiClient.endSession).
 *  The server is told until it knows, which is no matter of whoever is signed in
 *  by then. */
class SignOutTest {
    private class MemoryDataStore : DataStore<Preferences> {
        private val state = MutableStateFlow(emptyPreferences())
        override val data: Flow<Preferences> = state
        override suspend fun updateData(transform: suspend (t: Preferences) -> Preferences): Preferences =
            transform(state.value).also { state.value = it }
    }

    private class Asked(val line: String, val headers: Map<String, String>)

    /** Signs in and renews with cookies r1, r2, …; a sign-out takes the cookie away. */
    private class Server : AutoCloseable {
        private val socket = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val asked: MutableList<Asked> = Collections.synchronizedList(mutableListOf())
        @Volatile var refreshTakes = 0L
        /** Of these, by how a request's line ends. */
        val slow = java.util.concurrent.ConcurrentHashMap<String, Long>()
        val refusing = java.util.concurrent.ConcurrentHashMap<String, Int>()
        private var given = 0

        init {
            Config.setServerOrigin("http://127.0.0.1:${socket.localPort}")
            thread(isDaemon = true) {
                while (true) {
                    val conn = runCatching { socket.accept() }.getOrNull() ?: break
                    thread(isDaemon = true) { runCatching { conn.use(::answer) } }
                }
            }
        }

        private fun answer(conn: java.net.Socket) {
            val input = conn.getInputStream().bufferedReader(Charsets.ISO_8859_1)
            val line = input.readLine().substringBefore(" HTTP/")
            val headers = generateSequence { input.readLine()?.takeIf { it.isNotEmpty() } }
                .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
            repeat(headers["content-length"]?.toInt() ?: 0) { input.read() }
            asked += Asked(line, headers)
            slow.entries.firstOrNull { line.endsWith(it.key) }?.let { Thread.sleep(it.value) }
            val nobody = line.endsWith("/auth/refresh") && "cookie" !in headers
            val status = if (nobody) 401 else refusing.entries.firstOrNull { line.endsWith(it.key) }?.value ?: 200
            val cookie = when {
                status == 401 && line.endsWith("/auth/refresh") -> "zekktris_refresh=; Max-Age=0; Path=/api/v1/auth"
                status != 200 -> null
                line.endsWith("/auth/refresh") || line.endsWith("/auth/login") -> {
                    if (line.endsWith("/auth/refresh")) Thread.sleep(refreshTakes)
                    "zekktris_refresh=r${++given}; Max-Age=2592000; Path=/api/v1/auth; HttpOnly"
                }
                line.endsWith("/auth/logout") -> "zekktris_refresh=; Max-Age=0; Path=/api/v1/auth"
                else -> null
            }
            val body = """{"accessToken":"a$given","user":{"id":"1"}}"""
            conn.getOutputStream().apply {
                write("HTTP/1.1 $status So\r\nContent-Type: application/json\r\n".toByteArray())
                if (cookie != null) write("Set-Cookie: $cookie\r\n".toByteArray())
                write("Content-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray())
                flush()
            }
        }

        fun to(path: String) = synchronized(asked) { asked.filter { it.line.endsWith(path) } }

        override fun close() = socket.close()
    }

    private val savedOrigin = Config.serverOrigin
    private val clients = mutableListOf<ApiClient>()

    @After fun tearDown() {
        clients.forEach { it.http.close() }
        Config.setServerOrigin(savedOrigin)
    }

    private fun client(disk: DataStore<Preferences>) = ApiClient(PersistentCookieStorage(disk)).also { clients += it }

    private suspend fun signIn(api: ApiClient) = assertTrue(api.login("a@example.test", "secret") is LoginResult.Success)

    @Test fun aSessionThatEndedIsGoneAfterARestartToo() = runBlocking {
        Server().use {
            val disk = MemoryDataStore()
            val api = client(disk)
            assertFalse(api.isSignedIn())
            signIn(api)
            assertTrue(api.isSignedIn())
            assertTrue(client(disk).isSignedIn())
            assertEquals(RefreshOutcome.Success, client(disk).refreshAccessToken())
            assertEquals("a1", api.endSession())
            assertFalse(api.isSignedIn())
            assertFalse(client(disk).isSignedIn())
        }
    }

    /** "Sign in instead", when a start takes long, leaves the last one's cookie where it is. */
    @Test fun aSignInEndsTheSessionThatIsThere() = runBlocking {
        Server().use { server ->
            val disk = MemoryDataStore()
            signIn(client(disk))
            val api = client(disk) // The app was started anew.
            server.refusing["/auth/login"] = 401
            assertFalse(api.login("b@example.test", "wrong") is LoginResult.Success)
            assertTrue(api.tellEnded())
            assertEquals(0, server.to("/auth/logout").size)
            server.refusing.clear()
            signIn(api)
            assertEquals(1, PersistentCookieStorage(disk).unheard().size)
            assertTrue(api.tellEnded())
            assertEquals(listOf("zekktris_refresh=r1"), server.to("/auth/logout").map { it.headers["cookie"] })
            assertTrue(api.isSignedIn())
            assertTrue(client(disk).isSignedIn())
        }
    }

    @Test fun aRenewalOnItsWayBringsNothingBack() = runBlocking {
        Server().use { server ->
            val disk = MemoryDataStore()
            val api = client(disk)
            var signedOutByServer = 0
            api.onRefreshFatal = { signedOutByServer++ }
            signIn(api)
            server.refreshTakes = 700
            api.setAccessToken(null)
            val renewal = async(Dispatchers.Default) { api.refreshAccessToken() }
            while (server.to("/auth/refresh").isEmpty()) delay(10)
            val from = System.nanoTime()
            api.endSession()
            assertTrue("waited for the answer", System.nanoTime() - from < 500_000_000)
            assertEquals(RefreshOutcome.Transient, renewal.await())
            delay(900)
            assertNull(api.accessToken)
            assertFalse(api.isSignedIn())
            assertFalse(client(disk).isSignedIn())
            assertEquals("asked again for nobody", 1, server.to("/auth/refresh").size)
            assertEquals(0, signedOutByServer)
        }
    }

    @Test fun aRenewalAtAnyMomentBringsNothingBack() = runBlocking {
        Server().use {
            val random = Random(1)
            val left = mutableListOf<String>()
            repeat(300) { round ->
                val disk = MemoryDataStore()
                val api = client(disk)
                signIn(api)
                api.setAccessToken(null)
                val start = System.nanoTime() + 1_000_000
                val renewals = List(3) {
                    val at = start + random.nextLong(3_000_000)
                    launch(Dispatchers.Default) {
                        while (System.nanoTime() < at) Thread.onSpinWait()
                        api.refreshAccessToken()
                    }
                }
                val end = start + random.nextLong(4_000_000)
                while (System.nanoTime() < end) Thread.onSpinWait()
                api.endSession()
                renewals.joinAll()
                if (api.isSignedIn() || client(disk).isSignedIn()) left += "$round"
                clients.forEach { it.http.close() }
                clients.clear()
            }
            assertEquals(emptyList<String>(), left)
        }
    }

    private fun Server.signedOutWith() = to("/auth/logout").map { it.headers["cookie"] }

    @Test fun theServerHearsOfTheOldSessionAndTheNewOneStays() = runBlocking {
        Server().use { server ->
            val disk = MemoryDataStore()
            val api = client(disk)
            signIn(api)
            val token = api.endSession()!!
            signIn(api) // The next one.
            api.leaveCalls(token, voice = "7", stage = "8")
            assertTrue(api.tellEnded())
            assertEquals(
                listOf("DELETE /api/v1/channels/7/voice" to "Bearer a1", "POST /api/v1/channels/8/stage/leave" to "Bearer a1"),
                server.asked.filter { "/channels/" in it.line }.map { it.line to it.headers["authorization"] },
            )
            assertEquals(listOf("zekktris_refresh=r1"), server.signedOutWith())
            assertEquals("a2", api.accessToken)
            assertEquals("r2", PersistentCookieStorage(disk).session())
        }
    }

    @Test fun theServerIsToldUntilItKnows() = runBlocking {
        val disk = MemoryDataStore()
        Server().use { server ->
            val api = client(disk)
            signIn(api)
            server.refusing["/auth/logout"] = 502
            api.endSession()
            assertFalse(api.tellEnded())
            signIn(api)
            api.endSession()
            // The app was closed in between, and the next one is at another server.
            val next = client(disk)
            val here = Config.serverOrigin
            Config.setServerOrigin("http://127.0.0.1:1")
            assertFalse(next.tellEnded())
            server.refusing.clear()
            assertTrue(next.tellEnded())
            Config.setServerOrigin(here)
            assertEquals(setOf("zekktris_refresh=r1", "zekktris_refresh=r2"), server.signedOutWith().takeLast(2).toSet())
            val told = server.asked.size
            assertTrue(next.tellEnded())
            assertTrue(client(disk).tellEnded())
            assertEquals("told again", told, server.asked.size)
        }
    }

    @Test fun aServerThatCantBeReachedIsToldLater() = runBlocking {
        val disk = MemoryDataStore()
        val server = Server()
        signIn(client(disk))
        server.close()
        val api = client(disk)
        api.endSession()
        assertFalse(api.isSignedIn())
        assertFalse(api.tellEnded())
        assertEquals(listOf("r1"), PersistentCookieStorage(disk).unheard().map { it.cookie })
    }

    @Test fun forNobodyTheServerIsntAsked() = runBlocking {
        Server().use { server ->
            val api = client(MemoryDataStore())
            assertEquals(RefreshOutcome.Fatal, api.refreshAccessToken())
            assertNull(api.endSession())
            assertTrue(api.tellEnded())
            assertEquals(0, server.asked.size)
        }
    }

    @Test fun anAnswerFromBeforeReachesNobody() = runBlocking {
        Server().use { server ->
            val api = client(MemoryDataStore())
            signIn(api)
            server.slow["/guilds"] = 400
            val late = async(Dispatchers.Default) { runCatching { api.listGuilds() } }
            while (server.to("/guilds").isEmpty()) delay(10)
            api.endSession()
            signIn(api) // The next one.
            assertTrue(late.await().exceptionOrNull() is java.io.IOException)
        }
    }

    @Test fun aRenewalOnItsWayDoesntReplaceTheNextOne() = runBlocking {
        Server().use { server ->
            val disk = MemoryDataStore()
            val api = client(disk)
            signIn(api)
            server.refreshTakes = 500
            api.setAccessToken(null)
            val renewal = async(Dispatchers.Default) { api.refreshAccessToken() }
            while (server.to("/auth/refresh").isEmpty()) delay(10)
            signIn(api) // Without a sign-out before ("Sign in instead").
            val (token, cookie) = api.accessToken to PersistentCookieStorage(disk).session()
            renewal.await()
            delay(700)
            assertEquals(token, api.accessToken)
            assertEquals(cookie, PersistentCookieStorage(disk).session())
            assertEquals("r" + token!!.drop(1), cookie)
        }
    }

    /** The server takes the cookie back with it: what is left is none. */
    @Test fun aSessionTheServerEndedIsOverHere() = runBlocking {
        Server().use { server ->
            val disk = MemoryDataStore()
            val api = client(disk)
            signIn(api)
            api.setAccessToken(null)
            server.refusing["/auth/refresh"] = 401
            assertEquals(RefreshOutcome.Fatal, api.refreshAccessToken())
            assertFalse(api.isSignedIn())
            val asked = server.asked.size
            assertEquals(RefreshOutcome.Fatal, client(disk).refreshAccessToken())
            api.endSession()
            assertTrue(api.tellEnded())
            assertEquals("asked again", asked, server.asked.size)
        }
    }

    @Test fun onlyTheServersOwnWordEndsASession() = runBlocking {
        Server().use { server ->
            val api = client(MemoryDataStore())
            var signedOutByServer = 0
            api.onRefreshFatal = { signedOutByServer++ }
            signIn(api)
            api.setAccessToken(null)
            server.refusing["/auth/refresh"] = 403 // Something on the way.
            assertEquals(RefreshOutcome.Transient, api.refreshAccessToken())
            assertTrue(api.isSignedIn())
            assertEquals(0, signedOutByServer)
            server.refusing["/auth/refresh"] = 401
            val again = client(MemoryDataStore()).also { signIn(it); it.setAccessToken(null) }
            assertEquals(RefreshOutcome.Fatal, again.refreshAccessToken())
        }
    }
}
