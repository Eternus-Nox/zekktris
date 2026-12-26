package com.zekktris.ui.components

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ChevronLeft
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkTheme
import kotlinx.coroutines.flow.collectLatest

/**
 * Standard full-screen page: the abyss backdrop, an iOS-style header with a
 * gray rounded back chevron (leading) + centered title, then the content.
 * Mirrors the back-button styling shared across the iOS screens.
 */
@Composable
fun ScreenScaffold(
    title: String,
    onBack: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val p = ZkTheme.palette
    AbyssBackground {
        // It ends above the keyboard, so what the keyboard covers can be scrolled to.
        Column(Modifier.fillMaxSize().statusBarsPadding().imePadding()) {
            Box(Modifier.fillMaxWidth().height(56.dp)) {
                Box(
                    Modifier
                        .align(Alignment.CenterStart)
                        .padding(start = 12.dp)
                        .size(width = 52.dp, height = 40.dp)
                        .clip(RoundedCornerShape(16.dp))
                        .background(p.bg2)
                        .clickable(onClick = onBack),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Filled.ChevronLeft, contentDescription = "Back", tint = ZkInk.ink2, modifier = Modifier.size(24.dp))
                }
                Text(
                    title,
                    color = ZkInk.ink1,
                    fontFamily = ZkSans,
                    fontWeight = FontWeight.Bold,
                    fontSize = 20.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().align(Alignment.Center).padding(horizontal = 72.dp),
                )
            }
            content()
        }
    }
}

/** Uppercase section label used above form fields (iOS "SUPERVISE A CHILD ACCOUNT" style). */
@Composable
fun SectionLabel(text: String, modifier: Modifier = Modifier) {
    Text(
        text.uppercase(),
        color = ZkInk.ink3,
        fontFamily = ZkSans,
        fontWeight = FontWeight.Bold,
        fontSize = 11.sp,
        // iOS sectionTitle tracking = Theme.capTracking(11) = 11 × 0.14
        // (MainView.swift:3408-3412, Theme.swift:298).
        letterSpacing = 1.54.sp,
        modifier = modifier,
    )
}

/** Filled (bg3) rounded input matching the iOS form fields. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun FilledTextField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    singleLine: Boolean = true,
    minLines: Int = 1,
    /** A longer text scrolls within the box, which stays above the keyboard as a whole. */
    maxLines: Int = if (singleLine) 1 else 8,
    masked: Boolean = false,
    /** How much of what follows it stays in view as well while one types: its button, say. */
    below: Dp = 12.dp,
) {
    val p = ZkTheme.palette
    val density = LocalDensity.current
    val keyboard = WindowInsets.ime
    val place = remember { BringIntoViewRequester() }
    var box by remember { mutableStateOf<LayoutCoordinates?>(null) }
    var height by remember { mutableStateOf(0) }
    var isFocused by remember { mutableStateOf(false) }
    // Whether it was to be seen before the keyboard came. That also comes back
    // by itself, when a sheet closes: the page stays where it is then, if one
    // has scrolled on from here.
    var wasInView by remember { mutableStateOf(true) }
    fun look() {
        if (keyboard.getBottom(density) == 0) wasInView = box?.takeIf { it.isAttached }?.boundsInWindow()?.isEmpty == false
    }
    // By itself, only the line of text comes out from under the keyboard.
    if (isFocused) LaunchedEffect(below) {
        snapshotFlow { keyboard.getBottom(density) to height }.collectLatest { (keys, tall) ->
            // Once the keyboard rests and the page is laid out for it.
            repeat(2) { withFrameNanos { } }
            look()
            val width = box?.size?.width ?: return@collectLatest
            if (keys > 0 && wasInView) place.bringIntoView(Rect(0f, 0f, width.toFloat(), tall + with(density) { below.toPx() }))
        }
    }
    androidx.compose.foundation.layout.Box(
        modifier
            .bringIntoViewRequester(place)
            .onSizeChanged { height = it.height }
            .onGloballyPositioned { box = it; look() }
            .onFocusChanged { isFocused = it.hasFocus; if (isFocused) wasInView = true }
            .clip(RoundedCornerShape(10.dp))
            .background(p.bg3)
            .padding(horizontal = 12.dp, vertical = 12.dp),
    ) {
        androidx.compose.foundation.text.BasicTextField(
            value = value,
            onValueChange = onValueChange,
            singleLine = singleLine,
            minLines = minLines,
            maxLines = maxLines,
            // Password fields: dot-mask + a KeyboardType.Password IME so the text
            // isn't shown and doesn't feed the keyboard's learning/autocorrect.
            visualTransformation = if (masked) androidx.compose.ui.text.input.PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
            keyboardOptions = if (masked) androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Password, autoCorrect = false) else androidx.compose.foundation.text.KeyboardOptions.Default,
            textStyle = androidx.compose.ui.text.TextStyle(color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp),
            cursorBrush = androidx.compose.ui.graphics.SolidColor(p.accent),
            modifier = Modifier.fillMaxWidth(),
            decorationBox = { inner ->
                if (value.isEmpty()) {
                    Text(placeholder, color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 15.sp)
                }
                inner()
            },
        )
    }
}

/** Full-width primary action button (accent when enabled). */
@Composable
fun PrimaryButton(label: String, enabled: Boolean = true, onClick: () -> Unit) {
    val p = ZkTheme.palette
    Text(
        label,
        color = androidx.compose.ui.graphics.Color.White,
        fontFamily = ZkSans,
        fontWeight = FontWeight.SemiBold,
        fontSize = 15.sp,
        textAlign = TextAlign.Center,
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (enabled) p.accent else p.bg3)
            .then(if (enabled) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(vertical = 13.dp),
    )
}
