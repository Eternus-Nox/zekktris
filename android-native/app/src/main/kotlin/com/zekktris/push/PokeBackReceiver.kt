package com.zekktris.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.zekktris.ZekApp
import com.zekktris.data.Pokes
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Handles the "Poke back" action on a poke notification: pokes the sender
 * back with the same variant, in the background, without opening the app —
 * which answers their poke here and on every other device (the server
 * resolves it). Works in a process the broadcast just woke, like
 * [QuickReplyReceiver]: the request refreshes its own session.
 *
 * The notification goes as soon as the action is tapped — the tap is the
 * answer. If the poke doesn't go (the rate limit, a block, no network), it
 * comes back, quietly, saying why, so it can be tried again.
 */
class PokeBackReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != NotificationHelper.ACTION_POKE_BACK) return
        val channelId = intent.getStringExtra(NotificationHelper.EXTRA_CHANNEL_ID) ?: return
        val pokeType = intent.getStringExtra(NotificationHelper.EXTRA_POKE_TYPE) ?: "poke"
        val title = intent.getStringExtra(NotificationHelper.EXTRA_POKE_TITLE) ?: "Zekktris"
        val body = intent.getStringExtra(NotificationHelper.EXTRA_POKE_BODY)
            ?: Pokes.variant(pokeType).let { "${it.emoji} ${it.verb}" }
        NotificationHelper.cancelPoke(context, channelId)
        val app = context.applicationContext as? ZekApp ?: return
        val pending = goAsync()
        // null = it went; otherwise why it didn't.
        val settled = CompletableDeferred<String?>()
        runCatching { app.store.pokeBackFromNotification(channelId, pokeType) { settled.complete(it) } }
            .onFailure { settled.complete("Couldn't poke back.") }
        app.appScope.launch {
            try {
                // Hold the process until the poke has gone, but stop WAITING
                // well inside the ~10 s a broadcast gets; an unfinished poke
                // carries on unattended on appScope.
                val failure = withTimeoutOrNull(POKE_WAIT_MS) { settled.await() }
                if (settled.isCompleted && failure != null) {
                    // A binder call that can throw (a dying system server, an
                    // OEM SecurityException). appScope has no handler, so a
                    // throw here would take the process down from a background
                    // broadcast: the note is best-effort.
                    runCatching { NotificationHelper.showPoke(context, channelId, title, body, pokeType, note = failure) }
                }
            } finally {
                // Always: an unfinished goAsync() is reported as an ANR.
                pending.finish()
            }
        }
    }

    private companion object {
        const val POKE_WAIT_MS = 8_000L
    }
}
