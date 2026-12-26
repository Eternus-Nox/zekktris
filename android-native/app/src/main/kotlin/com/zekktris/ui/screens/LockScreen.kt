package com.zekktris.ui.screens

import android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN
import androidx.activity.ComponentDialog
import androidx.activity.addCallback
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCompositionContext
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import com.zekktris.R
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkTheme

/**
 * The lock, in a window of its own: sheets, dialogs and the photo viewer are
 * windows too, and stood above a lock that was only part of the page. They stay
 * as they are underneath, with what was typed in them. Asks for the fingerprint
 * or PIN when it comes ([onUnlock] opens by itself if there is neither any
 * more). Back leaves the app: [onLeave].
 */
@Composable
fun LockWindow(onUnlock: () -> Unit, onLeave: () -> Unit) {
    val context = LocalContext.current
    val page = rememberCompositionContext()
    val unlock by rememberUpdatedState(onUnlock)
    val leave by rememberUpdatedState(onLeave)
    DisposableEffect(context) {
        // The app's own theme: it fills the screen, and is dark from its first frame.
        val lock = ComponentDialog(context, R.style.Theme_Zekktris)
        lock.onBackPressedDispatcher.addCallback { leave() }
        lock.setContentView(ComposeView(context).apply {
            setParentCompositionContext(page)
            setContent { LockScreen { unlock() } }
        })
        lock.window?.run {
            WindowCompat.setDecorFitsSystemWindows(this, false)
            setWindowAnimations(0)
            setSoftInputMode(SOFT_INPUT_STATE_ALWAYS_HIDDEN)
        }
        lock.show()
        onDispose { lock.dismiss() }
    }
    LaunchedEffect(Unit) { unlock() }
}

/** What stands on the lock. Opaque: what is behind it can't be seen or touched. */
@Composable
fun LockScreen(onUnlock: () -> Unit) {
    val p = ZkTheme.palette
    Box(
        Modifier.fillMaxSize().background(p.bg0).clickable(enabled = false) {},
        contentAlignment = Alignment.Center,
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Icon(Icons.Filled.Lock, null, tint = p.accent, modifier = Modifier.size(46.dp))
            Text("Zekktris is locked", color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 18.sp)
            Text(
                "Unlock with your fingerprint, face, or device PIN.",
                color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp, textAlign = TextAlign.Center,
                modifier = Modifier.padding(horizontal = 40.dp),
            )
            Text(
                "Unlock", color = Color.White, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 15.sp,
                modifier = Modifier.padding(top = 8.dp).clip(RoundedCornerShape(12.dp)).background(p.accent).clickable(onClick = onUnlock).padding(horizontal = 28.dp, vertical = 12.dp),
            )
        }
    }
}
