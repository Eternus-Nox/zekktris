package com.zekktris.data

import com.zekktris.data.model.PublicUser
import com.zekktris.data.model.SelfUser
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** What a field for editing a profile shows once what is [saved] has changed
 *  under it: that, unless something else has been typed over what was there
 *  [before]. The server saves "ann" as "Ann", which is nothing else. */
fun followSaved(typed: String, before: String, saved: String): String =
    if (typed.trim() == before || typed.equals(saved, ignoreCase = true)) saved else typed

/** A changed profile, as USER_UPDATE carries it: snake_case, under `user`. What
 *  the server doesn't send (an older one leaves the banner out) stays as it is;
 *  a null clears. */
class ProfileChange private constructor(val userId: String, private val fields: JsonObject) {
    private fun sent(key: String): String? = (fields[key] as? JsonPrimitive)?.contentOrNull
    private fun sent(key: String, old: String?): String? = if (key in fields) sent(key) else old

    fun applyTo(user: PublicUser): PublicUser = user.copy(
        username = sent("username") ?: user.username,
        displayName = sent("display_name") ?: user.displayName,
        avatarUrl = sent("avatar_url", user.avatarUrl),
        bannerUrl = sent("banner_url", user.bannerUrl),
        bio = sent("bio", user.bio),
        customStatus = sent("custom_status", user.customStatus),
        customStatusEmoji = sent("custom_status_emoji", user.customStatusEmoji),
        customStatusExpiresAt = sent("custom_status_expires_at", user.customStatusExpiresAt),
        status = sent("status") ?: user.status,
    )

    /** Ourselves, changed on another device. The event is written for others: an
     *  invisible person's status isn't in it, so ours is left alone. */
    fun applyTo(me: SelfUser): SelfUser = me.copy(
        username = sent("username") ?: me.username,
        displayName = sent("display_name") ?: me.displayName,
        avatarUrl = sent("avatar_url", me.avatarUrl),
        bannerUrl = sent("banner_url", me.bannerUrl),
        bio = sent("bio", me.bio),
    )

    companion object {
        fun from(event: JsonElement?): ProfileChange? {
            val user = (event as? JsonObject)?.get("user") as? JsonObject ?: return null
            val id = (user["id"] as? JsonPrimitive)?.contentOrNull ?: return null
            return ProfileChange(id, user)
        }
    }
}
