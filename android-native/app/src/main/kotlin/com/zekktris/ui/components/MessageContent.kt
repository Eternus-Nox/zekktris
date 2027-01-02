package com.zekktris.ui.components

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import com.zekktris.AppState
import com.zekktris.data.Config
import com.zekktris.data.MessageLinks
import com.zekktris.data.MessageStyles
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkTheme

/**
 * Renders a message body with Discord-style markdown + mentions, matching the
 * iOS renderer. Previously the raw content string was shown verbatim, so
 * **bold**, `code`, <@123>, <#456>, links, etc. all leaked their syntax.
 *
 * Handles: fenced ``` code blocks (monospace, horizontal-scroll), inline
 * `code`, **bold**, *italic* / _italic_, __underline__, ~~strike~~, ||spoiler||,
 * > quote lines, user/role/channel mentions + @everyone/@here (accent), and
 * bare http(s) links (accent, [onLink] when tapped). Emoji-only messages render jumbo.
 */
@Composable
fun MessageContent(
    text: String,
    // The RESOLVERS, not the whole AppState. Both are `remember`ed on the narrow
    // state slices they read, so they are stable across unrelated state emits —
    // whereas AppState itself is a new instance every emit, which under Compose
    // strong skipping recomposed every message row on every presence tick.
    // Hoisting them to the list scope is what lets a row skip.
    resolve: (Char, String) -> String,
    emojiUrl: (String) -> String?,
    onLink: (String) -> Unit,
    modifier: Modifier = Modifier,
    color: Color = ZkInk.ink1,
) {
    val p = ZkTheme.palette
    // Parsing is pure but was re-running for every visible row on every
    // recomposition — i.e. on every unrelated AppState emit (a peer typing, a
    // read ack, a presence change) — on the main thread. Memoize it; the
    // resolvers are themselves remembered on the state slices they read, so
    // they're stable keys.
    val blocks = remember(text) { splitBlocks(text) }
    val jumbo = blocks.size == 1 && blocks[0] is Block.Plain && isEmojiOnly((blocks[0] as Block.Plain).text)

    Column(modifier) {
        blocks.forEach { b ->
            when (b) {
                is Block.Code -> CodeBlock(b.text)
                is Block.Plain -> {
                    val rendered = remember(b, p.accent, resolve, emojiUrl) {
                        val quoted = b.text.lineSequence().all { it.isBlank() || it.startsWith("> ") || it == ">" }
                            && b.text.lineSequence().any { it.startsWith(">") }
                        val body = if (quoted) b.text.lineSequence().joinToString("\n") { it.removePrefix("> ").removePrefix(">") } else b.text
                        // `used` is filled by buildInline as it walks the text (side-effect,
                        // read after) with the custom :emoji: it emitted inline placeholders for.
                        val used = LinkedHashMap<String, String>()
                        RenderedText(buildInline(body, p.accent, resolve, emojiUrl, used), used, quoted)
                    }
                    val inline = emojiInlineContent(rendered.emoji)
                    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
                    val links = Modifier.opensLinks(rendered.annotated, { layout }, onLink)
                    if (rendered.quoted) {
                        Row(Modifier.padding(vertical = 1.dp).height(IntrinsicSize.Min)) {
                            Box(Modifier.width(3.dp).fillMaxHeight().clip(RoundedCornerShape(2.dp)).background(p.line))
                            Text(rendered.annotated, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 15.sp, inlineContent = inline, onTextLayout = { layout = it }, modifier = Modifier.padding(start = 8.dp).then(links))
                        }
                    } else {
                        Text(
                            rendered.annotated,
                            color = color,
                            fontFamily = if (jumbo) FontFamily.Default else ZkSans,
                            fontSize = if (jumbo) 34.sp else 15.sp,
                            inlineContent = inline,
                            onTextLayout = { layout = it },
                            modifier = links,
                        )
                    }
                }
            }
        }
    }
}

/**
 * A tap on a link opens it. Everything else is left to the message around the
 * text, also holding a link: that is why it isn't Compose's own LinkAnnotation,
 * which keeps every touch that begins on it.
 */
private fun Modifier.opensLinks(text: AnnotatedString, layout: () -> TextLayoutResult?, onLink: (String) -> Unit): Modifier {
    val links = text.getStringAnnotations(LINK, 0, text.length)
    if (links.isEmpty()) return this
    return pointerInput(text, onLink) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            val link = layout()?.characterAt(down.position)?.let { at -> links.find { at >= it.start && at < it.end } } ?: return@awaitEachGesture
            val up = withTimeoutOrNull(viewConfiguration.longPressTimeoutMillis) { waitForUpOrCancellation() } ?: return@awaitEachGesture
            up.consume()
            onLink(link.item)
        }
    }.semantics {
        customActions = links.map { link -> CustomAccessibilityAction("Open ${link.item}") { onLink(link.item); true } }
    }
}

/** The character drawn at [place]; null beside the text. */
private fun TextLayoutResult.characterAt(place: Offset): Int? {
    val near = getOffsetForPosition(place)
    return listOf(near - 1, near).find { it in 0 until layoutInput.text.length && getBoundingBox(it).contains(place) }
}

/** One plain block's parse result, computed once and held across recompositions. */
private class RenderedText(
    val annotated: AnnotatedString,
    val emoji: Map<String, String>,
    val quoted: Boolean,
)

/**
 * One [InlineTextContent] per used custom emoji, sized ~1.3em square and
 * vertically centered so it sits inline with text. Coil loads the image.
 */
private fun emojiInlineContent(used: Map<String, String>): Map<String, InlineTextContent> =
    used.entries.associate { (name, url) ->
        "emoji:$name" to InlineTextContent(
            Placeholder(width = 1.3.em, height = 1.3.em, placeholderVerticalAlign = PlaceholderVerticalAlign.Center),
        ) {
            AsyncImage(model = url, contentDescription = ":$name:", contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize())
        }
    }

@Composable
private fun CodeBlock(code: String) {
    val p = ZkTheme.palette
    Box(
        Modifier
            .padding(top = 3.dp)
            .clip(RoundedCornerShape(6.dp))
            .background(p.bg3)
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 10.dp, vertical = 8.dp),
    ) {
        Text(code, color = ZkInk.ink1, fontFamily = FontFamily.Monospace, fontSize = 13.sp)
    }
}

// ---- parsing ---------------------------------------------------------------

private sealed interface Block {
    data class Plain(val text: String) : Block
    data class Code(val text: String) : Block
}

private val FENCE = Regex("```[a-zA-Z0-9+#-]*\\n?([\\s\\S]*?)```")

/** Split fenced ``` code blocks out from the surrounding plain text. */
private fun splitBlocks(text: String): List<Block> {
    val out = mutableListOf<Block>()
    var last = 0
    for (m in FENCE.findAll(text)) {
        if (m.range.first > last) {
            val chunk = text.substring(last, m.range.first)
            if (chunk.isNotEmpty()) out += Block.Plain(chunk.trim('\n'))
        }
        out += Block.Code(m.groupValues[1].trimEnd('\n'))
        last = m.range.last + 1
    }
    if (last < text.length) {
        val chunk = text.substring(last)
        if (chunk.isNotBlank()) out += Block.Plain(chunk.trim('\n'))
    }
    if (out.isEmpty()) out += Block.Plain(text)
    return out
}

private val MENTION = Regex("<@!?(\\d+)>|<@&(\\d+)>|<#(\\d+)>|@everyone|@here")
private const val LINK = "link"
private val EMOJI_TOKEN = Regex(":([a-zA-Z0-9_]{2,32}):")

/**
 * A single left-to-right scan producing a styled AnnotatedString.
 * [emojiUrl] maps a custom-emoji `:name:` to its image URL (null if unknown);
 * matched ones are emitted as inline-content placeholders and recorded in
 * [usedEmoji] (name → url) for the caller to build InlineTextContent.
 */
private fun buildInline(
    text: String,
    accent: Color,
    resolve: (Char, String) -> String,
    emojiUrl: (String) -> String?,
    usedEmoji: MutableMap<String, String>,
): AnnotatedString =
    buildAnnotatedString {
        var i = 0
        val n = text.length
        // The styles the text stands in, by their markers.
        val open = mutableSetOf<String>()

        fun style() = SpanStyle(
            fontWeight = if ("**" in open) FontWeight.Bold else null,
            fontStyle = if ("*" in open || "_" in open) FontStyle.Italic else null,
            textDecoration = when {
                "__" in open && "~~" in open -> TextDecoration.combine(listOf(TextDecoration.Underline, TextDecoration.LineThrough))
                "__" in open -> TextDecoration.Underline
                "~~" in open -> TextDecoration.LineThrough
                else -> null
            },
            color = if ("||" in open) ZkInk.ink4 else Color.Unspecified,
            background = if ("||" in open) ZkInk.ink4.copy(alpha = 0.25f) else Color.Unspecified,
        )
        fun emit(s: String) { pushStyle(style()); append(s); pop() }

        while (i < n) {
            // Every token match is anchored AT the cursor. The old form
            // (`text.substring(i)` then `find` from 0, keeping it only when it
            // landed at offset 0) re-copied and re-scanned the whole remainder
            // once per character, making a long pasted message O(n^2).
            // Mentions + @everyone/@here.
            val mm = MENTION.matchAt(text, i)
            if (mm != null) {
                val token = mm.value
                val label = when {
                    token == "@everyone" -> "@everyone"
                    token == "@here" -> "@here"
                    mm.groupValues[1].isNotEmpty() -> "@" + resolve('@', mm.groupValues[1])
                    mm.groupValues[2].isNotEmpty() -> "@" + resolve('&', mm.groupValues[2])
                    else -> "#" + resolve('#', mm.groupValues[3])
                }
                pushStyle(SpanStyle(color = accent, fontWeight = FontWeight.Medium))
                append(label); pop()
                i += token.length; continue
            }
            // Bare links.
            val link = MessageLinks.at(text, i, open.toList())
            if (link != null) {
                pushStringAnnotation(LINK, link); pushStyle(style().copy(color = accent)); append(link); pop(); pop()
                i += link.length; continue
            }
            // Inline code — literal, no nested formatting.
            if (text[i] == '`' && text.indexOf('`', i + 1) > i) {
                val end = text.indexOf('`', i + 1)
                pushStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = ZkInk.ink4.copy(alpha = 0.2f)))
                append(text.substring(i + 1, end)); pop()
                i = end + 1; continue
            }
            // Custom :emoji: — render as an inline image when the name is known.
            if (text[i] == ':') {
                val em = EMOJI_TOKEN.matchAt(text, i)
                if (em != null) {
                    val name = em.groupValues[1]
                    val url = emojiUrl(name)
                    if (url != null) {
                        usedEmoji[name] = url
                        appendInlineContent("emoji:$name", ":$name:")
                        i += em.value.length; continue
                    }
                }
            }
            // Bold, italic and the like.
            val marker = MessageStyles.at(text, i, open)
            if (marker != null) {
                if (!open.remove(marker)) open += marker
                i += marker.length; continue
            }
            emit(text[i].toString()); i += 1
        }
    }

// ---- mention resolution ----------------------------------------------------

/** Resolver: ('@',id)->userName, ('&',id)->roleName, ('#',id)->channelName.
 *  Remembered on the state slices it reads so the parse it keys can survive
 *  AppState emits that touch nothing a mention resolves against. */
@Composable
fun rememberMentionResolver(state: AppState): (Char, String) -> String =
    remember(state.me, state.membersByGuild, state.dms, state.channelsByGuild) {
        { kind: Char, id: String ->
            when (kind) {
                '@' -> {
                    val name = if (id == state.me?.id) state.me?.bestName
                    else state.membersByGuild.values.asSequence().flatten().firstOrNull { it.userId == id }?.user?.bestName
                        ?: state.dms.asSequence().mapNotNull { it.recipients }.flatten().firstOrNull { it.id == id }?.bestName
                    name ?: "unknown"
                }
                '#' -> state.channelsByGuild.values.asSequence().flatten().firstOrNull { it.id == id }?.name ?: "channel"
                else -> "role"
            }
        }
    }

/** Resolver: custom-emoji `:name:` → absolute image URL (null if not a known guild emoji). */
@Composable
fun rememberEmojiResolver(state: AppState): (String) -> String? =
    remember(state.guildEmojis) {
        val byName = state.guildEmojis.associate { it.name to (Config.absoluteUrl(it.url) ?: it.url) }
        // Bound to a typed val first: a block ending in a bare lambda literal parses
        // as a second trailing lambda to remember(), not as the block's value.
        val resolve: (String) -> String? = { name -> byName[name] }
        resolve
    }

// ---- emoji-only detection --------------------------------------------------

/** True when the message is only emoji (+ whitespace) and reasonably short. */
private fun isEmojiOnly(text: String): Boolean {
    val t = text.trim()
    if (t.isEmpty()) return false
    var count = 0
    var i = 0
    while (i < t.length) {
        val cp = t.codePointAt(i)
        val chars = Character.charCount(cp)
        val c = t[i]
        if (c.isWhitespace()) { i += chars; continue }
        if (!isEmojiCodepoint(cp)) return false
        count++
        i += chars
    }
    return count in 1..12
}

private fun isEmojiCodepoint(cp: Int): Boolean =
    (cp in 0x1F000..0x1FAFF) || (cp in 0x2600..0x27BF) || (cp in 0x2190..0x21FF) ||
        (cp in 0x2B00..0x2BFF) || (cp in 0xFE00..0xFE0F) || (cp in 0x1F1E6..0x1F1FF) ||
        cp == 0x200D || (cp in 0x20D0..0x20FF)
