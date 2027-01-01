package com.zekktris.ui.components

import android.app.Activity
import android.view.WindowManager.LayoutParams.FLAG_DIM_BEHIND
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import com.zekktris.ui.theme.LocalAppLock
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * A sheet from the bottom. With the keyboard up, the library's (material3
 * 1.3.1) follows it on its way down: it hangs in the air, or falls below the
 * screen. So the keyboard goes first.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BottomSheet(
    onDismissRequest: () -> Unit,
    containerColor: Color,
    /**
     * Opens as high as its content is, not half the screen at most. For every
     * form: when the keyboard comes, the library drops a sheet that can stand
     * at half to half of what is left, and moving it back up uses up the
     * scrolling that was to show the text field.
     */
    opensFully: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    // One that comes by itself (a recording that wasn't sent, say), or that was
    // asked for just before, doesn't open above the app's lock. One that is
    // open stays as it is, underneath.
    var isOpen by remember { mutableStateOf(false) }
    if (LocalAppLock.current.isLocked && !isOpen) return

    val density = LocalDensity.current
    val keyboard = WindowInsets.ime
    val hadKeyboard = remember { keyboard.getBottom(density) > 0 }
    var hasRoom by remember { mutableStateOf(!hadKeyboard) }
    if (hadKeyboard) {
        WithoutKeyboard(onDismissRequest)
        LaunchedEffect(Unit) {
            withTimeoutOrNull(3_000) { snapshotFlow { keyboard.getBottom(density) }.first { it == 0 } }
            hasRoom = true
        }
    }
    if (!hasRoom) return

    SideEffect { isOpen = true }
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = opensFully)
    // The library also takes a sheet for dismissed if its place moves just as
    // it gets there: it is below the screen then, and nothing on the page can
    // be tapped until Back. Only until it has been up: from there on it is
    // the user who sends it down.
    LaunchedEffect(sheet) {
        snapshotFlow { sheet.isVisible to (sheet.hasExpandedState && sheet.targetValue == SheetValue.Hidden) }
            .takeWhile { (isUp, _) -> !isUp }
            // On its own: what it does ends the state that called for it.
            .collect { (_, isDown) -> if (isDown) launch { sheet.show() } }
    }
    val activity = LocalContext.current as? Activity
    ModalBottomSheet(
        onDismissRequest,
        // A window of its own, whose touches the activity isn't told about:
        // whoever uses it is using this device (AppStore.noteInteraction).
        modifier = Modifier.pointerInput(activity) {
            awaitPointerEventScope {
                while (true) {
                    awaitPointerEvent(PointerEventPass.Initial)
                    activity?.onUserInteraction()
                }
            }
        },
        sheetState = sheet,
        containerColor = containerColor,
        content = content,
    )
}

/**
 * A window with nothing in it. The keyboard goes because of it, and comes back
 * by itself when it closes, if the page still has a text field in focus.
 */
@Composable
private fun WithoutKeyboard(onBack: () -> Unit) = Dialog(onBack, DialogProperties(dismissOnClickOutside = false)) {
    val window = (LocalView.current.parent as DialogWindowProvider).window
    SideEffect { window.clearFlags(FLAG_DIM_BEHIND) }
    Box(Modifier.size(1.dp))
}
