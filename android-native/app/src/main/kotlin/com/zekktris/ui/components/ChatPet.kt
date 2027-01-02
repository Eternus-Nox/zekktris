package com.zekktris.ui.components

import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.systemGestureExclusion
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import com.zekktris.data.Motion
import com.zekktris.data.PetAct
import com.zekktris.data.PetMotion
import com.zekktris.data.PetReaction
import com.zekktris.data.PetSpot
import com.zekktris.data.ZekkPet
import com.zekktris.data.model.Message
import com.zekktris.data.model.PetDTO
import com.zekktris.ui.theme.ZkThemePrefs
import kotlin.math.PI
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Whether a chat's pet waits in the header instead of hovering over the
 *  messages: "Show in chat" on the pet card, per chat, on this device. */
fun petHiddenKey(channelId: String) = "zk.pet.hidden.$channelId"

/** At most one hop in this many seconds, however fast they write. */
private const val HOP_EVERY = 2.0

/** The card comes as the pet lands. */
private const val CARD_AFTER_MS = 400L

/**
 * The chat's Zekk Pet, over its messages: it hovers at one side, moves all the
 * time, hops when a message is added and shakes when somebody pokes. It can be
 * dragged anywhere over the messages and glides to the nearer side; a tap
 * opens the pet card. Only an overlay, as large as the messages: nothing here
 * changes the list under it, and touches beside the pet go to the messages.
 * Its place is read while it is placed and its clock while it is drawn, so
 * neither composes anything.
 *
 * [name]: the pet's name as the viewer sees it. [shakenAt]: when somebody last
 * poked here ([PetMotion.now]). [covered]: nobody can see it just now.
 */
@Composable
fun ChatPet(
    pet: PetDTO,
    name: String,
    messages: List<Message>,
    shakenAt: Double?,
    covered: Boolean,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val prefs = ZkThemePrefs.prefs(LocalContext.current)
    val scope = rememberCoroutineScope()
    val place = remember { PetPlace(PetSpot(prefs.getString(SIDE, null) != "left", prefs.getFloat(UP, PetSpot.HOME_UP)), scope) }
    val moves = rememberMotion(Motion.Pet).on
    var hoppedAt by remember { mutableStateOf<Double?>(null) }

    val newest = messages.lastOrNull()?.calledFromTheStart
    var seen by remember { mutableStateOf(newest) }
    LaunchedEffect(newest) {
        val before = seen
        seen = newest
        // Added at the end, not another stretch of the history.
        if (before == null || newest == null || messages.takeLast(20).none { it.calledFromTheStart == before }) return@LaunchedEffect
        val now = PetMotion.now()
        if (now - (hoppedAt ?: 0.0) >= HOP_EVERY) hoppedAt = now
    }
    val reaction = listOfNotNull(
        hoppedAt?.let { PetReaction(PetAct.Hop, it) },
        shakenAt?.let { PetReaction(PetAct.Shake, it) },
    ).maxByOrNull { it.start }

    val tapped by rememberUpdatedState {
        if (!moves) {
            onOpen()
        } else {
            hoppedAt = PetMotion.now()
            scope.launch { delay(CARD_AFTER_MS); onOpen() }
        }
    }
    val scale = animateFloatAsState(if (place.held) 1.1f else 1f, tween(150), label = "petHeld")
    Layout(
        content = {
            Box(Modifier.size(PetSpot.SIZE.dp), contentAlignment = Alignment.Center) {
                ZekkPetArt(
                    stage = ZekkPet.displayStage(pet),
                    mood = ZekkPet.Mood.of(pet.mood),
                    size = 72.dp,
                    modifier = Modifier.graphicsLayer { scaleX = scale.value; scaleY = scale.value },
                    progress = ZekkPet.artProgress(pet),
                    paused = covered,
                    reaction = reaction,
                )
                // What takes the touch: the pet's round, not its corners. The
                // pet itself is drawn past it as it hops.
                Box(
                    Modifier
                        .matchParentSize()
                        // Its outer third lies where a swipe to the side means
                        // "back", and the system decides that as the finger
                        // lands. From the 8 dp beside it "back" still works.
                        .systemGestureExclusion()
                        .clip(CircleShape)
                        .pointerInput(place) {
                            dragOrTap(place, onTap = { tapped() }) { spot ->
                                prefs.edit().putString(SIDE, if (spot.onRight) "right" else "left").putFloat(UP, spot.up).apply()
                            }
                        }
                        .semantics {
                            contentDescription = ZekkPet.headerLabel(pet, name)
                            role = Role.Button
                            onClick("Open the pet card") { onOpen(); true }
                        },
                )
            }
        },
        modifier = modifier,
    ) { measurables, constraints ->
        val child = measurables.single().measure(Constraints())
        val (width, height) = constraints.maxWidth to constraints.maxHeight
        place.width = width / density
        place.height = height / density
        layout(width, height) {
            if (PetSpot.fits(width / density, height / density)) {
                val at = place.middle()
                child.place((at.x * density - child.width / 2f).roundToInt(), (at.y * density - child.height / 2f).roundToInt())
            }
        }
    }
}

// Its place, one for all chats, as on iOS and the website.
private const val SIDE = "zk.pet.side"
private const val UP = "zk.pet.up"

/** What a message is called from the moment it is sent: its id changes once
 *  the server has it. */
private val Message.calledFromTheStart: String get() = nonce ?: id

/** Where the pet is: at its [spot], under a finger, or gliding. In dp, over
 *  messages [width] × [height] large. */
private class PetPlace(spot: PetSpot, private val scope: CoroutineScope) {
    private var spot by mutableStateOf(spot)

    /** While it isn't at its spot. */
    private var away by mutableStateOf<Offset?>(null)
    private var glide: Job? = null
    var held by mutableStateOf(false)
        private set
    var width = 0f
    var height = 0f

    fun middle(): Offset = away ?: atSpot()

    private fun atSpot() = spot.centre(width, height).let { Offset(it.x, it.y) }

    /** A finger is on it, perhaps while it glides: it stops there. */
    fun catch() {
        glide?.cancel()
    }

    fun hold(at: Offset) {
        held = true
        away = PetSpot.held(at.x, at.y, width, height).let { Offset(it.x, it.y) }
    }

    /** To the nearer side, or on to where it was going. */
    fun letGo(): PetSpot {
        val from = middle()
        if (held) spot = PetSpot.letGo(from.x, from.y, width, height)
        held = false
        if (away != null) glide = scope.launch {
            animate(Offset.VectorConverter, from, atSpot(), animationSpec = GLIDE) { at, _ -> away = at }
            away = null
        }
        return spot
    }
}

/** 0.35 s with a little bounce (iOS `.spring(duration: 0.35, bounce: 0.25)`). */
private val GLIDE = spring<Offset>(dampingRatio = 0.75f, stiffness = (2 * PI / 0.35).pow(2).toFloat())

/** The touch is the pet's from its first moment: neither the list under it nor
 *  the swipe that closes the chat moves with it. */
private suspend fun PointerInputScope.dragOrTap(place: PetPlace, onTap: () -> Unit, onPlaced: (PetSpot) -> Unit) = awaitEachGesture {
    val down = awaitFirstDown()
    down.consume()
    place.catch()
    val from = place.middle()
    var by = Offset.Zero
    var cancelled = false
    while (true) {
        val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
        // The system took the touch away: a swipe from the screen's edge.
        cancelled = change.isConsumed
        if (cancelled) break
        by += change.positionChange() / density
        change.consume()
        if (place.held || by.getDistance() >= PetSpot.DRAG_FROM) place.hold(from + by)
        if (!change.pressed) break
    }
    val dragged = place.held
    val spot = place.letGo()
    if (dragged) onPlaced(spot) else if (!cancelled) onTap()
}
