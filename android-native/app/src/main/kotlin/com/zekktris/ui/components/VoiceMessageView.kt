package com.zekktris.ui.components

import android.media.AudioAttributes
import android.media.MediaDataSource
import android.media.MediaPlayer
import android.util.Base64
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zekktris.AppStore
import com.zekktris.data.CleartextPolicy
import com.zekktris.data.Config
import com.zekktris.data.model.Attachment
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkTheme
import kotlinx.coroutines.delay

/**
 * A voice-message attachment: play/pause + waveform + elapsed/duration.
 * Mirrors iOS VoiceMessageView.
 *
 * Plain clips stream from their URL. An E2EE clip (.zke) needs [store],
 * [channelId] and [e2eeUnlocked]: once the DM is unlocked it is fetched and
 * decrypted IN MEMORY ([AppStore.decryptedAttachment] — the plaintext lives
 * only in its in-memory cache, never on disk) and played from those bytes
 * through a [MediaDataSource]. Relocking (or the row leaving) releases the
 * player and drops the bytes. MediaPlayer plays what any platform records:
 * AAC/M4A (iOS, Android, Safari) and WebM/Opus (Chromium, Firefox).
 * Duration and waveform are plaintext metadata either way, so the row draws
 * before anything is downloaded.
 */
@Composable
fun VoiceMessageView(
    att: Attachment,
    store: AppStore? = null,
    channelId: String? = null,
    e2eeUnlocked: Boolean = false,
) {
    val p = ZkTheme.palette
    val encrypted = isZke(att)
    // MediaPlayer fetches outside the OkHttp guard: plain http:// only to a
    // local-network host (CleartextPolicy).
    val url = if (encrypted) null else Config.absoluteUrl(att.url)?.takeIf { CleartextPolicy.allows(it) }
    if (!encrypted && url == null) return
    // An encrypted clip can only play from this app's crypto layer.
    if (encrypted && (store == null || channelId == null)) return
    val levels = remember(att.waveform) { decodeWaveform(att.waveform) }
    var playing by remember(att.id) { mutableStateOf(false) }
    var prepared by remember(att.id) { mutableStateOf(false) }
    var positionMs by remember(att.id) { mutableIntStateOf(0) }
    var durationMs by remember(att.id) { mutableIntStateOf((att.durationSeconds ?: 0) * 1000) }
    var player by remember(att.id) { mutableStateOf<MediaPlayer?>(null) }

    // ── The encrypted clip's plaintext (memory only) ───────────────────────
    var plain by remember(att.id) { mutableStateOf<ByteArray?>(null) }
    var decryptFailed by remember(att.id) { mutableStateOf(false) }
    // The download of a clip still on its way (a determinate ring once the
    // length is known).
    val meter = remember(att.id) { DownloadMeter() }
    // Keyed on the unlock: a clip that sat locked plays as soon as the DM is
    // unlocked, without the row having to scroll away and back first.
    LaunchedEffect(att.id, encrypted, e2eeUnlocked) {
        if (!encrypted) return@LaunchedEffect
        if (!e2eeUnlocked || att.blobExpired || store == null || channelId == null) {
            // Relocked: the player (below) goes with the bytes.
            plain = null; decryptFailed = false; meter.reset()
            return@LaunchedEffect
        }
        if (plain != null) return@LaunchedEffect
        decryptFailed = false
        meter.reset()
        val bytes = store.decryptedAttachment(channelId, att) { got, total -> meter.update(got, total) }
        plain = bytes
        decryptFailed = bytes == null
    }

    // One player per source; a new source (or a relock) releases the old one.
    DisposableEffect(att.id, url, plain) {
        val src = plain
        if (url == null && src == null) return@DisposableEffect onDispose {}
        prepared = false
        playing = false
        positionMs = 0
        val mp = MediaPlayer()
        runCatching {
            mp.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            if (src != null) mp.setDataSource(ByteArrayMediaSource(src)) else mp.setDataSource(url)
            mp.setOnPreparedListener { prepared = true; if (it.duration > 0) durationMs = it.duration }
            mp.setOnCompletionListener { playing = false; positionMs = 0; runCatching { mp.seekTo(0) } }
            // A clip MediaPlayer can't play: back to a still, unplayable row
            // instead of a stuck pause button.
            mp.setOnErrorListener { _, _, _ -> prepared = false; playing = false; true }
            mp.prepareAsync()
        }
        player = mp
        onDispose {
            if (player === mp) player = null
            prepared = false
            playing = false
            runCatching { mp.release() }
        }
    }
    LaunchedEffect(playing, prepared) {
        while (playing && prepared) {
            positionMs = runCatching { player?.currentPosition ?: 0 }.getOrDefault(0)
            delay(80)
        }
    }

    val progress = if (durationMs > 0) (positionMs.toFloat() / durationMs).coerceIn(0f, 1f) else 0f
    // What sits in the play button's place for an encrypted clip that can't
    // play yet: a lock (locked), a clock (the original expired), a ring while
    // it downloads and decrypts.
    val locked = encrypted && !e2eeUnlocked
    val expired = encrypted && att.blobExpired
    val loading = encrypted && e2eeUnlocked && !expired && plain == null && !decryptFailed
    Row(
        Modifier
            .padding(top = 4.dp).widthIn(max = 260.dp)
            .clip(RoundedCornerShape(12.dp)).background(p.bg2)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            Modifier.size(30.dp).clip(CircleShape)
                .clickable(enabled = prepared) {
                    val mp = player ?: return@clickable
                    if (playing) { runCatching { mp.pause() }; playing = false }
                    else { runCatching { mp.start() }; playing = true }
                },
            contentAlignment = Alignment.Center,
        ) {
            when {
                locked -> Icon(Icons.Filled.Lock, "Encrypted voice message — unlock to play", tint = ZkInk.ink3, modifier = Modifier.size(20.dp))
                expired -> Icon(Icons.Filled.Schedule, "Original expired", tint = ZkInk.ink3, modifier = Modifier.size(20.dp))
                loading -> {
                    val f = meter.fraction
                    if (f != null) {
                        CircularProgressIndicator(
                            progress = { f }, color = p.accent, trackColor = ZkInk.ink4.copy(alpha = 0.3f),
                            strokeWidth = 2.dp, modifier = Modifier.size(22.dp),
                        )
                    } else {
                        CircularProgressIndicator(color = ZkInk.ink3, strokeWidth = 2.dp, modifier = Modifier.size(22.dp))
                    }
                }
                else -> Icon(
                    if (playing) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                    when {
                        decryptFailed -> "Couldn't decrypt this voice message"
                        playing -> "Pause"
                        else -> "Play"
                    },
                    tint = if (prepared) p.accent else ZkInk.ink4,
                    modifier = Modifier.size(30.dp),
                )
            }
        }
        WaveformBars(levels, progress, p.accent, Modifier.weight(1f).height(28.dp))
        Text(formatMs(if (playing || positionMs > 0) positionMs else durationMs), color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp)
    }
}

/** Plays a decrypted clip straight from memory: MediaPlayer reads the bytes
 *  through this, so the plaintext never becomes a file. */
private class ByteArrayMediaSource(private val bytes: ByteArray) : MediaDataSource() {
    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (position >= bytes.size) return -1
        val n = minOf(size.toLong(), bytes.size - position).toInt()
        System.arraycopy(bytes, position.toInt(), buffer, offset, n)
        return n
    }

    override fun getSize(): Long = bytes.size.toLong()

    override fun close() {}
}

@Composable
private fun WaveformBars(levels: List<Float>, progress: Float, accent: androidx.compose.ui.graphics.Color, modifier: Modifier = Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        val n = levels.size
        levels.forEachIndexed { i, lvl ->
            val played = n > 1 && i.toFloat() / (n - 1) <= progress
            Box(
                Modifier.weight(1f)
                    .height((3f + lvl * 25f).dp)
                    .clip(RoundedCornerShape(1.dp))
                    .background(if (played) accent else ZkInk.ink4),
            )
        }
    }
}

private fun decodeWaveform(b64: String?): List<Float> {
    if (b64.isNullOrBlank()) return List(32) { 0.3f }
    return runCatching {
        Base64.decode(b64, Base64.DEFAULT).map { (it.toInt() and 0xFF) / 255f }
    }.getOrNull()?.takeIf { it.isNotEmpty() } ?: List(32) { 0.3f }
}

private fun formatMs(ms: Int): String {
    val total = ms / 1000
    return "%d:%02d".format(total / 60, total % 60)
}
