package com.zekktris.ui.screens

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.AwaitPointerEventScope
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerId
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.changedToDownIgnoreConsumed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zekktris.ChannelOrderEntry
import com.zekktris.data.ChannelMoves
import com.zekktris.data.ChannelMoves.Mark
import com.zekktris.data.ChannelMoves.Span
import com.zekktris.data.model.Channel
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkPalette
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkTheme
import kotlin.math.abs
import kotlin.math.roundToInt

/** So much of a heading's top belongs to the end of the group before it. */
internal val HEADING_GAP = 12.dp

/** How long a held row waits for the finger to move before its menu opens. */
private const val MENU_AFTER_MS = 250L

/** How near the edge of the list a drag scrolls it, and how far in a second at the very edge. */
internal val SCROLL_EDGE = 48.dp
internal val SCROLL_SPEED = 720.dp

/**
 * Holding and dragging in the channel list. A finger that moves up or down at
 * once scrolls, and one that soon lifts taps: the list and its rows see to that
 * themselves. One that rests for the time of a long press is ours from then
 * on: it drags the row when it moves, and gets the row's menu when it goes on
 * resting or lifts. It can still drag when the menu is there.
 */
@Stable
internal class ChannelDrag(val scroll: ScrollState, density: Density) {
    // What the list shows and allows at the moment.
    var moves = ChannelMoves(emptyList())
    var mayMove = false

    /** Whether holding a category's heading opens a menu also for those who may not move it. */
    var hasCategoryMenu = false
    var mirrored = false
    var onDrop: (List<ChannelOrderEntry>) -> Unit = {}

    /** How much at the lower end of the list is under something else. */
    var covered = 0

    /** Whose menu is open. */
    var menu by mutableStateOf<Channel?>(null)

    /** The row a finger rests on. */
    var held by mutableStateOf<String?>(null)
        private set
    var dragged by mutableStateOf<Channel?>(null)
        private set
    var mark by mutableStateOf<Mark?>(null)
        private set

    /** Where the finger is in the visible part of the list. */
    var finger by mutableStateOf(Offset.Zero)
        private set

    // Not states: nothing has to be composed again when a row goes elsewhere.
    var content: LayoutCoordinates? = null
    val rows = mutableMapOf<String, LayoutCoordinates>()

    /** Those at the end of a heading, which keep their presses. */
    val buttons = mutableMapOf<String, LayoutCoordinates>()

    /** Whether there is a finger on a row that may still hold it. */
    private var follows = false

    /** Where what is dragged goes when the finger lets go: what [mark] shows. */
    private var landing: ChannelMoves.Landing? = null

    private val gap = with(density) { HEADING_GAP.toPx() }
    private val edge = with(density) { SCROLL_EDGE.toPx() }
    private val speed = with(density) { SCROLL_SPEED.toPx() }

    /** Whether [channel] is dragged, itself or with its category. */
    fun takes(channel: Channel) = dragged.let { it != null && (it.id == channel.id || it.id == channel.parentId) }

    private enum class Does { Move, Lift, Vanish }

    suspend fun PointerInputScope.watch(tick: () -> Unit) = awaitPointerEventScope {
        while (true) {
            // Any finger that comes down: others may rest elsewhere in the list.
            val down = awaitPointerEvent(PointerEventPass.Initial).changes.firstOrNull { it.changedToDownIgnoreConsumed() }
            val row = down?.let { pressed(it.position) } ?: continue
            finger = down.position
            follows = true
            try {
                val early = withTimeoutOrNull(viewConfiguration.longPressTimeoutMillis) { next(down.id, ours = false) }
                if (early == null) {
                    tick()
                    hold(row, down.id)
                }
            } finally {
                follows = false
                held = null
                dragged = null
                landing = null
                mark = null
            }
        }
    }

    /** The finger has rested on [row]. */
    private suspend fun AwaitPointerEventScope.hold(row: Channel, id: PointerId) {
        held = row.id
        when (withTimeoutOrNull(MENU_AFTER_MS) { next(id, ours = true) }) {
            Does.Move -> drag(row, id)
            Does.Lift -> menu = row
            Does.Vanish -> Unit
            null -> {
                menu = row
                if (next(id, ours = true) != Does.Move) return
                // Another finger closed it, or chose something in it that lies over the list now.
                if (menu == null) return ignore(id)
                menu = null
                drag(row, id)
            }
        }
    }

    /**
     * What the finger does next. Until it is [ours] it has moved when it scrolls
     * the list or leaves it, for nobody rests quite still. From then on every
     * way counts, but only for those who may move channels.
     */
    private suspend fun AwaitPointerEventScope.next(id: PointerId, ours: Boolean): Does {
        val from = finger
        while (true) {
            val change = change(id, ours) ?: return Does.Vanish
            if (!change.pressed) return Does.Lift
            val way = finger - from
            val slop = viewConfiguration.touchSlop
            val far = if (ours) mayMove && way.getDistance() > slop else abs(way.y) >= slop || finger.x !in 0f..width
            if (far) return Does.Move
        }
    }

    /** The next we hear of the finger, null if the gesture was cancelled. If it is [ours], nobody else hears of it. */
    private suspend fun AwaitPointerEventScope.change(id: PointerId, ours: Boolean): PointerInputChange? {
        val event = awaitPointerEvent(PointerEventPass.Initial)
        val change = event.changes.firstOrNull { it.id == id && !it.isConsumed } ?: return null
        if (ours) event.changes.forEach { it.consume() }
        finger = change.position
        return change
    }

    private suspend fun AwaitPointerEventScope.ignore(id: PointerId) {
        while (change(id, ours = true)?.pressed == true) Unit
    }

    private suspend fun AwaitPointerEventScope.drag(row: Channel, id: PointerId) {
        held = null
        dragged = row
        do {
            aim()
            val change = change(id, ours = true) ?: return
        } while (change.pressed)
        drop()
    }

    private fun aim() {
        val spans = spans()
        landing = landing(spans)
        mark = landing?.let { moves.mark(it, spans, gap) }
    }

    private fun drop() {
        val source = dragged?.let { moves[it.id] } ?: return
        val changes = landing?.let { moves.changes(source, it) }.orEmpty()
        if (changes.isNotEmpty()) onDrop(changes)
    }

    private fun landing(spans: Map<String, Span>): ChannelMoves.Landing? {
        val source = dragged?.let { moves[it.id] } ?: return null
        if (finger.x !in 0f..width || finger.y !in 0f..scroll.viewportSize.toFloat()) return null
        // A finger on what covers the lower end is nearest to the last row that can be seen.
        return moves.spot(minOf(finger.y, height) + scroll.value, spans, gap)?.let { moves.landing(source, it) }
    }

    private val width get() = content?.size?.width?.toFloat() ?: 0f

    /** How much of the list can be seen. */
    private val height get() = (scroll.viewportSize - covered).toFloat()

    /** The row or heading under a finger that comes down, if holding it does something. */
    private fun pressed(at: Offset): Channel? {
        // A touch that stops the list is no press.
        if (scroll.isScrollInProgress) return null
        val point = Offset(at.x, at.y + scroll.value)
        val id = rows.entries.firstOrNull { it.value.place()?.contains(point) == true }?.key ?: return null
        val onButtons = buttons[id]?.place()?.let { if (mirrored) point.x <= it.right else point.x >= it.left } == true
        return moves[id]?.takeIf { !onButtons && (mayMove || hasCategoryMenu || !it.isCategory) }
    }

    /** The row's own long press: a screen reader's, or that of a finger not followed here because of another one. */
    fun longPress(row: Channel) {
        if (!follows) menu = row
    }

    private fun spans(): Map<String, Span> = buildMap {
        rows.forEach { (id, row) -> row.place()?.let { put(id, Span(it.top, it.bottom)) } }
    }

    /** Where something is in the list, null if it isn't shown any more. */
    private fun LayoutCoordinates.place(): Rect? {
        val list = content?.takeIf { it.isAttached && isAttached } ?: return null
        return list.localBoundingBoxOf(this, clipBounds = false)
    }

    /**
     * What goes on under a finger that rests while it drags: near the top and
     * the bottom edge the list scrolls, faster the nearer, and anywhere it can
     * change.
     */
    suspend fun keepUp() {
        var last = withFrameNanos { it }
        while (true) {
            val now = withFrameNanos { it }
            val step = pull() * speed * (now - last) / 1_000_000_000f
            last = now
            if (step != 0f) scroll.scrollBy(step)
            aim()
        }
    }

    /** From -1 at the top edge to 1 at the bottom. */
    private fun pull(): Float {
        if (finger.x !in 0f..width) return 0f
        val past = maxOf(0f, finger.y - (height - edge)) - maxOf(0f, edge - finger.y)
        return (past / edge).coerceIn(-1f, 1f)
    }
}

@Composable
internal fun rememberChannelDrag(
    guildId: String,
    moves: ChannelMoves,
    mayMove: Boolean,
    hasCategoryMenu: Boolean,
    onDrop: (List<ChannelOrderEntry>) -> Unit,
): ChannelDrag {
    val scroll = rememberScrollState()
    val density = LocalDensity.current
    val mirrored = LocalLayoutDirection.current == LayoutDirection.Rtl
    val drag = remember(guildId, scroll, density) { ChannelDrag(scroll, density) }
    SideEffect {
        drag.moves = moves
        drag.mayMove = mayMove
        drag.hasCategoryMenu = hasCategoryMenu
        drag.mirrored = mirrored
        drag.onDrop = onDrop
    }
    return drag
}

/**
 * The channel list: it scrolls, its [rows] can be held and dragged. Over its
 * lower end lie the system's buttons, unless the bar of a call is there (its
 * height is [callBar]): the list ends above that one.
 */
@Composable
internal fun ChannelDragList(drag: ChannelDrag, callBar: Int, modifier: Modifier = Modifier, rows: @Composable ColumnScope.() -> Unit) {
    val accent = ZkTheme.palette.accent
    val haptics = LocalHapticFeedback.current
    val covered = if (callBar > 0) 0 else WindowInsets.navigationBars.getBottom(LocalDensity.current)
    SideEffect { drag.covered = covered }
    Box(
        modifier.pointerInput(drag) {
            with(drag) { watch(tick = { haptics.performHapticFeedback(HapticFeedbackType.LongPress) }) }
        },
    ) {
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(drag.scroll)
                .onGloballyPositioned { drag.content = it }
                .dropLine(drag, accent)
                .padding(top = 8.dp, bottom = 8.dp + with(LocalDensity.current) { covered.toDp() }),
            content = rows,
        )
        DragLabel(drag, Modifier.align(AbsoluteAlignment.TopLeft))
    }
}

/** Where what is dragged would go. */
private fun Modifier.dropLine(drag: ChannelDrag, color: Color) = drawWithContent {
    drawContent()
    val line = drag.mark as? Mark.Line ?: return@drawWithContent
    val inset = 8.dp.toPx()
    val thick = 4.dp.toPx()
    drawRoundRect(color, Offset(inset, line.y - thick / 2), Size(size.width - 2 * inset, thick), CornerRadius(thick / 2))
}

/** What is dragged, above the finger that hides the list under it. */
@Composable
private fun DragLabel(drag: ChannelDrag, modifier: Modifier) {
    val channel = drag.dragged ?: return
    val p = ZkTheme.palette
    val shape = RoundedCornerShape(6.dp)
    LaunchedEffect(drag) { drag.keepUp() }
    Row(
        modifier
            .layout { measurable, constraints ->
                val label = measurable.measure(constraints.copy(minWidth = 0, maxWidth = minOf(constraints.maxWidth, 200.dp.roundToPx()), minHeight = 0))
                layout(0, 0) {
                    val x = (drag.finger.x - 24.dp.toPx()).roundToInt()
                    val y = (drag.finger.y - 56.dp.toPx()).roundToInt()
                    label.place(minOf(x, constraints.maxWidth - label.width), y)
                }
            }
            .shadow(6.dp, shape)
            .background(p.bg2)
            .border(1.dp, p.accent.copy(alpha = 0.6f), shape)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (!channel.isCategory) Icon(channelIcon(channel), null, tint = p.accent, modifier = Modifier.size(14.dp))
        Text(channel.name.orEmpty(), color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** For a row or heading with all that belongs to it: where it is, and pale while it is dragged. */
internal fun Modifier.dragPlace(drag: ChannelDrag, channel: Channel) =
    onGloballyPositioned { drag.rows[channel.id] = it }
        .graphicsLayer { if (drag.takes(channel)) alpha = 0.4f }

/** A tap on a row or heading. Where there is a menu, holding never counts as one, not even with a finger that isn't followed. */
@OptIn(ExperimentalFoundationApi::class)
internal fun Modifier.tapOrHold(drag: ChannelDrag, channel: Channel, hasMenu: Boolean = true, onTap: () -> Unit) = combinedClickable(
    onLongClickLabel = "Open menu",
    onLongClick = if (hasMenu) ({ drag.longPress(channel) }) else null,
    onClick = onTap,
)

/** Lights up a row that is held, and a heading a channel would go under. */
internal fun Modifier.dragLight(drag: ChannelDrag, channel: Channel, p: ZkPalette, from: Dp = 0.dp) = drawBehind {
    val color = when {
        drag.held == channel.id -> p.bg3
        drag.mark == Mark.Heading(channel.id) -> p.accent.copy(alpha = 0.3f)
        else -> return@drawBehind
    }
    val inset = 8.dp.toPx()
    val top = from.toPx()
    drawRoundRect(color, Offset(inset, top), Size(size.width - 2 * inset, size.height - top), CornerRadius(8.dp.toPx()))
}
