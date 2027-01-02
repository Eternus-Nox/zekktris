package com.zekktris.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Canvas
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.toSize
import com.zekktris.data.PetMotion
import com.zekktris.data.PokeBalloon
import com.zekktris.data.RisingPoke

/** The largest a balloon gets: drawn once at this size and made smaller. */
private const val LARGEST = 54

/** The emojis of a poke, rising over the whole chat. Never in the way of a
 *  touch, and nothing for a screen reader: the bar under the header says it.
 *  The clock is read only while drawing. */
@Composable
fun PokeBalloons(poke: RisingPoke, modifier: Modifier = Modifier) {
    val balloons = remember(poke) { PokeBalloon.all(poke.pokeId, poke.count) }
    val density = LocalDensity.current
    val measurer = rememberTextMeasurer(cacheSize = 0)
    val picture = remember(poke.emoji, density) { pictureOf(poke.emoji, measurer, density) }
    val clock = remember { mutableDoubleStateOf(PetMotion.now()) }
    LaunchedEffect(Unit) {
        while (true) withFrameNanos { clock.doubleValue = PetMotion.now() }
    }
    Canvas(modifier.clipToBounds().graphicsLayer()) {
        val t = clock.doubleValue - poke.start
        val dp = this.density
        val middle = Offset(picture.width / 2f, picture.height / 2f)
        for (one in balloons) {
            val at = one.place(t, size.width / dp.toDouble(), size.height / dp.toDouble()) ?: continue
            val scale = (one.size / LARGEST).toFloat()
            withTransform({
                translate(at.x.toFloat() * dp - middle.x, at.y.toFloat() * dp - middle.y)
                rotate(at.tilt.toFloat(), middle)
                scale(scale, scale, middle)
            }) { drawImage(picture, alpha = at.opacity.toFloat()) }
        }
    }
}

private fun pictureOf(emoji: String, measurer: TextMeasurer, density: Density): ImageBitmap {
    val text = measurer.measure(emoji, TextStyle(fontSize = with(density) { LARGEST.dp.toSp() }))
    val picture = ImageBitmap(text.size.width, text.size.height)
    CanvasDrawScope().draw(density, LayoutDirection.Ltr, Canvas(picture), text.size.toSize()) { drawText(text) }
    return picture
}
