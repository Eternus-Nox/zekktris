package com.zekktris

import android.Manifest
import android.app.KeyguardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.content.Context
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.zekktris.ui.components.AppLockAuth
import com.zekktris.ui.components.AppLockState
import com.zekktris.ui.screens.LockScreen
import com.zekktris.ui.screens.LockWindow
import com.zekktris.ui.theme.AppLockController
import com.zekktris.ui.theme.LocalAppLock
import com.zekktris.ui.RootScreen
import com.zekktris.ui.theme.LocalThemeController
import com.zekktris.ui.theme.ThemeController
import com.zekktris.ui.theme.ZkTheme

/**
 * Single-Activity host (Compose owns navigation), mirroring the iOS app's
 * single-scene structure. The [AppStore] lives on the [ZekApp] Application so it
 * survives configuration changes and backgrounding.
 */
class MainActivity : FragmentActivity() {

    // Result is ignored: if the user declines, pushes simply won't show — the
    // app is fully usable either way. We only ask once per the OS policy.
    private val requestNotificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    // Set when a lock-screen call answer needs the keyguard dismissed; consumed
    // in onResume (see handleNotificationIntent).
    private var pendingKeyguardDismiss = false

    private val lock by viewModels<AppLockState>()

    // What was shared into this window ([PendingShare.id]).
    private var shareId: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val store = (application as ZekApp).store
        // A cold launch starts behind the app lock when it's on (below). Tell
        // the store now, before the first frame: it doesn't ack under the lock.
        // (Turned in the background, the window is built anew on the way back.)
        if (lock.wasAway) lock.isLocked = true
        store.onAppLockChanged(lock.isLocked)
        maybeRequestNotificationPermission()
        shareId = savedInstanceState?.getString("share")
        // What the window was opened with has been seen to when it is only built
        // anew (the phone was turned, or the system had taken the window down in
        // the background), or opened again from the list of recent apps: a share
        // that has been sent would be in the text box again.
        val isNew = savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0
        if (isNew && !handleShareIntent(intent, store)) handleNotificationIntent(intent, store)
        setContent {
            val prefs = remember { getSharedPreferences("zk_prefs", Context.MODE_PRIVATE) }
            var themeId by remember { mutableStateOf(prefs.getString("zk.theme", "default") ?: "default") }
            val controller = ThemeController(themeId) { next ->
                prefs.edit().putString("zk.theme", next).apply()
                themeId = next
            }
            var hideTags by remember { mutableStateOf(prefs.getBoolean("zk.hideClanTags", false)) }
            val hideTagsController = com.zekktris.ui.theme.HideTagsController(hideTags) { on ->
                prefs.edit().putBoolean("zk.hideClanTags", on).apply()
                hideTags = on
            }

            // ── Biometric app lock ──────────────────────────────────────────
            val activity = this@MainActivity
            var appLockEnabled by remember { mutableStateOf(prefs.getBoolean("zk.appLock", false)) }
            // The device-credential (PIN) UI can briefly background us; while a
            // prompt is up, don't treat the ON_STOP as "the user left" — else a
            // successful PIN unlock would immediately re-lock on the ON_START.
            var authInProgress by remember { mutableStateOf(false) }
            val lockSupported = remember { AppLockAuth.canAuthenticate(activity) }
            val lifecycleOwner = LocalLifecycleOwner.current
            DisposableEffect(lifecycleOwner, appLockEnabled) {
                val obs = LifecycleEventObserver { _, event ->
                    when (event) {
                        Lifecycle.Event.ON_STOP -> if (appLockEnabled && !authInProgress && !isChangingConfigurations) lock.wasAway = true
                        Lifecycle.Event.ON_START -> {
                            // Straight to the store too, not on the next frame:
                            // onAppForeground's catch-up acks must see the lock.
                            if (appLockEnabled && lock.wasAway) { lock.isLocked = true; store.onAppLockChanged(true) }
                            lock.wasAway = false
                        }
                        else -> {}
                    }
                }
                lifecycleOwner.lifecycle.addObserver(obs)
                onDispose { lifecycleOwner.lifecycle.removeObserver(obs) }
            }
            // Every other change (unlock, the escape hatch, turning it off):
            // the store acks the open conversation once it's on screen.
            // It is read HERE, while composing, so that a change re-runs
            // this scope: a read inside the SideEffect isn't tracked, and the
            // lock screen's read sits in ZkTheme's content lambda, a scope of
            // its own. Without it an unlock never reached the store, which
            // then stayed locked and acked nothing.
            val locked = lock.isLocked
            SideEffect { store.onAppLockChanged(locked) }
            val appLock = AppLockController(
                isLocked = locked,
                enabled = appLockEnabled,
                supported = lockSupported,
                setEnabled = { on ->
                    if (on) {
                        // Verify a biometric/credential works BEFORE arming the lock.
                        authInProgress = true
                        AppLockAuth.authenticate(activity, "Enable app lock", "Confirm to turn on the app lock") { ok ->
                            authInProgress = false
                            if (ok) { prefs.edit().putBoolean("zk.appLock", true).apply(); appLockEnabled = true }
                        }
                    } else {
                        prefs.edit().putBoolean("zk.appLock", false).apply(); appLockEnabled = false; lock.isLocked = false
                    }
                },
                unlock = {
                    when {
                        authInProgress -> {}  // a prompt is already up — ignore re-taps
                        !AppLockAuth.canAuthenticate(activity) -> lock.isLocked = false  // escape hatch: never trap the user
                        else -> {
                            authInProgress = true
                            AppLockAuth.authenticate(activity, "Unlock Zekktris", null) { ok ->
                                authInProgress = false
                                if (ok) lock.isLocked = false
                            }
                        }
                    }
                },
            )

            CompositionLocalProvider(
                LocalThemeController provides controller,
                com.zekktris.ui.theme.LocalHideTags provides hideTagsController,
                LocalAppLock provides appLock,
            ) {
                ZkTheme(themeId = themeId) {
                    Box(Modifier.fillMaxSize()) {
                        RootScreen(store)
                        if (locked) {
                            // On the page as well: that is covered a moment earlier.
                            LockScreen(appLock.unlock)
                            LockWindow(appLock.unlock, onLeave = { moveTaskToBack(true) })
                        }
                    }
                }
            }
        }
    }

    // The app is single-top; a notification tap — or a share from another app —
    // while already running arrives here.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val store = (application as ZekApp).store
        if (!handleShareIntent(intent, store)) handleNotificationIntent(intent, store)
    }

    // Foreground/background transitions: force a gateway reconnect + REST
    // re-sync on every return (the background socket is often silently dead),
    // and gate the open-channel poll off while backgrounded.
    override fun onStart() {
        super.onStart()
        (application as ZekApp).store.onAppForeground()
        // Retry a device-token registration that failed earlier (offline at
        // sign-in, Play Services not ready) — otherwise one unlucky attempt
        // leaves this device with zero push for the life of the install.
        (application as ZekApp).push.onAppForeground()
    }

    override fun onStop() {
        super.onStop()
        (application as ZekApp).store.onAppBackground(changingConfigurations = isChangingConfigurations)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("share", shareId)
    }

    override fun onDestroy() {
        super.onDestroy()
        if (isFinishing) shareId?.let((application as ZekApp).store::dropShare)
    }

    // Every touch / key the activity dispatches: the person is using this
    // device (multi-device presence — AppStore.noteInteraction).
    override fun onUserInteraction() {
        super.onUserInteraction()
        (application as ZekApp).store.noteInteraction()
    }

    override fun onResume() {
        super.onResume()
        if (!pendingKeyguardDismiss) return
        pendingKeyguardDismiss = false
        val km = getSystemService(KeyguardManager::class.java)
        if (km == null) { clearLockScreenVisibility(); return }
        km.requestDismissKeyguard(
            this,
            object : KeyguardManager.KeyguardDismissCallback() {
                // EVERY outcome has to drop lock-screen visibility again. Clearing
                // it on success alone left the activity keyguard-visible for its
                // whole lifetime whenever the user backed out of the bouncer, got
                // the PIN wrong, or the request was refused — so re-locking the
                // phone mid-call put every DM on the lock screen.
                override fun onDismissSucceeded() = clearLockScreenVisibility()
                override fun onDismissCancelled() = clearLockScreenVisibility()
                override fun onDismissError() = clearLockScreenVisibility()
            },
        )
    }

    /** Revoke the lock-screen exemption granted for a call hand-off. */
    private fun clearLockScreenVisibility() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(false)
            setTurnScreenOn(false)
        }
    }

    /**
     * Something was shared INTO Zekktris from another app's share sheet.
     *
     * When the user picked one of our Sharing Shortcuts (a recent DM) the system
     * tags the intent with [Intent.EXTRA_SHORTCUT_ID] — our DM channel id — and
     * the payload goes straight to that conversation. Picking plain "Zekktris"
     * instead leaves it null, and [AppStore.handleShare] parks the payload for
     * whichever conversation the user opens next rather than discarding it.
     *
     * Returns true when this intent WAS a share, so the caller skips the
     * notification-deep-link path.
     */
    private fun handleShareIntent(intent: Intent?, store: AppStore): Boolean {
        if (intent == null) return false
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) return false

        val shortcutId = intent.getStringExtra(Intent.EXTRA_SHORTCUT_ID)
        // EXTRA_TEXT is a CharSequence, not necessarily a String — getStringExtra
        // returns null for a styled (Spanned) share, which is most browsers.
        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        val uris: List<android.net.Uri> = if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
            androidx.core.content.IntentCompat
                .getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, android.net.Uri::class.java)
                ?.filterNotNull()
                ?: emptyList()
        } else {
            listOfNotNull(
                androidx.core.content.IntentCompat
                    .getParcelableExtra(intent, Intent.EXTRA_STREAM, android.net.Uri::class.java),
            )
        }.filter {
            // Not a path, or an address of our own ("0@…" in front of it would
            // be a user's number): another app could have a file of ours sent
            // to somebody that way.
            it.scheme == android.content.ContentResolver.SCHEME_CONTENT &&
                it.authority?.substringAfterLast('@')?.startsWith(packageName) == false
        }

        if (text.isNullOrBlank() && uris.isEmpty()) return true
        val share = PendingShare(shortcutId, text, uris.map { it.toString() })
        shareId = share.id
        store.handleShare(share)
        return true
    }

    private fun handleNotificationIntent(intent: Intent?, store: AppStore) {
        if (intent == null) return
        // Answering a call from the ring notification's "Answer" action: join the
        // call (the pending-voice flow requests the mic) and clear the ring.
        intent.getStringExtra(com.zekktris.push.NotificationHelper.EXTRA_ANSWER_CALL_CHANNEL_ID)?.let { cid ->
            val token = intent.getStringExtra(com.zekktris.push.CallActionToken.EXTRA)
            // Consume it. The launch intent outlives every Activity recreation
            // (rotation, dark-mode flip, split-screen), so leaving the extra in
            // place re-joins a call the user already hung up on the next config
            // change.
            intent.removeExtra(com.zekktris.push.NotificationHelper.EXTRA_ANSWER_CALL_CHANNEL_ID)
            intent.removeExtra(com.zekktris.push.CallActionToken.EXTRA)
            setIntent(intent)
            // This activity is exported, so any installed app can send this
            // extra. Only our own ring's Answer action carries the install's
            // token, and only a ring that is still up can be answered — anything
            // else would join a call (mic open) nobody asked to join.
            if (!com.zekktris.push.CallActionToken.matches(this, token) ||
                !com.zekktris.push.NotificationHelper.isRinging(this, cid)
            ) return
            // Answering hands off from the showWhenLocked ring activity to HERE,
            // which is not lock-screen visible: without showing over the keyguard
            // and then asking to dismiss it, the user is left on the lock screen
            // while the call joins invisibly behind it. Scoped to this branch —
            // a permanently showWhenLocked MainActivity would put every DM on the
            // lock screen for anyone who taps a message notification.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                setShowWhenLocked(true)
                setTurnScreenOn(true)
            }
            // requestDismissKeyguard needs an already-visible activity, and this
            // runs from onCreate on the cold-start answer path — issuing it here
            // is exactly the case that errors out. Defer to onResume.
            pendingKeyguardDismiss = true
            com.zekktris.push.NotificationHelper.cancelIncomingCall(this, cid)
            store.answerCallChannel(cid)
            return
        }
        val channelId = intent.getStringExtra("channelId") ?: return
        val messageId = intent.getStringExtra("messageId")
        intent.removeExtra("channelId")
        intent.removeExtra("messageId")
        setIntent(intent)
        store.openFromNotification(channelId, messageId)
    }

    private fun maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            requestNotificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}
