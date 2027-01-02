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
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import com.zekktris.AppState
import com.zekktris.data.Config
import com.zekktris.data.HiddenText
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
 * `code`, **bold**, *italic* / _italic_, __underline__, ~~strike~~,
 * ||hidden words|| (HiddenWords.kt), > quote lines, user/role/channel mentions + @everyone/@here (accent), and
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
    val blocks = remember(text) { messageBlocks(text) }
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
                        RenderedText(buildInline(body, b.hidden, p.accent, resolve, emojiUrl, used), used, quoted)
                    }
                    if (rendered.quoted) {
                        Row(Modifier.padding(vertical = 1.dp).height(IntrinsicSize.Min)) {
                            Box(Modifier.width(3.dp).fillMaxHeight().clip(RoundedCornerShape(2.dp)).background(p.line))
                            Words(rendered, ZkInk.ink2, jumbo = false, onLink, Modifier.padding(start = 8.dp))
                        }
                    } else {
                        Words(rendered, color, jumbo, onLink)
                    }
                }
            }
        }
    }
}

@Composable
private fun Words(rendered: RenderedText, color: Color, jumbo: Boolean, onLink: (String) -> Unit, modifier: Modifier = Modifier) {
    val text = rendered.annotated
    val inline = emojiInlineContent(rendered.emoji)
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val cover = rememberCover(text)
    val links = Modifier.opensLinks(text, { layout }, { cover?.covers(it) == true }, onLink)
    val words = @Composable { around: Modifier ->
        Text(
            text,
            color = color,
            fontFamily = if (jumbo) FontFamily.Default else ZkSans,
            fontSize = if (jumbo) 34.sp else 15.sp,
            inlineContent = inline,
            onTextLayout = { layout = it; cover?.laidOut(it) },
            modifier = around.then(links),
        )
    }
    if (cover == null) words(modifier)
    else UnderFog(cover, color, modifier, { text.links().filterNot { cover.covers(it.start) }.map { it.opens(onLink) } }, words)
}

private fun AnnotatedString.links() = getStringAnnotations(LINK, 0, length)

private fun AnnotatedString.Range<String>.opens(onLink: (String) -> Unit) = CustomAccessibilityAction("Open $item") { onLink(item); true }

/**
 * A tap on a link opens it, unless it [isHidden]. Everything else is left to
 * the message around the text, also holding a link: that is why it isn't
 * Compose's own LinkAnnotation, which keeps every touch that begins on it.
 */
private fun Modifier.opensLinks(text: AnnotatedString, layout: () -> TextLayoutResult?, isHidden: (Int) -> Boolean, onLink: (String) -> Unit): Modifier {
    val links = text.links()
    if (links.isEmpty()) return this
    return pointerInput(text, onLink) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            val link = layout()?.characterAt(down.position)?.takeUnless(isHidden)?.let { at -> links.find { at >= it.start && at < it.end } } ?: return@awaitEachGesture
            val up = withTimeoutOrNull(viewConfiguration.longPressTimeoutMillis) { waitForUpOrCancellation() } ?: return@awaitEachGesture
            up.consume()
            onLink(link.item)
        }
    }.semantics {
        customActions = links.map { it.opens(onLink) }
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

internal sealed interface Block {
    /** With a sign in the place of each of its [hidden] words (HiddenText). */
    data class Plain(val text: String, val hidden: List<String> = emptyList()) : Block
    data class Code(val text: String) : Block
}

/** (A first line of its own may name the language.) */
private val FENCE = Regex("```(?:[a-zA-Z0-9+#._-]*\\n)?([\\s\\S]*?)```")

internal fun messageBlocks(text: String): List<Block> {
    val (around, hidden) = HiddenText.apart(text)
    var given = 0
    return splitBlocks(around).map { block ->
        if (block !is Block.Plain) return@map block
        val here = block.text.count { it == HiddenText.SIGN }
        given += here
        block.copy(hidden = hidden.subList(given - here, given))
    }
}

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
private val CODE get() = SpanStyle(fontFamily = FontFamily.Monospace, background = ZkInk.ink4.copy(alpha = 0.2f))
private val EMOJI_TOKEN = Regex(":([a-zA-Z0-9_]{2,32}):")

/**
 * A single left-to-right scan producing a styled AnnotatedString. [hidden]:
 * the words that belong in the place of each sign in the text (HiddenText).
 * [emojiUrl] maps a custom-emoji `:name:` to its image URL (null if unknown);
 * matched ones are emitted as inline-content placeholders and recorded in
 * [usedEmoji] (name → url) for the caller to build InlineTextContent.
 */
internal fun buildInline(
    text: String,
    hidden: List<String>,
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
        var place = 0

        fun style() = SpanStyle(
            fontWeight = if ("**" in open) FontWeight.Bold else null,
            fontStyle = if ("*" in open || "_" in open) FontStyle.Italic else null,
            textDecoration = when {
                "__" in open && "~~" in open -> TextDecoration.combine(listOf(TextDecoration.Underline, TextDecoration.LineThrough))
                "__" in open -> TextDecoration.Underline
                "~~" in open -> TextDecoration.LineThrough
                else -> null
            },
        )
        fun emit(s: String) { pushStyle(style()); append(s); pop() }

        while (i < n) {
            // Hidden words: on one line with the rest, also where code stands in them.
            if (text[i] == HiddenText.SIGN && place < hidden.size) {
                pushStringAnnotation(HIDDEN, place.toString()); pushStyle(style())
                splitBlocks(hidden[place++]).forEachIndexed { n, block ->
                    if (n > 0) append("\n")
                    when (block) {
                        is Block.Plain -> append(buildInline(block.text, emptyList(), accent, resolve, emojiUrl, usedEmoji))
                        is Block.Code -> withStyle(CODE) { append(block.text) }
                    }
                }
                pop(); pop()
                i++; continue
            }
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
                withStyle(CODE) { append(text.substring(i + 1, end)) }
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
