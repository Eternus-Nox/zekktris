package com.zekktris.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.zekktris.data.BotCommands
import com.zekktris.data.SlashCommands
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkMono
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkTheme

/** Rows that can be seen at once; the half one says that there are more. On a
 *  phone on its side more would push the text box off the screen. */
private const val ROWS = 5.5f
private const val ROWS_ON_ITS_SIDE = 2.5f
private val ROW_HEIGHT = 36.dp

/**
 * What "/" can be, above the text box: the app's own commands, then those of the
 * server's bots. [guildId]: null in a direct chat, which has none of them.
 */
@Composable
internal fun SlashSuggestions(text: String, guildId: String?, bots: BotCommands, onPick: (String) -> Unit) {
    val typed = SlashCommands.typedName(text) ?: return
    if (guildId != null) LaunchedEffect(text, guildId) { bots.ask(guildId) }
    val own = SlashCommands.own(typed)
    val theirs = if (guildId == null) emptyList() else SlashCommands.matching(bots.of(guildId), typed)
    if (own.isEmpty() && theirs.isEmpty()) return
    val rows = if (LocalConfiguration.current.screenHeightDp < 480) ROWS_ON_ITS_SIDE else ROWS
    LazyColumn(
        // (8dp clear of the line above it, like the text box: the typing pill hangs over that.)
        Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, top = 8.dp, bottom = 4.dp)
            .clip(RoundedCornerShape(12.dp)).background(ZkTheme.palette.bg3).heightIn(max = ROW_HEIGHT * rows),
    ) {
        items(own, key = { it.name }) { SuggestionRow(it.usage, it.description, bot = "") { onPick("/${it.name} ") } }
        items(theirs, key = { it.name }) { SuggestionRow("/${it.name}", it.description.orEmpty(), it.botName) { onPick("/${it.name} ") } }
    }
}

@Composable
private fun SuggestionRow(usage: String, about: String, bot: String, onPick: () -> Unit) = Row(
    Modifier.fillMaxWidth().clickable(onClick = onPick).heightIn(min = ROW_HEIGHT).padding(horizontal = 12.dp, vertical = 6.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
) {
    Text(usage, color = ZkInk.ink1, fontFamily = ZkMono, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, maxLines = 1)
    Text(about, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
    if (bot.isNotEmpty()) {
        Text(bot, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 110.dp))
    }
}
