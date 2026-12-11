package com.zekktris.ui.components

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zekktris.AppState
import com.zekktris.AppStore
import com.zekktris.data.Pokes
import com.zekktris.data.model.PendingPoke
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkTheme
import kotlinx.coroutines.delay

// The surfaces a PENDING poke shows on (AppState.pendingPokes; the rules are in
// com.zekktris.data.Pokes): the strip pinned above the DM list, the same rows
// in the Mentions pane, the DM row's pill, the bar under a DM's header and the
// rail's DM tile badge. iOS draws the same set (PokesStrip, PokePendingBar…).

/** A DM whose notifications are off: its pokes stay off the loud surfaces
 *  (strip, Mentions rows, rail badge, banner); its row keeps the quiet pill. */
fun AppState.pokeMuted(channelId: String): Boolean = notificationOverrides["channel:$channelId"] == "nothing"

/** Who poked: the viewer's nickname for them, their name on the DM, or — for
 *  a DM this device hasn't loaded — the name the live POKE carried. */
fun pokerName(store: AppStore, state: AppState, channelId: String, poke: PendingPoke): String {
    val dm = state.dms.firstOrNull { it.id == channelId }
    val peer = dm?.recipients?.firstOrNull { it.id == poke.initiatorId } ?: dm?.recipients?.firstOrNull()
    return store.dmNickname(peer?.id ?: poke.initiatorId) ?: peer?.bestName ?: poke.initiatorName ?: "Someone"
}

/** "poked you", "sent you a heart ×3": what happened, with the count when
 *  more than one is waiting. */
private fun pokeVerb(poke: PendingPoke): String =
    Pokes.variant(poke.pokeType).verb + if (poke.count > 1) " ×${poke.count}" else ""

/** The clock the ages read, ticking once a minute so "now" turns into "1m". */
@Composable
private fun rememberMinuteClock(): Long {
    val now by produceState(System.currentTimeMillis()) {
        while (true) {
            delay(60_000)
            value = System.currentTimeMillis()
        }
    }
    return now
}

/** The poke-back chip: the poke's own emoji in an accent-tinted circle (18%
 *  fill, 45% stroke — the in-app banner's chip), sending the same variant. */
@Composable
private fun PokeBackChip(emoji: String, onClick: () -> Unit) {
    val p = ZkTheme.palette
    Box(
        Modifier
            .size(32.dp)
            .clip(CircleShape)
            .background(p.accent.copy(alpha = 0.18f))
            .border(1.dp, p.accent.copy(alpha = 0.45f), CircleShape)
            .clickable(onClick = onClick)
            .semantics { contentDescription = "Poke back" },
        contentAlignment = Alignment.Center,
    ) { Text(emoji, fontSize = 15.sp) }
}

@Composable
private fun DismissX(onClick: () -> Unit) {
    Icon(
        Icons.Filled.Close, "Dismiss", tint = ZkInk.ink3,
        modifier = Modifier.clip(CircleShape).clickable(onClick = onClick).padding(8.dp).size(14.dp),
    )
}

/**
 * One pending poke: emoji · name · verb · age, then a poke-back chip and the
 * ×. Tapping the row opens the DM. The strip above the DM list and the
 * Mentions pane's Pokes section are made of these.
 */
@Composable
fun PokeRow(store: AppStore, state: AppState, row: Pokes.Row, now: Long) {
    val ctx = LocalContext.current
    val poke = row.poke
    val name = pokerName(store, state, row.channelId, poke)
    val age = Pokes.age(poke.createdAt, now)
    Row(
        Modifier
            .fillMaxWidth()
            .clickable { store.openPokeDm(row.channelId) }
            .padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(poke.emoji, fontSize = 18.sp)
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(color = ZkInk.ink1, fontWeight = FontWeight.SemiBold)) { append(name) }
                withStyle(SpanStyle(color = ZkInk.ink2)) { append(" " + pokeVerb(poke)) }
                if (age.isNotEmpty()) withStyle(SpanStyle(color = ZkInk.ink3, fontSize = 11.sp)) { append(" · $age") }
            },
            fontFamily = ZkSans, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(start = 10.dp, end = 8.dp).weight(1f),
        )
        PokeBackChip(poke.emoji) {
            store.pokeBack(row.channelId) { err ->
                android.widget.Toast.makeText(ctx, err, android.widget.Toast.LENGTH_SHORT).show()
            }
        }
        DismissX { store.dismissPoke(row.channelId) }
    }
}

/**
 * The pokes waiting for an answer, pinned above the DM list (iOS: the slot
 * the share banner uses): one row per DM, newest first, muted DMs left out.
 * More than [Pokes.STRIP_ROWS] fold into "+N more". Nothing when nothing is
 * pending.
 */
@Composable
fun PokesStrip(store: AppStore, state: AppState) {
    val rows = Pokes.rows(state.pendingPokes) { state.pokeMuted(it) }
    if (rows.isEmpty()) return
    val p = ZkTheme.palette
    val now = rememberMinuteClock()
    var expanded by remember { mutableStateOf(false) }
    val shown = if (expanded) rows else rows.take(Pokes.STRIP_ROWS)
    Column(Modifier.fillMaxWidth().background(p.accent.copy(alpha = 0.10f))) {
        Column(Modifier.padding(vertical = 4.dp)) {
            shown.forEach { PokeRow(store, state, it, now) }
            val more = rows.size - Pokes.STRIP_ROWS
            if (more > 0) {
                Text(
                    if (expanded) "Show less" else "+$more more",
                    color = p.accent, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 12.sp,
                    modifier = Modifier
                        .padding(start = 8.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .clickable { expanded = !expanded }
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                )
            }
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(p.lineSoft))
    }
}

/**
 * The DM row's pill: the waiting poke's emoji, accent-tinted (the E2EE lock
 * idiom). It pops in while unseen — again for each new poke — and sits still,
 * quieter, once seen.
 */
@Composable
fun PokePill(poke: PendingPoke, modifier: Modifier = Modifier) {
    val p = ZkTheme.palette
    val scale = remember(poke.id) { Animatable(if (poke.seen) 1f else 0.3f) }
    LaunchedEffect(poke.id) {
        if (scale.value < 1f) {
            scale.animateTo(1f, spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMediumLow))
        }
    }
    Text(
        poke.emoji,
        fontSize = 13.sp,
        modifier = modifier
            .graphicsLayer { scaleX = scale.value; scaleY = scale.value }
            .clip(CircleShape)
            .background(p.accent.copy(alpha = if (poke.seen) 0.10f else 0.15f))
            .border(1.dp, p.accent.copy(alpha = if (poke.seen) 0.25f else 0.45f), CircleShape)
            .padding(horizontal = 6.dp, vertical = 3.dp),
    )
}

/**
 * The bar under a 1:1 DM's header while its poke waits for an answer:
 * "👉 Alice poked you · 2h  [Poke back] ✕" — the pet bar's look. Poke back
 * sends the same variant; ✕ dismisses it (on every device, where the server
 * keeps poke state).
 */
@Composable
fun PokePendingBar(store: AppStore, state: AppState, channelId: String, poke: PendingPoke) {
    val p = ZkTheme.palette
    val ctx = LocalContext.current
    val now = rememberMinuteClock()
    val name = pokerName(store, state, channelId, poke)
    val age = Pokes.age(poke.createdAt, now)
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .background(p.bg2)
                .padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(poke.emoji, fontSize = 16.sp)
            Text(
                buildAnnotatedString {
                    withStyle(SpanStyle(color = ZkInk.ink1, fontWeight = FontWeight.SemiBold)) { append(name) }
                    append(" " + pokeVerb(poke))
                    if (age.isNotEmpty()) withStyle(SpanStyle(color = ZkInk.ink3)) { append(" · $age") }
                },
                color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(start = 8.dp, end = 8.dp),
            )
            Text(
                "Poke back",
                color = Color.White, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 12.sp, maxLines = 1,
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(p.accent)
                    .clickable {
                        store.pokeBack(channelId) { err ->
                            android.widget.Toast.makeText(ctx, err, android.widget.Toast.LENGTH_SHORT).show()
                        }
                    }
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            )
            Box(Modifier.padding(start = 2.dp)) { DismissX { store.dismissPoke(channelId) } }
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(p.line))
    }
}

/** The rail DM tile's badge while a poke nobody has looked at waits: its
 *  emoji on an accent disc, ringed in the rail's colour. */
@Composable
fun RailPokeBadge(emoji: String, modifier: Modifier = Modifier) {
    val p = ZkTheme.palette
    Box(
        modifier
            .size(20.dp)
            .clip(CircleShape)
            .background(p.bg0)
            .padding(2.dp)
            .clip(CircleShape)
            .background(p.accent.copy(alpha = 0.30f))
            .border(1.dp, p.accent.copy(alpha = 0.7f), CircleShape)
            .semantics { contentDescription = "New poke" },
        contentAlignment = Alignment.Center,
    ) { Text(emoji, fontSize = 9.sp, lineHeight = 9.sp) }
}
