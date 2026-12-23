package com.zekktris.ui.components

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.drawable.Animatable
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import coil.decode.BitmapFactoryDecoder
import coil.imageLoader
import coil.memory.MemoryCache
import coil.request.ImageRequest
import com.zekktris.AppStore
import com.zekktris.PictureSpot
import com.zekktris.ui.theme.ZkSans

// What profile pictures, server pictures and banners have in common.

/** Fills its spot from the middle, and moves if it is one that does (Android
 *  8 only plays GIFs: an animated WebP is its first frame there). [onShown]:
 *  it has loaded. */
@Composable
fun SpotPicture(model: Any, contentDescription: String?, modifier: Modifier = Modifier, onShown: () -> Unit = {}) {
    val ctx = LocalContext.current
    val still = MemoryCache.Key("$model still")
    var moving by remember(model) { mutableStateOf<Animatable?>(null) }
    AsyncImage(
        model = remember(model) { ImageRequest.Builder(ctx).data(model).placeholderMemoryCacheKey(still).build() },
        contentDescription = contentDescription,
        modifier = moving?.let { modifier.playsInSight(it) } ?: modifier,
        contentScale = ContentScale.Crop,
        onSuccess = {
            val picture = it.result.drawable
            moving = picture as? Animatable
            // Only one that stands still is kept in memory. One that moves is
            // read again wherever a list shows it, and would flash each time:
            // its first frame is there until then.
            if (picture is Animatable && ctx.imageLoader.memoryCache?.get(still) == null) {
                val first = stillOf(ctx, model).size(picture.intrinsicWidth, picture.intrinsicHeight)
                ctx.imageLoader.enqueue(first.memoryCacheKey(still).build())
            }
            onShown()
        },
    )
}

/** A picture that stands still: the first frame of one that moves. Kept in
 *  memory only under a key of its own, or it would be shown in the place of
 *  the one that moves. */
internal fun stillOf(ctx: Context, model: Any) =
    ImageRequest.Builder(ctx).data(model).decoderFactory(BitmapFactoryDecoder.Factory())

/** Android would go on playing it where it has been scrolled out of sight, and
 *  wake up for every frame. With "Remove animations" on it stands still, as on
 *  iOS. */
private fun Modifier.playsInSight(picture: Animatable) = onGloballyPositioned {
    val plays = !it.boundsInWindow().isEmpty && ValueAnimator.areAnimatorsEnabled()
    if (plays && !picture.isRunning) picture.start()
    if (!plays && picture.isRunning) picture.stop()
}

/** Opens the phone's photos. What is picked goes up to [spot] right away, and
 *  a refusal is shown wherever the person is by then. */
@Composable
fun rememberPicturePicker(store: AppStore, spot: PictureSpot): () -> Unit {
    val ctx = LocalContext.current.applicationContext
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { picked ->
        picked?.let { store.setPicture(spot, it) { why -> Toast.makeText(ctx, why, Toast.LENGTH_LONG).show() } }
    }
    return { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
}

/** On a spot while its new picture is on its way. */
@Composable
fun UploadingPill(modifier: Modifier = Modifier) {
    Row(
        modifier.clip(RoundedCornerShape(8.dp)).background(Color.Black.copy(alpha = 0.5f)).padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(color = Color.White, strokeWidth = 2.dp, modifier = Modifier.size(12.dp))
        Text(
            "Uploading…", color = Color.White, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 12.sp,
            modifier = Modifier.padding(start = 6.dp),
        )
    }
}
