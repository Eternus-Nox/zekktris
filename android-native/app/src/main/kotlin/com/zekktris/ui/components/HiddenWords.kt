package com.zekktris.ui.components

import android.os.Build
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.dp
import com.zekktris.data.Motion
import com.zekktris.data.PetMotion
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

/** On the words of a hidden place in the text of a message; its item is the place's number. */
internal const val HIDDEN = "hidden"

/** Before Android 12 nothing can be blurred: there the words aren't drawn at all, under a thicker fog. */
private val BLURS = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

/**
 * What of a text with ||hidden words|| is covered just now, and what a finger
 * does to it. Like Invisible Ink in Apple's Messages: wiping over it clears
 * what is touched, a tap clears all of one place. Once there was time to read,
 * the fog closes again. Lengths are dp, as in [Fog] and [Wipe].
 */
@Stable
internal class Cover(val text: AnnotatedString, private val scope: CoroutineScope, private val density: Float) {
    private val places = text.getStringAnnotations(HIDDEN, 0, text.length)
    var clear by mutableStateOf(emptySet<Int>())
        private set
    var wipe by mutableStateOf<Wipe?>(null)
        private set

    /** Where the words of each place are, line by line. */
    var boxes by mutableStateOf(emptyMap<Int, List<Rect>>())
        private set
    var drifts = true
    private var step: Job? = null
    private val closing = mutableMapOf<Int, Job>()

    val covered: List<Int> get() = places.indices.filter { it !in clear }

    /** Those with fog on them, also while it goes or comes. */
    val fogged: Map<Int, List<Rect>> get() = boxes.filterKeys { it !in clear || it == wipe?.place }

    fun covers(letter: Int): Boolean = places.withIndex().any { (place, it) -> place !in clear && letter >= it.start && letter < it.end }

    /** For a screen reader: never what is still hidden. */
    fun said(): String {
        var at = 0
        return buildString {
            for (place in covered) {
                append(text, at, places[place].start).append("hidden text")
                at = places[place].end
            }
            append(text, at, text.length)
        }
    }

    fun laidOut(layout: TextLayoutResult) {
        boxes = places.indices.associateWith { layout.boxes(places[it].start, places[it].end) }
    }

    private fun TextLayoutResult.boxes(start: Int, end: Int): List<Rect> {
        val letters = FloatArray(4 * (end - start))
        multiParagraph.fillBoundingBoxes(TextRange(start, end), letters, 0)
        val lines = linkedMapOf<Int, Rect>()
        for (i in start until end) {
            // (Spaces at the end of a line may lie beyond it.)
            if (text[i].isWhitespace()) continue
            val at = 4 * (i - start)
            val line = getLineForOffset(i)
            val left = min(letters[at], letters[at + 2]) / density
            val right = max(letters[at], letters[at + 2]) / density
            val before = lines[line]
            lines[line] = Rect(min(left, before?.left ?: left), getLineTop(line) / density, max(right, before?.right ?: right), getLineBottom(line) / density)
        }
        return lines.values.filter { it.width > 0 }
    }

    /** The place under a finger that is still hidden. A finger is never quite exact. */
    fun placeAt(point: Offset): Int? = boxes.filterKeys { it !in clear }
        .mapValues { (_, boxes) -> boxes.minOfOrNull { hypot(max(max(it.left - point.x, 0f), point.x - it.right), max(max(it.top - point.y, 0f), point.y - it.bottom)) } ?: Float.MAX_VALUE }
        .minByOrNull { it.value }?.takeIf { it.value <= 8 }?.key

    fun begin(place: Int, at: Offset) {
        step?.cancel()
        // One that was just opening is open if somebody goes on with the next.
        wipe?.takeIf { it.move is Wipe.Move.Opens }?.let {
            show(it.place)
            if (it.place == place) return
        }
        val before = wipe?.takeIf { it.place == place && it.move == Wipe.Move.Rests }?.spots.orEmpty()
        wipe = Wipe(place, before + at)
    }

    fun move(to: Offset) {
        val now = wipe?.takeIf { it.move == Wipe.Move.Rests } ?: return
        if ((to - now.spots.last()).getDistance() < Wipe.REACH / 3) return
        val next = now.copy(spots = now.spots + to)
        wipe = next
        if (next.spots.size >= Wipe.MOST || Wipe.share(boxes[next.place].orEmpty(), next.spots) >= Wipe.ENOUGH) open(next)
    }

    fun tap() { wipe?.takeIf { it.move == Wipe.Move.Rests }?.let(::open) }

    /** What was wiped a little stays a moment. If it was the beginning of scrolling, or of the menu, the fog closes at once. */
    fun end(wasWiping: Boolean) {
        if (wipe?.move == Wipe.Move.Rests) after(if (wasWiping) 1.2 else 0.0, ::fade)
    }

    private fun after(seconds: Double, next: () -> Unit) {
        step?.cancel()
        step = scope.launch {
            delay((seconds * 1000).toLong())
            next()
        }
    }

    private fun open(now: Wipe) {
        if (!drifts) return show(now.place)
        wipe = now.copy(move = Wipe.Move.Opens(Wipe.whole(boxes[now.place].orEmpty(), now.spots.last()), PetMotion.now()))
        after(Wipe.OPENING) { show(now.place) }
    }

    fun show(place: Int) {
        clear = clear + place
        if (wipe?.place == place) wipe = null
        closes(place, Wipe.stays(places[place].end - places[place].start))
    }

    private fun fade() {
        val now = wipe ?: return
        if (!drifts) { wipe = null; return }
        wipe = now.copy(move = Wipe.Move.Fades(PetMotion.now()))
        after(Wipe.FADING) { wipe = null }
    }

    private fun closes(place: Int, seconds: Double) {
        closing[place]?.cancel()
        closing[place] = scope.launch {
            delay((seconds * 1000).toLong())
            // Not while somebody wipes elsewhere.
            while (wipe != null) delay(1000)
            clear = clear - place
            val first = boxes[place]?.firstOrNull()
            if (!drifts || first == null) return@launch
            wipe = Wipe(place, listOf(first.center), Wipe.Move.Closes(Wipe.whole(boxes[place].orEmpty(), first.center), PetMotion.now()))
            after(Wipe.CLOSING) { wipe = null }
        }
    }
}

/**
 * The time all fogs are drawn at, so that they change in the same pictures:
 * about 30 a second, and in every one while words come or go.
 */
private object FogClock {
    var time by mutableDoubleStateOf(PetMotion.now())
        private set

    suspend fun runs(isMoving: Boolean) {
        while (true) {
            withFrameNanos {
                val now = PetMotion.now()
                if (isMoving || abs(now - time) > 0.024) time = now
            }
            if (!isMoving) delay(28)
        }
    }
}

/** Null if nothing in that text is hidden. Another text is hidden again from the start. */
@Composable
internal fun rememberCover(text: AnnotatedString): Cover? {
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current.density
    return remember(text, density) { if (text.hasStringAnnotations(HIDDEN, 0, text.length)) Cover(text, scope, density) else null }
}

/**
 * The fog over a text. [content] draws the text with the modifier it gets; it is
 * laid out once and only drawn in parts, so nothing in the chat moves when
 * words come or go. [links]: what of the text leads somewhere, for a screen reader.
 */
@Composable
internal fun UnderFog(cover: Cover, color: Color, modifier: Modifier, links: () -> List<CustomAccessibilityAction>, content: @Composable (Modifier) -> Unit) {
    val drifts = rememberMotion(Motion.Fog).on
    cover.drifts = drifts
    val covered = cover.covered
    val isMoving = (cover.wipe?.move ?: Wipe.Move.Rests) != Wipe.Move.Rests
    if (isMoving || drifts && covered.isNotEmpty()) LaunchedEffect(isMoving) { FogClock.runs(isMoving) }
    val blurred = rememberGraphicsLayer()
    val around = rememberGraphicsLayer()
    val spoken = if (covered.isEmpty()) Modifier else Modifier.clearAndSetSemantics {
        text = AnnotatedString(cover.said())
        customActions = links() + CustomAccessibilityAction("Show hidden text") { cover.covered.forEach(cover::show); true }
    }
    Box(modifier.pointerInput(cover) { wipes(cover) }) {
        content(spoken.drawWithContent { words(cover, blurred, around) })
        if (covered.isNotEmpty() || cover.wipe != null) {
            val fogs = remember(cover.boxes) { cover.boxes.mapValues { (_, boxes) -> DrawnFog(boxes) } }
            Canvas(Modifier.matchParentSize().graphicsLayer()) {
                for (place in cover.fogged.keys) {
                    fogs[place]?.draw(this, if (drifts) FogClock.time else 0.0, cover.wipe?.takeIf { it.place == place }?.holes().orEmpty(), color)
                }
            }
        }
    }
}

/**
 * A tap, or a finger that goes sideways first. One that goes up or down scrolls
 * the chat, and one that rests opens the message's menu: both belong to others.
 */
private suspend fun PointerInputScope.wipes(cover: Cover) = awaitEachGesture {
    val down = awaitFirstDown(requireUnconsumed = false)
    val from = down.position / density
    cover.begin(cover.placeAt(from) ?: return@awaitEachGesture, from)
    var isWiping = false
    while (true) {
        val rests = viewConfiguration.longPressTimeoutMillis
        val event = if (isWiping) awaitPointerEvent() else withTimeoutOrNull(max(1, rests - (currentEvent.changes.first().uptimeMillis - down.uptimeMillis))) { awaitPointerEvent() }
        val finger = event?.changes?.singleOrNull()
        if (finger == null || finger.id != down.id || finger.isConsumed) return@awaitEachGesture cover.end(isWiping)
        if (!finger.pressed) {
            finger.consume()
            return@awaitEachGesture if (isWiping) cover.end(true) else cover.tap()
        }
        val now = finger.position / density
        if (!isWiping) {
            val across = abs(now.x - from.x)
            val along = abs(now.y - from.y)
            if (max(across, along) <= 8) continue
            if (across <= along) return@awaitEachGesture cover.end(false)
            isWiping = true
        }
        finger.consume()
        cover.move(now)
    }
}

/** (The time is asked for only while it changes something: whoever asks is drawn again with every tick.) */
private fun Wipe.holes() = holes(if (move == Wipe.Move.Rests) 0.0 else FogClock.time)

/** How far the blur reaches beyond the words. */
private val EDGE = 24.dp

private val GREY = ColorFilter.colorMatrix(ColorMatrix().apply { setToSaturation(0f) })

/** The text in its parts: what isn't hidden, what is, blurred, and the words where somebody has wiped. */
private fun ContentDrawScope.words(cover: Cover, blurred: GraphicsLayer, around: GraphicsLayer) {
    val fogged = cover.fogged
    if (fogged.isEmpty()) return drawContent()
    val wipe = cover.wipe
    clipPath(path(fogged.values.flatten()), ClipOp.Difference) { this@words.drawContent() }
    val rest = fogged.filterKeys { it != wipe?.place }.values.flatten()
    if (BLURS && rest.isNotEmpty()) {
        blur(blurred, rest)
        drawLayer(blurred)
    }
    val mine = wipe?.let { fogged[it.place] } ?: return
    val holes = wipe.holes()
    val all = Rect(Offset.Zero, size).inflate(EDGE.toPx())
    val canvas = drawContext.canvas
    if (BLURS) {
        blur(around, mine)
        canvas.saveLayer(all, Paint())
        drawLayer(around)
        spots(holes, BlendMode.DstOut)
        canvas.restore()
    }
    canvas.saveLayer(all, Paint())
    spots(holes, BlendMode.SrcOver)
    canvas.saveLayer(all, Paint().apply { blendMode = BlendMode.SrcIn })
    clipPath(path(mine)) { this@words.drawContent() }
    canvas.restore()
    canvas.restore()
}

/** No colour gives away that there is a link, or that it is about you. */
private fun ContentDrawScope.blur(layer: GraphicsLayer, boxes: List<Rect>) {
    // (Worked out before: while a layer is recorded, asking for the density never ends.)
    val words = path(boxes)
    layer.record { clipPath(words) { this@blur.drawContent() } }
    layer.colorFilter = GREY
    // (As strong as 7 on the website: this radius is counted in another way.)
    layer.renderEffect = BlurEffect(12.dp.toPx(), 12.dp.toPx(), TileMode.Decal)
}

private fun DrawScope.path(boxes: List<Rect>) = Path().apply {
    for (it in boxes) addRect(Rect(it.left * density, it.top * density, it.right * density, it.bottom * density))
}

/** Round, with a soft edge. */
private fun DrawScope.spots(holes: List<Hole>, mode: BlendMode) {
    for (hole in holes) {
        val middle = hole.middle * density
        val radius = hole.radius * density
        drawCircle(Brush.radialGradient(Wipe.CLEAR_PART to Color.Black, 1f to Color.Transparent, center = middle, radius = radius), radius, middle, blendMode = mode)
    }
}

/** Thousands of dots are painted as one mesh. Before Android 10 they have to be painted one by one: fewer of them there. */
private val MESHES = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

/** The fog itself: a thin veil, and fine dots that drift. */
private class DrawnFog(private val boxes: List<Rect>) {
    private val fog = Fog(boxes, if (MESHES) 2_400 else 600)
    private val corners = FloatArray(8 * fog.count)
    private val colors = IntArray(4 * fog.count)

    /** Each dot is two triangles. */
    private val triangles = ShortArray(6 * fog.count) { (4 * (it / 6) + intArrayOf(0, 1, 2, 2, 1, 3)[it % 6]).toShort() }
    private val paint = android.graphics.Paint()

    fun draw(scope: DrawScope, time: Double, holes: List<Hole>, color: Color) = with(scope) {
        val canvas = drawContext.canvas
        if (holes.isNotEmpty()) canvas.saveLayer(Rect(Offset.Zero, size).inflate(EDGE.toPx()), Paint())
        for (box in boxes) {
            drawRoundRect(
                color.copy(alpha = if (BLURS) 0.07f else 0.2f), Offset((box.left - 2) * density, box.top * density),
                Size((box.width + 4) * density, box.height * density), CornerRadius(5 * density),
            )
        }
        if (holes.isNotEmpty()) {
            spots(holes, BlendMode.DstOut)
            canvas.restore()
        }
        val shade = color.toArgb() and 0xFFFFFF
        var dots = 0
        fog.dots(time) { x, y, size, bright ->
            val seen = if (holes.isEmpty()) bright else bright * Wipe.left(x, y, holes)
            if (seen > 0.02f) {
                val at = 8 * dots
                val left = (x - size / 2) * density
                val top = (y - size / 2) * density
                val right = left + size * density
                val bottom = top + size * density
                corners[at] = left; corners[at + 1] = top
                corners[at + 2] = right; corners[at + 3] = top
                corners[at + 4] = left; corners[at + 5] = bottom
                corners[at + 6] = right; corners[at + 7] = bottom
                colors.fill(shade or ((seen * 255).toInt() shl 24), 4 * dots, 4 * dots + 4)
                dots++
            }
        }
        if (MESHES) {
            if (dots > 0) canvas.nativeCanvas.drawVertices(
                android.graphics.Canvas.VertexMode.TRIANGLES, 8 * dots, corners, 0, null, 0, colors, 0, triangles, 0, 6 * dots, paint.apply { this.color = -1 },
            )
        } else for (dot in 0 until dots) {
            paint.color = colors[4 * dot]
            canvas.nativeCanvas.drawRect(corners[8 * dot], corners[8 * dot + 1], corners[8 * dot + 6], corners[8 * dot + 7], paint)
        }
    }
}
