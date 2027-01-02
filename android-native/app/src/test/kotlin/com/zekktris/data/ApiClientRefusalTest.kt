package com.zekktris.data

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.emptyPreferences
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Collections
import kotlin.concurrent.thread

/**
 * The family, email-confirmation, channel and picture calls against a canned
 * server on the loopback address (ApiClient.kt). The client is built with
 * expectSuccess=false, so these writes used to return normally whatever the
 * server answered: Parental Controls never heard why an accept failed, and a
 * refused channel move, override or delete looked as if it had worked.
 */
class ApiClientRefusalTest {
    private class MemoryDataStore : DataStore<Preferences> {
        private val state = MutableStateFlow(emptyPreferences())
        override val data: Flow<Preferences> = state
        override suspend fun updateData(transform: suspend (t: Preferences) -> Preferences): Preferences =
            transform(state.value).also { state.value = it }
    }

    /** Answers every request with the same response, and notes each request
     *  line and body. */
    private class CannedServer(
        status: Int,
        body: String,
        contentType: String = "application/json",
    ) : AutoCloseable {
        private val socket = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val origin = "http://127.0.0.1:${socket.localPort}"
        val requests: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val bodies: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val apps: MutableList<String> = Collections.synchronizedList(mutableListOf())

        init {
            val bytes = body.toByteArray(Charsets.UTF_8)
            val head = "HTTP/1.1 $status Canned\r\nContent-Type: $contentType\r\n" +
                "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
            thread(isDaemon = true) {
                while (true) {
                    val conn = runCatching { socket.accept() }.getOrNull() ?: break
                    conn.use { c ->
                        val input = c.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                        val requestLine = input.readLine() ?: return@use
                        var length = 0
                        var chunked = false
                        while (true) {
                            val line = input.readLine() ?: break
                            if (line.isEmpty()) break
                            val name = line.substringBefore(':').trim()
                            val value = line.substringAfter(':').trim()
                            if (name.equals("Content-Length", ignoreCase = true)) length = value.toInt()
                            if (name.equals("X-Zekktris-App", ignoreCase = true)) apps += value
                            if (name.equals("Transfer-Encoding", ignoreCase = true) && value.equals("chunked", ignoreCase = true)) chunked = true
                        }
                        // Take the whole body before answering, so closing the
                        // socket can't reset a request still being written.
                        val sent = StringBuilder()
                        if (chunked) {
                            while (true) {
                                val size = input.readLine()?.trim()?.toIntOrNull(16) ?: break
                                if (size == 0) {
                                    input.readLine()
                                    break
                                }
                                repeat(size) { sent.append(input.read().toChar()) }
                                input.readLine()
                            }
                        } else {
                            repeat(length) { sent.append(input.read().toChar()) }
                        }
                        bodies += sent.toString()
                        requests += requestLine.substringBefore(" HTTP/")
                        c.getOutputStream().apply {
                            write(head.toByteArray(Charsets.ISO_8859_1))
                            write(bytes)
                            flush()
                        }
                    }
                }
            }
        }

        override fun close() = socket.close()
    }

    private val savedOrigin = Config.serverOrigin
    private val clients = mutableListOf<ApiClient>()

    @After fun tearDown() {
        clients.forEach { it.http.close() }
        Config.setServerOrigin(savedOrigin)
    }

    private fun clientFor(server: CannedServer): ApiClient {
        Config.setServerOrigin(server.origin)
        return ApiClient(PersistentCookieStorage(MemoryDataStore()), app = "android/5.0.8").also {
            it.setAccessToken("test-access-token")
            clients += it
        }
    }

    private suspend fun refusal(call: suspend () -> Unit): ApiException {
        try {
            call()
        } catch (e: ApiException) {
            return e
        }
        fail("the server's refusal never reached the caller")
        throw AssertionError()
    }

    private fun envelope(code: String, message: String) = """{"error":{"code":"$code","message":"$message"}}"""

    @Test fun anAcceptRefusedForAnUnconfirmedAddressSaysSo() = runBlocking {
        CannedServer(403, envelope("EMAIL_NOT_VERIFIED", "Verify your email address first, then accept the request.")).use { server ->
            val api = clientFor(server)
            val e = refusal { api.familyAcceptChild("42") }
            assertEquals(403, e.status)
            assertEquals("EMAIL_NOT_VERIFIED", e.code)
            assertEquals("Verify your email address first, then accept the request.", e.message)
            assertEquals(FamilyOutcome.ConfirmEmailFirst, FamilyOutcome.of(e))
            assertEquals("POST /api/v1/family/child-requests/42/accept", server.requests.first())
        }
    }

    @Test fun theAppSaysWhatItIsToOurServerAlone() = runBlocking {
        CannedServer(200, """{"ok":true}""").use { server ->
            val api = clientFor(server)
            api.familyAcceptChild("42")
            assertEquals(listOf("android/5.0.8"), server.apps)
            // A picture comes from wherever its address says.
            api.fetchBytes(server.origin + "/picture.png")
            assertEquals(2, server.requests.size)
            assertEquals(1, server.apps.size)
        }
    }

    @Test fun aServerThatIsTooNewIsHeardOfOnce() = runBlocking {
        suspend fun said(body: String): List<UpdateNeeded> = CannedServer(426, body).use { server ->
            val heard = mutableListOf<UpdateNeeded>()
            val api = clientFor(server).also { it.onUpdateNeeded = { update -> heard += update } }
            assertEquals(426, refusal { api.familyAcceptChild("42") }.status)
            heard
        }
        assertEquals(
            listOf(UpdateNeeded("Please update.", "https://chat.example/get")),
            said("""{"error":{"code":"UPDATE_REQUIRED","message":"Please update.","details":{"url":"https://chat.example/get"}}}"""),
        )
        // A page is opened only if nobody on the way can exchange it.
        for (page in listOf("http://chat.example", "intent://x", "file:///sdcard", "")) {
            assertEquals(
                listOf(UpdateNeeded("This version of the app is too old for your server.", null)),
                said("""{"error":{"code":"UPDATE_REQUIRED","details":{"url":"$page"}}}"""),
            )
        }
        assertEquals(emptyList<UpdateNeeded>(), said(envelope("FORBIDDEN", "No.")))
    }

    @Test fun anAcceptedAcceptReturns() = runBlocking {
        CannedServer(200, """{"ok":true}""").use { server ->
            val api = clientFor(server)
            api.familyAcceptChild("42")
            assertEquals("POST /api/v1/family/child-requests/42/accept", server.requests.first())
        }
    }

    @Test fun everyFamilyWriteCarriesTheServersReason() = runBlocking {
        CannedServer(400, envelope("BAD_REQUEST", "That account already has the maximum of 2 guardians")).use { server ->
            val api = clientFor(server)
            val writes = listOf<Pair<String, suspend () -> Unit>>(
                Pair("POST /api/v1/family/links", suspend { api.familyRequestLink("kid") }),
                Pair("DELETE /api/v1/family/links/7", suspend { api.familyRemoveLink("7") }),
                Pair("POST /api/v1/family/links/8/accept", suspend { api.familyAcceptLink("8") }),
                Pair("POST /api/v1/family/request-parent", suspend { api.familyRequestParent("guardian@example.test") }),
                Pair("POST /api/v1/family/child-requests/9/accept", suspend { api.familyAcceptChild("9") }),
            )
            for ((request, write) in writes) {
                val e = refusal(write)
                assertEquals(request, 400, e.status)
                assertEquals(request, "That account already has the maximum of 2 guardians", e.message)
                assertEquals(request, server.requests.last())
            }
        }
    }

    @Test fun aRefusalWithoutTheEnvelopeStillReadsAsOne() = runBlocking {
        // A proxy's error page, not the server's.
        CannedServer(502, "<html>Bad Gateway</html>", contentType = "text/html").use { server ->
            val api = clientFor(server)
            val e = refusal { api.familyRemoveLink("7") }
            assertEquals(502, e.status)
            assertEquals(FamilyOutcome.FAILED, e.message)
        }
    }

    @Test fun aResendIsSentOrRefusedWithTheServersReason() = runBlocking {
        CannedServer(200, """{"ok":true}""").use { server ->
            val api = clientFor(server)
            api.resendVerificationEmail()
            assertEquals("POST /api/v1/auth/resend-verification", server.requests.first())
        }
        CannedServer(400, envelope("BAD_REQUEST", "Your email address is already confirmed.")).use { server ->
            val e = refusal { clientFor(server).resendVerificationEmail() }
            assertEquals(400, e.status)
            assertEquals("Your email address is already confirmed.", e.message)
        }
        CannedServer(429, envelope("RATE_LIMITED", "Too many requests")).use { server ->
            val e = refusal { clientFor(server).resendVerificationEmail() }
            assertEquals(EmailVerification.TOO_SOON, EmailVerification.resendResult(e).message)
        }
    }

    @Test fun aReportNamesThePersonAndSaysWhenItIsRefused() = runBlocking {
        CannedServer(201, """{"report":{}}""").use { server ->
            clientFor(server).reportUser("5", "42", "spam", "Sends links")
            assertEquals("POST /api/v1/guilds/5/reports", server.requests.single())
            assertEquals("""{"targetType":"user","targetUserId":"42","reason":"spam","details":"Sends links"}""", server.bodies.single())
        }
        CannedServer(429, envelope("RATE_LIMITED", "Too many requests")).use { server ->
            assertEquals("Too many requests", refusal { clientFor(server).reportUser("5", "42", "spam", "") }.message)
        }
    }

    /** … so that the list of chats is asked for anew, and the next try goes
     *  encrypted. */
    @Test fun newsOfAChatsEncryptionIsHeardOf() = runBlocking {
        val message = "This conversation is encrypted now. Open it again, then send."
        val news = listOf(""","details":{"reason":"encrypted"}""", ""","details":{"supervisionRestricted":"e2ee"}""")
        val others = listOf(""","details":{"reason":"blocked"}""", ""","details":{"supervisionRestricted":"voice"}""", "")
        for ((details, heard) in news.map { it to 1 } + others.map { it to 0 }) {
            var times = 0
            CannedServer(403, """{"error":{"code":"FORBIDDEN","message":"$message"$details}}""").use { server ->
                val api = clientFor(server).also { it.onEncryptionNews = { times++ } }
                assertEquals(message, refusal { api.sendMessage("7", "hello", "nonce", null) }.message)
                val part = ApiClient.UploadFilePart("a.jpg", "image/jpeg", ByteArray(3))
                refusal { api.sendMessageMultipart("7", "", "nonce", null, listOf(part)) }
            }
            assertEquals(details, 2 * heard, times)
        }
    }

    @Test fun aChannelSaysWhichServerItIsIn() = runBlocking {
        CannedServer(200, """{"channel":{"id":"5","type":"thread","guildId":"7","parentId":"6","name":"plans"}}""").use { server ->
            val channel = clientFor(server).channel("5")
            assertEquals("7", channel.guildId)
            assertTrue(channel.isThread)
            assertEquals("GET /api/v1/channels/5", server.requests.single())
        }
        // Closed to them, or gone: not asked for again, unlike one the line lost.
        CannedServer(404, envelope("NOT_FOUND", "Channel not found")).use { server ->
            val api = clientFor(server)
            assertEquals(404, refusal { api.channel("5") }.status)
        }
    }

    @Test fun aRefusedChannelOrderSaysSo() = runBlocking {
        val order = listOf(Triple("7", 0, null as kotlinx.serialization.json.JsonElement?))
        CannedServer(403, envelope("MISSING_PERMISSIONS", "Missing required permissions")).use { server ->
            val e = refusal { clientFor(server).reorderChannels("5", order) }
            assertEquals(403, e.status)
            assertEquals("Missing required permissions", e.message)
            assertEquals("PATCH /api/v1/guilds/5/channels/positions", server.requests.first())
        }
        CannedServer(200, """{"channels":[{"id":"7","type":"guild_text","position":0}]}""").use { server ->
            assertEquals(listOf("7"), clientFor(server).reorderChannels("5", order).map { it.id })
            assertEquals(1, server.requests.size)
        }
    }

    @Test fun aRefusedOverrideOrChannelDeleteSaysSo() = runBlocking {
        val writes: List<Pair<String, suspend (ApiClient) -> Unit>> = listOf(
            "PUT /api/v1/channels/9/permissions/3" to { c -> c.setChannelPermission("9", "3", "role", "1024", "0") },
            "DELETE /api/v1/channels/9/permissions/3?type=role" to { c -> c.deleteChannelPermission("9", "3", "role") },
            "DELETE /api/v1/channels/9" to { c -> c.deleteChannel("9") },
        )
        for ((line, write) in writes) {
            CannedServer(403, envelope("MISSING_PERMISSIONS", "Missing required permissions")).use { server ->
                val e = refusal { write(clientFor(server)) }
                assertEquals(403, e.status)
                assertEquals("Missing required permissions", e.message)
                assertEquals(line, server.requests.first())
            }
            CannedServer(204, "").use { server ->
                write(clientFor(server))
                assertEquals(1, server.requests.size)
            }
        }
    }

    @Test fun aPictureGoesUpByteForByteAndARefusalSaysWhy() = runBlocking {
        val gif = "GIF89a".toByteArray() + ByteArray(5_000) { (it * 31).toByte() }
        val sends: List<Pair<String, suspend (ApiClient) -> Unit>> = listOf(
            "POST /api/v1/users/@me/avatar" to { c -> c.uploadMyAvatar("picture.gif", "image/gif", gif) },
            "POST /api/v1/users/@me/banner" to { c -> c.uploadMyBanner("picture.gif", "image/gif", gif) },
            "POST /api/v1/guilds/5/icon" to { c -> c.uploadGuildIcon("5", "picture.gif", "image/gif", gif) },
            "POST /api/v1/guilds/5/banner" to { c -> c.uploadGuildBanner("5", "picture.gif", "image/gif", gif) },
        )
        for ((line, send) in sends) {
            CannedServer(400, envelope("BAD_REQUEST", "That animation is too long. Try a shorter one.")).use { server ->
                val e = refusal { send(clientFor(server)) }
                assertEquals(400, e.status)
                assertEquals("That animation is too long. Try a shorter one.", e.message)
                assertEquals(line, server.requests.single())
                val body = server.bodies.single()
                for (part in listOf("name=\"file\"", "filename=\"picture.gif\"", "Content-Type: image/gif", String(gif, Charsets.ISO_8859_1))) {
                    assertTrue(line, part in body)
                }
            }
        }
    }

    @Test fun whetherConfirmationIsRequiredIsReadOrUnknown() = runBlocking {
        CannedServer(200, """{"required":true}""").use { server ->
            assertEquals(true, clientFor(server).emailVerificationRequired())
            assertEquals("GET /api/v1/auth/email-verification-required", server.requests.first())
        }
        CannedServer(200, """{"required":false}""").use { server ->
            assertEquals(false, clientFor(server).emailVerificationRequired())
        }
        // An older server without the route, and answers that aren't a yes or no.
        CannedServer(404, envelope("NOT_FOUND", "Not found")).use { server ->
            assertNull(clientFor(server).emailVerificationRequired())
        }
        CannedServer(200, """{"required":"yes"}""").use { server ->
            assertNull(clientFor(server).emailVerificationRequired())
        }
        CannedServer(200, "not json", contentType = "text/plain").use { server ->
            assertNull(clientFor(server).emailVerificationRequired())
        }
    }
}
