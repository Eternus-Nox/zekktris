package com.zekktris.ui.components

import android.animation.ValueAnimator
import android.content.SharedPreferences
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import com.zekktris.data.Motion
import com.zekktris.ui.theme.ZkThemePrefs

/** Whether an animation plays, and its switch in the settings. [lessMotion]:
 *  the system's animations are off (Accessibility › Remove animations, or a
 *  duration scale of 0). */
@Stable
class MotionSwitch internal constructor(
    private val motion: Motion,
    private val prefs: SharedPreferences,
    private val lessMotion: Boolean,
) {
    private var kept by mutableStateOf(prefs.getString(motion.key, null))

    var on: Boolean
        get() = Motion.plays(kept, lessMotion)
        set(on) {
            kept = if (on) "on" else "off"
            prefs.edit().putString(motion.key, kept).apply()
        }
}

@Composable
fun rememberMotion(motion: Motion): MotionSwitch {
    val ctx = LocalContext.current
    // The system's settings may be others each time the app comes back.
    val at by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    val lessMotion = remember(at) { !ValueAnimator.areAnimatorsEnabled() }
    return remember(motion, lessMotion) {
        MotionSwitch(motion, ZkThemePrefs.prefs(ctx), lessMotion)
    }
}
