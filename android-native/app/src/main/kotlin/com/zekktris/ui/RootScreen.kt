package com.zekktris.ui

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.platform.LocalUriHandler
import com.zekktris.AppStore
import com.zekktris.Phase
import com.zekktris.data.UpdateNeeded
import com.zekktris.ui.components.LoadingScreen
import com.zekktris.ui.screens.DeviceLoginScreen
import com.zekktris.ui.screens.LoginScreen
import com.zekktris.ui.screens.MainScreen
import com.zekktris.ui.screens.RegisterScreen
import com.zekktris.ui.screens.WelcomeScreen
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkTheme

private enum class AuthScreen { Welcome, Login, Register, DeviceLogin }

/** The server is too new for this app. */
@Composable
private fun UpdateDialog(update: UpdateNeeded, onClose: () -> Unit) {
    val browser = LocalUriHandler.current
    val page = update.page
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Please update Zekktris", color = ZkInk.ink1, fontFamily = ZkSans) },
        text = { Text(update.message, color = ZkInk.ink3, fontFamily = ZkSans) },
        confirmButton = {
            TextButton(onClick = { if (page != null) runCatching { browser.openUri(page) }; onClose() }) {
                Text(if (page != null) "Update" else "OK", color = ZkTheme.palette.accent, fontFamily = ZkSans)
            }
        },
        dismissButton = {
            if (page != null) TextButton(onClick = onClose) { Text("Not now", color = ZkInk.ink2, fontFamily = ZkSans) }
        },
        containerColor = ZkTheme.palette.bg2,
    )
}

/** Top-level router keyed off the store's coarse [Phase]. */
@Composable
fun RootScreen(store: AppStore) {
    val state by store.state.collectAsState()
    val update by store.updateNeeded.collectAsState()
    update?.let { UpdateDialog(it) { store.updateNeeded.value = null } }
    when (state.phase) {
        // A cold start whose /auth/refresh is failing TRANSIENTLY stays here
        // (session intact, retrying on a ladder) instead of falling through to
        // Auth — see AppStore.bootstrap. `signInInstead` is the escape hatch.
        Phase.Loading -> LoadingScreen(
            reconnecting = state.reconnecting,
            onSignIn = { store.signInInstead() },
        )
        Phase.Auth -> {
            var screen by remember { mutableStateOf(AuthScreen.Welcome) }
            when (screen) {
                AuthScreen.Welcome -> WelcomeScreen(
                    onLogIn = { store.clearAuthError(); screen = AuthScreen.Login },
                    onCreateAccount = { store.clearAuthError(); screen = AuthScreen.Register },
                )
                AuthScreen.Login -> LoginScreen(
                    store,
                    state,
                    onDeviceLogin = { store.clearAuthError(); screen = AuthScreen.DeviceLogin },
                ) { store.cancel2FA(); screen = AuthScreen.Welcome }
                AuthScreen.Register -> RegisterScreen(store, state) { screen = AuthScreen.Welcome }
                // Cancelling returns to Login, not Welcome: the user came here
                // from there and may still want to type a password.
                AuthScreen.DeviceLogin -> DeviceLoginScreen(store) { screen = AuthScreen.Login }
            }
        }
        Phase.Ready -> MainScreen(store, state)
    }
}
