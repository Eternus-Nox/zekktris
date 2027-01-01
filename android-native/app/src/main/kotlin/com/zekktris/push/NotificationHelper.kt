package com.zekktris.push

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import com.zekktris.MainActivity
import com.zekktris.R
import com.zekktris.share.ShareShortcuts
import com.zekktris.ui.theme.ZkThemePrefs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Owns the notification channels and posts notifications.
 *
 * Since the server sends Android pushes DATA-ONLY (no `notification` block), the
 * OS never draws a banner itself — [ZekMessagingService.onMessageReceived] runs
 * in every app state and calls into here to build the visible notification. That
 * is what lets a message notification carry an inline Reply action and an
 * incoming call ring full-screen with Answer / Decline.
 */
object NotificationHelper {

    private const val NOTIFICATION_ID = 1
    private const val CALL_NOTIFICATION_ID = 4300
    private const val POKE_NOTIFICATION_ID = 4310

    /** What a message notification waits for the sender's face and its photo,
     *  each — side by side, inside the ~10 s FCM gives the whole message. */
    private const val MEDIA_TIMEOUT_MS = 4_000L

    /** Somebody has signed out here. What comes in from then on may still be
     *  theirs, until this phone is registered for the next one ([open]). */
    private const val CLOSED = "zk.push.closed"

    private fun prefs(context: Context) = context.getSharedPreferences("zk_prefs", Context.MODE_PRIVATE)

    /** None is shown any more, nor any that is up. */
    fun close(context: Context) = synchronized(this) {
        prefs(context).edit().putBoolean(CLOSED, true).apply()
        NotificationManagerCompat.from(context).cancelAll()
    }

    fun open(context: Context) = synchronized(this) { prefs(context).edit().remove(CLOSED).apply() }

    /** One can take a while to make: whoever it was for may be gone by now. */
    private fun post(context: Context, tag: String, id: Int, builder: NotificationCompat.Builder) = synchronized(this) {
        if (!prefs(context).getBoolean(CLOSED, false)) NotificationManagerCompat.from(context).notify(tag, id, builder.build())
    }

    /** Low-importance channel for the ongoing-call foreground-service notification. */
    const val CALL_CHANNEL_ID = "zk_call"

    /** High-importance channel for an INCOMING call ring (loud, heads-up, ringtone). */
    const val RING_CHANNEL_ID = "zk_ring"

    // Inline quick-reply plumbing (read back in QuickReplyReceiver).
    const val KEY_REPLY_TEXT = "zk_reply_text"
    const val ACTION_REPLY = "com.zekktris.action.REPLY"
    const val ACTION_DECLINE_CALL = "com.zekktris.action.DECLINE_CALL"
    const val ACTION_POKE_BACK = "com.zekktris.action.POKE_BACK"
    const val EXTRA_CHANNEL_ID = "zk_channel_id"
    const val EXTRA_IS_E2EE = "zk_is_e2ee"
    const val EXTRA_SHOWN_TITLE = "zk_shown_title"
    const val EXTRA_SHOWN_PLACE = "zk_shown_place"
    const val EXTRA_ANSWER_CALL_CHANNEL_ID = "answerCallChannelId"
    // A poke notification's Poke back (read back in PokeBackReceiver): what
    // to send, and what to show again if it doesn't go.
    const val EXTRA_POKE_TYPE = "zk_poke_type"
    const val EXTRA_POKE_TITLE = "zk_poke_title"
    const val EXTRA_POKE_BODY = "zk_poke_body"

    fun notificationChannelId(context: Context): String =
        context.getString(R.string.default_notification_channel_id)

    /** Idempotent — the persistent "in a call" notification channel. */
    fun ensureCallChannel(context: Context) {
        val mgr = context.getSystemService(NotificationManager::class.java) ?: return
        if (mgr.getNotificationChannel(CALL_CHANNEL_ID) != null) return
        val channel = NotificationChannel(CALL_CHANNEL_ID, "Calls", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Ongoing voice calls"
            setSound(null, null)
        }
        mgr.createNotificationChannel(channel)
    }

    /** Idempotent — the incoming-call RING channel (max importance so it heads-up
     *  and can raise a full-screen intent, with the system ringtone). */
    fun ensureRingChannel(context: Context) {
        val mgr = context.getSystemService(NotificationManager::class.java) ?: return
        if (mgr.getNotificationChannel(RING_CHANNEL_ID) != null) return
        val channel = NotificationChannel(RING_CHANNEL_ID, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Ringing voice and video calls"
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 400, 200, 400, 200, 400)
            val ring = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            setSound(ring, attrs)
        }
        mgr.createNotificationChannel(channel)
    }

    /** Idempotent — safe to call on every app start and before every post. */
    fun ensureChannel(context: Context) {
        val mgr = context.getSystemService(NotificationManager::class.java) ?: return
        val id = notificationChannelId(context)
        if (mgr.getNotificationChannel(id) != null) return
        val channel = NotificationChannel(id, "Messages", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Direct messages, mentions, and replies"
        }
        mgr.createNotificationChannel(channel)
    }

    /**
     * Post a message notification with an inline Reply action. [channelId] routes
     * a tap (and the reply) back to the right conversation; with [isE2EE] the
     * reply handler sends nothing readable there.
     *
     * [image]: the message's photo, if the push named one ([NotificationImages]);
     * [imageCount]: how many photos the message has, for its label.
     *
     * MUST be called off the main thread — it blocks briefly on the sender's
     * avatar and the photo. [ZekMessagingService.onMessageReceived] already
     * runs on a worker.
     */
    fun showMessage(
        context: Context,
        channelId: String?,
        title: String,
        body: String,
        isE2EE: Boolean,
        messageId: String? = null,
        senderId: String? = null,
        senderName: String? = null,
        senderAvatarUrl: String? = null,
        groupName: String? = null,
        image: NotificationImages.Source? = null,
        imageCount: Int = 1,
    ) {
        if (!canPost(context)) return
        ensureChannel(context)

        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            channelId?.let { putExtra("channelId", it) }
            // Deep-link target: tap scrolls to this message (iOS parity).
            messageId?.let { putExtra("messageId", it) }
        }
        val pending = PendingIntent.getActivity(
            context,
            (channelId ?: "").hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(context, notificationChannelId(context))
            .setSmallIcon(R.drawable.ic_stat_notify)
            // The viewer's theme accent, read at post time so it is the theme
            // in force now. Every push but a call or a poke ([showPoke], which
            // matches it) comes through here: DMs, mentions, friend requests,
            // streak warnings, event reminders, achievement unlocks.
            .setColor(ZkThemePrefs.accentArgb(context))
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(pending)

        // MessagingStyle — the Android counterpart to the iOS communication
        // notification. It is what makes the system treat this as a message
        // FROM A PERSON rather than an app alert: the sender's face on the
        // notification, correct grouping of a back-and-forth, and eligibility
        // for the Conversations section and bubbles.
        //
        // The conversation treatment additionally requires a matching LONG-LIVED
        // dynamic shortcut, which ShareShortcuts already publishes for recent
        // 1:1 DMs keyed by channel id — so setShortcutId lines the notification
        // up with one when it exists. When it does not (an older conversation
        // that fell out of the published set, or a guild channel), the styling
        // still applies and only the Conversations placement is lost.
        val displayName = senderName?.takeIf { it.isNotBlank() } ?: title
        // Blocking, bounded: this runs on the FCM worker thread, and a
        // notification nobody can see yet is worth a moment's wait. The face
        // and the photo load side by side, each under its own timeout, so a
        // slow server costs one of them (or both), never the notification.
        val (icon, photo) = runBlocking {
            val face = async(Dispatchers.IO) {
                senderId?.let { id ->
                    withTimeoutOrNull(MEDIA_TIMEOUT_MS) {
                        ShareShortcuts.personIcon(context, id, displayName, senderAvatarUrl)
                    }
                }
            }
            val pic = async(Dispatchers.IO) {
                image?.let { src -> withTimeoutOrNull(MEDIA_TIMEOUT_MS) { NotificationImages.prepare(context, channelId, src) } }
            }
            face.await() to pic.await()
        }
        val sender = Person.Builder()
            .setKey(senderId ?: displayName)   // stable across a rename
            .setName(displayName)
            .apply { if (icon != null) setIcon(icon) }
            .build()
        val style = NotificationCompat.MessagingStyle(
            // "You" is the local participant. Only ever rendered for messages
            // attributed to us, which this notification never carries.
            Person.Builder().setName("You").build(),
        )
        val now = System.currentTimeMillis()
        val photoUri = photo?.uri
        if (photoUri != null) {
            // Android 9+: the photo inline, as a message of its own under its
            // label ("📷 Photo", "📷 3 photos"), after the caption when there
            // is one. Without a caption the server's body IS that label (in a
            // server channel with "  ·  #channel" after it, which the
            // conversation title already says).
            val label = photoLabel(imageCount)
            val captioned = body.isNotBlank() && body != label && !body.startsWith("$label  ·  ")
            if (captioned) style.addMessage(body, now, sender)
            style.addMessage(NotificationCompat.MessagingStyle.Message(label, now, sender).setData(photo.mime, photoUri))
        } else {
            style.addMessage(body, now, sender)
            // Android 8–8.1 draw no picture in a conversation: the photo is the
            // notification's large icon there.
            if (photo != null && Build.VERSION.SDK_INT < Build.VERSION_CODES.P) builder.setLargeIcon(photo.bitmap)
        }
        // A guild channel (or group DM) names itself; a 1:1 is named by its
        // sender, so it gets no conversation title at all.
        if (!groupName.isNullOrBlank()) {
            style.conversationTitle = groupName
            style.isGroupConversation = true
        }
        builder.setStyle(style)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        channelId?.let { builder.setShortcutId(it) }

        // Inline Reply — only for a real conversation. The PendingIntent MUST be
        // mutable so the system can attach the typed RemoteInput results.
        if (channelId != null) {
            val remoteInput = RemoteInput.Builder(KEY_REPLY_TEXT).setLabel("Reply").build()
            val replyIntent = Intent(context, QuickReplyReceiver::class.java).apply {
                action = ACTION_REPLY
                putExtra(EXTRA_CHANNEL_ID, channelId)
                putExtra(EXTRA_IS_E2EE, isE2EE)
                putExtra(EXTRA_SHOWN_TITLE, title)
                putExtra(EXTRA_SHOWN_PLACE, groupName)
            }
            val replyPending = PendingIntent.getBroadcast(
                context,
                channelId.hashCode(),
                replyIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
            )
            builder.addAction(
                NotificationCompat.Action.Builder(R.drawable.ic_stat_notify, "Reply", replyPending)
                    .addRemoteInput(remoteInput)
                    .setAllowGeneratedReplies(true)
                    .build(),
            )
        }

        post(context, channelId ?: "zekktris", NOTIFICATION_ID, builder)
        // This replaced the conversation's notification. Without a photo of
        // its own (a text message, or one whose photo couldn't be had), the
        // photo the old one showed is read by nothing now: it goes, with the
        // system's read of it (NotificationImages.prepare only drops it when
        // a newer photo takes its place). After notify, so the replaced
        // notification never loses its picture while it is still up. Never
        // for a push without a conversation: null drops every photo.
        if (channelId != null && photo?.uri == null) runCatching { NotificationImages.drop(context, channelId) }
    }

    /** A photo message's label, as the server words it for the push body. */
    private fun photoLabel(count: Int) = if (count > 1) "📷 $count photos" else "📷 Photo"

    private fun pokeTag(channelId: String) = "poke-$channelId"

    /**
     * A poke from [title] in [channelId]: its own notification — tagged
     * poke-<channelId>, so a newer poke from that DM replaces it rather than
     * stacking, and opening the DM takes it down ([clearForChannel]) — with a
     * Poke back action that answers with the same [pokeType] without opening
     * the app ([PokeBackReceiver]). A tap opens the DM.
     *
     * [note]: shown instead of [body], quietly, when a Poke back from here
     * didn't go (its reason), so it can be tried again.
     */
    fun showPoke(context: Context, channelId: String, title: String, body: String, pokeType: String, note: String? = null) {
        if (!canPost(context)) return
        ensureChannel(context)
        val open = PendingIntent.getActivity(
            context,
            pokeTag(channelId).hashCode(),
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra("channelId", channelId)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val pokeBack = PendingIntent.getBroadcast(
            context,
            ("pokeback-$channelId").hashCode(),
            Intent(context, PokeBackReceiver::class.java).apply {
                action = ACTION_POKE_BACK
                putExtra(EXTRA_CHANNEL_ID, channelId)
                putExtra(EXTRA_POKE_TYPE, pokeType)
                putExtra(EXTRA_POKE_TITLE, title)
                putExtra(EXTRA_POKE_BODY, body)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = NotificationCompat.Builder(context, notificationChannelId(context))
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setColor(ZkThemePrefs.accentArgb(context))
            .setContentTitle(title)
            .setContentText(note ?: body)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_SOCIAL)
            .setContentIntent(open)
            .addAction(R.drawable.ic_stat_notify, "Poke back", pokeBack)
        if (note != null) builder.setOnlyAlertOnce(true).setSilent(true)
        post(context, pokeTag(channelId), POKE_NOTIFICATION_ID, builder)
    }

    /** Take down [channelId]'s poke notification (answered, dismissed, or
     *  Poke back tapped). */
    fun cancelPoke(context: Context, channelId: String) {
        NotificationManagerCompat.from(context).cancel(pokeTag(channelId), POKE_NOTIFICATION_ID)
    }

    /**
     * Ring an incoming call: a high-priority, ongoing notification that raises a
     * full-screen [IncomingCallActivity] (over the lock screen) and offers
     * Answer / Decline actions.
     */
    fun showIncomingCall(context: Context, channelId: String, callerName: String) {
        if (!canPost(context)) return
        ensureRingChannel(context)

        val fullScreen = Intent(context, IncomingCallActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_CHANNEL_ID, channelId)
            putExtra("callerName", callerName)
        }
        val fullScreenPending = PendingIntent.getActivity(
            context,
            ("ringfs-$channelId").hashCode(),
            fullScreen,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        // Answer → open the call screen (same as the full-screen intent).
        // MainActivity is exported, so the answer carries this install's
        // CallActionToken — without it the launch is ignored.
        val answerPending = PendingIntent.getActivity(
            context,
            ("ringans-$channelId").hashCode(),
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_ANSWER_CALL_CHANNEL_ID, channelId)
                CallActionToken.attach(context, this)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        // Decline → REST decline in the background, no UI.
        val declinePending = PendingIntent.getBroadcast(
            context,
            ("ringdec-$channelId").hashCode(),
            Intent(context, CallActionReceiver::class.java).apply {
                action = ACTION_DECLINE_CALL
                putExtra(EXTRA_CHANNEL_ID, channelId)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(context, RING_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setContentTitle(callerName)
            .setContentText("Incoming call")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setOngoing(true)
            .setAutoCancel(false)
            // An ongoing ring has no self-cancel path, so a call nobody answers
            // (caller hung up, process killed before the gateway said so) would
            // pin the notification forever. 45s matches the iOS ring timeout.
            .setTimeoutAfter(45_000)
            .setFullScreenIntent(fullScreenPending, true)
            .addAction(R.drawable.ic_stat_notify, "Decline", declinePending)
            .addAction(R.drawable.ic_stat_notify, "Answer", answerPending)
        // The theme accent, from Android 12 only. There it tints the ring's
        // icon while the action labels keep the system colours. Android 8-11
        // paints action labels in the notification colour, which would turn
        // Decline and Answer into the theme accent, and their colours carry
        // meaning. So on those versions the ring keeps the system colours.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setColor(ZkThemePrefs.accentArgb(context))
        }

        post(context, "call-$channelId", CALL_NOTIFICATION_ID, builder)
    }

    /** Dismiss the incoming-call ring for [channelId] (answered / declined / ended). */
    fun cancelIncomingCall(context: Context, channelId: String) {
        NotificationManagerCompat.from(context).cancel("call-$channelId", CALL_NOTIFICATION_ID)
    }

    /** True while the ring for [channelId] is still posted — it is ongoing and
     *  only goes away when answered, declined, ended or timed out. */
    fun isRinging(context: Context, channelId: String): Boolean {
        val mgr = context.getSystemService(NotificationManager::class.java) ?: return false
        return runCatching {
            mgr.activeNotifications.any { it.tag == "call-$channelId" && it.id == CALL_NOTIFICATION_ID }
        }.getOrDefault(false)
    }

    /**
     * Dismiss any delivered notifications for [channelId] once the user has read
     * the conversation. Notifications are tagged with the channel id, so we sweep
     * the active set and cancel every notification carrying that tag (plus our
     * own known (tag,id) as a fallback if the tag was stripped) — and its poke,
     * tagged poke-<channelId>: the DM is open, and its pending bar offers the
     * Poke back. The photos those notifications showed go with them.
     */
    fun clearForChannel(context: Context, channelId: String) {
        val mgr = context.getSystemService(NotificationManager::class.java)
        if (mgr != null) {
            runCatching {
                mgr.activeNotifications.forEach { sbn ->
                    if (sbn.tag == channelId || sbn.tag == pokeTag(channelId)) mgr.cancel(sbn.tag, sbn.id)
                }
            }
        }
        NotificationManagerCompat.from(context).cancel(channelId, NOTIFICATION_ID)
        cancelPoke(context, channelId)
        runCatching { NotificationImages.drop(context, channelId) }
    }

    private fun canPost(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
}
