package com.zekktris.data

import com.zekktris.data.model.PublicUser
import com.zekktris.data.model.SelfUser
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ProfileChangeTest {
    private fun change(user: String) = ProfileChange.from(Json.parseToJsonElement("""{"user":$user}"""))!!

    private val ann = PublicUser(
        id = "1", username = "ann", displayName = "Ann", avatarUrl = "/cdn/1/a.webp", bannerUrl = "/cdn/1/b.webp",
        bio = "hello", status = "online", customStatus = "busy", customStatusEmoji = "x",
        customStatusExpiresAt = "2030-01-01T00:00:00Z", tagLabel = "ZK", staffColor = "#ff0000", isBot = true,
    )

    @Test fun `everything that is seen of a profile is taken over`() {
        val now = change(
            """{"id":"1","username":"ann2","display_name":"Ann B","avatar_url":"/cdn/2/a.webp","banner_url":"/cdn/2/b.webp",
               "bio":"hi","custom_status":"free","custom_status_emoji":"y","custom_status_expires_at":null,"status":"idle"}""",
        ).applyTo(ann)
        assertEquals(
            ann.copy(
                username = "ann2", displayName = "Ann B", avatarUrl = "/cdn/2/a.webp", bannerUrl = "/cdn/2/b.webp",
                bio = "hi", customStatus = "free", customStatusEmoji = "y", customStatusExpiresAt = null, status = "idle",
            ),
            now,
        )
    }

    @Test fun `a null clears, and what an older server leaves out stays`() {
        val now = change("""{"id":"1","username":"ann","display_name":"Ann","avatar_url":null,"bio":null,"custom_status":null,"status":"online"}""")
            .applyTo(ann)
        assertNull(now.avatarUrl)
        assertNull(now.bio)
        assertNull(now.customStatus)
        assertEquals("/cdn/1/b.webp", now.bannerUrl)
        assertEquals("x", now.customStatusEmoji)
        assertEquals("ZK", now.tagLabel)
    }

    @Test fun `our own picture follows another device, our status does not`() {
        val me = SelfUser(
            id = "1", username = "ann", displayName = "Ann", avatarUrl = "/cdn/1/a.webp",
            status = "invisible", customStatus = "busy", customStatusEmoji = "x",
        )
        val now = change(
            """{"id":"1","username":"ann","display_name":"Ann","avatar_url":"/cdn/2/a.webp","banner_url":"/cdn/2/b.webp",
               "bio":null,"custom_status":null,"custom_status_emoji":null,"status":"offline"}""",
        ).applyTo(me)
        assertEquals(me.copy(avatarUrl = "/cdn/2/a.webp", bannerUrl = "/cdn/2/b.webp"), now)
    }

    @Test fun `a field nobody has typed in follows another device, what was typed stays`() {
        assertEquals("Ann B", followSaved(typed = "Ann", before = "Ann", saved = "Ann B"))
        assertEquals("Ann B", followSaved(typed = "Ann ", before = "Ann", saved = "Ann B"))
        assertEquals("", followSaved(typed = "hello", before = "hello", saved = ""))
        assertEquals("Annie", followSaved(typed = "Annie", before = "Ann", saved = "Ann B"))
        // Saved here, as the server writes it, and while the typing went on.
        assertEquals("Annie", followSaved(typed = "annie", before = "Ann", saved = "Annie"))
        assertEquals("Annie ", followSaved(typed = "Annie ", before = "Ann", saved = "Annie"))
        assertEquals("Annie!", followSaved(typed = "Annie!", before = "Ann", saved = "Annie"))
    }

    @Test fun `something else is no profile`() {
        for (event in listOf("null", "[]", "{}", """{"user":null}""", """{"user":{"username":"ann"}}""")) {
            assertNull(ProfileChange.from(Json.parseToJsonElement(event)))
        }
        assertNull(ProfileChange.from(null))
    }
}
