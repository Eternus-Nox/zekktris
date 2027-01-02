package com.zekktris.ui.components

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DoubleState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.zekktris.data.Motion
import com.zekktris.data.PetAct
import com.zekktris.data.PetMotion
import com.zekktris.data.PetPose
import com.zekktris.data.PetReaction
import com.zekktris.data.ZekkPet
import com.zekktris.data.ZekkPetArt
import com.zekktris.data.ZekkPetArt.Ink
import com.zekktris.data.ZekkPetArt.PetShape
import com.zekktris.data.model.PetDTO
import com.zekktris.ui.theme.ZkPalette
import com.zekktris.ui.theme.ZkTheme
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The tap heart's box in the 100-unit space ([ZekkPetArt.heartShapes]:
 *  circles reaching 6.5 units either side and 3.5 above, the point 9 below),
 *  the layer it fades in. */
private val HEART_BOUNDS = Rect(
    ZekkPetArt.HEART_X - 7f, ZekkPetArt.HEART_Y - 4f, ZekkPetArt.HEART_X + 7f, ZekkPetArt.HEART_Y + 10f,
)

/** CSS `ease-out`. */
private val EASE_OUT = CubicBezierEasing(0f, 0f, 0.58f, 1f)

/** The pet's inks as opaque Compose colours for [palette], indexed by
 *  [Ink.ordinal]. A shape's own alpha (the cheeks' [ZekkPetArt.CHEEK_ALPHA])
 *  is applied once, when it is drawn — never baked in here as well. */
private fun petInks(palette: ZkPalette): List<Color> {
    val colors = ZekkPetArt.colorsFor(palette.accent.toArgb(), palette.accent2.toArgb())
    return Ink.entries.map { ink -> Color(ZekkPetArt.rgbOf(ink, colors) or (0xFF shl 24)) }
}

/**
 * A primitive ready to draw: its path and stroke are built once (in
 * composition), not on every frame of the idle animation.
 */
private class Prepared(val shape: PetShape, val path: Path?, val stroke: Stroke?)

private fun linePath(points: List<ZekkPetArt.Point>, close: Boolean): Path = Path().apply {
    points.forEachIndexed { i, p -> if (i == 0) moveTo(p.x, p.y) else lineTo(p.x, p.y) }
    if (close) close()
}

private fun preparePetShape(shape: PetShape): Prepared = when (shape) {
    is PetShape.Oval -> Prepared(shape, null, shape.stroke?.let { Stroke(shape.strokeWidth) })
    is PetShape.Circle, is PetShape.HalfOval -> Prepared(shape, null, null)
    is PetShape.Curve -> Prepared(
        shape,
        Path().apply {
            moveTo(shape.from.x, shape.from.y)
            quadraticBezierTo(shape.control.x, shape.control.y, shape.to.x, shape.to.y)
        },
        Stroke(shape.width, cap = StrokeCap.Round, join = StrokeJoin.Round),
    )
    is PetShape.Lines -> Prepared(
        shape, linePath(shape.points, close = false),
        Stroke(shape.width, cap = StrokeCap.Round, join = StrokeJoin.Round),
    )
    is PetShape.Polygon -> Prepared(
        shape, linePath(shape.points, close = true),
        shape.stroke?.let { Stroke(shape.strokeWidth, join = StrokeJoin.Round) },
    )
}

/** Draw one primitive in the 100-unit space. [lids] (0–1) closes round eyes. */
private fun DrawScope.drawPrepared(p: Prepared, inks: List<Color>, lids: Float = 0f) {
    when (val s = p.shape) {
        is PetShape.Oval -> {
            val e = s.e
            val topLeft = Offset(e.cx - e.rx, e.cy - e.ry)
            val size = Size(2 * e.rx, 2 * e.ry)
            rotate(e.rotate, pivot = Offset(e.cx, e.cy)) {
                drawOval(inks[s.fill.ordinal], topLeft, size)
                if (s.stroke != null && p.stroke != null) drawOval(inks[s.stroke.ordinal], topLeft, size, style = p.stroke)
            }
        }
        is PetShape.Circle -> when {
            s.fill == Ink.Eye && lids > 0f -> {
                val ry = s.r * (1 - 0.85f * lids)
                drawOval(inks[s.fill.ordinal], Offset(s.cx - s.r, s.cy - ry), Size(2 * s.r, 2 * ry))
            }
            s.fill == Ink.Highlight && lids >= 0.5f -> {}
            else -> drawCircle(inks[s.fill.ordinal], s.r, Offset(s.cx, s.cy), alpha = s.alpha)
        }
        is PetShape.Curve -> drawPath(p.path!!, inks[s.stroke.ordinal], style = p.stroke!!)
        is PetShape.Lines -> drawPath(p.path!!, inks[s.stroke.ordinal], style = p.stroke!!)
        is PetShape.Polygon -> {
            drawPath(p.path!!, inks[s.fill.ordinal])
            if (s.stroke != null && p.stroke != null) drawPath(p.path, inks[s.stroke.ordinal], style = p.stroke)
        }
        // 0° is 3 o'clock and angles run clockwise, so 0 → 180 sweeps the
        // bottom half; closing through the centre closes it along its top.
        is PetShape.HalfOval -> drawArc(
            inks[s.fill.ordinal], startAngle = 0f, sweepAngle = 180f, useCenter = true,
            topLeft = Offset(s.cx - s.rx, s.cy - s.ry), size = Size(2 * s.rx, 2 * s.ry),
        )
    }
}

/** The belly and the face: what turns. */
private fun isFront(p: Prepared) = p.shape.part == ZekkPetArt.Part.Belly || p.shape.part == ZekkPetArt.Part.Face

/** A pet's primitives, ready to draw. */
private class PreparedPet(stage: ZekkPet.Stage, mood: ZekkPet.Mood, cracked: Boolean) {
    private val shapes = ZekkPetArt.shapes(stage, mood, if (cracked) 1f else 0f).map(::preparePetShape)
    private val behind = shapes.takeWhile { !isFront(it) }
    private val front = shapes.filter(::isFront)
    private val before = shapes.drop(behind.size + front.size)
    private val body = ZekkPetArt.geometry(stage).body
    private val torso = Path().apply { addOval(Rect(body.cx - body.rx, body.cy - body.ry, body.cx + body.rx, body.cy + body.ry)) }
    private val sleeps = mood == ZekkPet.Mood.Asleep && stage != ZekkPet.Stage.Egg

    /** Into the 100-unit box. */
    fun draw(scope: DrawScope, pose: PetPose, inks: List<Color>) = with(scope) {
        val ground = Offset(ZekkPetArt.GROUND_X, ZekkPetArt.GROUND_Y)
        withTransform({
            translate(pose.x.toFloat(), pose.y.toFloat())
            rotate(pose.tilt.toFloat(), ground)
            scale(pose.wide.toFloat(), pose.tall.toFloat(), ground)
        }) {
            behind.forEach { drawPrepared(it, inks) }
            // It wanders to the side and out of sight as the pet turns.
            val turn = pose.turn * PI / 180
            val facing = cos(turn).toFloat()
            if (facing > 0) {
                withTransform({
                    clipPath(torso)
                    translate(left = (0.8 * body.rx * sin(turn)).toFloat())
                    scale(facing, 1f, Offset(body.cx, 0f))
                }) { front.forEach { drawPrepared(it, inks, pose.lids.toFloat()) } }
            }
            before.forEach { drawPrepared(it, inks) }
            if (sleeps) {
                for (z in ZekkPetArt.zzz(pose.sleep)) {
                    drawPath(linePath(z.points, close = false), inks[Ink.Belly.ordinal], alpha = z.alpha, style = Z_STROKE)
                }
            }
        }
    }
}

private val Z_STROKE = Stroke(2f, cap = StrokeCap.Round, join = StrokeJoin.Round)

/**
 * What a tap on the pet card's pet does: a quick squash and a heart that
 * floats up and fades. Purely local, nothing is sent.
 */
@Stable
class PetTapState internal constructor(private val scope: CoroutineScope) {
    internal var stroked by mutableStateOf<PetReaction?>(null)
        private set

    /** When each heart in flight began. */
    internal val hearts = mutableStateListOf<Double>()

    fun tap() {
        val start = PetMotion.now()
        stroked = PetReaction(PetAct.Squash, start)
        hearts += start
        scope.launch {
            // A little past its end, so its last picture is drawn.
            delay((ZekkPetArt.HEART_SECONDS * 1_000).toLong() + 50)
            hearts -= start
        }
    }
}

@Composable
fun rememberPetTapState(): PetTapState {
    val scope = rememberCoroutineScope()
    return remember(scope) { PetTapState(scope) }
}

/**
 * The Zekk Pet, drawn natively from the shared geometry ([ZekkPetArt]) at
 * [size] (the art's 100-unit box scaled to it), in the viewer's theme: the
 * colours come from [ZkTheme.palette], so a theme switch recolours it at once.
 *
 * It moves by itself ([PetMotion]) unless "Zekk Pet moves" is off or
 * [animated] is false (tiny glyphs). [paused]: nobody can see it just now, so
 * it waits as it is. The clock is read only while drawing, so the motion
 * redraws the canvas without recomposing or measuring anything. [reaction]:
 * what it did last, a hop or a shake. [progress] (0–1 towards the next level)
 * cracks the egg near the end. [tap]: the pet card's squash and hearts.
 */
@Composable
fun ZekkPetArt(
    stage: ZekkPet.Stage,
    mood: ZekkPet.Mood,
    size: Dp,
    modifier: Modifier = Modifier,
    progress: Float = 0f,
    animated: Boolean = true,
    paused: Boolean = false,
    reaction: PetReaction? = null,
    tap: PetTapState? = null,
) {
    val palette = ZkTheme.palette
    val inks = remember(palette) { petInks(palette) }
    val cracked = stage == ZekkPet.Stage.Egg && progress >= ZekkPetArt.CRACK_AT
    val pet = remember(stage, mood, cracked) { PreparedPet(stage, mood, cracked) }
    val heart = remember { ZekkPetArt.heartShapes().map(::preparePetShape) }
    val heartPaint = remember { Paint() }
    val kind = PetMotion.kind(stage, mood)
    val moves = animated && rememberMotion(Motion.Pet).on
    val hearts = tap?.hearts.orEmpty()
    val clock = rememberPetClock(runs = (moves || hearts.isNotEmpty()) && !paused)

    // A layer of its own: what is around it isn't drawn anew with it.
    Canvas(modifier.size(size).graphicsLayer()) {
        val t = clock.doubleValue
        val k = this.size.minDimension / 100f
        scale(k, k, pivot = Offset.Zero) {
            pet.draw(this, if (moves) PetMotion.pose(kind, t, tap?.stroked ?: reaction) else PetPose(), inks)
            for (start in hearts) {
                val u = ((t - start) / ZekkPetArt.HEART_SECONDS).toFloat()
                if (u < 0f || u >= 1f) continue
                // Each heart fades as one layer, as web fades its group: its
                // circles and triangle overlap, and faded one by one their
                // alphas stacked into darker seams where they meet. Where the
                // pet stands still it fades in place, without the rise.
                val f = EASE_OUT.transform(u)
                translate(top = if (moves) -ZekkPetArt.HEART_RISE * f else 0f) {
                    heartPaint.alpha = 1f - f
                    drawIntoCanvas { it.saveLayer(HEART_BOUNDS, heartPaint) }
                    heart.forEach { drawPrepared(it, inks) }
                    drawIntoCanvas { it.restore() }
                }
            }
        }
    }
}

/** The time for what is drawn from it, 30 times a second while it [runs]: to
 *  be read while drawing only. It waits while the app isn't on the screen. */
@Composable
private fun rememberPetClock(runs: Boolean): DoubleState {
    val clock = remember { mutableDoubleStateOf(PetMotion.now()) }
    LaunchedEffect(runs) {
        while (runs) {
            withFrameNanos { clock.doubleValue = PetMotion.now() }
            delay(28) // And up to the next picture of the screen: 33 ms in all.
        }
    }
    return clock
}

/**
 * The header pet next to the streak pill: the same 28dp as the DM avatar,
 * on the theme's chip surface (an egg while the invite is open, the asleep
 * face when asleep). Opens the pet card. [name]: the pet's name as the
 * viewer sees it, for its spoken label (masked for a supervised child with
 * "Blur swear words" on). Only the chip (and its ripple) is rounded: the pet
 * draws over it unclipped, as on iOS, so a sleeping pet's top Z — up by the
 * chip's corner, and further out as it breathes — isn't shaved off.
 */
@Composable
fun DmPetButton(pet: PetDTO, onClick: () -> Unit, name: String = pet.name) {
    val p = ZkTheme.palette
    val label = ZekkPet.headerLabel(pet, name)
    val shape = RoundedCornerShape(6.dp)
    Box(Modifier.size(30.dp), contentAlignment = Alignment.Center) {
        Box(
            Modifier
                .matchParentSize()
                .clip(shape)
                .background(p.bg2)
                .border(1.dp, p.line, shape)
                .clickable(onClick = onClick)
                .semantics { contentDescription = label },
        )
        // No pointer input of its own, so a tap on it reaches the chip.
        ZekkPetArt(
            stage = ZekkPet.displayStage(pet),
            mood = ZekkPet.Mood.of(pet.mood),
            size = 28.dp,
            progress = ZekkPet.artProgress(pet),
        )
    }
}
