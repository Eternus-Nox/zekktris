package com.zekktris.push

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.zekktris.ZekApp
import com.zekktris.data.Pokes
import kotlinx.coroutines.runBlocking

/**
 * FCM entry point. The server sends Android pushes DATA-ONLY, so this runs for
 * every message in every app state (foreground, background, killed) — the OS no
 * longer draws banners itself. We render the notification here, which is what
 * makes inline quick-reply, the full-screen call ring, and on-device E2EE
 * preview decryption possible.
 */
class ZekMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        (applicationContext as? ZekApp)?.push?.onNewToken(token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val app = applicationContext as? ZekApp
        // Nobody's (see also [NotificationHelper.close]).
        if (app != null && !runBlocking { app.api.isSignedIn() }) return
        val data = message.data
        val store = app?.store
        // Settings' "Messages & mentions" / "Incoming calls" switches. Data-only
        // pushes mean the OS draws nothing on its own, so this is the ONLY place
        // those toggles can be honoured — without the read they're write-only.
        val prefs = applicationContext.getSharedPreferences("zk_prefs", MODE_PRIVATE)

        // Incoming call → ring full-screen (Answer / Decline). Skip when the app
        // is already foregrounded: the gateway rings a connected client in-app,
        // and a second full-screen ring on top would double up.
        if (data["kind"] == "call") {
            val channelId = data["channelId"] ?: return
            data["declineToken"]?.let { store?.ringCame(channelId, it) }
            if (store?.isForeground == true) return
            if (!prefs.getBoolean("zk.notifyCalls", true)) return
            val callerName = data["callerName"] ?: data["title"] ?: "Incoming call"
            NotificationHelper.showIncomingCall(applicationContext, channelId, callerName)
            return
        }

        val channelId = data["channelId"]

        // A poke (data.pokeEmoji): its own notification with a Poke back
        // action, tagged poke-<channelId> ([NotificationHelper.showPoke]).
        // Servers before 2026-12-08 send no channelId with it, only the tag.
        // A poke without either falls through to the plain notification below.
        data["pokeEmoji"]?.let { emoji ->
            val pokeChannel = channelId ?: data["tag"]?.removePrefix("poke-")
                ?.takeIf { it.isNotEmpty() && it.all(Char::isDigit) }
            if (pokeChannel != null) {
                // The app on screen has the banner and the pokes strip for it
                // (gateway POKE): a notification as well would say it twice.
                if (store?.isForeground == true) return
                val variant = Pokes.variant(
                    data["pokeType"] ?: Pokes.VARIANTS.firstOrNull { it.emoji == emoji }?.type,
                )
                // Older servers' body is the emoji alone, which read as nothing
                // on a lock screen: say what happened.
                val body = data["body"]?.takeIf { it.isNotBlank() && it != emoji } ?: "$emoji ${variant.verb}"
                NotificationHelper.showPoke(
                    applicationContext, pokeChannel, data["title"] ?: "Zekktris", body, variant.type,
                )
                return
            }
        }

        // A push for the conversation the user is LOOKING AT: sync it into the
        // open view and skip the banner — the message paints in place instead.
        if (channelId != null && store?.onPushForChannel(channelId) == true) return

        // Gated AFTER the open-channel sync above: muting banners must not also
        // stop the conversation the user is reading from updating live.
        //
        // Scoped to kind=="message" (DMs, mentions, streak warnings, event
        // reminders) because that is what the "Messages & mentions" switch says
        // it controls. As a catch-all for "not a call" it also silenced pokes and
        // friend requests, which the server sends with no `kind` at all.
        if (data["kind"] == "message" && !prefs.getBoolean("zk.notifyMessages", true)) return

        val title = message.notification?.title ?: data["title"] ?: "Zekktris"
        // E2EE preview: if the push carried ciphertext and we hold the channel
        // key, decrypt on-device so the banner shows the real text instead of
        // "Encrypted message"; otherwise fall back to the server-sent body.
        val decrypted = data["e2ee"]?.let { cipher ->
            if (channelId != null) store?.decryptPushPreview(channelId, cipher) else null
        }
        val body = decrypted ?: message.notification?.body ?: data["body"].orEmpty()
        val isE2EE = data["isE2EE"] == "true"

        // Sender identity for the MessagingStyle conversation notification —
        // only on a push whose title already NAMES the sender (iOS applies the
        // same rule). A hidden-preview push ("New message") must not put a
        // name or a face to a message the recipient chose not to preview, and
        // servers before 2026-12-08 still sent authorId / authorName with one.
        val senderName = data["authorName"]?.takeIf { it.isNotBlank() && it == title }
        val senderId = data["authorId"]?.takeIf { senderName != null }
        // The message's photo, on the same condition: a plaintext image's
        // address (imageUrl), or on an E2EE DM whose previews are on, its
        // ENCRYPTED thumbnail (e2eeImageUrl), decrypted here in memory with the
        // DM key. No key on this device: the text alone.
        val plainImage = data["imageUrl"]?.takeIf { it.isNotBlank() }
        val encryptedImage = data["e2eeImageUrl"]?.takeIf { it.isNotBlank() }
        val image = when {
            senderName == null -> null
            plainImage != null -> NotificationImages.Source.Plain(plainImage)
            encryptedImage != null && channelId != null && store != null ->
                NotificationImages.Source.Encrypted { store.decryptPushImage(channelId, encryptedImage) }
            else -> null
        }

        // messageId (when the server push carries it, same field iOS reads from
        // userInfo) lets a tap deep-link to the exact message.
        NotificationHelper.showMessage(
            applicationContext,
            channelId,
            title,
            body,
            isE2EE,
            data["messageId"],
            senderId = senderId,
            senderName = senderName,
            senderAvatarUrl = data["senderAvatar"].takeIf { senderName != null },
            groupName = data["groupName"],
            image = image,
            imageCount = data["imageCount"]?.toIntOrNull()?.coerceAtLeast(1) ?: 1,
        )
    }
}
