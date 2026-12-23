package com.zekktris.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.blur
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import com.zekktris.data.Config
import com.zekktris.ui.theme.ZkTheme

/** The shape of every banner, a person's or a server's, in all our apps. The
 *  server cuts them to it, so all of a banner is seen. */
private const val BANNER_SHAPE = 16f / 9f

/** More than the widest phone gives it. On a tablet it would go on until there
 *  is room for nothing else. iPhone and web stop here too. */
private val BANNER_MAX_HEIGHT = 280.dp

/** And no more than this part of the window, for a phone on its side. */
private const val BANNER_MAX_PART = 0.4f

/** How high a banner is in a place this wide. */
internal fun bannerHeight(place: Dp, window: Dp): Dp =
    minOf(place / BANNER_SHAPE, BANNER_MAX_HEIGHT, window * BANNER_MAX_PART)

/**
 * A banner, as wide as its place. Where that would be too high it is in the
 * middle, still whole, and a blurred copy fills the sides.
 *
 * [picture] is an address from the server or the Uri of one just picked.
 * [fallback] is there without one, and until it has loaded. [content] is drawn
 * over it, in the whole width.
 */
@Composable
fun Banner(
    picture: Any?,
    modifier: Modifier = Modifier,
    contentDescription: String? = null,
    fallback: Brush = SolidColor(ZkTheme.palette.bg3),
    content: @Composable BoxScope.() -> Unit = {},
) {
    val model = if (picture is String) Config.absoluteUrl(picture) else picture
    val window = LocalConfiguration.current.screenHeightDp.dp
    BoxWithConstraints(modifier.fillMaxWidth().background(fallback)) {
        val height = bannerHeight(maxWidth, window)
        val sides = height < maxWidth / BANNER_SHAPE
        Box(Modifier.fillMaxWidth().height(height), contentAlignment = Alignment.Center) {
            if (model != null) {
                var shown by remember(model) { mutableStateOf(false) }
                // Not before the banner: both would download it.
                if (sides && shown) BannerSides(model)
                SpotPicture(
                    model, contentDescription,
                    if (sides) Modifier.fillMaxHeight().aspectRatio(BANNER_SHAPE) else Modifier.fillMaxSize(),
                    onShown = { shown = true },
                )
            }
            content()
        }
    }
}

/** The same banner, blurred and darker. Of one that moves, a still. */
@Composable
private fun BoxScope.BannerSides(model: Any) {
    val ctx = LocalContext.current
    AsyncImage(
        model = remember(model) {
            // So few pixels are soft once they are stretched. Before Android
            // 12 that is all the blur there is.
            stillOf(ctx, model).size(16, 9).memoryCacheKey("$model blurred").build()
        },
        contentDescription = null,
        modifier = Modifier.matchParentSize().blur(24.dp),
        contentScale = ContentScale.Crop,
        colorFilter = ColorFilter.tint(Color.Black.copy(alpha = 0.25f), BlendMode.SrcAtop),
    )
}
