package com.zekktris.data

import com.zekktris.AppState
import com.zekktris.data.model.Permissions

/**
 * Who finds "Copy Channel ID", "Copy Category ID" and "Copy Server ID" in the
 * menus: the server's owner, its administrators, and the admins of the whole
 * instance. They connect bots and other programs; an id is no secret, it is only
 * of no use to most. The website's is in apps/web/src/lib/channelRights.ts.
 *
 * [rights]: what the server says this person may do there. Null from an older
 * server, or as long as its channels aren't loaded.
 */
fun mayCopyIds(ownerId: String?, userId: String?, isInstanceAdmin: Boolean, rights: String?): Boolean =
    userId != null && (isInstanceAdmin || ownerId == userId || Permissions.has(Permissions.parse(rights), Permissions.ADMINISTRATOR))

fun AppState.mayCopyIds(guildId: String): Boolean =
    mayCopyIds(guilds.find { it.id == guildId }?.ownerId, me?.id, me?.isAdmin == true, guildRights[guildId])
