package com.zekktris.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.DragHandle
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import com.zekktris.AppState
import com.zekktris.AppStore
import com.zekktris.data.ServerBarRow
import com.zekktris.data.changeTo
import com.zekktris.data.model.GuildFolder
import com.zekktris.data.moving
import com.zekktris.data.rows
import com.zekktris.ui.components.BottomSheet
import com.zekktris.ui.components.GuildIcon
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkStatus
import com.zekktris.ui.theme.ZkTheme
import kotlin.math.roundToInt

private val ROW_HEIGHT = 48.dp

/** A folder's own colour, null if it has none. */
internal val GuildFolder.tint: Color?
    get() = color?.let { c -> runCatching { Color(android.graphics.Color.parseColor(if (c.startsWith("#")) c else "#$c")) }.getOrNull() }

/** A row under a finger. [rows]: as they were when it was picked up. */
private class RowDrag(val rows: List<ServerBarRow>, val from: Int, private val height: Float) {
    val id get() = rows[from].id

    /** A folder comes with its servers. */
    private val size = 1 + rows.count { it.folder == id }

    /** How far it was dragged down the list. */
    var by by mutableFloatStateOf(0f)

    fun belongs(row: ServerBarRow) = row.id == id || row.folder == id

    /** The rows as they are when it is dropped here. */
    val moved: List<ServerBarRow>
        get() {
            val place = (from + by / height).roundToInt().coerceIn(0, rows.size - size)
            return rows.moving(from, if (place <= from) place else place + size)
        }

    /** From where it would be then to the finger. */
    fun offset(moved: List<ServerBarRow>) =
        by.coerceIn(-from * height, (rows.size - size - from) * height) - (moved.indexOfFirst { it.id == id } - from) * height
}

/**
 * The server bar as a list whose rows can be held and dragged: servers, also
 * into and out of folders, and whole folders (iOS ReorderServersView).
 */
@Composable
fun ReorderServersSheet(store: AppStore, state: AppState, onDismiss: () -> Unit) {
    val p = ZkTheme.palette
    val bar = state.serverBar
    val rows by rememberUpdatedState(remember(bar, state.guilds) { bar.rows(state.guilds.map { it.id }) })
    val guilds = remember(state.guilds) { state.guilds.associateBy { it.id } }
    var drag by remember { mutableStateOf<RowDrag?>(null) }
    var refusal by remember { mutableStateOf<String?>(null) }
    val scroll = rememberScrollState()
    // Where the finger is in what can be seen of the list.
    var finger by remember { mutableFloatStateOf(0f) }
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current

    // Near the edges the list scrolls under the finger.
    LaunchedEffect(drag) {
        if (drag == null) return@LaunchedEffect
        val edge = with(density) { SCROLL_EDGE.toPx() }
        val speed = with(density) { SCROLL_SPEED.toPx() }
        var last = withFrameNanos { it }
        while (true) {
            val now = withFrameNanos { it }
            val past = maxOf(0f, finger - (scroll.viewportSize - edge)) - maxOf(0f, edge - finger)
            val step = scroll.scrollBy((past / edge).coerceIn(-1f, 1f) * speed * (now - last) / 1_000_000_000f)
            drag?.let { it.by += step }
            last = now
        }
    }

    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2, opensFully = true) {
        Column(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
            Text(
                "Reorder Servers",
                color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 15.sp,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
            )
            refusal?.let {
                Text(
                    it,
                    color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 13.sp,
                    modifier = Modifier.padding(start = 20.dp, end = 20.dp, bottom = 12.dp),
                )
            }
            Column(
                Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .verticalScroll(scroll)
                    .pointerInput(Unit) {
                        val height = ROW_HEIGHT.toPx()
                        detectDragGesturesAfterLongPress(
                            onDragStart = { at ->
                                val from = (at.y / height).toInt()
                                if (from in rows.indices) {
                                    finger = at.y - scroll.value
                                    drag = RowDrag(rows, from, height)
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                }
                            },
                            onDrag = { change, amount ->
                                change.consume()
                                finger = change.position.y - scroll.value
                                drag?.let { it.by += amount.y }
                            },
                            onDragEnd = {
                                drag?.let {
                                    val moved = it.moved
                                    refusal = null
                                    if (moved != it.rows) {
                                        store.changeServerBar(store.state.value.serverBar.changeTo(moved)) { why -> refusal = why }
                                    }
                                }
                                drag = null
                            },
                            onDragCancel = { drag = null },
                        )
                    },
            ) {
                val dragged = drag
                val shown = dragged?.moved ?: rows
                val offset = dragged?.offset(shown) ?: 0f
                shown.forEach { row ->
                    key(row.id) {
                        val lifted = dragged?.belongs(row) == true
                        ServerBarRowView(
                            row, guilds[row.id], bar.guildFolders?.firstOrNull { it.id == row.id },
                            Modifier
                                .zIndex(if (lifted) 1f else 0f)
                                .offset { IntOffset(0, if (lifted) offset.roundToInt() else 0) }
                                .padding(horizontal = 12.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (lifted) p.bg3 else p.bg2),
                        )
                    }
                }
            }
            Text(
                if (bar.guildFolders.isNullOrEmpty()) {
                    "Press and hold a server to drag it. This is the order on all your devices."
                } else {
                    "Press and hold a row to drag it. Drop a server between those of a folder, or right below its name, to put it in there. A folder brings its servers with it. This is the order on all your devices."
                },
                color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
            )
        }
    }
}

@Composable
private fun ServerBarRowView(row: ServerBarRow, guild: com.zekktris.data.model.Guild?, folder: GuildFolder?, modifier: Modifier) {
    Row(
        modifier.fillMaxWidth().height(ROW_HEIGHT).padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (row.folder != null) Spacer(Modifier.width(20.dp))
        if (row.isFolder) {
            Box(Modifier.size(32.dp), contentAlignment = Alignment.Center) {
                Icon(Icons.Filled.Folder, contentDescription = null, tint = folder?.tint ?: ZkTheme.palette.accent, modifier = Modifier.size(20.dp))
            }
        } else {
            GuildIcon(url = guild?.iconUrl, name = guild?.name.orEmpty(), size = 32.dp, toneId = row.id)
        }
        Spacer(Modifier.width(10.dp))
        Text(
            if (row.isFolder) folder?.name ?: "Folder" else guild?.name.orEmpty(),
            color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp,
            fontWeight = if (row.isFolder) FontWeight.SemiBold else FontWeight.Normal,
            maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Icon(Icons.Filled.DragHandle, contentDescription = null, tint = ZkInk.ink3, modifier = Modifier.size(18.dp))
    }
}
