package com.zekktris.ui.components

import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.sp
import com.zekktris.AppStore
import com.zekktris.data.EmailVerification
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkStatus

/**
 * One "Resend verification email" action (Parental Controls and Settings):
 * one send at a time, then what came of it. [busy] covers the request in
 * flight; [result] is the last answer, kept until the next send.
 */
@Stable
class ResendVerificationState(private val store: AppStore) {
    var busy by mutableStateOf(false)
        private set
    var result by mutableStateOf<EmailVerification.ResendResult?>(null)
        private set

    /** The action's label, which says so while the request is out. */
    val label: String get() = if (busy) "Sending…" else "Resend verification email"

    fun send() {
        if (busy) return
        busy = true
        result = null
        store.resendVerificationEmail { r ->
            busy = false
            result = r
        }
    }
}

@Composable
fun rememberResendVerification(store: AppStore): ResendVerificationState =
    remember(store) { ResendVerificationState(store) }

/** The last answer under the action: green when it went out, red otherwise. */
@Composable
fun ResendVerificationResult(state: ResendVerificationState, modifier: Modifier = Modifier) {
    val r = state.result ?: return
    Text(
        r.message,
        color = if (r.sent) ZkStatus.success else ZkStatus.dangerSoft,
        fontFamily = ZkSans,
        fontSize = 12.sp,
        modifier = modifier,
    )
}
