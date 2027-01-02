package com.zekktris.ui.screens

import androidx.activity.compose.BackHandler
import kotlin.math.roundToInt
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.animation.core.animateFloatAsState
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.automirrored.filled.InsertDriveFile
import androidx.compose.material.icons.filled.ChevronLeft
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.PhotoLibrary
import androidx.compose.material.icons.automirrored.filled.Reply
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Bookmark
import androidx.compose.material.icons.filled.BookmarkBorder
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.Mood
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Mic
import androidx.compose.runtime.DisposableEffect
import com.zekktris.ui.theme.ZkMono
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.People
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.TouchApp
import androidx.compose.material.icons.outlined.Timer
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.PhotoCamera
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.graphics.painter.ColorPainter
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect
import coil.compose.AsyncImage
import coil.request.ImageRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.unit.Dp
import com.zekktris.data.TransferProgress
import com.zekktris.data.SlashCommands
import com.zekktris.data.MessageLinks
import com.zekktris.AppState
import com.zekktris.AppStore
import com.zekktris.data.Config
import com.zekktris.data.Disappearing
import com.zekktris.data.HiddenText
import com.zekktris.data.Motion
import com.zekktris.data.Pokes
import com.zekktris.data.ZekkPet
import com.zekktris.data.model.Attachment
import com.zekktris.data.model.Channel
import com.zekktris.data.model.ForwardSource
import com.zekktris.data.model.Message
import com.zekktris.data.model.MessageEmbed
import com.zekktris.data.model.Sticker
import com.zekktris.media.PendingFile
import com.zekktris.media.SendAgain
import com.zekktris.media.Unsent
import com.zekktris.ui.components.BottomSheet
import com.zekktris.ui.components.Avatar
import com.zekktris.ui.components.EmojiPickerSheet
import com.zekktris.ui.components.ImageLightbox
import com.zekktris.ui.components.FilledTextField
import com.zekktris.ui.components.MessageContent
import com.zekktris.ui.components.PrimaryButton
import com.zekktris.ui.components.AuthorMark
import com.zekktris.ui.components.NameTag
import com.zekktris.ui.components.StaffName
import com.zekktris.ui.components.StreakPill
import com.zekktris.ui.components.TextBox
import com.zekktris.ui.components.ChatPet
import com.zekktris.ui.components.DmPetButton
import com.zekktris.ui.components.PokeBalloons
import com.zekktris.ui.components.petHiddenKey
import com.zekktris.ui.components.rememberMotion
import com.zekktris.ui.components.ZekkPetArt
import com.zekktris.ui.components.VideoPlayerDialog
import com.zekktris.ui.components.VoiceMessageView
import com.zekktris.ui.components.dayLabel
import com.zekktris.ui.components.shortTime
import com.zekktris.ui.components.withinMinutes
import com.zekktris.ui.components.zkFieldColors
import com.zekktris.ui.theme.ZkInk
import com.zekktris.ui.theme.ZkSans
import com.zekktris.ui.theme.ZkStatus
import com.zekktris.ui.theme.ZkTheme
import com.zekktris.crypto.E2EE
import com.zekktris.crypto.E2EEPassword
import com.zekktris.util.ProfanityFilter

private const val AVATAR_LANE = 52 // avatar area width so grouped lines align
// How close (in rows) to a gapped window's bottom the reader gets before its
// next newer page is fetched: a little early, so reading on rarely meets the
// end, yet not so early that landing on a jump target (about 25 rows from its
// window's end) fetches before the reader has moved.
private const val NEWER_LOOKAHEAD_ROWS = 10

/**
 * MessageList's bottom padding. With the newest row's own 1dp it leaves a
 * 15dp band under the newest message, which "X is typing…" rises into
 * ([TypingPill]: about 13dp of its 17dp, Space Grotesk at 11sp) and so stays
 * 2dp clear of that message's text — iOS keeps the same 15pt
 * (bottomSentinelHeight, 13, plus its 2pt row spacing). 10dp until the
 * typing line moved out of the layout; under our own newest message the
 * band is still 5dp (see [RECEIPT_DROP]).
 */
private val LIST_END_PADDING = 14.dp

/**
 * How much lower our own newest message sits when it ends the list (see
 * MessageList's receiptEndsList): the list's bottom padding
 * ([LIST_END_PADDING]) shrinks by this under it, so its "Sent" / "Delivered"
 * / "Read …" line sits 5dp above the list's bottom edge (the row's 1dp + the
 * 4dp left) instead of 15dp — its lettering about where iOS puts it
 * (receiptDrop: 8pt above the composer's hairline). The typing pill shares
 * that band and stops short of the receipt (MessageList's typingRoom). The
 * jump button needs no gate for it: it shows only once the newest two rows
 * are off screen.
 */
private val RECEIPT_DROP = 10.dp

/**
 * How far the typing pill hangs below the top edge of what follows the list
 * (iOS typingPillDip): everything that can come first there starts at least
 * 3dp lower (in the composer, past its 1dp hairline: the input row's field at
 * 9dp, the reply card and the suggestion lists at 9dp, the attachment chips
 * at 7dp; a locked DM's banner card at 8dp), so a gap stays open under it.
 */
private val TYPING_PILL_DIP = 4.dp

/**
 * How close to the end of the list counts as "at the end" for MessageList's
 * end-follow: a reader within this of it when something below moves the end
 * away (the keyboard, the reply bar, the newest row growing) is carried
 * back down to it. Small, like iOS nearBottomSlop (18pt): a reader who has
 * scrolled up to read is left where they are.
 */
private val END_SLOP = 24.dp

/**
 * One reading of where the end of MessageList's content sits (see its
 * end-follow): `gap` is how far the content's end, bottom padding included,
 * lies below the viewport's end (0 at the end, negative while everything
 * fits, Int.MAX_VALUE with the last row off screen); the last row's key and
 * the item count tell a new row from a row that changed; the first visible
 * row's index and offset tell a scroll from a change in room or in the rows
 * below, which leaves that row where it was.
 */
/** How far the end of the list's last row sits below the viewport's end
 *  (0 or less: at the end), or Int.MAX_VALUE when the last row isn't laid
 *  out: the gap behind MessageList's end reading (atBottom). */
private fun endGapPx(info: androidx.compose.foundation.lazy.LazyListLayoutInfo): Int {
    val last = info.visibleItemsInfo.lastOrNull()
    return if (last == null || last.index != info.totalItemsCount - 1) Int.MAX_VALUE
    else last.offset + last.size + info.afterContentPadding - info.viewportEndOffset
}

private data class EndReading(
    val gap: Int,
    /** Of the last row on screen. */
    val lastKey: Any?,
    val count: Int,
    val anchorIndex: Int,
    val anchorOffset: Int,
)
private val QUICK_REACTIONS = listOf("👍", "❤️", "😂", "🎉", "😮", "😢", "🙏", "🔥")

private fun isRecent(createdAt: String, seconds: Long): Boolean =
    runCatching {
        java.time.Duration.between(java.time.Instant.parse(createdAt), java.time.Instant.now()).seconds < seconds
    }.getOrDefault(true)

// Poke variants: com.zekktris.data.Pokes (in step with the server's
// POKE_VARIANTS and iOS PokeVariant).
private fun pokeEmoji(t: String) = Pokes.variant(t).emoji
private fun pokeVerb(t: String) = Pokes.variant(t).verb
private fun pokeSentVerb(t: String) = Pokes.variant(t).sentVerb

@Composable
fun ChatScreen(store: AppStore, state: AppState) {
    val p = ZkTheme.palette
    val ctx = LocalContext.current
    val channel = state.currentChannel
    val channelId = state.selectedChannelId
    val messages = channelId?.let { state.messagesByChannel[it] } ?: emptyList()
    BackHandler { store.closeChannel() }

    // Composer interaction state: replying to / editing a message.
    var replyTo by remember(channelId) { mutableStateOf<Message?>(null) }
    var editing by remember(channelId) { mutableStateOf<Message?>(null) }
    // Long-pressed message → action sheet.
    var actionFor by remember(channelId) { mutableStateOf<Message?>(null) }
    var emojiReactFor by remember(channelId) { mutableStateOf<Message?>(null) }
    var forwardFor by remember(channelId) { mutableStateOf<Message?>(null) }
    var confirmDelete by remember(channelId) { mutableStateOf<Message?>(null) }
    var showPokeSheet by remember(channelId) { mutableStateOf(false) }
    var showDmSettings by remember(channelId) { mutableStateOf(false) }
    var showDmPassword by remember(channelId) { mutableStateOf(false) }
    // The Disappearing Messages screen, opened from the header's timer pill
    // (the settings sheet opens its own copy over itself).
    var showDisappearing by remember(channelId) { mutableStateOf(false) }
    // The Zekk Pet card, opened from the pet.
    var showPet by remember(channelId) { mutableStateOf(false) }
    var showPins by remember(channelId) { mutableStateOf(false) }
    var showMembers by remember(channelId) { mutableStateOf(false) }
    var lightbox by remember(channelId) { mutableStateOf<Pair<List<String>, Int>?>(null) }
    // E2EE (.zke) images open a separate lightbox fed from IN-MEMORY decrypted
    // bytes — never plaintext URLs.
    var encLightbox by remember(channelId) { mutableStateOf<Pair<List<Attachment>, Int>?>(null) }
    var videoUrl by remember(channelId) { mutableStateOf<String?>(null) }
    // The message whose media the open viewer (either lightbox or the video
    // player) shows, so it closes when that message disappears.
    var viewerOf by remember(channelId) { mutableStateOf<Message?>(null) }
    var showThreads by remember(channelId) { mutableStateOf(false) }
    var createThreadFor by remember(channelId) { mutableStateOf<Message?>(null) }
    var showSearch by remember(channelId) { mutableStateOf(false) }
    val isForum = channel?.isForum == true

    // Zekk Pet: 1:1 DMs only, and only when the server's READY advertised the
    // feature. The store fetches it on open, reconnect and foreground, and
    // DM_PET_UPDATE keeps it live; the mood also turns on the clock alone
    // (18:00 UTC, midnight UTC), so the open DM refetches at the next of those.
    // The effect is keyed on the server's day, not on a time read during
    // composition (a recomposition just past a boundary would move the key
    // and cancel the refetch), and it loops, so a refetch that changes no
    // state still schedules the next boundary.
    val petsHere = state.zekkPetEnabled && channel?.type == "dm"
    val petState = if (petsHere) channelId?.let { state.dmPets[it] } else null
    val pet = petState?.pet
    val petPeerName = petPeerNameFor(store, state, channel)
    val petPrefs = remember { com.zekktris.ui.theme.ZkThemePrefs.prefs(ctx) }
    // It waits in the header, not over the messages ("Show in chat").
    var petHidden by remember(channelId) { mutableStateOf(channelId != null && petPrefs.getBoolean(petHiddenKey(channelId), false)) }
    val isLocked = channel?.isE2EE == true && !state.e2eeUnlocked.contains(channel.id)
    val petClock = pet?.takeIf { it.status != "invited" }
    LaunchedEffect(channelId, petClock?.today, petClock?.dayEndsAt) {
        val cid = channelId ?: return@LaunchedEffect
        val p = petClock ?: return@LaunchedEffect
        while (true) {
            // On the server's clock, as the mood is: by a device clock that
            // runs fast this refetched before the turn, saw the boundary as
            // past and waited for the next one.
            val at = ZekkPet.nextRefreshAt(p, store.serverNowMs()) ?: break
            kotlinx.coroutines.delay((at - store.serverNowMs()).coerceAtLeast(0L))
            store.refreshDmPet(cid)
        }
    }
    // With no adopted pet, the bar's Adopt (and Accept on their invite) need
    // a live streak, which breaks at midnight UTC with no event either, so
    // the open DM refetches then too. Keyed on what the bar offers, not on a
    // time read during composition; it loops for a DM left open for days.
    val petBarNeedsStreak = petsHere && ZekkPet.bannerNeedsStreak(ZekkPet.banner(petState, state.me?.id, petPeerName))
    LaunchedEffect(channelId, petBarNeedsStreak) {
        val cid = channelId ?: return@LaunchedEffect
        if (!petBarNeedsStreak) return@LaunchedEffect
        while (true) {
            val at = ZekkPet.nextUtcMidnightRefreshAt(store.serverNowMs())
            kotlinx.coroutines.delay((at - store.serverNowMs()).coerceAtLeast(0L))
            store.refreshDmPet(cid)
        }
    }

    // A disappearing message vanishes from the list at its deadline (or with
    // the sweep's MESSAGE_DELETE). Nothing that holds a snapshot of it may
    // outlive it: the action sheet, the reply preview, the edit composer, the
    // forward / delete / emoji sheets, and the image or video viewer it opened
    // (an E2EE image there is decrypted plaintext in memory). Only timed rows
    // are dropped this way, so a window swap (loadAround) can't take an
    // ordinary reply target or viewer with it; an optimistic row matches its
    // echo by nonce.
    LaunchedEffect(messages) {
        val ids = messages.mapTo(HashSet()) { it.id }
        val nonces = messages.mapNotNullTo(HashSet()) { it.nonce }
        fun gone(m: Message?): Boolean =
            m != null && m.expireAfterSeconds != null && m.id !in ids && (m.nonce == null || m.nonce !in nonces)
        if (gone(replyTo)) replyTo = null
        if (gone(editing)) editing = null
        if (gone(actionFor)) actionFor = null
        if (gone(emojiReactFor)) emojiReactFor = null
        if (gone(forwardFor)) forwardFor = null
        if (gone(confirmDelete)) confirmDelete = null
        if (gone(viewerOf)) {
            lightbox = null
            encLightbox = null
            videoUrl = null
            viewerOf = null
        }
    }

    // Notification deep-link reply prefill (guild channels, iOS openFromPush).
    // Keyed on messages.size — and consuming the target only AFTER the lookup
    // succeeds — exactly like the sibling JUMP effect in MessageList: on the
    // first pass the channel has just been selected and `messages` is still
    // empty, so consuming here would burn the one-shot before the pushed
    // message ever arrives (the jump's loadAround also merges it in later).
    LaunchedEffect(channelId, state.pendingReplyPrefillId, messages.size) {
        val target = state.pendingReplyPrefillId ?: return@LaunchedEffect
        if (channelId == null || messages.isEmpty()) return@LaunchedEffect
        val found = messages.firstOrNull { it.id == target } ?: return@LaunchedEffect
        store.consumePendingReplyPrefill()
        replyTo = found
    }

    // Swipe right anywhere on the chat to close it, following the finger, then
    // settling open or closed on release.
    //
    // Scoped to a HORIZONTAL drag that starts moving rightward, so it cannot
    // steal the vertical scroll of the message list — awaitHorizontalTouchSlop
    // only wins the gesture once the pointer has travelled further across than
    // down, which is what `detectHorizontalDragGestures` gives us.
    val closeThresholdPx = with(LocalDensity.current) { 96.dp.toPx() }
    var dragX by remember(channelId) { mutableFloatStateOf(0f) }
    val dragOffset by animateFloatAsState(dragX, label = "chatSwipe")
    // What the typing pill leaves free at its trailing end, or null while it
    // stays hidden: MessageList works it out (it knows when the jump control
    // and our receipt or "Sending…" are in the band the pill rises into),
    // and the pill reads it as it is placed (see TypingPill).
    var typingRoom by remember(channelId) { mutableStateOf<Dp?>(16.dp) }

    Column(
        Modifier
            .fillMaxSize()
            .offset { IntOffset(dragOffset.roundToInt(), 0) }
            .pointerInput(channelId) {
                detectHorizontalDragGestures(
                    onDragEnd = {
                        if (dragX > closeThresholdPx) store.closeChannel()
                        dragX = 0f
                    },
                    onDragCancel = { dragX = 0f },
                ) { _, delta ->
                    // Rightward only, and never drag past the screen edge.
                    dragX = (dragX + delta).coerceIn(0f, size.width.toFloat())
                }
            }
            .background(p.bg1),
    ) {
        ChatHeader(
            state, channel,
            pet = pet?.takeIf { petHidden || isLocked },
            onBack = { store.closeChannel() },
            onPoke = { showPokeSheet = true },
            onSettings = { showDmSettings = true },
            onDisappearing = { showDisappearing = true },
            onPins = { showPins = true },
            onMembers = { showMembers = true },
            onThreads = { showThreads = true },
            onCall = { channelId?.let { store.requestVoice(it) } },
            onSearch = { showSearch = true },
            onOpenProfile = { store.openProfile(it) },
            onPet = { showPet = true },
        )
        Box(Modifier.fillMaxWidth().height(1.dp).background(p.line))
        // The poke waiting here for an answer (1:1 DMs): Poke back or ✕. It
        // stays while the DM is open — looking at it isn't answering it.
        if (channel?.type == "dm" && channelId != null) {
            state.pendingPokes[channelId]?.let { poke ->
                com.zekktris.ui.components.PokePendingBar(store, state, channelId, poke)
            }
        }
        // Zekk Pet adopt / invite bar (dismissible for the session). Keyed by
        // channel so a pending action never carries over to another DM.
        if (petsHere && channelId != null) {
            ZekkPet.banner(petState, state.me?.id, petPeerName)
                ?.takeIf { ZekkPet.bannerKey(channelId, it.kind) !in state.petBannersDismissed }
                ?.let { banner ->
                    androidx.compose.runtime.key(channelId) {
                        PetAdoptBanner(store, channelId, banner, canAct = petState?.canAct ?: true)
                    }
                }
        }
        if (isForum && channelId != null) {
            // A forum channel shows its posts (each a thread), not a message list.
            ForumPane(store, state, channelId, modifier = Modifier.weight(1f).fillMaxWidth())
        } else {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                MessageList(
                    store, state, channelId, messages,
                    onLongPress = { actionFor = it },
                    onImageTap = { m, list, i -> viewerOf = m; lightbox = list to i },
                    onVideoTap = { m, url -> viewerOf = m; videoUrl = url },
                    onEncImageTap = { m, atts, i -> viewerOf = m; encLightbox = atts to i },
                    onTypingRoom = { typingRoom = it },
                    modifier = Modifier.fillMaxSize(),
                )
                if (pet != null && !petHidden && !isLocked) {
                    androidx.compose.runtime.key(channelId) {
                        ChatPet(
                            pet, petDisplayName(pet.name, petNamesMasked(state)), messages,
                            shakenAt = state.petShakes[channelId],
                            covered = state.chatInView != channelId || showPet || showDmSettings || viewerOf != null,
                            onOpen = { showPet = true },
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                }
            }
            if (channelId != null) {
                // "X is typing…" is drawn over the top edge of what follows the
                // list (TypingPill), after it, so it is above both: it takes no
                // room, and starting or stopping typing moves nothing.
                Box(Modifier.fillMaxWidth()) {
                    Column(Modifier.fillMaxWidth()) {
                        // Locked E2EE DM: explicit unlock affordance in the conversation
                        // (iOS replaces the list with an UnlockPanel; web shows a banner
                        // with an "Enter password" button).
                        if (isLocked) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    // 8dp down: the typing pill hangs 4dp below the list's edge.
                                    .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 4.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(p.accent.copy(alpha = 0.10f))
                                    .clickable { showDmPassword = true }
                                    .padding(horizontal = 12.dp, vertical = 9.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(Icons.Filled.Lock, null, tint = p.accent, modifier = Modifier.size(14.dp))
                                Text(
                                    "This conversation is encrypted.",
                                    color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp,
                                    modifier = Modifier.padding(start = 8.dp).weight(1f),
                                )
                                Text("Enter password", color = p.accent, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                            }
                        }
                        Composer(
                            store = store,
                            state = state,
                            channelId = channelId,
                            replyTo = replyTo?.let { answered -> messages.firstOrNull { it.id == answered.id } ?: answered },
                            editing = editing,
                            onCancelReply = { replyTo = null },
                            // (It need not be loaded: the app was closed meanwhile, or it is far up the chat.)
                            onReplyBack = { id -> if (replyTo == null) replyTo = Message(id, channelId, createdAt = "") },
                            onCancelEdit = { editing = null },
                            onSent = { replyTo = null; editing = null },
                        )
                    }
                    TypingPill(state, channelId, messages, room = { typingRoom }, modifier = Modifier.align(Alignment.TopStart))
                }
            }
        }
    }

    // A poke's emoji, rising over all of the above.
    val rising = state.risingPoke?.takeIf { it.channelId == channelId }
    if (rising != null && rememberMotion(Motion.Pokes).on) {
        PokeBalloons(rising, Modifier.fillMaxSize().imePadding())
    }

    // Long-press action sheet: quick reactions + contextual actions.
    actionFor?.let { msg ->
        val isMine = msg.authorId != null && msg.authorId == state.me?.id
        val pending = msg.id.startsWith("pending-")
        val clipboard = LocalClipboardManager.current
        BottomSheet(
            onDismissRequest = { actionFor = null },
            containerColor = p.bg2,
        ) {
            Column(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
                if (!pending) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                    ) {
                        QUICK_REACTIONS.forEach { emoji ->
                            Text(
                                emoji, fontSize = 24.sp,
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable {
                                        store.toggleReaction(msg.channelId, msg.id, emoji)
                                        actionFor = null
                                    }
                                    .padding(8.dp),
                            )
                        }
                        // Full emoji picker (unicode + server) for anything beyond the 8 quick ones.
                        Box(
                            Modifier.size(40.dp).clip(CircleShape).background(p.bg3).clickable {
                                emojiReactFor = msg; actionFor = null
                            },
                            contentAlignment = Alignment.Center,
                        ) { Icon(Icons.Filled.Add, "More emoji", tint = ZkInk.ink2, modifier = Modifier.size(20.dp)) }
                    }
                }
                SheetAction(Icons.AutoMirrored.Filled.Reply, "Reply", enabled = !pending) {
                    editing = null; replyTo = msg; actionFor = null
                }
                // Copy the DECRYPTED body the user is reading — copying raw
                // zkE2EE ciphertext and pasting it back into the composer would
                // double-encrypt it. renderContent hands back a "🔒 …" tombstone
                // whenever it can't produce plaintext (locked channel, legacy
                // v1/v2 wire on an unlocked channel, failed decrypt); none of
                // those are worth putting on the clipboard.
                // Memoized: the sheet reads `state`, so it recomposes on every
                // AppState emit (typing, presence, each arriving message) and an
                // unmemoized call would re-run AES-GCM decrypt on the main thread
                // each pass — and renderContent can now evict a stale E2EE key,
                // i.e. mutate the store, during composition.
                val copyText = remember(msg.id, msg.content, state.e2eeUnlocked) {
                    store.renderContent(msg.channelId, msg.content)
                }
                // The "🔒 …" tombstone only means "couldn't decrypt" for content
                // that is actually encrypted — renderContent passes plaintext
                // through untouched, so a message a user genuinely typed starting
                // with a lock emoji must stay copyable.
                val copyBlocked = E2EE.isEncrypted(msg.content) && copyText.startsWith("🔒")
                SheetAction(Icons.Filled.ContentCopy, "Copy text", enabled = copyText.isNotBlank() && !copyBlocked) {
                    clipboard.setText(AnnotatedString(copyText)); actionFor = null
                }
                if (!pending) {
                    SheetAction(Icons.Filled.Share, "Forward") { forwardFor = msg; actionFor = null }
                    val saved = state.savedIds.contains(msg.id)
                    SheetAction(
                        if (saved) Icons.Filled.Bookmark else Icons.Filled.BookmarkBorder,
                        if (saved) "Remove bookmark" else "Save message",
                    ) { store.toggleSave(msg); actionFor = null }
                }
                // Pin/Unpin — only in guild channels (server 403s in DMs).
                if (state.currentChannel?.isDM == false && !pending) {
                    SheetAction(
                        Icons.Filled.PushPin,
                        if (msg.pinned) "Unpin message" else "Pin message",
                    ) { store.togglePin(msg.channelId, msg); actionFor = null }
                    // Start a thread off this message (guild text channels).
                    if (state.currentChannel?.isText == true) {
                        SheetAction(Icons.Filled.Forum, "Create thread") { createThreadFor = msg; actionFor = null }
                    }
                }
                // Edit: your own message within the 60s window, OR you hold
                // MANAGE_MESSAGES (the server lets a moderator edit past the
                // window — but still only their OWN message; editing others'
                // content is blocked server-side).
                val gid = state.selectedGuildId
                val canManageMsgs = gid != null && state.currentChannel?.isDM == false && state.canManageMessages(gid)
                if (isMine && !pending && (isRecent(msg.createdAt, 60) || canManageMsgs)) {
                    SheetAction(Icons.Filled.Edit, "Edit message") {
                        replyTo = null; editing = msg; actionFor = null
                    }
                }
                // Delete: your own within the window, OR a moderator can delete
                // ANY message (any author, any age).
                if (!pending && ((isMine && isRecent(msg.createdAt, 60)) || canManageMsgs)) {
                    SheetAction(Icons.Filled.Delete, "Delete message", tint = ZkStatus.danger) {
                        confirmDelete = msg; actionFor = null
                    }
                }
            }
        }
    }

    if (showThreads && channelId != null) {
        ThreadsSheet(store, channelId, onDismiss = { showThreads = false })
    }
    if (showSearch && channelId != null) {
        ChannelSearchSheet(
            store, channel, channelId,
            onJump = { id -> showSearch = false; store.selectChannel(channelId, jumpToMessageId = id) },
            onDismiss = { showSearch = false },
        )
    }
    createThreadFor?.let { msg ->
        CreateThreadDialog(store, msg, onDismiss = { createThreadFor = null })
    }
    if (showPokeSheet && channelId != null) {
        PokeSheet(store, channelId, onDismiss = { showPokeSheet = false })
    }
    if ((showDmSettings || showDmPassword) && channelId != null) {
        DmSettingsSheet(store, state, channelId, atPassword = showDmPassword, onDismiss = { showDmSettings = false; showDmPassword = false })
    }
    if (showDisappearing && channelId != null) {
        DisappearingMessagesDialog(store, state, channelId, onDismiss = { showDisappearing = false })
    }
    if (showPet && petsHere && channelId != null) {
        PetSheet(
            store, state, channelId, petPeerName,
            inChat = !petHidden,
            onInChat = { on ->
                petHidden = !on
                petPrefs.edit().putBoolean(petHiddenKey(channelId), !on).apply()
            },
            onDismiss = { showPet = false },
        )
    }
    if (showPins && channelId != null) {
        PinsSheet(store, channelId, onDismiss = { showPins = false })
    }
    if (showMembers) {
        state.selectedGuildId?.let { gid ->
            MembersSheet(store, state, gid, onDismiss = { showMembers = false })
        }
    }
    lightbox?.let { (urls, i) ->
        ImageLightbox(urls, i, onDismiss = { lightbox = null; viewerOf = null })
    }
    encLightbox?.let { (atts, i) ->
        if (channelId != null) {
            com.zekktris.ui.components.EncryptedImageLightbox(
                store, channelId, atts, i, onDismiss = { encLightbox = null; viewerOf = null },
            )
        }
    }
    videoUrl?.let { url ->
        VideoPlayerDialog(url, onDismiss = { videoUrl = null; viewerOf = null })
    }
    emojiReactFor?.let { msg ->
        EmojiPickerSheet(
            onDismiss = { emojiReactFor = null },
            onPick = { store.toggleReaction(msg.channelId, msg.id, it); emojiReactFor = null },
            serverEmojis = state.guildEmojis.map { it.name to (com.zekktris.data.Config.absoluteUrl(it.url) ?: it.url) },
        )
    }
    forwardFor?.let { msg ->
        ForwardSheet(
            state,
            onPick = { target ->
                // A rejected forward stays here; say why instead of jumping to
                // a channel where nothing was posted.
                store.forwardMessage(msg, target) { err ->
                    android.widget.Toast.makeText(ctx, err, android.widget.Toast.LENGTH_LONG).show()
                }
                forwardFor = null
            },
            onDismiss = { forwardFor = null },
        )
    }
    confirmDelete?.let { msg ->
        AlertDialog(
            onDismissRequest = { confirmDelete = null },
            title = { Text("Delete message?", color = ZkInk.ink1, fontFamily = ZkSans) },
            text = { Text("This can't be undone.", color = ZkInk.ink3, fontFamily = ZkSans) },
            confirmButton = {
                TextButton(onClick = { store.deleteMessage(msg.channelId, msg.id); confirmDelete = null }) {
                    Text("Delete", color = ZkStatus.dangerSoft, fontFamily = ZkSans)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = null }) { Text("Cancel", color = ZkInk.ink2, fontFamily = ZkSans) }
            },
            containerColor = p.bg2,
        )
    }
}

/** Pick a channel/DM to forward a message into. */
@Composable
private fun ForwardSheet(state: AppState, onPick: (String) -> Unit, onDismiss: () -> Unit) {
    val p = ZkTheme.palette
    val guildChannels = state.selectedGuildId?.let { state.channelsByGuild[it]?.filter { c -> c.isText } } ?: emptyList()
    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2) {
        Column(Modifier.fillMaxWidth().heightIn(max = 520.dp).verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 28.dp)) {
            Text("FORWARD TO", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 10.sp, letterSpacing = 0.5.sp, modifier = Modifier.padding(top = 4.dp, bottom = 6.dp))
            if (guildChannels.isNotEmpty()) {
                Text("CHANNELS", color = ZkInk.ink4, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 10.sp, modifier = Modifier.padding(vertical = 4.dp))
                guildChannels.forEach { c ->
                    Text("#${c.name ?: "channel"}", color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.fillMaxWidth().clickable { onPick(c.id) }.padding(vertical = 10.dp))
                }
            }
            if (state.dms.isNotEmpty()) {
                Text("DIRECT MESSAGES", color = ZkInk.ink4, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 10.sp, modifier = Modifier.padding(top = 8.dp, bottom = 4.dp))
                state.dms.forEach { dm ->
                    val peer = dm.recipients?.firstOrNull()
                    val title = peer?.id?.let { state.dmNicknames[it] }?.takeIf { it.isNotBlank() }
                        ?: peer?.bestName ?: dm.name ?: "Direct Message"
                    Row(Modifier.fillMaxWidth().clickable { onPick(dm.id) }.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Avatar(url = dm.recipients?.firstOrNull()?.avatarUrl, name = title, size = 28.dp)
                        Text(title, color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 10.dp))
                    }
                }
            }
        }
    }
}

@Composable
private fun PokeSheet(store: AppStore, channelId: String, onDismiss: () -> Unit) {
    val p = ZkTheme.palette
    val ctx = LocalContext.current
    var history by remember { mutableStateOf<List<com.zekktris.data.model.PokeHistoryEntry>?>(null) }
    // Listing them marks them seen (and the DM's pending poke with them).
    LaunchedEffect(channelId) { history = store.pokeHistory(channelId) }
    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2) {
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 28.dp)) {
            Text("RECENT POKES", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 10.sp, letterSpacing = 0.5.sp)
            val h = history
            when {
                h == null -> Text("Loading…", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(vertical = 10.dp))
                h.isEmpty() -> Text("No pokes yet — say hi below.", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(vertical = 10.dp))
                else -> Column(Modifier.padding(vertical = 8.dp)) {
                    // An unseen dot on the pokes nobody had looked at before
                    // this listing (servers older than the badge say nothing:
                    // no dots, and no room kept for them).
                    val dots = h.any { it.seen != null }
                    h.forEach { e ->
                        Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                            if (dots) {
                                Box(
                                    Modifier.padding(end = 6.dp).size(6.dp).clip(CircleShape)
                                        .background(if (e.seen == false) p.accent else Color.Transparent),
                                )
                            }
                            Text(pokeEmoji(e.pokeType), fontSize = 15.sp)
                            Text(e.initiatorName, color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 6.dp))
                            Text(pokeVerb(e.pokeType), color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(start = 4.dp).weight(1f))
                            Text(relativeShort(e.createdAt), color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp)
                        }
                    }
                }
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(p.line))
            Row(
                Modifier.fillMaxWidth().padding(top = 12.dp),
                horizontalArrangement = Arrangement.Center,
            ) {
                Pokes.VARIANTS.forEach { v ->
                    val type = v.type
                    val emoji = v.emoji
                    Text(
                        emoji, fontSize = 24.sp,
                        modifier = Modifier
                            .padding(horizontal = 5.dp)
                            .clip(CircleShape)
                            .clickable {
                                // The sheet closes at once, so a refusal (the
                                // rate limit, a block) is a toast.
                                store.poke(channelId, type) { err ->
                                    android.widget.Toast.makeText(ctx, err, android.widget.Toast.LENGTH_SHORT).show()
                                }
                                onDismiss()
                            }
                            .padding(8.dp),
                    )
                }
            }
        }
    }
}

private fun relativeShort(iso: String): String {
    val then = runCatching { java.time.Instant.parse(iso) }.getOrNull() ?: return ""
    val s = java.time.Duration.between(then, java.time.Instant.now()).seconds
    return when {
        s < 45 -> "just now"
        s < 3600 -> "${s / 60}m"
        s < 86400 -> "${s / 3600}h"
        else -> "${s / 86400}d"
    }
}

@Composable
private fun DmSettingsSheet(
    store: AppStore,
    state: AppState,
    channelId: String,
    /** Opened to type the chat's password, whose field is at the end. */
    atPassword: Boolean,
    onDismiss: () -> Unit,
) {
    val p = ZkTheme.palette
    val scope = androidx.compose.runtime.rememberCoroutineScope()
    var settings by remember { mutableStateOf<com.zekktris.data.model.DmChannelSettings?>(null) }
    LaunchedEffect(channelId) { settings = store.getDmSettings(channelId) }

    val channel = state.dms.firstOrNull { it.id == channelId }
    val isE2EE = channel?.isE2EE == true
    val unlocked = state.e2eeUnlocked.contains(channelId)
    var e2eePw by remember(channelId) { mutableStateOf("") }
    var e2eeBusy by remember(channelId) { mutableStateOf(false) }
    var e2eeErr by remember(channelId) { mutableStateOf<String?>(null) }
    var confirmDisableE2EE by remember(channelId) { mutableStateOf(false) }
    var confirmClose by remember(channelId) { mutableStateOf(false) }
    var showMediaGallery by remember(channelId) { mutableStateOf(false) }
    var showDisappearing by remember(channelId) { mutableStateOf(false) }

    // Order (top→bottom, mirrors iOS DmSettingsSheet): Shared media,
    // Notifications, Read receipts, Disappearing messages, End-to-end
    // encryption, Close DM.
    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2, opensFully = true) {
        val scroll = rememberScrollState()
        LaunchedEffect(Unit) {
            // Until it is measured, its end is as far away as can be.
            if (atPassword) scroll.scrollTo(snapshotFlow { scroll.maxValue }.first { it != Int.MAX_VALUE })
        }
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(scroll)
                .padding(start = 16.dp, end = 16.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text("SHARED MEDIA", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp, letterSpacing = 0.6.sp)
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(p.bg2)
                    .clickable { showMediaGallery = true }
                    .padding(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Filled.PhotoLibrary, null, tint = p.accent, modifier = Modifier.size(16.dp))
                Text(
                    "Photos & Files", color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 14.sp,
                    modifier = Modifier.weight(1f).padding(start = 8.dp),
                )
                Icon(Icons.Filled.ChevronRight, null, tint = ZkInk.ink3, modifier = Modifier.size(16.dp))
            }

            Box(Modifier.fillMaxWidth().height(1.dp).background(p.line))

            Text("NOTIFICATIONS", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp, letterSpacing = 0.6.sp)
            // No explicit override → plaintext DMs default ON, E2EE DMs default
            // OFF (matches actual push behavior; iOS `?? !isE2EE`).
            val showContent = settings?.notificationShowContent ?: !isE2EE
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(p.bg2)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Show message in notifications", color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp)
                    Text(
                        if (isE2EE) "Reveals decrypted message text in push notifications." else "Previews message text in push notifications.",
                        color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp),
                    )
                }
                androidx.compose.material3.Switch(
                    checked = showContent,
                    onCheckedChange = { next ->
                        settings = (settings ?: com.zekktris.data.model.DmChannelSettings()).copy(notificationShowContent = next)
                        scope.launch { store.setNotificationPreview(channelId, next) }
                    },
                    colors = androidx.compose.material3.SwitchDefaults.colors(
                        checkedThumbColor = androidx.compose.ui.graphics.Color.White,
                        checkedTrackColor = p.accent,
                        uncheckedThumbColor = ZkInk.ink3,
                        uncheckedTrackColor = p.bg3,
                        uncheckedBorderColor = p.line,
                    ),
                )
            }
            Text(
                if (isE2EE)
                    "When on, push notifications reveal the decrypted message and sender. When off, you only see that you have new messages — your encrypted content stays hidden on the lock screen."
                else
                    "When on, push notifications show a preview of the message. When off, you only see that you have new messages.",
                color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp,
            )

            Box(Modifier.fillMaxWidth().height(1.dp).background(p.line))

            Text("READ RECEIPTS", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp, letterSpacing = 0.6.sp)
            val receipts = state.me?.dmReadReceiptsEnabled != false
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(p.bg2)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Send read receipts", color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 15.sp)
                    Text(
                        "Let people you DM see Delivered and Read on their messages. When off, you won't see receipts on messages sent to you either.",
                        color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp),
                    )
                }
                androidx.compose.material3.Switch(
                    checked = receipts,
                    onCheckedChange = { store.setDmReadReceipts(it) },
                    colors = androidx.compose.material3.SwitchDefaults.colors(
                        checkedThumbColor = androidx.compose.ui.graphics.Color.White,
                        checkedTrackColor = p.accent,
                        uncheckedThumbColor = ZkInk.ink3,
                        uncheckedTrackColor = p.bg3,
                        uncheckedBorderColor = p.line,
                    ),
                )
            }

            Box(Modifier.fillMaxWidth().height(1.dp).background(p.line))

            // Disappearing messages: one row with the current value, opening
            // the full-screen Disappearing Messages screen (Signal's layout),
            // the way Photos & Files opens the gallery. The value comes from
            // the store (the GET above refreshes it; live changes land there).
            Text("DISAPPEARING MESSAGES", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp, letterSpacing = 0.6.sp)
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(p.bg2)
                    .clickable { showDisappearing = true }
                    .padding(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Outlined.Timer, null, tint = p.accent, modifier = Modifier.size(16.dp))
                Text(
                    "Disappearing messages", color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 14.sp,
                    modifier = Modifier.weight(1f).padding(start = 8.dp),
                )
                Text(
                    Disappearing.label(state.dmTimerByChannel[channelId]),
                    color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp,
                    modifier = Modifier.padding(start = 8.dp, end = 4.dp),
                )
                Icon(Icons.Filled.ChevronRight, null, tint = ZkInk.ink3, modifier = Modifier.size(16.dp))
            }
            Text(Disappearing.DESCRIPTION, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp)

            Box(Modifier.fillMaxWidth().height(1.dp).background(p.line))

            // End-to-end encryption — moved near the bottom (iOS parity).
            Text("END-TO-END ENCRYPTION", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp, letterSpacing = 0.6.sp)
            when {
                isE2EE && unlocked -> {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(p.bg2)
                            .padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Filled.Lock, null, tint = p.accent, modifier = Modifier.size(15.dp))
                        Text(
                            "Enabled", color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 14.sp,
                            modifier = Modifier.weight(1f).padding(start = 8.dp),
                        )
                        Text(
                            "Turn Off…",
                            color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 13.sp,
                            modifier = Modifier.clickable(enabled = !e2eeBusy) { confirmDisableE2EE = true },
                        )
                    }
                    Text(
                        "Messages are encrypted with your shared password. Turning this off permanently deletes the encrypted history for both of you.",
                        color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp,
                    )
                    e2eeErr?.let { Text(it, color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 12.sp) }
                }
                isE2EE && !unlocked -> {
                    Text("This conversation is encrypted. Enter the shared password to read and send messages.", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp)
                    FilledTextField(e2eePw, { e2eePw = it; e2eeErr = null }, "Shared password", Modifier.fillMaxWidth(), masked = true, below = 72.dp)
                    e2eeErr?.let { Text(it, color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 12.sp) }
                    PrimaryButton(if (e2eeBusy) "Unlocking…" else "Unlock", enabled = !e2eeBusy && e2eePw.isNotBlank()) {
                        e2eeBusy = true
                        store.unlockE2EE(channelId, e2eePw) { ok ->
                            e2eeBusy = false
                            if (ok) e2eePw = "" else e2eeErr = "Wrong password"
                            // Back to the chat, which can be read now.
                            if (ok && atPassword) onDismiss()
                        }
                    }
                }
                else -> {
                    Text("End-to-end encrypt this conversation. Both people must enter the same shared password; the server never sees it or the key.", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp)
                    FilledTextField(e2eePw, { e2eePw = it; e2eeErr = null }, "Choose a shared password", Modifier.fillMaxWidth(), masked = true, below = 72.dp)
                    // A new password needs 10+ characters: the server holds what it
                    // takes to guess short ones offline. Unlock (above) has no
                    // minimum, so older chats with shorter passwords still open.
                    E2EEPassword.hint(e2eePw)?.let { Text(it, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp) }
                    e2eeErr?.let { Text(it, color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 12.sp) }
                    PrimaryButton(if (e2eeBusy) "Enabling…" else "Turn on encryption", enabled = !e2eeBusy && E2EEPassword.isLongEnough(e2eePw)) {
                        e2eeBusy = true
                        store.enableE2EE(channelId, e2eePw) { ok -> e2eeBusy = false; if (ok) e2eePw = "" else e2eeErr = "Couldn't enable encryption" }
                    }
                }
            }

            Box(Modifier.fillMaxWidth().height(1.dp).background(p.line))

            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { confirmClose = true }
                    .padding(vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Filled.Close, "Close DM", tint = ZkStatus.danger, modifier = Modifier.size(18.dp))
                Text("Close DM", color = ZkStatus.danger, fontFamily = ZkSans, fontSize = 15.sp, modifier = Modifier.padding(start = 8.dp))
            }
            Text(
                "Deletes your copy of this chat. The other person keeps theirs.",
                color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 11.sp,
            )
        }
    }

    if (showMediaGallery) {
        MediaGalleryDialog(store, state, channelId, onDismiss = { showMediaGallery = false })
    }

    if (showDisappearing) {
        DisappearingMessagesDialog(store, state, channelId, onDismiss = { showDisappearing = false })
    }

    if (confirmClose) {
        val other = channel?.recipients?.firstOrNull()
        val name = store.dmNickname(other?.id) ?: other?.bestName ?: "this person"
        ConfirmDialog(
            title = "Close your chat with $name?",
            body = "This deletes your copy, and nobody can bring it back. $name keeps theirs. If you write to each other again, a new, empty chat begins.",
            confirm = "Close DM",
            danger = true,
            onDismiss = { confirmClose = false },
            onConfirm = { confirmClose = false; store.closeDm(channelId); onDismiss() },
        )
    }

    if (confirmDisableE2EE) {
        AlertDialog(
            onDismissRequest = { confirmDisableE2EE = false },
            title = { Text("Turn off encryption?") },
            text = { Text("All encrypted messages in this conversation are permanently deleted for both of you.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmDisableE2EE = false
                    e2eeBusy = true; e2eeErr = null
                    store.disableE2EE(channelId) { ok -> e2eeBusy = false; if (!ok) e2eeErr = "Couldn't turn off encryption" }
                }) { Text("Turn Off & Delete History", color = ZkStatus.danger) }
            },
            dismissButton = {
                TextButton(onClick = { confirmDisableE2EE = false }) { Text("Cancel") }
            },
            containerColor = p.bg2,
        )
    }
}

@Composable
private fun PinsSheet(store: AppStore, channelId: String, onDismiss: () -> Unit) {
    val p = ZkTheme.palette
    var pins by remember { mutableStateOf<List<Message>?>(null) }
    LaunchedEffect(channelId) { pins = store.loadPins(channelId) }
    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2) {
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 28.dp)) {
            Text("PINNED MESSAGES", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 10.sp, letterSpacing = 0.5.sp)
            val list = pins
            when {
                list == null -> Text("Loading…", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(vertical = 12.dp))
                list.isEmpty() -> Text("No pinned messages yet.", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(vertical = 12.dp))
                else -> Column(Modifier.padding(top = 6.dp)) {
                    list.forEach { m ->
                        PinRow(m) {
                            store.togglePin(channelId, m)
                            pins = pins?.filterNot { it.id == m.id }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PinRow(m: Message, onUnpin: () -> Unit) {
    val name = m.author?.bestName ?: "Unknown"
    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.Top) {
        Avatar(url = m.author?.avatarUrl, name = name, size = 32.dp)
        Column(Modifier.weight(1f).padding(start = 10.dp)) {
            Row(verticalAlignment = Alignment.Bottom) {
                Text(name, color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                Text(shortTime(m.createdAt), color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp, modifier = Modifier.padding(start = 6.dp))
            }
            Text(pinPreview(m), color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 14.sp, maxLines = 4, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 1.dp))
        }
        Icon(
            Icons.Filled.PushPin, "Unpin", tint = ZkInk.ink3,
            modifier = Modifier.clip(CircleShape).clickable(onClick = onUnpin).padding(6.dp).size(14.dp),
        )
    }
}

private fun pinPreview(m: Message): String = when {
    m.content.isNotBlank() -> HiddenText.without(m.content)
    m.sticker != null -> "🏷️ Sticker"
    m.attachments.isNotEmpty() -> "📎 Attachment"
    else -> "Message"
}

@Composable
private fun SheetAction(
    icon: ImageVector,
    label: String,
    tint: Color = ZkInk.ink1,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 13.dp)
            .alpha(if (enabled) 1f else 0.4f),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, tint = tint, modifier = Modifier.size(20.dp))
        Text(label, color = tint, fontFamily = ZkSans, fontSize = 15.sp, modifier = Modifier.padding(start = 14.dp))
    }
}

@Composable
private fun ChatHeader(
    state: AppState,
    channel: Channel?,
    // The Zekk Pet, where it isn't shown in the chat.
    pet: com.zekktris.data.model.PetDTO?,
    onBack: () -> Unit,
    onPoke: () -> Unit,
    onSettings: () -> Unit,
    onPins: () -> Unit,
    onMembers: () -> Unit,
    onThreads: () -> Unit,
    onCall: () -> Unit,
    onDisappearing: () -> Unit = {},
    onSearch: () -> Unit = {},
    onOpenProfile: (com.zekktris.data.model.PublicUser) -> Unit = {},
    onPet: () -> Unit = {},
) {
    val p = ZkTheme.palette
    val isDm = channel?.isDM == true
    val other = channel?.recipients?.firstOrNull()
    val dmNick = other?.id?.let { state.dmNicknames[it] }?.takeIf { it.isNotBlank() }
    val title = when {
        channel == null -> ""
        isDm -> dmNick ?: other?.bestName ?: (channel.name ?: "Direct Message")
        else -> channel.name ?: "channel"
    }
    Box(Modifier.fillMaxWidth().statusBarsPadding().height(56.dp)) {
        Box(
            Modifier
                .align(Alignment.CenterStart)
                .padding(start = 12.dp)
                .size(width = 52.dp, height = 40.dp)
                .clip(RoundedCornerShape(16.dp))
                .background(p.bg2)
                .clickable(onClick = onBack),
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Filled.ChevronLeft, "Back", tint = ZkInk.ink2, modifier = Modifier.size(24.dp))
        }
        if (isDm && channel != null) {
            // Next to a pet the disappearing timer is the avatar's badge
            // rather than the title line's pill.
            val timerSecs = state.dmTimerByChannel[channel.id]
            val timerCue = ZekkPet.headerTimerCue(timerSecs, petShown = pet != null)
            // DM: avatar + presence + name + streak, iOS-style rich header.
            Row(
                Modifier.align(Alignment.CenterStart).padding(start = 74.dp).fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box {
                    Avatar(url = other?.avatarUrl, name = title, size = 28.dp, decoration = other?.avatarDecoration, toneId = other?.id)
                    val presence = state.presenceOf(other?.id)
                    val color = when (presence) {
                        "online" -> ZkStatus.online; "idle" -> ZkStatus.idle; "dnd" -> ZkStatus.dnd; else -> null
                    }
                    if (color != null) {
                        Box(
                            Modifier.align(Alignment.BottomEnd).size(10.dp).clip(CircleShape).background(p.bg1),
                            contentAlignment = Alignment.Center,
                        ) { Box(Modifier.size(7.dp).clip(CircleShape).background(color)) }
                    }
                    // E2EE badge: small themed lock pinned to the top-trailing
                    // corner of the avatar (iOS parity) — the only E2EE
                    // indicator in the header. Tint still distinguishes
                    // locked (muted) vs unlocked (green) on this device.
                    if (channel.isE2EE) {
                        Box(
                            Modifier
                                .align(Alignment.TopEnd)
                                .offset(x = 4.dp, y = (-4).dp)
                                .size(13.dp)
                                .clip(CircleShape)
                                .background(p.bg2)
                                .border(1.dp, p.accent.copy(alpha = 0.45f), CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Filled.Lock, "Encrypted",
                                tint = if (state.e2eeUnlocked.contains(channel.id)) ZkStatus.online else ZkInk.ink3,
                                modifier = Modifier.size(7.dp),
                            )
                        }
                    }
                    // Disappearing-messages badge next to a pet: the same
                    // small themed disc, bottom-start (the presence dot holds
                    // bottom-end), as on iOS. Beside the pet and the streak
                    // the title line has no room left for the pill on most
                    // phones, and it's the open DM's only cue that messages
                    // disappear. Display-only, as on iOS: a 13dp disc would
                    // get a 48dp touch area that swallows taps on the avatar
                    // and the gap after Back. Disappearing Messages stays in
                    // Conversation settings; TalkBack still reads the timer.
                    if (timerCue == ZekkPet.TimerCue.Badge && timerSecs != null) {
                        Box(
                            Modifier
                                .align(Alignment.BottomStart)
                                .offset(x = (-4).dp, y = 4.dp)
                                .size(13.dp)
                                .clip(CircleShape)
                                .background(p.bg2)
                                .border(1.dp, p.accent.copy(alpha = 0.45f), CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Outlined.Timer, "Disappearing messages: ${Disappearing.formatLong(timerSecs)}",
                                tint = p.accent,
                                modifier = Modifier.size(8.dp),
                            )
                        }
                    }
                }
                // Name + tag + chips share one weighted region: the name hugs
                // its content so the streak pill sits right beside it (not
                // shoved to the far edge), while the trailing action icons stay
                // right-aligned outside it. Each chip shows whole or not at all
                // (DmTitleLine), so a narrow phone never squeezes the pet into a
                // sliver or the name to nothing. Staff names shimmer.
                DmTitleLine(
                    Modifier.weight(1f).padding(start = 8.dp),
                    tag = {
                        if (!other?.tagLabel.isNullOrBlank()) {
                            NameTag(other?.tagLabel, other?.tagColor, Modifier.padding(end = 6.dp))
                        }
                    },
                    name = {
                        StaffName(
                            user = other, text = title, baseColor = ZkInk.ink1,
                            fontSize = 16.sp, fontWeight = FontWeight.SemiBold,
                            // Tapping the name opens the shared profile card (the
                            // same one message avatars and member rows open). 1:1
                            // DMs only — in a group DM the title is the channel
                            // name and `other` is just whoever came back first.
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .then(
                                    if (other != null && channel.type == "dm") {
                                        Modifier.clickable { onOpenProfile(other) }
                                    } else {
                                        Modifier
                                    },
                                ),
                        )
                    },
                    streak = { (channel.streak ?: 0).takeIf { it > 0 }?.let { StreakPill(it) } },
                    // Zekk Pet next to the streak (an egg while the invite is
                    // open); tapping it opens the pet card. 1:1 DMs only.
                    pet = {
                        pet?.let {
                            DmPetButton(pet, onPet, name = petDisplayName(pet.name, petNamesMasked(state)))
                        }
                    },
                    // Disappearing messages on: timer + short value ("1d",
                    // "30s"); tapping it opens the Disappearing Messages screen,
                    // as in Signal. Next to a pet it's the avatar's badge
                    // instead (web shrinks it to its stopwatch there).
                    timer = {
                        if (timerCue == ZekkPet.TimerCue.Pill && timerSecs != null) DisappearingPill(timerSecs, onDisappearing)
                    },
                )
                // Search leads the trailing action group; hidden for E2EE
                // channels (iOS MessageViews.swift:493-500).
                if (!channel.isE2EE) {
                    Icon(
                        Icons.Filled.Search, "Search", tint = ZkInk.ink3,
                        modifier = Modifier.clip(CircleShape).clickable(onClick = onSearch).padding(8.dp).size(18.dp),
                    )
                }
                // Call + poke: strictly 1:1 DMs (iOS gates on type == "dm"). The
                // poke is a greyed monochrome hand icon (matches Call/Settings +
                // web/iOS parity), not the colorful 👉 emoji.
                if (channel.type == "dm") {
                    Icon(
                        Icons.Filled.Call, "Start call", tint = ZkInk.ink3,
                        modifier = Modifier.clip(CircleShape).clickable(onClick = onCall).padding(8.dp).size(18.dp),
                    )
                    // An accent dot while a poke waits here for an answer.
                    val pokeWaiting = state.pendingPokes.containsKey(channel.id)
                    Box {
                        Icon(
                            Icons.Filled.TouchApp, if (pokeWaiting) "Poke (they poked you)" else "Poke", tint = ZkInk.ink3,
                            modifier = Modifier.clip(CircleShape).clickable(onClick = onPoke).padding(8.dp).size(18.dp),
                        )
                        if (pokeWaiting) {
                            Box(
                                Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(top = 6.dp, end = 5.dp)
                                    .size(9.dp)
                                    .clip(CircleShape)
                                    .background(p.bg1)
                                    .padding(1.5.dp)
                                    .clip(CircleShape)
                                    .background(p.accent),
                            )
                        }
                    }
                }
                Icon(
                    Icons.Filled.Settings, "Conversation settings", tint = ZkInk.ink3,
                    modifier = Modifier.padding(end = 10.dp).clip(CircleShape).clickable(onClick = onSettings).padding(8.dp).size(18.dp),
                )
            }
        } else {
            Row(Modifier.align(Alignment.Center), verticalAlignment = Alignment.CenterVertically) {
                Text("#", color = ZkInk.ink3, fontWeight = FontWeight.Bold, fontSize = 17.sp, modifier = Modifier.padding(end = 5.dp))
                Text(
                    text = title,
                    color = ZkInk.ink1,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 17.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 220.dp),
                )
            }
        }
        // Guild-channel actions: pinned messages + member roster.
        if (!isDm && channel != null) {
            Row(
                Modifier.align(Alignment.CenterEnd).padding(end = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                // Search leads the trailing group (iOS MessageViews.swift:493-500).
                Icon(
                    Icons.Filled.Search, "Search", tint = ZkInk.ink3,
                    modifier = Modifier.clip(CircleShape).clickable(onClick = onSearch).padding(6.dp).size(18.dp),
                )
                if (channel.isText) {
                    Icon(
                        Icons.Filled.Forum, "Threads", tint = ZkInk.ink3,
                        modifier = Modifier.clip(CircleShape).clickable(onClick = onThreads).padding(6.dp).size(18.dp),
                    )
                }
                Icon(
                    Icons.Filled.PushPin, "Pinned messages", tint = ZkInk.ink3,
                    modifier = Modifier.clip(CircleShape).clickable(onClick = onPins).padding(6.dp).size(18.dp),
                )
                Icon(
                    Icons.Filled.People, "Members", tint = ZkInk.ink3,
                    modifier = Modifier.clip(CircleShape).clickable(onClick = onMembers).padding(6.dp).size(18.dp),
                )
            }
        }
    }
}

private enum class TitleSlot { Tag, Name, Streak, Pet, Timer }

/**
 * The DM header's title line: the name tag, the name, then the streak pill,
 * the Zekk Pet next to it and the disappearing-timer pill (empty next to a
 * pet: the timer is the avatar's badge there), centred vertically. A Row
 * measures the chips before a weighted name and squeezes whichever comes
 * last — on a 360dp phone the pet into a 15dp sliver and the name to
 * nothing — so this lays each chip out whole or leaves it out, the pet
 * (the way into its card) before the others ([ZekkPet.fitHeaderChips]), and
 * gives the name, which truncates, the rest.
 * A slot that draws nothing measures 0 wide and counts as absent.
 */
@Composable
private fun DmTitleLine(
    modifier: Modifier,
    tag: @Composable () -> Unit,
    name: @Composable () -> Unit,
    streak: @Composable () -> Unit,
    pet: @Composable () -> Unit,
    timer: @Composable () -> Unit,
) {
    Layout(
        content = {
            Box(Modifier.layoutId(TitleSlot.Tag)) { tag() }
            Box(Modifier.layoutId(TitleSlot.Name)) { name() }
            Box(Modifier.layoutId(TitleSlot.Streak)) { streak() }
            Box(Modifier.layoutId(TitleSlot.Pet)) { pet() }
            Box(Modifier.layoutId(TitleSlot.Timer)) { timer() }
        },
        modifier = modifier,
    ) { measurables, constraints ->
        fun slot(id: TitleSlot): Measurable = measurables.first { it.layoutId == id }
        val gap = 6.dp.roundToPx()
        val room = if (constraints.hasBoundedWidth) constraints.maxWidth else Int.MAX_VALUE / 2
        // Chips at their own size; the tag and the name within the room.
        val natural = Constraints(maxHeight = constraints.maxHeight)
        val tagP = slot(TitleSlot.Tag).measure(natural.copy(maxWidth = room))
        val afterTag = (room - tagP.width).coerceAtLeast(0)
        // In line order: the pet sits next to the streak pill, as on web.
        val chips = listOf(TitleSlot.Streak, TitleSlot.Pet, TitleSlot.Timer).map { slot(it).measure(natural) }
        fun withGap(c: Placeable): Int = if (c.width > 0) c.width + gap else 0
        val fit = ZekkPet.fitHeaderChips(
            room = afterTag,
            streak = withGap(chips[0]), pet = withGap(chips[1]), timer = withGap(chips[2]),
        )
        val keep = listOf(fit.streak, fit.pet, fit.timer)
        val shown = chips.filterIndexed { i, _ -> keep[i] }
        val chipsWidth = shown.sumOf { it.width + gap }
        val nameP = slot(TitleSlot.Name).measure(natural.copy(maxWidth = (afterTag - chipsWidth).coerceAtLeast(0)))
        val height = maxOf(tagP.height, nameP.height, shown.maxOfOrNull { it.height } ?: 0)
            .coerceIn(constraints.minHeight, constraints.maxHeight)
        val width = (tagP.width + nameP.width + chipsWidth).coerceIn(constraints.minWidth, constraints.maxWidth)
        layout(width, height) {
            tagP.placeRelative(0, (height - tagP.height) / 2)
            nameP.placeRelative(tagP.width, (height - nameP.height) / 2)
            var x = tagP.width + nameP.width
            for (c in shown) {
                x += gap
                c.placeRelative(x, (height - c.height) / 2)
                x += c.width
            }
        }
    }
}

/** The header's disappearing-messages indicator: StreakPill's shape in the
 *  theme's neutral tones instead of amber. */
@Composable
private fun DisappearingPill(seconds: Int, onClick: () -> Unit) {
    val p = ZkTheme.palette
    Row(
        Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(p.bg3)
            .border(1.dp, p.line, RoundedCornerShape(6.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 2.5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Icon(Icons.Outlined.Timer, "Disappearing messages", tint = ZkInk.ink2, modifier = Modifier.size(10.dp))
        Text(Disappearing.formatShort(seconds), color = ZkInk.ink1, fontFamily = ZkMono, fontWeight = FontWeight.SemiBold, fontSize = 10.sp, maxLines = 1)
    }
}

@Composable
private fun MessageList(
    store: AppStore,
    state: AppState,
    channelId: String?,
    messages: List<Message>,
    onLongPress: (Message) -> Unit,
    // Each viewer callback carries the message it opened from (see viewerOf).
    onImageTap: (Message, List<String>, Int) -> Unit,
    onVideoTap: (Message, String) -> Unit,
    onEncImageTap: (Message, List<Attachment>, Int) -> Unit,
    // What the typing pill over the composer's top edge leaves free at its
    // trailing end, or null to hide it (see typingRoom below).
    onTypingRoom: (Dp?) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val p = ZkTheme.palette
    val listState = rememberLazyListState()
    // The frozen unread boundary for this open (pre-ack read pointer) → the red
    // "New messages" divider + guild land-on-unread (iOS unreadBoundaryId).
    // One's own is no news: one whose answer was lost can come in behind it.
    val unreadBoundary = channelId?.let { state.unreadBoundaryByChannel[it] }
    val unreadIdx = if (unreadBoundary == null) -1 else messages.indexOfFirst {
        !it.id.startsWith("pending-") && it.id > unreadBoundary && it.authorId != state.me?.id
    }
    val isDmChannel = state.currentChannel?.isDM == true
    // Opening a conversation lands at the BOTTOM (the newest messages) —
    // instantly, no animation — EXCEPT a guild channel with unread, which
    // lands on the "New messages" divider (iOS MessageViews.swift:245-251).
    // The list state is shared across channel switches (ChatScreen stays
    // mounted), so track which channel we've positioned.
    //
    // For later appends the rule matches iOS (MessageViews.swift:289,
    // `ownSend || (appended && isNearBottom)`): your OWN send always follows,
    // someone else's message only follows if you are already at the bottom.
    // Reading history must never be interrupted.
    var positionedFor by remember { mutableStateOf<String?>(null) }
    var lastSeenId by remember(channelId) { mutableStateOf<String?>(null) }
    // Sends still in flight stay last, so someone else's message that comes
    // in meanwhile lands just above them: the newest confirmed row is a tail
    // too.
    var lastSeenConfirmedId by remember(channelId) { mutableStateOf<String?>(null) }
    // Message count at the last scroll decision. Distinguishes a genuine APPEND
    // from a tail DELETION — both change `last.id`, but only one should scroll.
    var lastSeenCount by remember(channelId) { mutableStateOf(0) }
    // Our own sends that were in the list, still going: their messages, when a
    // page brings them, aren't new.
    var lastSeenSends by remember(channelId) { mutableStateOf(emptySet<String>()) }
    // A jump is landing (a window fetched around a reply's original or a
    // mention, then scrolled to): the follow below stands aside meanwhile, or
    // a window swap that happens to grow the list would race the jump's own
    // scroll and pull the reader to the window's end.
    var landingJump by remember(channelId) { mutableStateOf(false) }
    // Older paging waits after a jump until the reader takes hold of the list
    // (iOS ScrollClock.pagingHeldForJump). A reply's original is often near
    // the top of the loaded rows, where the near-top paging below fires at
    // once; a page that goes in while the jump's scroll is under way moves
    // every row index past it, and the scroll — which goes by index — lands
    // a whole page above the original: seen for a moment, then gone. Once
    // the list moves by anything but our own scrolls — a finger, a mouse
    // wheel, TalkBack's scroll actions, a keyboard — paging is the reader's
    // again (a page that goes in under a reader holds their row: the list
    // keeps its first row by key, and every row of it is a message — the
    // older-page spinner is drawn over the list, not in it).
    var olderHeldForJump by remember(channelId) { mutableStateOf(false) }
    // A jump's own scrolls under way (animateCenterOn / animateToItemByKey):
    // the list moving then is ours, not the reader's (olderHeldForJump).
    // Counted, not a flag: a scroll of ours that takes the list from another
    // of ours cancels that one, whose letting go cleared a flag while the new
    // one still moved the list — read as the reader's.
    var jumpScrolls by remember(channelId) { mutableIntStateOf(0) }
    // Our own send's follow is on its way (the animateScrollToItem below): a
    // send that fails at once fails during it, and the failure scroll further
    // down waits for this, and only this, to finish.
    var followingOwnSend by remember(channelId) { mutableStateOf(false) }
    // Our own scrolls to the end under way (landAtEnd, the failed send's
    // scroll below), counted as jumpScrolls are: the list moves while still
    // short of the end, which isn't the reader leaving it (atBottom).
    var endScrolls by remember(channelId) { mutableIntStateOf(0) }
    // A follow to the end that the follow effect's own restart cut short (the
    // list changed size again under its scroll) is owed to the next run, which
    // lands it whatever it finds: its rows needn't have grown (a row expired),
    // nor its tail be new or ours (a second message). The cut-short scroll's
    // last frame, short of the end, is read only after that scroll let go
    // (endScrolls): but for this, it was taken for the reader leaving the end
    // (atBottom). Unowed, a reader at the end was left part-way, the new rows
    // below the fold, and nothing followed after. Cleared once the follow
    // lands, or once the reader takes the list.
    var followOwed by remember(channelId) { mutableStateOf(false) }
    // The owed follow was our own send's (followingOwnSend for its run).
    var followOwedMine by remember(channelId) { mutableStateOf(false) }
    // The rows are a window around an older message that stops short of the
    // newest (AppState.gappedWindows): its bottom isn't the conversation's.
    // The follow below stands aside for all but our own send — a newer page
    // going in below a reader at the window's bottom would carry them down
    // into the next, and the next — and the jump button reads "Jump to
    // present".
    val gapEnd = channelId?.let { state.gappedWindows[it] }
    val gapped = gapEnd != null
    // The baseline the next decision compares against: [rows]' tails and size.
    fun markSeen(rows: List<Message>) {
        lastSeenId = rows.lastOrNull()?.id
        lastSeenConfirmedId = rows.lastOrNull { !it.id.startsWith("pending-") }?.id
        lastSeenCount = rows.size
        lastSeenSends = rows.filter { it.id.startsWith("pending-") }.mapNotNullTo(HashSet()) { it.nonce }
    }
    // The list as last composed, for the follow below to read after its scroll.
    val latestMessages by rememberUpdatedState(messages)
    // The list's item index for message [messageIndex]: the same. The list's
    // items are the messages, one each, and nothing else — no header or
    // footer item (day and unread dividers are drawn in their row's item,
    // the older-page spinner over the list): an item added there moves every
    // index here.
    fun itemIndexOf(messageIndex: Int): Int = messageIndex
    // Message [id]'s list item index in conversation [cid]'s rows as they are
    // NOW, or -1 — for a jump's scroll, which a page going in above moves.
    fun liveItemIndexOf(cid: String, id: String): Int {
        val at = (store.state.value.messagesByChannel[cid] ?: emptyList()).indexOfFirst { it.id == id }
        return if (at < 0) -1 else itemIndexOf(at)
    }
    // Message [id]'s item index in the rows the list has laid out (the last
    // composition's), or -1: where a one-step scrollToItem lands. The store
    // can be a page ahead of them — one landed and not composed yet — and an
    // index read there lands that page away from the row.
    fun composedItemIndexOf(id: String): Int {
        val at = latestMessages.indexOfFirst { it.id == id }
        return if (at < 0) -1 else itemIndexOf(at)
    }
    // Bring the newest row in and land at the conversation's TRUE end: that
    // row's bottom, the list's bottom padding below it, at the list's bottom
    // edge — as iOS scrolls to its bottom sentinel (anchor .bottom).
    // scrollToItem / animateScrollToItem put a row's TOP at the top, which
    // for a row taller than the list (a long message, a tall photo) left its
    // end below the fold: our receipt, a failed send's "Retry · Delete" line,
    // the newest lines themselves — and no jump arrow to say so, since the
    // newest rows counted as on screen. A shorter row ends there anyway (the
    // scroll stops at the end), and then there is nothing more to do. After
    // scrollToItem the list is already laid out where it landed (it forces a
    // remeasure), so the rest goes in before the next frame: no flash of the
    // row's top.
    // The target is the list's LAST ITEM as it is once the first scroll
    // ends, not the newest message's index when it set out: a row can
    // arrive, or go, during the scroll. The first scroll lays the list out
    // as it is now (an index past the end lands on the last item), and if
    // its last item still isn't on screen, a second scroll goes on to it.
    suspend fun landAtEnd(animate: Boolean) {
        endScrolls++
        try {
            val first = itemIndexOf(latestMessages.lastIndex).coerceAtLeast(0)
            if (animate) listState.animateScrollToItem(first) else listState.scrollToItem(first)
            var info = listState.layoutInfo
            val end = info.totalItemsCount - 1
            if (end >= 0 && info.visibleItemsInfo.none { it.index == end }) {
                if (animate) listState.animateScrollToItem(end) else listState.scrollToItem(end)
                info = listState.layoutInfo
            }
            val last = info.visibleItemsInfo.lastOrNull() ?: return
            if (last.index != info.totalItemsCount - 1) return
            val gap = last.offset + last.size + info.afterContentPadding - info.viewportEndOffset
            if (gap <= 0) return
            if (animate) listState.animateScrollBy(gap.toFloat()) else listState.scrollBy(gap.toFloat())
        } finally {
            endScrolls--
        }
    }
    // The reader is at the conversation's end: within END_SLOP of it, and not
    // scrolled away since — kept by the end reading below, set by a landing.
    // This is the ONE near-bottom notion in this screen: it gates the
    // auto-follow below AND the visibility of the jump-to-newest button, so
    // the button can never claim you're scrolled up while a new message is
    // still following you down. A distance, not a count of rows: "the newest
    // two rows are on screen" took in a reader a whole row up, or looking
    // back up a tall photo or long message at the end, and every message to
    // arrive carried them down to the end ("when I scroll up it pushes me
    // back down"). Kept, not read off each layout: once a new row is in, the
    // end is a row below the fold for the very reader the follow is for.
    var atBottom by remember(channelId) { mutableStateOf(true) }
    val endSlopPx = with(LocalDensity.current) { END_SLOP.roundToPx() }
    // A conversation is at its place the first time it is drawn. A list begins
    // at its oldest row, and the landing below only runs once that has been
    // drawn: on a slow phone old messages flashed by at every opening.
    val opensAt = when {
        positionedFor == channelId || messages.isEmpty() -> -1
        !isDmChannel && unreadIdx >= 0 -> itemIndexOf(unreadIdx)
        else -> itemIndexOf(messages.lastIndex)
    }
    SideEffect { if (opensAt >= 0) listState.requestScrollToItem(opensAt) }
    LaunchedEffect(channelId, messages.size) {
        // A follow the last run owes this one (followOwed): taken here, before
        // anything can return, so it is never owed twice.
        val owed = followOwed
        val owedMine = followOwedMine
        followOwed = false
        followOwedMine = false
        if (messages.isEmpty()) return@LaunchedEffect
        val last = messages.last()
        val confirmed = messages.lastOrNull { !it.id.startsWith("pending-") }
        if (positionedFor != channelId) {
            if (!isDmChannel && unreadIdx >= 0) {
                listState.scrollToItem(itemIndexOf(unreadIdx))
                atBottom = false
            } else {
                landAtEnd(animate = false)
                atBottom = true
            }
            positionedFor = channelId
            markSeen(messages)
            return@LaunchedEffect
        }
        // The new tail: the last row (our send, or a message), else the newest
        // confirmed one when it lands above a send still in flight.
        val tail = when {
            last.id != lastSeenId -> last
            confirmed != null && confirmed.id != lastSeenConfirmedId -> confirmed
            else -> null
        }
        // Only a list that GREW follows, never a tail deletion (size SHRINKS,
        // last id changes): without the count check, deleting the newest
        // message yanked a reader in history down to the bottom. Rows a
        // catch-up merges in below the newest move no tail but grow the list,
        // so a reader at the bottom follows them; an older-history page grows
        // it too, but loads only with the reader near the top.
        val appended = messages.size > lastSeenCount
        // A pet notice is its actor's: the sweep's 'asleep' / 'ran_away' name
        // user A as author but were caused by no one, so they follow A down
        // only from the bottom, like anyone else's message.
        val ownerId = tail?.takeIf(store::isSentHere)?.let(ZekkPet::ownerId)
        // (Not what was sent from another device, or only seemed to have failed:
        // that comes in like anyone's.)
        val mine = ownerId != null && ownerId == state.me?.id && tail?.nonce !in lastSeenSends
        // In a gapped window only our own send still going follows: anything
        // else that grows it there is a newer page going in below the reader
        // (its newest row may well be ours), and following that would carry
        // them down into the next page, and the next.
        val follow = if (gapped) mine && tail?.id?.startsWith("pending-") == true else mine || atBottom
        // A follow owed by the last run lands whatever this one found: see
        // followOwed. A landing jump still has the list.
        // Our own send's, this run's or the one owed: a shrink that restarted
        // the follow has moved the baseline onto the send already (markSeen),
        // so this run alone can't tell it was ours.
        val ownFollow = mine || (owed && owedMine)
        // Nor does anyone else's message take the list from a jump of ours
        // under way (jumpScrolls): one that lands in the jump's first frame,
        // the list not moved yet, still counts the reader at the end, and its
        // follow would cancel the jump — the original never shown. Our own
        // send still goes to the end.
        if ((owed || (appended && follow)) && !landingJump && (ownFollow || jumpScrolls == 0)) {
            // Our own send's follow runs to the end: followingOwnSend stays
            // set through landAtEnd's second scroll as well.
            if (ownFollow) followingOwnSend = true
            followOwed = true
            followOwedMine = ownFollow
            try {
                landAtEnd(animate = true)
                followOwed = false
            } catch (e: CancellationException) {
                // A cancel of this effect itself — a key changed, it runs
                // again — goes on, and owes that run the follow (followOwed
                // stays set).
                if (!currentCoroutineContext().isActive) throw e
                // The reader's finger took the list during the scroll (Compose
                // cancels a scroll of ours for theirs): the list is theirs, and
                // the baseline below must still move. Left on the rows from
                // before the send, the next change in size — the older page
                // they scroll up to — took our send for a new tail and threw
                // them back down to the end.
                followOwed = false
            } finally {
                if (ownFollow) followingOwnSend = false
            }
        } else if (owed || appended) {
            // Rows went in below and nothing followed them (or the owed follow
            // gave way to a landing jump, or a jump's scroll, which has the
            // list now): where the reader is, read off the list. The new rows
            // are laid out below by now, and the end reading only counts the
            // reader at the end, never off it, unless the first row moves — so
            // the newest sat below the fold with no arrow, the next message
            // carrying them past whatever was unread:
            // - someone's message while a jump scrolls (the last ~0.1s of its
            //   spring moves under half a pixel, which the list never applies),
            //   or while a jump waits on its fetch and then never scrolls (its
            //   original gone, the fetch failing);
            // - a newer page going in below a reader at a jump window's bottom
            //   (a gapped window follows nothing but our own send), the gap
            //   then closing with nothing more to add;
            // - the cut-short scroll's last frame the end reading skipped while
            //   the follow was owed.
            // Where they are at the end this keeps them there; a jump that does
            // go on reaches the end reading as usual.
            atBottom = endGapPx(listState.layoutInfo) <= endSlopPx
        }
        // Every run moves the baseline, a shrink too: left at the larger count
        // after a row expired from the top, the next arrival didn't count as
        // grown and stayed below the fold. From the list as it is now, so a
        // row swapped in during the scroll (the send's echo) is the one seen.
        markSeen(latestMessages)
    }
    // A row replaced in place (a send's echo, an edit, a catch-up's copy)
    // keeps the size, so the follow doesn't run: move the baseline onto it
    // here. Left on the row it replaced, the next change in size (an older
    // page) took it for a new tail and, ours, pulled a reader in history to
    // the bottom. A change in size is the follow's to decide.
    SideEffect { if (positionedFor == channelId && messages.size == lastSeenCount) markSeen(messages) }
    // Compose keeps a LazyColumn's TOP where it was when its room or its
    // last row changes, so whatever moved the end of the list away from the
    // bottom edge without the reader scrolling slid the newest row and its
    // receipt under the composer: the keyboard, the reply bar, a growing
    // composer, or the newest row itself growing in place (a reaction, an
    // embed, an edit, a send that failed and gained its Retry line). ("X is
    // typing…" no longer does: it is drawn over the composer's top edge, see
    // TypingPill.) A reader
    // who was at the end (within END_SLOP) just before is carried back down
    // to it (iOS visibleAreaShrank / contentHeightChanged); one up in history
    // is left where they are. New rows are the follow's above: a change of
    // last row or of count is skipped here, but for the last row alone going
    // (a send taken back, whose files are in the composer again by the time
    // this reads). So is everything until this
    // channel has been positioned, and a landing jump. Per channel: the list
    // state is shared across switches, and the last channel's "at the end"
    // pushed the next one's unread landing down.
    // Only while the first visible row is where it was at the last reading
    // (index and offset): a change in room or in the rows below leaves it in
    // place, any scroll moves it. So the follow never undoes a scroll — not
    // a small fling up from the end, nor a quote's short centring, whose last
    // frame is judged here only after isScrollInProgress has gone false.
    // dispatchRawDelta, not scrollBy: it applies at once and can't lose a race
    // with a finger landing this instant (scrollBy would throw
    // CancellationException out of this collector and end it for good). One
    // frame behind: the change is measured and drawn before this runs, so
    // each keyboard frame still shows the end clipped by that frame's step.
    LaunchedEffect(listState, channelId) {
        var prev: EndReading? = null
        androidx.compose.runtime.snapshotFlow {
            val info = listState.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()
            EndReading(
                gap = endGapPx(info),
                lastKey = last?.key,
                count = info.totalItemsCount,
                anchorIndex = listState.firstVisibleItemIndex,
                anchorOffset = listState.firstVisibleItemScrollOffset,
            )
        }.collect { now ->
            val was = prev
            // Short rows can be under the composer altogether: a strip of
            // photos is taller than they are, and comes at once.
            val covered = now.gap == Int.MAX_VALUE
            val rowsStay = was != null && now.count == was.count && (now.lastKey == was.lastKey || covered) &&
                now.anchorIndex == was.anchorIndex && now.anchorOffset == was.anchorOffset
            val lastWent = was != null && now.lastKey != was.lastKey && now.count == was.count - 1 && jumpScrolls == 0
            val follow = was != null && was.gap <= endSlopPx && now.gap > 0 && now.gap > was.gap &&
                (rowsStay || lastWent) &&
                positionedFor == channelId && !landingJump && !listState.isScrollInProgress
            if (follow) {
                // A screen further down, or as far as the list goes, brings
                // the last row in.
                if (covered) listState.dispatchRawDelta(listState.layoutInfo.viewportSize.height.toFloat())
                val gap = endGapPx(listState.layoutInfo)
                if (gap in 1 until Int.MAX_VALUE) listState.dispatchRawDelta(gap.toFloat())
            }
            // Where the reader is (atBottom): at the end, or carried back to it
            // just now; away from it once the list has scrolled off it — the
            // first row moved — by them or a jump, not by our own scroll to the
            // end, nor by one cut short with the follow still owed (whose last
            // frame is read here only after it let go: followOwed). A change
            // of room or of the rows below (a new row, the newest growing, the
            // keyboard) moves the end, not the reader: as it was.
            if (positionedFor == channelId) {
                if (follow || now.gap <= endSlopPx) {
                    atBottom = true
                } else if (endScrolls == 0 && !followOwed && was != null &&
                    (now.anchorIndex != was.anchorIndex || now.anchorOffset != was.anchorOffset)
                ) {
                    atBottom = false
                }
            }
            // After a follow we ARE at the end, whatever this reading said, and
            // the first row has moved by it (dispatchRawDelta lays out at once):
            // the keyboard's next frame can move the end again before we'd see
            // this one.
            prev = if (!follow) now else now.copy(
                gap = 0,
                anchorIndex = listState.firstVisibleItemIndex,
                anchorOffset = listState.firstVisibleItemScrollOffset,
            )
        }
    }
    // Older-history pagination: prefetch the next older page while the reader
    // is still a good way from the top of the loaded window — 30 rows, a few
    // screens on a phone — so a fast flick finds the page already there
    // instead of stopping at the spinner (iOS looks ahead max(1500pt, three
    // screens)). Pages are 100 rows (AppStore.loadOlderMessages).
    val nearTop by remember {
        derivedStateOf { listState.firstVisibleItemIndex <= 30 }
    }
    // A full page fetched has older history behind it even when expired rows
    // leave fewer than a page loaded (a window that replaced a gapped cache).
    val moreOlder = channelId != null && state.hasMoreOlderByChannel[channelId] == true
    LaunchedEffect(channelId, nearTop, messages.size, moreOlder, olderHeldForJump, landingJump) {
        if (channelId != null && nearTop && !olderHeldForJump && !landingJump &&
            (messages.size >= 50 || moreOlder)
        ) store.loadOlderMessages(channelId)
    }
    // The list moves, and not by a scroll of ours: older paging, held for a
    // jump, is the reader's again. Any scroll that runs over frames, not only
    // a drag: a fling, TalkBack's scroll actions, a keyboard's focus moving
    // down the rows. A mouse wheel's notch and PageUp / PageDown move the
    // list in one step, in and out of isScrollInProgress before this reads
    // it: seen by nothing, they left older history unpaged for the rest of
    // the visit, so the LazyColumn lets go on those inputs themselves (its
    // pointerInput and onPreviewKeyEvent below).
    // Keyed on the channel too: the list state is shared across switches,
    // and the hold is per channel (a collector launched for the first one
    // let go of that one's hold, never the next one's).
    LaunchedEffect(listState, channelId) {
        androidx.compose.runtime.snapshotFlow {
            listState.isScrollInProgress && jumpScrolls == 0 && endScrolls == 0
        }.collect { theirs -> if (theirs) olderHeldForJump = false }
    }
    // Jump-to-message: a tap on a reply's quote shows the message it answers
    // (iOS jumpToMessage). Loaded: centre it and wash it. Not loaded: fetch a
    // window around it FIRST, and only when the original is in it put that
    // window in place of the rows (sends in flight stay) and land on it,
    // centred and washed; when it's gone (deleted, or past its disappearing
    // deadline) say so and leave the reader where they are.
    val jumpScope = rememberCoroutineScope()
    val ctx = LocalContext.current
    var highlightedId by remember(channelId) { mutableStateOf<String?>(null) }
    // A reply jump's fetch is in flight: a second tap waits for it.
    var replyJumpInFlight by remember(channelId) { mutableStateOf(false) }
    fun toast(text: String) = android.widget.Toast.makeText(ctx, text, android.widget.Toast.LENGTH_SHORT).show()
    val onJumpTo: (String) -> Unit = onJump@{ targetId ->
        val cid = channelId ?: return@onJump
        val idx = messages.indexOfFirst { it.id == targetId }
        if (idx >= 0) {
            highlightedId = targetId
            olderHeldForJump = true
            jumpScope.launch {
                jumpScrolls++
                try {
                    listState.animateCenterOn(targetId, { liveItemIndexOf(cid, targetId) }) {
                        composedItemIndexOf(targetId)
                    }
                } finally {
                    jumpScrolls--
                }
            }
            return@onJump
        }
        if (replyJumpInFlight) return@onJump
        replyJumpInFlight = true
        jumpScope.launch {
            landingJump = true
            var scrolled = false
            try {
                val result = store.jumpToOriginal(cid, targetId)
                // The composition scope outlives this conversation (see the
                // one-shot jump below): never toast or scroll into another one.
                if (store.state.value.selectedChannelId != cid) return@launch
                when (result) {
                    AppStore.JumpResult.Shown -> {
                        val at = (store.state.value.messagesByChannel[cid] ?: emptyList()).indexOfFirst { it.id == targetId }
                        if (at >= 0) {
                            highlightedId = targetId
                            olderHeldForJump = true
                            val item = itemIndexOf(at)
                            // The swapped-in rows are laid out on the next frame.
                            kotlinx.coroutines.withTimeoutOrNull(1_000) {
                                androidx.compose.runtime.snapshotFlow { listState.layoutInfo.totalItemsCount }
                                    .first { it > item }
                            }
                            jumpScrolls++
                            scrolled = true
                            try {
                                listState.animateCenterOn(targetId, { liveItemIndexOf(cid, targetId) }) {
                                    composedItemIndexOf(targetId)
                                }
                            } finally {
                                jumpScrolls--
                            }
                        }
                    }
                    AppStore.JumpResult.Missing -> toast("Original message isn't available")
                    AppStore.JumpResult.Failed -> toast("Couldn't load the original message.")
                }
            } finally {
                landingJump = false
                replyJumpInFlight = false
                // A jump that never scrolled (its original gone, the fetch
                // failing) leaves the reader where they are. The end reading
                // doesn't carry anyone during a landing jump, so the rows that
                // went below the fold meanwhile (the keyboard opening, say)
                // left them counted at the end with no down arrow: read it now.
                if (!scrolled && store.state.value.selectedChannelId == cid) {
                    atBottom = endGapPx(listState.layoutInfo) <= endSlopPx
                }
            }
        }
    }
    // The wash holds about 1.5 s, then fades out (MessageRow), as on iOS.
    LaunchedEffect(highlightedId) {
        if (highlightedId != null) { kotlinx.coroutines.delay(1500); highlightedId = null }
    }
    // One-shot jump target (mention tap / notification deep-link): scroll to
    // the message + flash; fetch a window around it when it's outside ours.
    LaunchedEffect(channelId, state.pendingJumpMessageId, messages.size) {
        val target = state.pendingJumpMessageId ?: return@LaunchedEffect
        if (channelId == null || messages.isEmpty()) return@LaunchedEffect
        store.consumePendingJump()
        // consumePendingJump() clears one of this effect's own keys, so the
        // effect is cancelled the moment it suspends — the around-fetch and the
        // scroll have to run on the composition scope, which survives it.
        jumpScope.launch {
            landingJump = true
            var scrolled = false
            try {
                var idx = messages.indexOfFirst { it.id == target }
                if (idx < 0 && store.loadAround(channelId, target)) {
                    idx = (store.state.value.messagesByChannel[channelId] ?: emptyList()).indexOfFirst { it.id == target }
                }
                // The composition scope outlives this channel, and `listState` is
                // shared across channel switches — an around-fetch that resolves
                // after the user moved on would scroll the NEW conversation to an
                // index computed from the OLD one.
                if (store.state.value.selectedChannelId != channelId) return@launch
                if (idx >= 0) {
                    highlightedId = target
                    olderHeldForJump = true
                    // A mention or notification lands at the top, as on iOS.
                    jumpScrolls++
                    scrolled = true
                    try {
                        listState.animateToItemByKey(target, { liveItemIndexOf(channelId, target) }) {
                            composedItemIndexOf(target)
                        }
                    } finally {
                        jumpScrolls--
                    }
                }
            } finally {
                landingJump = false
                // Never scrolled (the message gone): as in the reply jump above.
                if (!scrolled && store.state.value.selectedChannelId == channelId) {
                    atBottom = endGapPx(listState.layoutInfo) <= endSlopPx
                }
            }
        }
    }
    // A gapped window pages NEWER history in as the reader nears its bottom
    // (AppStore.loadNewerMessages): the rows go in below them, so they read on
    // from where they are (the follow above stands aside while gapped). Not
    // while a jump is landing: the list may pass the window's bottom on its
    // way to the target. An emptied window (every row deleted) counts as at
    // its bottom, so it fills from its gap rather than strand the reader.
    // Keyed on where the gap starts, not just whether there is one: a page
    // that moved it without growing the list (its rows already here) still
    // asks again while the reader stays near the bottom — the empty page
    // that closes the gap comes that way.
    val nearBottomForNewer by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()
            last == null || last.index >= info.totalItemsCount - 1 - NEWER_LOOKAHEAD_ROWS
        }
    }
    LaunchedEffect(channelId, gapEnd, nearBottomForNewer, messages.size, landingJump) {
        if (channelId != null && gapEnd != null && nearBottomForNewer && !landingJump) store.loadNewerMessages(channelId)
    }
    // The present replaced a gapped window (Jump to present, a send from it, a
    // notification tap into it: AppState.presentWindowToken). The reader's
    // place went with the window's rows, so the list lands at the bottom. The
    // token seen when the list was composed is the baseline: composing alone
    // never lands.
    var presentSeen by remember { mutableIntStateOf(state.presentWindowToken) }
    LaunchedEffect(state.presentWindowToken) {
        if (state.presentWindowToken == presentSeen) return@LaunchedEffect
        presentSeen = state.presentWindowToken
        val cid = channelId ?: return@LaunchedEffect
        val rows = store.state.value.messagesByChannel[cid].orEmpty()
        if (rows.isEmpty()) return@LaunchedEffect
        val item = itemIndexOf(rows.lastIndex)
        // The swapped-in rows are laid out on the next frame.
        kotlinx.coroutines.withTimeoutOrNull(1_000) {
            androidx.compose.runtime.snapshotFlow { listState.layoutInfo.totalItemsCount }
                .first { it > item }
        }
        // At the end of the newest row, as every other landing at the bottom.
        landAtEnd(animate = false)
    }
    if (messages.isEmpty()) {
        // Only the server's page says that there are none (iOS openFromServer).
        val isKnown = channelId == null || channelId in state.messagesByChannel
        Box(modifier.background(p.bg1), contentAlignment = if (isKnown) Alignment.Center else Alignment.TopCenter) {
            if (isKnown) Text("No messages yet — say hi 👋", color = ZkInk.ink3, fontSize = 14.sp)
            else CircularProgressIndicator(color = p.accent, strokeWidth = 2.dp, modifier = Modifier.padding(top = 32.dp).size(22.dp))
        }
        return
    }
    // Built ONCE for the whole list, not per row. Each is `remember`ed on the
    // narrow state slices it reads, so it stays the same instance across the
    // unrelated AppState emits (presence, typing, read acks) that were previously
    // recomposing every visible row while scrolling.
    val mentionResolve = com.zekktris.ui.components.rememberMentionResolver(state)
    val emojiUrl = com.zekktris.ui.components.rememberEmojiResolver(state)
    // Anchor the Sent/Delivered/Read receipt on our newest confirmed message,
    // in 1:1 DMs only (iOS dmReceiptAnchors, web isDM1to1) — notice rows
    // (poke / streak_warning / system_*) never anchor it. None in a gapped
    // window: the newest own message it holds isn't the conversation's (the
    // anchor lies past the gap), and its "Jump to present" stays on screen at
    // the window's bottom, in the receipt's column.
    val isDm1to1 = state.currentChannel?.type == "dm"
    val me = state.me?.id
    val receiptAnchorId = if (isDm1to1 && !gapped) {
        messages.lastOrNull {
            it.authorId == me && !it.id.startsWith("pending-") &&
                it.metadata?.kind == null && it.type == "default"
        }?.id
    } else null
    // Our own message ENDS the list — sent, so it carries the receipt, or a
    // text send still going ("Sending…", then the receipt): the list's bottom
    // padding shrinks by RECEIPT_DROP under it, so the receipt sits closer to
    // the composer (iOS receiptDrop / ownMessageEndsList). Dropping while it
    // sends too keeps the message from hopping further down as it confirms.
    // Not under a failed send, whose Retry/Delete line needs the room, nor
    // under an upload still going: its progress line ("Uploading 42% · …")
    // stays up out of the band the typing pill rises into, as on iOS.
    val newest = messages.lastOrNull()
    val sendingEndsList = newest != null && isDm1to1 && !gapped && newest.authorId == me &&
        newest.id.startsWith("pending-") && newest.attachments.isEmpty() &&
        !state.failedSendIds.contains(newest.id) &&
        newest.metadata?.kind == null && newest.type == "default"
    val receiptEndsList = newest != null && (newest.id == receiptAnchorId || sendingEndsList)
    // Our newest send has just failed with that row on screen: its
    // "Failed to send · Retry · Delete" line must be in view. The end-follow
    // above brings it up for a reader at the end; this also does from a tall
    // row's top (where the own-send follow lands), by the distance to the end
    // — not by lining the row's top up with the list's, which for a row
    // taller than the list scrolled UP and hid the line. After a frame, so
    // the failed footer has been laid out, and after the own-send follow if
    // it is still on its way there (followingOwnSend): a send can fail at
    // once (offline, or refused as too long), and giving up while that
    // scroll ran left the line hidden. Anything else moving the list — a
    // finger, a fling, a jump landing or just landed (its wash still on) —
    // means the reader is somewhere on purpose: left there. A channel that
    // opens on a failed send gets it in view too, unless the open lands
    // elsewhere on purpose: on its "New messages" divider (a guild channel
    // with unread) or on a notification's or mention's message. `landed` is
    // read as the composition that saw the failure ran, so it tells a
    // failure seen on opening from one that happened with the channel open.
    val newestFailed = newest != null && state.failedSendIds.contains(newest.id)
    val landed = positionedFor == channelId
    val opensElsewhere = (!isDmChannel && unreadIdx >= 0) || state.pendingJumpMessageId != null
    LaunchedEffect(newest?.id, newestFailed) {
        if (!newestFailed || (!landed && opensElsewhere)) return@LaunchedEffect
        withFrameNanos { }
        if (followingOwnSend) {
            val done = kotlinx.coroutines.withTimeoutOrNull(2_000) {
                androidx.compose.runtime.snapshotFlow { followingOwnSend }.first { !it }
                true
            } ?: false
            if (!done) return@LaunchedEffect
        }
        if (!atBottom || landingJump || highlightedId != null || listState.isScrollInProgress) return@LaunchedEffect
        val info = listState.layoutInfo
        val last = info.visibleItemsInfo.lastOrNull() ?: return@LaunchedEffect
        if (last.index != info.totalItemsCount - 1) return@LaunchedEffect
        val gap = last.offset + last.size + info.afterContentPadding - info.viewportEndOffset
        if (gap <= 0) return@LaunchedEffect
        // A scroll of ours to the end, counted as landAtEnd's (endScrolls):
        // short of the end on the way isn't the reader leaving it, and the
        // list moving isn't the reader taking it (olderHeldForJump).
        endScrolls++
        try {
            listState.animateScrollBy(gap.toFloat())
        } finally {
            endScrolls--
        }
    }
    // Room the typing pill leaves at its trailing end (iOS
    // typingPillTrailingRoom). It rises into this list's bottom band, which
    // it shares at the trailing edge with the jump control and with our own
    // newest message's receipt, and is drawn above them: the line ends in
    // "…" short of them instead. "Jump to present" reaches about 170dp in
    // from the edge, the arrow's disc 51dp, a receipt ("Read 12:00 PM") about
    // 85dp. Hidden (null) while our text send ends the list: its "Sending…"
    // sits low in the band, at the leading edge, and the pill would cover
    // most of it until the send lands.
    val typingRoom: Dp? = when {
        sendingEndsList -> null
        gapped -> 184.dp
        receiptEndsList -> 100.dp
        !atBottom -> 64.dp
        else -> 16.dp
    }
    SideEffect { onTypingRoom(typingRoom) }
    // The list's first row is on screen: where the older-page spinner shows.
    val atFirstRow by remember { derivedStateOf { listState.firstVisibleItemIndex == 0 } }
    // The list plus a floating "jump to newest" affordance, stacked.
    Box(modifier.background(p.bg1)) {
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxSize()
                // The reader's own wheel and paging keys (PageUp / PageDown,
                // Home / End) let go of older paging held for a jump
                // (olderHeldForJump): a notch, or a PageUp / PageDown, moves
                // the list in one step, unseen by the isScrollInProgress
                // collector above. Watched before the list scrolls on them,
                // never consumed. Keyed on the channel: the hold is per
                // channel, and a handler keeps the hold it started with.
                .pointerInput(channelId) {
                    awaitPointerEventScope {
                        while (true) {
                            if (awaitPointerEvent(PointerEventPass.Initial).type == PointerEventType.Scroll) {
                                olderHeldForJump = false
                            }
                        }
                    }
                }
                .onPreviewKeyEvent { e ->
                    if (e.type == KeyEventType.KeyDown &&
                        (e.key == Key.PageUp || e.key == Key.PageDown || e.key == Key.MoveHome || e.key == Key.MoveEnd)
                    ) {
                        olderHeldForJump = false
                    }
                    false
                },
            contentPadding = PaddingValues(
                top = 10.dp,
                bottom = if (receiptEndsList) LIST_END_PADDING - RECEIPT_DROP else LIST_END_PADDING,
            ),
        ) {
            // Every item is a message (itemIndexOf): nothing goes above the
            // first. The older-page spinner is drawn over the list (below).
            // The other person, for the Zekk Pet notices' names.
            val petPeer = state.currentChannel?.let { c -> c.recipients?.firstOrNull { it.id != state.me?.id } ?: c.recipients?.firstOrNull() }
            val petPeerName = petPeerNameFor(store, state, state.currentChannel)
            // A supervised child's "Blur swear words" reaches the pet's name
            // (either person picks it) as it reaches message bodies.
            val maskPetNames = petNamesMasked(state)
            itemsIndexed(messages, key = { _, m -> m.id }) { i, m ->
                val prev = messages.getOrNull(i - 1)
                val newDay = prev == null || !com.zekktris.ui.components.sameLocalDay(prev.createdAt, m.createdAt)
                if (newDay) DayDivider(dayLabel(m.createdAt))
                // "New messages" divider at the frozen unread boundary.
                if (i == unreadIdx) UnreadDivider()
                if (m.metadata?.kind == "poke") {
                    PokeNoticeRow(state.me, m)
                    return@itemsIndexed
                }
                // Streak-expiry warning → centered quiet notice, never an authored
                // bubble (iOS MessageViews.swift:1433-1444).
                if (m.metadata?.kind == "streak_warning") {
                    Row(
                        Modifier.fillMaxWidth().padding(vertical = 5.dp, horizontal = 14.dp),
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        Text(
                            store.renderContent(m.channelId, m.content), color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 12.sp,
                            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        )
                    }
                    return@itemsIndexed
                }
                // Call record → quiet gutter notice, not an authored row
                // (iOS systemRow, MessageViews.swift:1405-1427).
                if (m.type == "system_call") {
                    CallNoticeRow(state.me, m)
                    return@itemsIndexed
                }
                // Disappearing-messages timer change → centered quiet notice
                // drawn from its metadata, never the fallback content as an
                // authored bubble. No long-press: it can't be edited or deleted.
                if (Disappearing.isNotice(m)) {
                    DisappearingNoticeRow(state.me, store.dmNickname(m.metadata?.initiatorId ?: m.authorId), m)
                    return@itemsIndexed
                }
                // Zekk Pet event → the same quiet notice with a small pet,
                // built from its metadata so it reads "You…" for the viewer.
                if (ZekkPet.isNotice(m)) {
                    val authorId = m.authorId ?: m.author?.id
                    PetNoticeRow(
                        text = ZekkPet.noticeLine(
                            m,
                            selfId = state.me?.id,
                            peerId = petPeer?.id,
                            peerName = petPeerName,
                            authorName = store.dmNickname(authorId) ?: m.author?.bestName,
                            mask = { petDisplayName(it, maskPetNames) },
                        ),
                        msg = m,
                    )
                    return@itemsIndexed
                }
                var grouped = !newDay && prev != null &&
                    m.type == "default" &&
                    prev.type == "default" &&
                    m.metadata?.kind == null &&
                    prev.metadata?.kind == null &&
                    prev.authorId != null &&
                    prev.authorId == m.authorId &&
                    m.replyToId == null &&
                    withinMinutes(prev.createdAt, m.createdAt)
                if (grouped) {
                    // Re-show the author header every 6th message of an
                    // uninterrupted run (iOS headerEveryNInRun = 6).
                    var runPos = 1
                    var j = i - 1
                    while (j > 0) {
                        val cur = messages[j]
                        val before = messages[j - 1]
                        val chained = cur.type == "default" && before.type == "default" &&
                            cur.metadata?.kind == null && before.metadata?.kind == null &&
                            before.authorId != null && before.authorId == cur.authorId &&
                            cur.replyToId == null &&
                            com.zekktris.ui.components.sameLocalDay(before.createdAt, cur.createdAt) &&
                            withinMinutes(before.createdAt, cur.createdAt)
                        if (!chained) break
                        runPos += 1
                        j -= 1
                    }
                    if (runPos % 6 == 0) grouped = false
                }
                // Resolve the row's inputs HERE, not inside the row. These reads
                // happen in the list scope, which recomposes on state change
                // anyway; passing the results down as primitives is what lets an
                // individual row skip. See the note on MessageRow's signature.
                val rowRepliedTo = m.replyToId?.let { rid -> messages.firstOrNull { it.id == rid } }
                MessageRow(
                    store = store,
                    selectedGuildId = state.selectedGuildId,
                    joinGuild = if (m.type == "system_join") {
                        state.selectedGuildId?.let { gid -> state.guilds.firstOrNull { it.id == gid } }
                    } else null,
                    isDM = state.currentChannel?.isDM == true,
                    isFailed = state.failedSendIds.contains(m.id),
                    maskProfane = state.family?.restrictions?.filterProfanity == true,
                    e2eeUnlocked = state.e2eeUnlocked.contains(m.channelId),
                    repliedTo = rowRepliedTo,
                    repliedToUnlocked = rowRepliedTo != null && state.e2eeUnlocked.contains(rowRepliedTo.channelId),
                    guildEmojis = state.guildEmojis,
                    mentionResolve = mentionResolve,
                    emojiUrl = emojiUrl,
                    msg = m,
                    grouped = grouped,
                    onLongPress = onLongPress,
                    onImageTap = { urls, idx -> onImageTap(m, urls, idx) },
                    onVideoTap = { url -> onVideoTap(m, url) },
                    onEncImageTap = { atts, idx -> onEncImageTap(m, atts, idx) },
                    showReceipt = m.id == receiptAnchorId,
                    highlighted = m.id == highlightedId,
                    onJumpTo = onJumpTo,
                )
            }
        }
        // An older page is on its way (AppStore.loadOlderMessages): a small
        // spinner over the top of the list while its first row is on screen,
        // where a row for it would show. Over the list, never a row of it: as
        // the first item, the spinner was the row the list kept its place by,
        // and when the page went in, taking it away, the list stayed at its
        // index — a whole page above the rows the reader had, or a reply
        // jump's original near the top: seen for a moment, then gone.
        if (channelId != null && state.loadingOlderChannelIds.contains(channelId) && atFirstRow) {
            Box(
                Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = 10.dp)
                    .size(30.dp)
                    .shadow(4.dp, CircleShape)
                    .clip(CircleShape)
                    .background(p.bg2)
                    .border(1.dp, p.line, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(color = p.accent, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
            }
        }
        // Jump to present: in a gapped window (AppState.gappedWindows) the
        // button stays, even at the window's bottom — that bottom isn't the
        // conversation's — as a capsule that brings the latest page in
        // (AppStore.loadLatestWindow; its arrival lands the list at the bottom
        // through presentWindowToken). It counts the live messages held back
        // past the gap, in the pill the DM rows count mentions with. Same
        // trailing inset, 2dp gap, fill, border and shadow as the disc below,
        // whose right edge it shares; its 44dp-tall tap target grows UP and
        // LEFT from there (iOS jumpToLatestButton's gapped capsule).
        val gappedId = channelId?.takeIf { gapped }
        if (gappedId != null) {
            val presentLoading = gappedId in state.loadingLatestChannelIds
            val held = state.heldBelowGap[gappedId] ?: 0
            Box(Modifier.align(Alignment.BottomEnd).padding(end = 15.dp, bottom = 2.dp)) {
                Box(
                    Modifier
                        .heightIn(min = 44.dp)
                        .clip(RoundedCornerShape(22.dp))
                        .clickable(enabled = !presentLoading) {
                            jumpScope.launch { store.loadLatestWindow(gappedId) }
                        },
                    contentAlignment = Alignment.BottomEnd,
                ) {
                    Row(
                        Modifier
                            .height(36.dp)
                            .shadow(4.dp, CircleShape)
                            .clip(CircleShape)
                            .background(p.bg2)
                            .border(1.dp, p.line, CircleShape)
                            .padding(horizontal = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            "Jump to present",
                            color = ZkInk.ink2,
                            fontFamily = ZkSans,
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 13.sp,
                        )
                        // The latest page is on its way (a tap, a send): on a
                        // slow network it can take a moment.
                        if (presentLoading) {
                            CircularProgressIndicator(
                                color = ZkInk.ink2, strokeWidth = 1.5.dp, modifier = Modifier.size(12.dp),
                            )
                        } else {
                            Icon(
                                Icons.Filled.KeyboardArrowDown,
                                contentDescription = null,
                                tint = ZkInk.ink2,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }
                }
                // Riding the capsule's top-trailing edge, outside the tap
                // target's clip.
                if (held > 0) {
                    Box(Modifier.align(Alignment.TopEnd).offset(x = 5.dp, y = 3.dp)) { MentionCapsule(held) }
                }
            }
        } else if (!atBottom) {
            // Jump to newest. Gated on the SAME `atBottom` derivation the
            // auto-follow above uses, so the two can never disagree: the
            // button is visible exactly when an incoming message would NOT
            // follow. Composed conditionally rather than faded out — at the
            // bottom it must not exist at all, or its 44dp tap target would
            // sit over the composer's send button and swallow taps meant for
            // it.
            Box(
                Modifier
                    .align(Alignment.BottomEnd)
                    // Padding OUTSIDE .size(), so the 44dp tap target itself
                    // stops 2dp short of the list's bottom edge — which is the
                    // composer's top edge. That 2dp is the gap; the ripple
                    // cannot reach the composer either.
                    //
                    // The disc is bottom-end aligned inside the 44dp target, so
                    // the target grows UP and LEFT and the DISC is what sits on
                    // the 15dp inset (iOS does the same with
                    // `alignment: .bottomTrailing`). Concentric with the send
                    // button: that button's centre is 10 (composer row
                    // padding) + 46/2 = 33dp in from the screen edge, and the
                    // disc's centre is 15 + 36/2 = 33dp. Both numbers move if
                    // the disc size changes — recompute, don't nudge.
                    .padding(end = 15.dp, bottom = 2.dp)
                    .size(44.dp)
                    .clip(CircleShape)
                    .clickable { jumpScope.launch { landAtEnd(animate = true) } },
                contentAlignment = Alignment.BottomEnd,
            ) {
                Box(
                    Modifier
                        .size(36.dp)
                        // iOS spec is black @35%, blur 6, y +2. Compose has no
                        // direct equivalent — its elevation shadow renders at
                        // roughly y = E/2 and blur = 1.5E, so 4dp is the
                        // closest single number, and it matches the elevation
                        // the profile-card bubble already uses.
                        .shadow(4.dp, CircleShape)
                        .clip(CircleShape)
                        .background(p.bg2)
                        .border(1.dp, p.line, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Filled.KeyboardArrowDown,
                        contentDescription = "Jump to newest messages",
                        tint = ZkInk.ink2,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
        }
    }
}

/** The "New messages" separator at the frozen unread boundary — one rule then
 *  the label, no trailing rule (iOS UnreadDividerView; web matches). Accent,
 *  not red: it marks where you stopped reading, it isn't an error, so it
 *  follows the theme. */
@Composable
private fun UnreadDivider() {
    val p = ZkTheme.palette
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).height(1.dp).background(p.accent))
        Text(
            "New messages", color = p.accent, fontFamily = ZkSans, fontWeight = FontWeight.Bold,
            fontSize = 10.sp, letterSpacing = 0.sp, modifier = Modifier.padding(horizontal = 8.dp),
        )
    }
}

/** system_call notice: "Call ended · 5m 23s", red "Missed call from X" only for
 *  the callee, "No answer" for the caller — no avatar (iOS systemRow). */
@Composable
private fun CallNoticeRow(me: com.zekktris.data.model.SelfUser?, msg: Message) {
    val missed = msg.metadata?.missed == true
    val alert = missed && msg.metadata?.initiatorId != me?.id
    val caller = msg.author?.bestName ?: "Someone"
    val summary = if (missed) {
        if (msg.metadata?.initiatorId == me?.id) "No answer" else "Missed call from $caller"
    } else {
        val total = (msg.metadata?.durationMs ?: 0L) / 1000
        val label = when {
            total >= 3600 -> "${total / 3600}h ${(total % 3600) / 60}m"
            total >= 60 -> "${total / 60}m ${total % 60}s"
            else -> "${total}s"
        }
        "Call ended · $label"
    }
    Row(
        Modifier.fillMaxWidth().padding(start = AVATAR_LANE.dp, end = 14.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            Icons.Filled.Call, null,
            tint = if (alert) ZkStatus.dangerSoft.copy(alpha = 0.85f) else ZkInk.ink3,
            modifier = Modifier.size(13.dp),
        )
        Text(
            summary, color = if (alert) ZkStatus.dangerSoft.copy(alpha = 0.9f) else ZkInk.ink2,
            fontFamily = ZkSans, fontSize = 12.sp, modifier = Modifier.padding(start = 7.dp),
        )
        Text("·", color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 5.dp))
        Text(shortTime(msg.createdAt), color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 11.sp)
    }
}

/** The disappearing-messages notice: "You set disappearing messages to 1
 *  day." / "<nickname or name> turned off disappearing messages." A row
 *  without the metadata (never sent by the server) falls back to its content,
 *  which the server writes as that same sentence in the third person. */
@Composable
private fun DisappearingNoticeRow(me: com.zekktris.data.model.SelfUser?, nickname: String?, msg: Message) {
    val timer = Disappearing.noticeTimer(msg)
    val initiator = msg.metadata?.initiatorId ?: msg.authorId
    val text = if (timer == null) msg.content
    else Disappearing.noticeText(
        timerSeconds = timer,
        isSelf = initiator != null && initiator == me?.id,
        name = nickname ?: msg.author?.bestName ?: "Someone",
    )
    Row(
        Modifier.fillMaxWidth().padding(vertical = 5.dp, horizontal = 14.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Outlined.Timer, null, tint = ZkInk.ink3, modifier = Modifier.size(13.dp))
        Text(
            text, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 12.sp,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
            modifier = Modifier.padding(start = 6.dp),
        )
    }
}

/** A Zekk Pet notice ('system_pet'): centered and quiet like the timer
 *  notice, with a small still pet of the stage it reached (asleep for the
 *  asleep notice, lonely when it ran away). No long-press: it can't be edited
 *  or deleted, and it's never grouped or a receipt anchor. */
@Composable
private fun PetNoticeRow(text: String, msg: Message) {
    val (stage, mood) = ZekkPet.noticeArt(msg)
    Row(
        Modifier.fillMaxWidth().padding(vertical = 5.dp, horizontal = 14.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ZekkPetArt(stage = stage, mood = mood, size = 16.dp, animated = false)
        Text(
            text, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 12.sp,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
            modifier = Modifier.padding(start = 6.dp),
        )
    }
}

/** Legacy persisted pokes (metadata.kind == "poke") render as a centered
 *  notice line — no avatar — and break author grouping (iOS parity). */
@Composable
private fun PokeNoticeRow(me: com.zekktris.data.model.SelfUser?, msg: Message) {
    val type = msg.metadata?.pokeType ?: "poke"
    val mine = msg.metadata?.initiatorId == me?.id
    val text = if (mine) "You ${pokeSentVerb(type)}"
    else "${msg.author?.bestName ?: "Someone"} ${pokeVerb(type)}"
    Row(
        Modifier.fillMaxWidth().padding(vertical = 5.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(pokeEmoji(type), fontSize = 15.sp)
        Text(text, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 12.sp, modifier = Modifier.padding(start = 6.dp))
    }
}

@Composable
private fun DayDivider(label: String) {
    val p = ZkTheme.palette
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).height(1.dp).background(p.lineSoft))
        // Uppercased, tracked, ink3 semibold (iOS MessageViews.swift:1260-1273).
        Text(
            label.uppercase(), color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold,
            fontSize = 10.sp, letterSpacing = 1.sp, modifier = Modifier.padding(horizontal = 10.dp),
        )
        Box(Modifier.weight(1f).height(1.dp).background(p.lineSoft))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MessageRow(
    store: AppStore,
    // NARROWED ON PURPOSE — do not reintroduce `state: AppState` or the whole
    // message list here.
    //
    // Kotlin 2.1.20 + the Compose plugin means strong skipping is on, so unstable
    // parameters are compared by INSTANCE. AppState is a fresh instance on every
    // state change and the message list is a fresh list whenever messages change,
    // so passing either handed every visible row a new value on every presence
    // tick, typing indicator or unread update — recomposing every row, images and
    // embeds included, precisely while the user was scrolling. `store` is fine:
    // it is the same instance for the life of the screen.
    //
    // Everything below is a primitive or a small stable value the CALLER resolves,
    // so a row now recomposes only when its own inputs actually change.
    selectedGuildId: String?,
    joinGuild: com.zekktris.data.model.Guild?,
    isDM: Boolean,
    isFailed: Boolean,
    maskProfane: Boolean,
    e2eeUnlocked: Boolean,
    repliedTo: Message?,
    repliedToUnlocked: Boolean,
    guildEmojis: List<com.zekktris.data.model.GuildEmoji>,
    mentionResolve: (Char, String) -> String,
    emojiUrl: (String) -> String?,
    msg: Message,
    grouped: Boolean,
    onLongPress: (Message) -> Unit,
    onImageTap: (List<String>, Int) -> Unit,
    onVideoTap: (String) -> Unit,
    onEncImageTap: (List<Attachment>, Int) -> Unit = { _, _ -> },
    showReceipt: Boolean = false,
    highlighted: Boolean = false,
    onJumpTo: (String) -> Unit = {},
) {
    val p = ZkTheme.palette
    // system_join renders under the SERVER's identity — guild name + icon, no
    // profile tap, no tag/shimmer (iOS MessageViews.swift:1648-1667).
    // joinGuild is resolved by the caller (see the narrowing note above).
    // In a DM, the viewer's personal nickname for the author wins (iOS parity),
    // but never over a webhook's explicit author-name override.
    val dmNick = if (isDM) store.dmNickname(msg.authorId) else null
    val name = joinGuild?.name ?: msg.authorOverrideName ?: dmNick ?: msg.author?.bestName ?: "Unknown"
    val avatarUrl = joinGuild?.iconUrl ?: msg.authorOverrideAvatar ?: msg.author?.avatarUrl
    val pending = msg.id.startsWith("pending-")
    val failed = pending && isFailed
    // Sent with a disappearing timer → a small timer icon by the time.
    val disappears = msg.expireAfterSeconds != null
    val profileTapEnabled = msg.author != null && joinGuild == null
    // Parental control: one flag for BOTH the body and the reply quote, matching
    // iOS rowData (display + repliedDisplay are masked together).
    val maskProfane = maskProfane
    // A jump's target (a reply's original, a mention): the jump wash — iOS
    // Theme.jumpFlash, the web's .message-flash — in quickly, then fading out
    // when the highlight clears. Toward its own colour at zero alpha, so the
    // fade never passes through grey.
    val flash by androidx.compose.animation.animateColorAsState(
        if (highlighted) JUMP_FLASH else JUMP_FLASH.copy(alpha = 0f),
        animationSpec = androidx.compose.animation.core.tween(if (highlighted) 120 else 700),
        label = "jumpFlash",
    )
    // An attachment send ([PendingUploadMedia] draws its pictures and progress).
    // Never a failed one: that is back in the composer.
    val uploading = pending && msg.attachments.isNotEmpty()

    Column(
        Modifier
            .fillMaxWidth()
            // Pinned rows carry a faint amber wash under the jump-to flash
            // (iOS MessageViews.swift:2321-2326; web matches).
            .background(if (msg.pinned) Color(0xFFF59E0B).copy(alpha = 0.04f) else Color.Transparent)
            .background(flash)
            .combinedClickable(onClick = {}, onLongClick = { onLongPress(msg) })
            .padding(top = if (grouped) 1.dp else 8.dp, bottom = 1.dp)
            // A send in flight is dimmed — not one with attachments: its own
            // progress (the rings and the footer) says so, and dimmed white
            // rings on dimmed photos would read as dead.
            .alpha(if (pending && !uploading) 0.55f else 1f),
    ) {
        // Reply reference: small quoted line above the message. Tapping it jumps
        // to the quoted message — fetched first when it isn't loaded
        // (MessageList's onJumpTo).
        msg.replyToId?.let { rid ->
            val ref = repliedTo
            // Same treatment as the body below: decrypt E2EE replies (else the
            // quote shows raw ciphertext), memoize so the crypto doesn't re-run
            // on every recompose, and mask it for a supervised child — iOS masks
            // repliedDisplay alongside display (MessageViews.swift rowData).
            val refUnlocked = ref != null && repliedToUnlocked
            val refBody: String? = remember(ref?.channelId, ref?.content, refUnlocked, maskProfane) {
                if (ref == null) null else {
                    val rendered = store.renderContent(ref.channelId, ref.content)
                    HiddenText.without(if (maskProfane) ProfanityFilter.mask(rendered) else rendered).ifBlank { "attachment" }
                }
            }
            Row(
                Modifier
                    .padding(start = AVATAR_LANE.dp, end = 14.dp, bottom = 1.dp)
                    .clip(RoundedCornerShape(6.dp))
                    // TalkBack: "Double-tap to jump to original message", as
                    // iOS labels the quote.
                    .clickable(onClickLabel = "Jump to original message") { onJumpTo(rid) },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.AutoMirrored.Filled.Reply, null, tint = ZkInk.ink4, modifier = Modifier.size(12.dp))
                Text(
                    text = if (ref != null && refBody != null)
                        "${ref.author?.bestName ?: "Unknown"}: $refBody"
                    else "Original message",
                    color = ZkInk.ink3,
                    fontFamily = ZkSans,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(start = 4.dp),
                )
            }
        }
        Row(Modifier.fillMaxWidth()) {
            Box(Modifier.width(AVATAR_LANE.dp), contentAlignment = Alignment.TopCenter) {
                if (!grouped) {
                    val opener = Modifier.clip(CircleShape).clickable(enabled = profileTapEnabled) { msg.author?.let { store.openProfile(it) } }
                    Box(opener) {
                        Avatar(
                            url = avatarUrl, name = name, size = 40.dp,
                            // iOS passes the author's decoration frame here, and
                            // suppresses it for webhook / server-identity rows
                            // (MessageViews.swift:2242-2252).
                            decoration = if (joinGuild != null || msg.authorOverrideName != null) null else msg.author?.avatarDecoration,
                            toneId = joinGuild?.id ?: if (msg.authorOverrideName != null) null else msg.author?.id,
                        )
                    }
                }
            }
            Column(Modifier.weight(1f).padding(end = 14.dp)) {
                if (!grouped) {
                    // A webhook / server author (authorOverrideName) — and the
                    // guild identity on system_join — never gets the staff
                    // shimmer or the real user's tag.
                    val realAuthor = if (msg.authorOverrideName != null || joinGuild != null) null else msg.author
                    // Guild channels color the name by the member's highest
                    // colored role (iOS authorColorRGB); DMs stay ink1.
                    val roleColor = if (realAuthor != null && !isDM) {
                        store.memberColorRGB(selectedGuildId, msg.authorId)?.let {
                            Color(0xFF000000.toInt() or it)
                        }
                    } else null
                    Row(verticalAlignment = Alignment.Bottom) {
                        if (realAuthor != null && !realAuthor.tagLabel.isNullOrBlank()) {
                            NameTag(realAuthor.tagLabel, realAuthor.tagColor, Modifier.align(Alignment.CenterVertically).padding(end = 5.dp))
                        }
                        StaffName(
                            user = realAuthor, text = name, baseColor = roleColor ?: ZkInk.ink1, fontSize = 15.sp,
                            fontWeight = FontWeight.Medium,
                            // weight(fill = false) so the name yields to the
                            // timestamp and takes what is left, instead of being
                            // measured first and ellipsized early. Without it a
                            // long username was cut off well before it had to be
                            // — the DM header at :965 already does this.
                            modifier = Modifier
                                .weight(1f, fill = false)
                                .clickable(enabled = profileTapEnabled) { msg.author?.let { store.openProfile(it) } },
                        )
                        val mark = Modifier.align(Alignment.CenterVertically).padding(start = 5.dp)
                        if (msg.webhookId != null) AuthorMark("WEBHOOK", p.accent2, mark)
                        else if (realAuthor?.isBot == true) AuthorMark("BOT", p.accent, mark)
                        Text(
                            shortTime(msg.createdAt),
                            color = ZkInk.ink3,
                            fontSize = 11.sp,
                            modifier = Modifier.padding(start = 8.dp, bottom = 1.dp),
                        )
                        if (disappears) DisappearingBadge(Modifier.align(Alignment.CenterVertically).padding(start = 4.dp))
                    }
                }
                msg.forwardedFrom?.let { fwd ->
                    val said = remember(fwd.content, maskProfane) { if (maskProfane) ProfanityFilter.mask(fwd.content) else fwd.content }
                    ForwardedBlock(fwd, said, mentionResolve, emojiUrl)
                }
                if (msg.content.isNotBlank()) {
                    // E2EE: decrypt when unlocked, else a lock tombstone; plain
                    // content passes through unchanged. Memoized on (content, unlock)
                    // so the PBKDF/AES work doesn't re-run on every recompose.
                    // Parental control: bake the swear-word mask into the same
                    // memoized display string (iOS rowData) — a supervised
                    // child must never see the raw body, and keying on the flag
                    // re-renders when family loads or the parent toggles it.
                    
                    val display = remember(msg.content, e2eeUnlocked, maskProfane) {
                        val rendered = store.renderContent(msg.channelId, msg.content)
                        if (maskProfane) ProfanityFilter.mask(rendered) else rendered
                    }
                    Row(verticalAlignment = Alignment.Bottom) {
                        val links = LocalUriHandler.current
                        MessageContent(
                            display, mentionResolve, emojiUrl, onLink = { openLink(links, it) },
                            modifier = Modifier.weight(1f, fill = false).padding(top = 1.dp),
                        )
                        if (msg.editedAt != null) {
                            Text(
                                "(edited)",
                                color = ZkInk.ink4,
                                fontFamily = ZkSans,
                                fontStyle = FontStyle.Italic,
                                fontSize = 10.sp,
                                modifier = Modifier.padding(start = 5.dp, bottom = 1.dp),
                            )
                        }
                        // A grouped row has no header time: the timer rides
                        // after the text instead.
                        if (disappears && grouped) DisappearingBadge(Modifier.padding(start = 5.dp, bottom = 3.dp))
                    }
                }
                msg.sticker?.let { StickerView(it) }
                msg.poll?.let { PollCard(msg, it, store) }
                if (uploading) {
                    // Our own attachments, from the device, until the echo
                    // replaces this row: nothing here is on the server yet.
                    PendingUploadMedia(store, msg)
                } else {
                    MessageMedia(
                        store, msg.channelId, msg.attachments,
                        e2eeUnlocked = e2eeUnlocked,
                        onImageTap = onImageTap, onVideoTap = onVideoTap, onEncImageTap = onEncImageTap,
                    )
                }
                msg.embeds?.takeIf { it.isNotEmpty() }?.forEach { EmbedView(it) }
                // A grouped row with no text (attachments, a sticker, a poll):
                // the timer goes under its content.
                if (disappears && grouped && msg.content.isBlank()) {
                    DisappearingBadge(Modifier.padding(top = 2.dp))
                }
                if (msg.reactions.isNotEmpty()) {
                    ReactionChips(msg, guildEmojis) { emoji -> store.toggleReaction(msg.channelId, msg.id, emoji) }
                }
                if (showReceipt && !pending) {
                    val label = when {
                        msg.viewedAt != null -> "Read ${shortTime(msg.viewedAt)}"
                        msg.deliveredAt != null -> "Delivered"
                        else -> "Sent"
                    }
                    Text(
                        label,
                        color = ZkInk.ink3,
                        fontFamily = ZkSans,
                        fontSize = 10.sp,
                        modifier = Modifier.align(Alignment.End).padding(top = 2.dp),
                    )
                }
                // Optimistic-send status footer (iOS MessageViews.swift:1759-1786):
                // "Sending…" while in flight — for an attachment send, where it
                // is ("Encrypting 2/3…", "Uploading 42% · …", "Processing…");
                // red Failed + Retry/Delete on error.
                if (pending) {
                    if (failed) {
                        Row(Modifier.padding(top = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text("Failed to send", color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 11.sp)
                            Text(
                                "Retry", color = p.accent, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 11.sp,
                                modifier = Modifier.padding(start = 10.dp).clip(RoundedCornerShape(6.dp))
                                    .clickable { store.retrySend(msg.channelId, msg.id) }.padding(horizontal = 4.dp, vertical = 2.dp),
                            )
                            Text(
                                "Delete", color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 11.sp,
                                modifier = Modifier.padding(start = 6.dp).clip(RoundedCornerShape(6.dp))
                                    .clickable { store.discardFailedSend(msg.channelId, msg.id) }.padding(horizontal = 4.dp, vertical = 2.dp),
                            )
                        }
                    } else if (uploading) {
                        UploadStatusLine(store, msg.id)
                    } else {
                        Text("Sending…", color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 10.sp, modifier = Modifier.padding(top = 2.dp))
                    }
                }
            }
        }
    }
}

/** The per-message disappearing-timer icon (message meta, ink4). */
@Composable
private fun DisappearingBadge(modifier: Modifier = Modifier) {
    Icon(Icons.Outlined.Timer, "Disappearing message", tint = ZkInk.ink4, modifier = modifier.size(11.dp))
}

private val CUSTOM_REACTION = Regex("^:([a-zA-Z0-9_]{2,32}):$")

@Composable
private fun ReactionChips(msg: Message, guildEmojis: List<com.zekktris.data.model.GuildEmoji>, onToggle: (String) -> Unit) {
    val p = ZkTheme.palette
    Row(
        Modifier.padding(top = 4.dp).horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        msg.reactions.forEach { r ->
            // A custom `:name:` reaction resolves to the guild emoji image; a
            // plain unicode reaction renders as text (matches iOS/web glyph).
            val customUrl = CUSTOM_REACTION.find(r.emoji)?.groupValues?.get(1)?.let { name ->
                guildEmojis.firstOrNull { it.name == name }?.let { Config.absoluteUrl(it.url) ?: it.url }
            }
            // iOS ReactionPill (MessageViews.swift:3103-3119): radius 6, 6/3
            // padding, a border on EVERY pill, and an always-ink2 regular count.
            Row(
                Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(if (r.me) p.accent.copy(alpha = 0.2f) else p.bg2)
                    .border(1.dp, if (r.me) p.accent.copy(alpha = 0.6f) else p.line, RoundedCornerShape(6.dp))
                    .clickable { onToggle(r.emoji) }
                    .padding(horizontal = 6.dp, vertical = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (customUrl != null) {
                    AsyncImage(customUrl, r.emoji, contentScale = ContentScale.Fit, modifier = Modifier.size(18.dp))
                } else {
                    Text(r.emoji, fontSize = 13.sp)
                }
                Text(
                    "${r.count}",
                    color = ZkInk.ink2,
                    fontFamily = ZkSans,
                    fontWeight = FontWeight.Normal,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(start = 4.dp),
                )
            }
        }
    }
}

/** Links in a chat open in the browser; an invite to this server on the app's own page for it. */
@Composable
internal fun rememberChatLinks(store: AppStore): UriHandler {
    val browser = LocalUriHandler.current
    return remember(store, browser) {
        object : UriHandler {
            override fun openUri(uri: String) {
                val invite = MessageLinks.inviteCode(uri, Config.serverOrigin)
                if (invite != null) store.openInvite(invite) else browser.openUri(uri)
            }
        }
    }
}

/** Opens an http(s) link (guards against untrusted deep-link schemes). */
private fun openLink(handler: UriHandler, url: String) {
    if (url.startsWith("http://") || url.startsWith("https://")) runCatching { handler.openUri(url) }
}

/** "Forwarded from X in #Y" snapshot block, above the message body. [said]: its text, as this person may see it. */
@Composable
private fun ForwardedBlock(fwd: ForwardSource, said: String, resolve: (Char, String) -> String, emojiUrl: (String) -> String?) {
    val p = ZkTheme.palette
    val links = LocalUriHandler.current
    val who = fwd.author?.bestName ?: "Unknown"
    val where = fwd.channel?.name?.let { "#$it" } ?: "a channel"
    Row(Modifier.padding(vertical = 2.dp).height(IntrinsicSize.Min)) {
        Box(Modifier.width(3.dp).fillMaxHeight().clip(RoundedCornerShape(2.dp)).background(p.line))
        Column(Modifier.padding(start = 8.dp)) {
            Text(
                "↪ Forwarded from $who in $where",
                color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            if (said.isBlank()) {
                Text("[unavailable]", color = ZkInk.ink4, fontFamily = ZkSans, fontStyle = FontStyle.Italic, fontSize = 14.sp, modifier = Modifier.padding(top = 1.dp))
            } else {
                MessageContent(said, resolve, emojiUrl, onLink = { openLink(links, it) }, Modifier.padding(top = 1.dp), color = ZkInk.ink2)
            }
        }
    }
}

/** A message sticker: a 140dp bare image (no card), leading-aligned. */
@Composable
private fun StickerView(sticker: Sticker) {
    val url = Config.absoluteUrl(sticker.url) ?: return
    AsyncImage(
        model = url,
        contentDescription = sticker.name,
        contentScale = ContentScale.Fit,
        modifier = Modifier.padding(top = 2.dp).size(140.dp),
    )
}

/** Link / rich / image embed card under a message. */
@Composable
private fun EmbedView(embed: MessageEmbed) {
    val handler = LocalUriHandler.current
    when (embed.kind) {
        "image" -> {
            val url = Config.absoluteUrl(embed.imageUrl)
            if (url != null) {
                AsyncImage(
                    model = url, contentDescription = null, contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .padding(top = 2.dp)
                        .widthIn(max = 260.dp)
                        .height(146.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .clickable { openLink(handler, embed.url) },
                )
            }
        }
        "rich" -> RichEmbedCard(embed, handler)
        else -> LinkEmbedCard(embed, handler)
    }
}

@Composable
private fun LinkEmbedCard(embed: MessageEmbed, handler: UriHandler) {
    val p = ZkTheme.palette
    Row(
        Modifier
            .padding(top = 2.dp)
            .widthIn(max = 300.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(p.bg2)
            .clickable { openLink(handler, embed.url) }
            .height(IntrinsicSize.Min)
            .padding(10.dp),
    ) {
        Box(Modifier.width(3.dp).fillMaxHeight().clip(RoundedCornerShape(2.dp)).background(p.accent))
        Column(Modifier.padding(start = 10.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            val fav = Config.absoluteUrl(embed.faviconUrl)
            if (!embed.siteName.isNullOrBlank()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (fav != null) {
                        AsyncImage(fav, null, modifier = Modifier.size(14.dp).clip(RoundedCornerShape(3.dp)).padding(end = 0.dp))
                        Spacer(Modifier.width(5.dp))
                    }
                    Text(embed.siteName!!, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (!embed.title.isNullOrBlank()) {
                Text(embed.title!!, color = p.accent, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            if (!embed.description.isNullOrBlank()) {
                Text(embed.description!!, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp, maxLines = 4, overflow = TextOverflow.Ellipsis)
            }
            if (embed.title.isNullOrBlank() && embed.description.isNullOrBlank()) {
                Text(embed.url, color = p.accent, fontFamily = ZkSans, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Config.absoluteUrl(embed.imageUrl)?.let { img ->
                AsyncImage(
                    img, null, contentScale = ContentScale.Fit,
                    modifier = Modifier.padding(top = 2.dp).widthIn(max = 240.dp).height(135.dp).clip(RoundedCornerShape(8.dp))
                        .clickable { openLink(handler, embed.url) },
                )
            }
        }
    }
}

@Composable
private fun RichEmbedCard(embed: MessageEmbed, handler: UriHandler) {
    val p = ZkTheme.palette
    val bar = embed.color?.let {
        Color(red = (it shr 16 and 0xff) / 255f, green = (it shr 8 and 0xff) / 255f, blue = (it and 0xff) / 255f)
    } ?: p.accent
    Row(
        Modifier
            .padding(top = 2.dp)
            .widthIn(max = 340.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(p.bg2)
            .clickable { openLink(handler, embed.url) }
            .height(IntrinsicSize.Min),
    ) {
        Box(Modifier.width(3.dp).fillMaxHeight().background(bar))
        Column(Modifier.weight(1f).padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            val authorIcon = Config.absoluteUrl(embed.authorIconUrl)
            if (!embed.authorName.isNullOrBlank()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (authorIcon != null) {
                        AsyncImage(authorIcon, null, modifier = Modifier.size(18.dp).clip(CircleShape))
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(embed.authorName!!, color = ZkInk.ink2, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (!embed.title.isNullOrBlank()) {
                Text(embed.title!!, color = if (embed.url.isBlank()) ZkInk.ink1 else p.accent, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
            }
            if (!embed.description.isNullOrBlank()) {
                Text(embed.description!!, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp)
            }
            embed.fields?.forEach { f ->
                Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Text(f.name, color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 12.sp)
                    Text(f.value, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp)
                }
            }
            Config.absoluteUrl(embed.imageUrl)?.let { img ->
                AsyncImage(
                    img, null, contentScale = ContentScale.Fit,
                    modifier = Modifier.widthIn(max = 280.dp).height(158.dp).clip(RoundedCornerShape(8.dp))
                        .clickable { openLink(handler, embed.url) },
                )
            }
            if (!embed.footerText.isNullOrBlank()) {
                Text(embed.footerText!!, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        Config.absoluteUrl(embed.thumbnailUrl)?.let { thumb ->
            AsyncImage(
                thumb, null, contentScale = ContentScale.Crop,
                modifier = Modifier.padding(top = 10.dp, end = 10.dp).size(64.dp).clip(RoundedCornerShape(6.dp)),
            )
        }
    }
}

/** A poll message: question + option rows with a proportional fill bar, vote
 *  counts, and tap-to-vote (mirrors iOS PollCard). */
@Composable
private fun PollCard(msg: Message, poll: com.zekktris.data.model.Poll, store: AppStore) {
    val p = ZkTheme.palette
    Column(
        Modifier.padding(top = 4.dp).widthIn(max = 320.dp)
            .clip(RoundedCornerShape(10.dp))
            .border(1.dp, p.line, RoundedCornerShape(10.dp))
            .background(p.bg2)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(poll.question, color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
        poll.options.sortedBy { it.position }.forEach { opt ->
            val mine = poll.myVotes.contains(opt.id)
            val frac = if (poll.totalVoters > 0) (opt.voteCount.toFloat() / poll.totalVoters).coerceIn(0f, 1f) else 0f
            Box(
                Modifier
                    .fillMaxWidth().height(36.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(p.bg3.copy(alpha = 0.4f))
                    .clickable(enabled = poll.isOpen) { store.togglePollVote(msg, opt.id) },
            ) {
                Box(
                    Modifier.fillMaxHeight().fillMaxWidth(frac).clip(RoundedCornerShape(8.dp))
                        .background(if (mine) p.accent.copy(alpha = 0.28f) else p.bg3),
                )
                Row(
                    Modifier.fillMaxSize().padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (mine) Text("✓", color = p.accent, fontSize = 13.sp, modifier = Modifier.padding(end = 6.dp))
                    Text(opt.text, color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    Text("${opt.voteCount}", color = ZkInk.ink2, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 12.sp)
                }
            }
        }
        val footer = buildList {
            add("${poll.totalVoters} vote${if (poll.totalVoters == 1) "" else "s"}")
            if (poll.multipleChoice) add("Multiple choice")
            if (!poll.isOpen) add("Closed")
        }.joinToString(" · ")
        Text(footer, color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp)
    }
}

/** Images → tappable single image or 2-col grid (opens the lightbox); other
 *  attachments (video/file) fall through to the file chip. E2EE (.zke)
 *  attachments are bucketed by their INNER filename (the server only sees
 *  octet-stream ciphertext): images render via EncryptedImageThumb from
 *  in-memory decrypted bytes, voice notes play through VoiceMessageView the
 *  same way, everything else shows a sealed-file chip. */
@Composable
private fun MessageMedia(
    store: AppStore,
    channelId: String,
    attachments: List<Attachment>,
    e2eeUnlocked: Boolean,
    onImageTap: (List<String>, Int) -> Unit,
    onVideoTap: (String) -> Unit,
    onEncImageTap: (List<Attachment>, Int) -> Unit,
) {
    // Voice notes first — encrypted (.zke) ones too: VoiceMessageView
    // decrypts those in memory once the DM is unlocked (a lock until then).
    val voice = attachments.filter { it.isVoiceMessage == true }
    voice.forEach { VoiceMessageView(it, store = store, channelId = channelId, e2eeUnlocked = e2eeUnlocked) }
    // Video attachments → tappable poster card that opens the full-screen player.
    // Once retention has aged the original out there is nothing to play, so the
    // card keeps its (permanently-kept) poster but loses the play affordance.
    // Not voice notes: a web clip (WebM/Opus) was stored as video/webm by
    // servers before 2026-12-08, and drew as a video card under its player.
    attachments.filter { it.isVideo && it.isVoiceMessage != true }.forEach { v ->
        VideoCard(v, playUrl = if (v.blobExpired) null else Config.absoluteUrl(v.url), onTap = onVideoTap)
    }
    val images = attachments.filter { it.isImage && it.isVoiceMessage != true }
    // The pageable lightbox set: only images whose FULL-SIZE original is still
    // stored — the lightbox loads the original, and an expired one 404s into a
    // permanent spinner. Carried as (id, url) pairs so the tapped index always
    // lines up with the URL list even when entries drop out of it.
    val openable = images.filter { !it.blobExpired }
        .mapNotNull { att -> Config.absoluteUrl(att.url)?.let { att.id to it } }
    val openUrls = openable.map { it.second }
    when {
        images.isEmpty() -> {}
        images.size == 1 -> {
            val att = images[0]
            inlineImageUrl(att)?.let { u ->
                val idx = openable.indexOfFirst { it.first == att.id }
                Box(Modifier.padding(top = 4.dp)) {
                    SentPicture(
                        store, att, u, ContentScale.Fit,
                        Modifier
                            .onePhoto(att.width, att.height)
                            .clip(RoundedCornerShape(10.dp))
                            .then(if (idx >= 0) Modifier.clickable { onImageTap(openUrls, idx) } else Modifier),
                    )
                    if (att.blobExpired) ExpiredOriginalBadge(Modifier.align(Alignment.BottomStart))
                }
            }
        }
        else -> {
            Column(Modifier.padding(top = 4.dp).widthIn(max = 260.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                images.chunked(2).forEach { rowImgs ->
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        rowImgs.forEach { img ->
                            val idx = openable.indexOfFirst { it.first == img.id }
                            Box(Modifier.weight(1f)) {
                                SentPicture(
                                    store, img, inlineImageUrl(img), ContentScale.Crop,
                                    Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(8.dp))
                                        .then(if (idx >= 0) Modifier.clickable { onImageTap(openUrls, idx) } else Modifier),
                                )
                                if (img.blobExpired) ExpiredOriginalBadge(Modifier.align(Alignment.BottomStart))
                            }
                        }
                        if (rowImgs.size == 1) Box(Modifier.weight(1f))
                    }
                }
            }
        }
    }
    // Encrypted images: decrypted in memory, rendered like the plain grid.
    // Tap → the encrypted lightbox (same in-memory bytes, swipe between them).
    val encImages = attachments.filter { com.zekktris.ui.components.isZkeImage(it) }
    // Same rule as the plain grid: the E2EE lightbox decrypts the FULL blob, so
    // an expired original isn't in the pageable set. Its (client-encrypted)
    // thumbnail is kept forever and still renders inline.
    val encOpenable = encImages.filter { !it.blobExpired }
    when {
        encImages.isEmpty() -> {}
        encImages.size == 1 -> {
            val att = encImages[0]
            Box(Modifier.padding(top = 4.dp)) {
                com.zekktris.ui.components.EncryptedImageThumb(
                    store, channelId, att, e2eeUnlocked, ContentScale.Crop,
                    Modifier
                        // From its sender: the server can't measure ciphertext.
                        .onePhoto(att.width ?: 4, att.height ?: 3)
                        .clip(RoundedCornerShape(10.dp))
                        .then(
                            if (att.blobExpired) Modifier
                            else Modifier.clickable { onEncImageTap(encOpenable, 0) },
                        ),
                )
                if (att.blobExpired) ExpiredOriginalBadge(Modifier.align(Alignment.BottomStart))
            }
        }
        else -> {
            Column(Modifier.padding(top = 4.dp).widthIn(max = 260.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                encImages.chunked(2).forEach { rowImgs ->
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        rowImgs.forEach { att ->
                            val idx = encOpenable.indexOfFirst { it.id == att.id }
                            Box(Modifier.weight(1f)) {
                                com.zekktris.ui.components.EncryptedImageThumb(
                                    store, channelId, att, e2eeUnlocked, ContentScale.Crop,
                                    Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(8.dp))
                                        .then(
                                            if (idx >= 0) Modifier.clickable { onEncImageTap(encOpenable, idx) }
                                            else Modifier,
                                        ),
                                )
                                if (att.blobExpired) ExpiredOriginalBadge(Modifier.align(Alignment.BottomStart))
                            }
                        }
                        if (rowImgs.size == 1) Box(Modifier.weight(1f))
                    }
                }
            }
        }
    }
    // Encrypted files: a sealed chip showing the INNER filename — opening /
    // decrypting these is phase 2. Not voice notes: they play above.
    attachments.filter {
        com.zekktris.ui.components.isZke(it) && !com.zekktris.ui.components.isZkeImage(it) && it.isVoiceMessage != true
    }.forEach { EncryptedFileChip(it) }
    // File chips for the rest — but NOT the playable voice notes already rendered
    // by VoiceMessageView above (else they'd double-render as a chip too), and
    // NOT .zke attachments (all rendered by the encrypted buckets above).
    attachments.filterNot {
        it.isImage || it.isVideo || com.zekktris.ui.components.isZke(it) || it.isVoiceMessage == true
    }.forEach { AttachmentView(it) }
}

/** One photo by itself: in its own shape, as large as a 240 dp box takes it
 *  (iOS imageDisplaySize). Its row is as tall before it has loaded as after,
 *  and a sending photo doesn't change its size when it is sent. */
private fun Modifier.onePhoto(width: Int?, height: Int?): Modifier {
    if (width == null || height == null || width <= 0 || height <= 0) return widthIn(max = 240.dp).heightIn(max = 240.dp)
    val scale = 240f / maxOf(width, height)
    return size((width * scale).dp, (height * scale).dp)
}

/** A message's photo: our own as its bubble drew it, else the server's copy. Of
 *  one that moves (a GIF) ours is only what shows until that is there. */
@Composable
private fun SentPicture(store: AppStore, att: Attachment, url: String?, contentScale: ContentScale, modifier: Modifier) {
    val own = remember(att.id) { store.ownPicture(att.id) }
    val picture = remember(own) { own?.bitmap?.asImageBitmap() }
    if (picture != null && !own!!.isStill) {
        Image(picture, contentDescription = att.filename, contentScale = contentScale, modifier = modifier)
    } else {
        val empty = picture?.let(::BitmapPainter) ?: ColorPainter(ZkTheme.palette.bg3)
        AsyncImage(
            model = url, contentDescription = att.filename, placeholder = empty, error = empty,
            contentScale = contentScale, modifier = modifier,
        )
    }
}

/** Sealed E2EE file chip: lock icon + the inner (decrypted) filename. */
@Composable
private fun EncryptedFileChip(att: Attachment) {
    val p = ZkTheme.palette
    Row(
        Modifier
            .padding(top = 4.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(p.bg2)
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            if (att.blobExpired) Icons.Filled.Schedule else Icons.Filled.Lock,
            contentDescription = if (att.blobExpired) "Original expired" else "Encrypted file",
            tint = ZkInk.ink3, modifier = Modifier.size(18.dp),
        )
        Column(Modifier.padding(start = 8.dp)) {
            Text(
                com.zekktris.ui.components.zkeInnerName(att),
                color = ZkInk.ink2,
                fontSize = 13.sp,
            )
            // Sealed file whose ciphertext retention aged out — nothing left to
            // decrypt, so say that plainly rather than looking merely locked.
            if (att.blobExpired) {
                Text("Original expired", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp)
            }
        }
    }
}

/** A video attachment poster (thumbnail or dark box) with a centered play
 *  overlay. Tap opens the full-screen player.
 *
 *  [playUrl] is null once media retention aged the original out: the poster (a
 *  permanently-kept thumbnail) stays, but the play overlay and the tap go away
 *  rather than handing the player a dead URL to buffer forever. */
@Composable
private fun VideoCard(att: Attachment, playUrl: String?, onTap: (String) -> Unit) {
    val p = ZkTheme.palette
    val thumb = Config.absoluteUrl(att.thumbnailUrl)
    Box(
        Modifier
            .padding(top = 4.dp)
            .widthIn(max = 260.dp)
            .aspectRatio(16f / 9f)
            .clip(RoundedCornerShape(10.dp))
            .background(Color.Black)
            .then(if (playUrl != null) Modifier.clickable { onTap(playUrl) } else Modifier),
        contentAlignment = Alignment.Center,
    ) {
        if (thumb != null) {
            AsyncImage(model = thumb, contentDescription = att.filename, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
        }
        if (playUrl != null) {
            Box(
                Modifier.size(52.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.45f)),
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.Filled.PlayArrow, "Play video", tint = Color.White, modifier = Modifier.size(32.dp)) }
        } else {
            ExpiredOriginalBadge(Modifier.align(Alignment.BottomStart))
        }
    }
}

/** Calm corner marker for a photo/video whose full-size original the server no
 *  longer stores. Mirrors the iOS ExpiredOriginalBadge (MessageViews.swift):
 *  small translucent capsule over the surviving thumbnail — the picture is
 *  still there, only the original went. */
@Composable
private fun ExpiredOriginalBadge(modifier: Modifier = Modifier) {
    Row(
        modifier
            .padding(6.dp)
            .clip(CircleShape)
            .background(Color.Black.copy(alpha = 0.45f))
            .padding(horizontal = 6.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            Icons.Filled.Schedule, contentDescription = null,
            tint = Color.White.copy(alpha = 0.92f), modifier = Modifier.size(10.dp),
        )
        Text(
            "Original expired",
            color = Color.White.copy(alpha = 0.92f),
            fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 10.sp,
            modifier = Modifier.padding(start = 3.dp),
        )
    }
}

/** The URL to render INLINE for a plain image: the small server thumbnail when
 *  there is one, else the original — but NEVER the original once retention has
 *  expired it, since that path no longer resolves. Mirrors iOS
 *  inlineAttachmentURL (MessageViews.swift). Null ⇒ nothing renderable. */
private fun inlineImageUrl(att: Attachment): String? =
    Config.absoluteUrl(att.thumbnailUrl) ?: if (att.blobExpired) null else Config.absoluteUrl(att.url)

@Composable
private fun AttachmentView(att: Attachment) {
    val p = ZkTheme.palette
    val url = inlineImageUrl(att)
    if (att.isImage && url != null) {
        AsyncImage(
            model = url,
            contentDescription = att.filename,
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .padding(top = 4.dp)
                .widthIn(max = 260.dp)
                .heightIn(max = 320.dp)
                .clip(RoundedCornerShape(10.dp)),
        )
    } else {
        // iOS fileChip (MessageViews.swift:3006-3023): bg3 tile, 8pt padding,
        // grey doc glyph, ink1 medium filename.
        Row(
            Modifier
                .padding(top = 4.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(p.bg3)
                .padding(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                if (att.blobExpired) Icons.Filled.Schedule else Icons.AutoMirrored.Filled.InsertDriveFile,
                contentDescription = null, tint = ZkInk.ink3, modifier = Modifier.size(18.dp),
            )
            Column(Modifier.padding(start = 8.dp)) {
                Text(
                    att.filename ?: "attachment",
                    color = ZkInk.ink1,
                    fontWeight = FontWeight.Medium,
                    fontSize = 13.sp,
                )
                // The bytes are gone; the row stays as a record of what was shared.
                if (att.blobExpired) {
                    Text("Original expired", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp)
                }
            }
        }
    }
}

/** The jump wash on a jump's target row: iOS Theme.jumpFlash, the web's
 *  .message-flash (amber at 25%). */
private val JUMP_FLASH = Color(0xFFF59E0B).copy(alpha = 0.25f)

/**
 * Bring the row keyed [key] to the top of the list. By key, not by the index
 * it set out for: rows that go in above during the trip (an older page that
 * was already on its way) move every index past them, so that index is
 * another row's by the time the scroll ends — a whole page above the one
 * asked for. [indexOf] reads the row's item index as it is NOW (-1: gone);
 * [composedIndexOf], in the rows the list has laid out, for the finishing
 * step.
 */
private suspend fun LazyListState.animateToItemByKey(key: Any, indexOf: () -> Int, composedIndexOf: () -> Int) {
    val start = indexOf().takeIf { it >= 0 } ?: return
    animateScrollToItem(start)
    // Rows went in above meanwhile: finish at the row itself. (Near the end
    // the list can't put it at the top, and this lands where it already is.)
    // The first VISIBLE row's key: visibleItemsInfo starts with the row in
    // the top padding, above it, so its first entry never matched and this
    // ran after every jump. And by the laid-out rows' index: one-step, it
    // lands on them, and a page in the store and not composed yet would put
    // it that page past the row, to stay there.
    val first = layoutInfo.visibleItemsInfo.firstOrNull { it.index == firstVisibleItemIndex }
    if (first?.key != key) {
        composedIndexOf().takeIf { it >= 0 }?.let { scrollToItem(it) }
    }
}

/**
 * Scroll so the row keyed [key] sits in the middle of the list — where a
 * reply jump lands, as on iOS. One that isn't laid out yet is brought in
 * first (by key: see animateToItemByKey); the rest of the way is worked out
 * from its measured size.
 */
private suspend fun LazyListState.animateCenterOn(key: Any, indexOf: () -> Int, composedIndexOf: () -> Int) {
    if (layoutInfo.visibleItemsInfo.none { it.key == key }) animateToItemByKey(key, indexOf, composedIndexOf)
    val info = layoutInfo
    val item = info.visibleItemsInfo.firstOrNull { it.key == key } ?: return
    val middle = (info.viewportStartOffset + info.viewportEndOffset) / 2f
    animateScrollBy(item.offset + item.size / 2f - middle)
}

/** The upload behind sending bubble [pendingId] ([AppStore.uploads]), null
 *  once it has ended. Collected per bubble, so a progress tick recomposes
 *  only the views reading it — never the chat. */
@Composable
private fun rememberUpload(store: AppStore, pendingId: String): State<TransferProgress.Upload?> {
    val flow = remember(pendingId) { store.uploads.map { it[pendingId] }.distinctUntilChanged() }
    return flow.collectAsState(initial = store.uploads.value[pendingId])
}

/**
 * The attachments of an outgoing message that is still uploading (iOS
 * PendingUploadAttachmentsView): its own photos from the device, each under a
 * progress ring with the percentage and a ×, and its videos and documents as
 * rows with a bar. Laid out like the message will be — one photo in the
 * single-image box, two or more in the two-column grid — so the real message
 * lands without a jump.
 */
@Composable
private fun PendingUploadMedia(store: AppStore, msg: Message) {
    val p = ZkTheme.palette
    val upload by rememberUpload(store, msg.id)
    val files = remember(msg.id) { store.filesOf(msg.id) }
    val states = files.map { key(it) { it.state.collectAsState().value } }
    val (photos, others) = files.indices.partition { states[it].mime?.startsWith("image/") != false }
    val onCancel = { store.cancelUpload(msg.id) }
    when {
        photos.size == 1 -> {
            val i = photos[0]
            // A square until its shape is known.
            val size = files[i].drawn.collectAsState().value?.takeIf { it != IntSize.Zero } ?: IntSize(1, 1)
            Box(Modifier.padding(top = 4.dp).clip(RoundedCornerShape(10.dp))) {
                AsyncImage(
                    model = pictureOf(store, files[i]), contentDescription = states[i].name,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .onePhoto(size.width, size.height)
                        .background(p.bg3),
                )
                UploadTileOverlay(upload, i, onCancel)
            }
        }
        photos.size >= 2 -> {
            Column(Modifier.padding(top = 4.dp).widthIn(max = 260.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                photos.chunked(2).forEach { pair ->
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        pair.forEach { i ->
                            Box(Modifier.weight(1f).aspectRatio(1f).clip(RoundedCornerShape(8.dp)).background(p.bg3)) {
                                AsyncImage(
                                    model = pictureOf(store, files[i]), contentDescription = states[i].name,
                                    contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize(),
                                )
                                UploadTileOverlay(upload, i, onCancel)
                            }
                        }
                        if (pair.size == 1) Box(Modifier.weight(1f))
                    }
                }
            }
        }
    }
    others.forEach { i -> PendingFileRow(states[i], i, upload, onCancel) }
}

/** A sending photo's veil (iOS photoTile): dimmed, a ring with its own
 *  percentage while uploading (spinning while preparing, encrypting or
 *  processing), and the × while the send can still be stopped. */
@Composable
private fun BoxScope.UploadTileOverlay(upload: TransferProgress.Upload?, index: Int, onCancel: () -> Unit) {
    if (upload == null) return
    val uploadingNow = upload.phase == TransferProgress.Phase.Uploading
    Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = 0.35f)), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            TransferRing(if (uploadingNow) upload.fileFraction(index) else null)
            if (uploadingNow) {
                Text(
                    "${TransferProgress.percent(upload.fileFraction(index))}%",
                    color = Color.White, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 11.sp,
                )
            }
        }
    }
    if (upload.canCancel) UploadCancelButton(onCancel, onMedia = true, modifier = Modifier.align(Alignment.TopEnd))
}

/** A sending video or document (iOS fileRow): its icon, name, its own line
 *  and bar, and the ×. */
@Composable
private fun PendingFileRow(file: PendingFile.State, index: Int, upload: TransferProgress.Upload?, onCancel: () -> Unit) {
    val p = ZkTheme.palette
    val cancellable = upload?.canCancel == true
    Row(
        Modifier
            .padding(top = 4.dp)
            .widthIn(max = 260.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(p.bg3)
            .padding(start = 8.dp, top = 6.dp, bottom = 6.dp, end = if (cancellable) 0.dp else 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(40.dp).clip(RoundedCornerShape(6.dp)).background(p.bg1),
            contentAlignment = Alignment.Center,
        ) {
            Icon(fileIcon(file.mime), contentDescription = null, tint = ZkInk.ink3, modifier = Modifier.size(18.dp))
        }
        Column(Modifier.weight(1f).padding(start = 8.dp)) {
            Text(
                file.name ?: "file",
                color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 13.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            if (upload != null) {
                Text(
                    TransferProgress.fileUploadStatus(upload, index),
                    color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp, maxLines = 1,
                    overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 3.dp),
                )
                val bar = Modifier.padding(top = 4.dp)
                when (upload.phase) {
                    TransferProgress.Phase.Uploading -> TransferBar(upload.fileFraction(index), p.accent, bar)
                    TransferProgress.Phase.Processing -> TransferBar(1f, p.accent, bar)
                    TransferProgress.Phase.Preparing -> upload.prepared?.let { TransferBar(it, ZkInk.ink3, bar) }
                    TransferProgress.Phase.Loading, TransferProgress.Phase.Encrypting -> {}
                }
            }
        }
        if (cancellable) UploadCancelButton(onCancel, onMedia = false)
    }
}

/** The footer under a sending attachment bubble (iOS UploadStatusLine):
 *  "Encrypting 2/3…", "Uploading 42% · 12.3 of 29.1 MB", "Processing…",
 *  beside a small ring — determinate while uploading. */
@Composable
private fun UploadStatusLine(store: AppStore, pendingId: String) {
    val upload by rememberUpload(store, pendingId)
    val u = upload
    Row(Modifier.padding(top = 2.dp), verticalAlignment = Alignment.CenterVertically) {
        TransferRing(
            fraction = if (u?.phase == TransferProgress.Phase.Uploading) u.fraction ?: 0f else null,
            size = 11.dp, stroke = 1.6.dp, color = ZkInk.ink3, track = ZkInk.ink4.copy(alpha = 0.6f),
        )
        Text(
            u?.let(TransferProgress::uploadStatus) ?: "Sending…",
            color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 11.sp, maxLines = 1,
            overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 5.dp),
        )
    }
}

/** A determinate ring for [fraction] — white over a photo by default, as on
 *  iOS — or the spinner while there is no fraction (Preparing, Encrypting,
 *  Processing). Never drawn empty: a sliver shows from the start. */
@Composable
private fun TransferRing(
    fraction: Float?,
    size: Dp = 40.dp,
    stroke: Dp = 3.dp,
    color: Color = Color.White,
    track: Color = Color.White.copy(alpha = 0.28f),
) {
    if (fraction != null) {
        val shown by animateFloatAsState(fraction.coerceIn(0.02f, 1f), tween(150), label = "transferRing")
        CircularProgressIndicator(
            progress = { shown }, modifier = Modifier.size(size), color = color, strokeWidth = stroke,
            trackColor = track, strokeCap = StrokeCap.Round, gapSize = 0.dp,
        )
    } else {
        CircularProgressIndicator(modifier = Modifier.size(size), color = color, strokeWidth = stroke)
    }
}

/** A thin determinate bar for a sending file row (iOS TransferBar). */
@Composable
private fun TransferBar(fraction: Float, color: Color, modifier: Modifier = Modifier) {
    val shown by animateFloatAsState(fraction.coerceIn(0f, 1f), tween(150), label = "transferBar")
    Box(modifier.fillMaxWidth().height(3.dp).clip(CircleShape).background(ZkInk.ink4.copy(alpha = 0.5f))) {
        Box(Modifier.fillMaxWidth(shown).fillMaxHeight().clip(CircleShape).background(color))
    }
}

/** The × that stops a send (iOS UploadCancelButton): a small disc in a 44dp
 *  target — white on a dark disc over a photo, ink2 on bg1 beside a file. */
@Composable
private fun UploadCancelButton(onCancel: () -> Unit, onMedia: Boolean, modifier: Modifier = Modifier) {
    val p = ZkTheme.palette
    Box(modifier.size(44.dp).clip(CircleShape).clickable(onClick = onCancel), contentAlignment = Alignment.Center) {
        Box(
            Modifier.size(20.dp).clip(CircleShape).background(if (onMedia) Color.Black.copy(alpha = 0.55f) else p.bg1),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                Icons.Filled.Close, "Cancel upload",
                tint = if (onMedia) Color.White else ZkInk.ink2, modifier = Modifier.size(13.dp),
            )
        }
    }
}

/**
 * "X is typing…" over the top edge of what follows the message list (the
 * composer, or the locked-DM banner above it) — iOS typingPill; its words are
 * iOS typingText's: one name, "A and B", then a flat "Several people". In
 * the layout, between the list and the composer, every burst of typing
 * shrank the list by a line and grew it back a few seconds later, so the
 * newest messages jumped each time; drawn over that edge it takes no room,
 * and starting or stopping moves nothing.
 *
 * It straddles the edge: only its bottom [TYPING_PILL_DIP] hangs below it,
 * clear of whatever comes first in the composer, and the rest (about 13dp)
 * rises into the band the list keeps empty under its newest message
 * ([LIST_END_PADDING]). One line, ending in "…" short of [room]: the jump
 * control and our own newest message's receipt share that band at its
 * trailing end, and MessageList works out how much of it they take (null:
 * stay hidden). Read as the pill is placed, so a change moves it without
 * recomposing anything. No touch handling: a label over whatever is beneath.
 */
@Composable
private fun TypingPill(
    state: AppState,
    channelId: String,
    messages: List<Message>,
    room: () -> Dp?,
    modifier: Modifier = Modifier,
) {
    val now = System.currentTimeMillis()
    val typingIds = state.typingByChannel[channelId]?.filterValues { it > now }?.keys.orEmpty()
    if (typingIds.isEmpty()) return
    val channel = state.currentChannel
    fun nameOf(uid: String): String =
        channel?.recipients?.firstOrNull { it.id == uid }?.bestName
            ?: state.selectedGuildId?.let { g -> state.membersByGuild[g]?.firstOrNull { it.userId == uid }?.user?.bestName }
            ?: messages.lastOrNull { (it.authorId ?: it.author?.id) == uid }?.author?.bestName
            ?: "Someone"
    val ordered = typingIds.toList()
    val label = when (ordered.size) {
        1 -> "${nameOf(ordered[0])} is typing…"
        2 -> "${nameOf(ordered[0])} and ${nameOf(ordered[1])} are typing…"
        else -> "Several people are typing…"
    }
    val p = ZkTheme.palette
    Box(
        modifier
            .layout { measurable, constraints ->
                val trailing = room()
                // Takes no room either way: the pill is placed, not laid out.
                if (trailing == null || !constraints.hasBoundedWidth) return@layout layout(0, 0) {}
                val lead = 16.dp.roundToPx()
                val pill = measurable.measure(
                    Constraints(maxWidth = (constraints.maxWidth - lead - trailing.roundToPx()).coerceAtLeast(0)),
                )
                layout(0, 0) { pill.placeRelative(lead, TYPING_PILL_DIP.roundToPx() - pill.height) }
            }
            .clip(CircleShape)
            .background(p.bg1)
            .border(1.dp, p.lineSoft, CircleShape)
            .padding(horizontal = 8.dp, vertical = 1.5.dp),
    ) {
        Text(
            text = label,
            color = ZkInk.ink3,
            fontFamily = ZkSans,
            fontStyle = FontStyle.Italic,
            fontSize = 11.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** An @-mention autocomplete candidate (member, or the @everyone/@here specials). */
private data class MentionCand(
    val id: String,
    val name: String,
    val username: String?,
    val avatar: String?,
    val special: Boolean = false,
)

@Composable
private fun Composer(
    store: AppStore,
    state: AppState,
    channelId: String,
    replyTo: Message?,
    editing: Message?,
    onCancelReply: () -> Unit,
    onReplyBack: (String) -> Unit,
    onCancelEdit: () -> Unit,
    onSent: () -> Unit,
) {
    val p = ZkTheme.palette
    val ctx = LocalContext.current
    val ioScope = androidx.compose.runtime.rememberCoroutineScope()
    // Restore whatever was half-typed here last time. Keyed on channelId so
    // switching conversations swaps drafts rather than carrying one across.
    val box = remember(channelId) { TextBox(Drafts.load(ctx, channelId)) }
    var text by box::text
    // The message being edited NOW, for callbacks that outlive this call (an
    // edit's server round-trip): the `editing` parameter they capture goes stale.
    val editingNow by androidx.compose.runtime.rememberUpdatedState(editing)
    // Persist on EVERY change, not on teardown: Android can kill the process
    // from the recents switcher with no lifecycle callback, which is precisely
    // the case a draft exists to survive. One collector per channel rather than
    // a coroutine per keystroke.
    LaunchedEffect(channelId) {
        androidx.compose.runtime.snapshotFlow { text }.collect { Drafts.save(ctx, channelId, it) }
    }
    var pendingFiles by remember(channelId) { mutableStateOf<List<PendingFile>>(emptyList()) }
    // The send whose content is back here, as long as nothing else is: once
    // something was changed, it is another message for good.
    var again by remember(channelId) { mutableStateOf<SendAgain?>(null) }
    val noLonger = again?.takeUnless { it.isIn(text, pendingFiles, replyTo?.id) }
    SideEffect { if (noLonger != null && again === noLonger) again = null }
    // (A text's is on the device as well: the app can be gone before it is sent
    // again. Not the first null, before takeUnsent has read that.)
    LaunchedEffect(channelId) {
        androidx.compose.runtime.snapshotFlow { again }.drop(1).collect { Drafts.remember(ctx, channelId, it) }
    }
    // Its message came in after all: a page of the chat brought it, or a late echo.
    val hasArrived = again?.let { state.hasArrived(channelId, it.nonce) } == true
    LaunchedEffect(hasArrived) {
        if (!hasArrived || again?.isIn(text, pendingFiles, replyTo?.id) != true) return@LaunchedEffect
        pendingFiles.forEach { it.drop() }
        pendingFiles = emptyList()
        text = ""
        again = null
        onCancelReply()
    }
    // With the composer goes what it still holds: nobody will send it. Unless
    // the user hasn't left: it is built anew when the phone is turned, or after
    // the system, short of memory, has taken down a window in the background.
    // Or has sent it already, to no avail.
    DisposableEffect(channelId) {
        onDispose {
            val now = store.state.value
            val hasLeft = now.selectedChannelId != channelId || (ctx as? android.app.Activity)?.isFinishing == true
            val isGivenUp = now.me == null || hasLeft && again == null && pendingFiles.none { it.wasSent }
            if (isGivenUp) pendingFiles.forEach { it.drop() }
            else if (pendingFiles.isNotEmpty() || again != null) {
                store.giveBack(channelId, Unsent(pendingFiles, "", again?.replyToId, again))
            }
            pendingFiles = emptyList()
        }
    }

    // @-mention autocomplete: the trailing @word (at start or after whitespace,
    // no spaces) drives a suggestion list. Tapping inserts the <@id> token the
    // renderer resolves (or @everyone/@here literally).
    val atIdx = run {
        val i = text.lastIndexOf('@')
        if (i < 0 || editing != null) return@run -1
        val after = text.substring(i + 1)
        if (after.any { it == ' ' || it == '\n' }) return@run -1
        if (i > 0 && !text[i - 1].isWhitespace()) return@run -1
        i
    }
    val mentionSuggestions: List<MentionCand> = if (atIdx < 0) emptyList() else {
        val q = text.substring(atIdx + 1).lowercase()
        val pool = mutableListOf<MentionCand>()
        val guildId = state.selectedGuildId
        if (guildId != null) {
            state.membersByGuild[guildId]?.forEach { m ->
                pool += MentionCand(m.userId, m.user.bestName, m.user.username, m.user.avatarUrl)
            }
            pool += MentionCand("everyone", "everyone", null, null, special = true)
            pool += MentionCand("here", "here", null, null, special = true)
        } else {
            state.dms.firstOrNull { it.id == channelId }?.recipients?.forEach { u ->
                pool += MentionCand(u.id, u.bestName, u.username, u.avatarUrl)
            }
        }
        pool.filter {
            it.name.lowercase().contains(q) || it.username?.lowercase()?.contains(q) == true || (it.special && it.name.startsWith(q))
        }.distinctBy { it.id }.take(8)
    }
    fun applyMention(c: MentionCand) {
        val prefix = text.substring(0, atIdx)
        text = if (c.special) "$prefix@${c.name} " else "$prefix<@${c.id}> "
    }

    val commandGuildId = store.commandGuildOf(channelId)
    var isCommandOnItsWay by remember(channelId) { mutableStateOf(false) }
    // Why the server didn't take a command, as long as its words stand there.
    var refusedCommand by remember(channelId) { mutableStateOf<Pair<String, String>?>(null) }

    val focusRequester = remember { FocusRequester() }
    val channel = state.currentChannel
    val placeholderName = when {
        editing != null -> "Edit message"
        channel?.isDM == true -> ("Message " + (channel.recipients?.firstOrNull()?.bestName ?: "")).trim()
        channel != null -> "Message #${channel.name ?: "channel"}"
        else -> "Message"
    }
    // Starting a reply raises the keyboard. (Not one that a failed send gives back.)
    LaunchedEffect(replyTo?.id) { if (replyTo != null && again == null) runCatching { focusRequester.requestFocus() } }

    fun leaveOut(files: List<PendingFile>) {
        if (files.isEmpty()) return
        files.forEach { it.drop() }
        android.widget.Toast.makeText(ctx, PendingFile.leftOut(files.size), android.widget.Toast.LENGTH_LONG).show()
    }

    // Reads [files]. Those that can't be had are told of, and go. Not what has
    // left with a send, which speaks for itself.
    fun read(files: List<PendingFile>) = store.readFiles(files) {
        val missing = pendingFiles.filter { it.isMissing && it in files }
        pendingFiles = pendingFiles - missing.toSet()
        PendingFile.note(missing)?.let { android.widget.Toast.makeText(ctx, it, android.widget.Toast.LENGTH_LONG).show() }
    }

    // Prefill when entering edit mode (keyed on the target message).
    // Prefill the edit composer with the DECRYPTED text for E2EE messages (else
    // the user would edit — and re-send — the raw ciphertext).
    LaunchedEffect(editing?.id) { editing?.let { text = store.renderContent(it.channelId, it.content) } }

    // What a send from here gave back, before what has been typed and chosen
    // since. An edit has the text box to itself; and of two windows with this
    // chat (another app shares into one of its own) it is the one in front's.
    LifecycleResumeEffect(state.unsent[channelId], state.selectedChannelId, channelId, editing == null) {
        if (editing == null) store.takeUnsent(channelId)?.let { back ->
            if (back.text.isNotEmpty()) text = Drafts.above(back.text, text)
            val files = back.files + pendingFiles
            pendingFiles = files.take(PendingFile.MOST)
            leaveOut(files.drop(PendingFile.MOST))
            read(back.files)
            again = back.again
            back.replyToId?.let(onReplyBack)
        }
        onPauseOrDispose {}
    }

    // This chat's. A tapped notification can put another one here meanwhile, and
    // what was recorded or written for this one would go there.
    var showAttachMenu by remember(channelId) { mutableStateOf(false) }
    var showSchedule by remember(channelId) { mutableStateOf(false) }
    var scheduling by remember(channelId) { mutableStateOf<Scheduling?>(null) }
    var notScheduled by remember(channelId) { mutableStateOf<String?>(null) }
    var showEmoji by remember(channelId) { mutableStateOf(false) }
    var showPoll by remember(channelId) { mutableStateOf(false) }
    var showVoice by remember(channelId) { mutableStateOf(false) }
    // A recording that couldn't be sent, or that was cut short because the phone
    // was turned, is there again.
    val voiceNote = state.voiceNotes[channelId]
    LaunchedEffect(channelId, voiceNote) { if (voiceNote?.isSending == false) showVoice = true }
    // rememberSaveable (as a String) so the capture target survives activity
    // recreation / process-death while the system camera is foregrounded —
    // otherwise the returned photo is silently dropped on low-RAM devices.
    var cameraUri by rememberSaveable { mutableStateOf<String?>(null) }

    // They show at once, in this order, and are read behind that.
    fun attach(files: List<PendingFile>) {
        val chosen = files.take(PendingFile.MOST - pendingFiles.size)
        pendingFiles = pendingFiles + chosen
        leaveOut(files.drop(chosen.size))
        read(files)
    }

    val picker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(maxItems = PendingFile.MOST),
    ) { uris -> attach(uris.map { PendingFile.of(ctx, it) }) }
    // Arbitrary files (documents, audio, anything).
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        attach(uris.map { PendingFile.of(ctx, it) })
    }
    // Camera capture → the system camera writes a JPEG to our FileProvider URI.
    // Either way that plaintext JPEG gets removed from cacheDir: on success
    // once the bytes are in memory, on cancel right here (the file already
    // exists, possibly half-written).
    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = cameraUri?.let { android.net.Uri.parse(it) }
        cameraUri = null
        if (uri != null) {
            if (ok) attach(listOf(PendingFile.ofCapture(ctx, uri)))
            else ioScope.launch { withContext(kotlinx.coroutines.Dispatchers.IO) { PendingFile.deleteCapture(ctx, uri) } }
        }
    }
    fun launchCamera() {
        val dir = java.io.File(ctx.cacheDir, "captures").apply { mkdirs() }
        val file = java.io.File(dir, "capture_${System.nanoTime()}.jpg")
        val uri = androidx.core.content.FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
        cameraUri = uri.toString()
        cameraLauncher.launch(uri)
    }

    // CAMERA has to be GRANTED before ACTION_IMAGE_CAPTURE, not merely
    // declared — and that is the whole bug this fixes.
    //
    // Counter-intuitively, an app that never declares CAMERA can fire
    // ACTION_IMAGE_CAPTURE freely: the camera app owns the hardware and its own
    // permission. But we DO declare it in the manifest (for voice video), and
    // Android then treats an un-granted declaration as "this app wants the
    // camera and was refused", so it throws SecurityException at the launcher
    // instead of opening the camera app. Chat capture had no runtime request at
    // all, so it threw for anyone who had not already granted CAMERA for a
    // video call. DeviceLoginScreens.kt hit the identical trap and documents it
    // the same way; keep the two in step.
    //
    // Asked for HERE, on the tap that needs it — never at launch.
    val cameraPermission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) launchCamera()
        else android.widget.Toast.makeText(
            ctx,
            "Camera access is off. You can still attach photos from your gallery.",
            android.widget.Toast.LENGTH_LONG,
        ).show()
    }

    /** Entry point for the composer's camera action: gate, then capture. */
    fun captureFromCamera() {
        val granted = androidx.core.content.ContextCompat.checkSelfPermission(
            ctx, android.Manifest.permission.CAMERA,
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED
        if (granted) launchCamera() else cameraPermission.launch(android.Manifest.permission.CAMERA)
    }

    // ── System share sheet hand-off ─────────────────────────────────────────
    // The user shared something into Zekktris from another app. A direct-share
    // target carries the DM it was aimed at; picking the plain app entry does
    // not, in which case the payload lands in the first conversation opened
    // after the share. Either way it is STAGED, never auto-sent — the user still
    // reviews (and can caption) it before it leaves the device. In the window in
    // front: the other app's share opened one of its own.
    LifecycleResumeEffect(state.pendingShare, state.selectedChannelId, channelId) {
        store.takePendingShare(channelId)?.let { share ->
            share.text?.takeIf { it.isNotBlank() }?.let { shared ->
                text = if (text.isBlank()) shared else text.trimEnd() + "\n" + shared
            }
            if (share.uris.isNotEmpty()) {
                attach(share.uris.mapNotNull { uri -> runCatching { android.net.Uri.parse(uri) }.getOrNull()?.let { PendingFile.of(ctx, it) } })
            }
            ioScope.launch { runCatching { focusRequester.requestFocus() } }
        }
        onPauseOrDispose {}
    }

    // E2EE DM whose key we don't hold: can't encrypt, so block sends (and keep
    // the draft) rather than shipping plaintext or silently dropping it.
    val e2eeLocked = state.dms.firstOrNull { it.id == channelId }?.isE2EE == true &&
        !state.e2eeUnlocked.contains(channelId)
    val e2eeOn = state.dms.firstOrNull { it.id == channelId }?.isE2EE == true

    fun sendText(words: String, replyToId: String?, nonce: String?) =
        store.sendMessage(channelId, SlashCommands.transform(words, state.me?.bestName ?: "someone").trim(), replyToId, nonce)

    /** What was sent leaves the text box, unless something else is in it by now.
     *  (The chat can have been left, and its box with it.) */
    fun forget(words: String): Boolean {
        val isThere = text == words
        if (isThere) text = ""
        if (Drafts.load(ctx, channelId) == words) Drafts.save(ctx, channelId, "")
        return isThere && store.state.value.selectedChannelId == channelId
    }

    /** The words stay in the text box until the server has taken them. */
    fun submitCommand(guildId: String, call: SlashCommands.Call, words: String, replyToId: String?, nonce: String?) {
        isCommandOnItsWay = true
        refusedCommand = null
        store.sendCommand(
            guildId, channelId, call,
            onMessage = {
                isCommandOnItsWay = false
                sendText(words, replyToId, nonce)
                if (forget(words)) onSent()
            },
            onDone = { why ->
                isCommandOnItsWay = false
                if (why == null) forget(words) else refusedCommand = words to why
            },
        )
    }

    fun submit() {
        if (e2eeLocked || isCommandOnItsWay) return
        val t = text.trim()
        val e = editing
        if (e != null) {
            // Compare with what the composer showed (decrypted for an E2EE DM).
            if (t.isEmpty() || t == store.renderContent(channelId, e.content)) {
                text = ""
                onSent()
                return
            }
            // Leave edit mode only once the server accepts the edit: a refused
            // edit (e.g. blocked by the server's moderation) keeps the text.
            store.editMessage(
                channelId, e.id, t,
                onError = { err -> android.widget.Toast.makeText(ctx, err, android.widget.Toast.LENGTH_LONG).show() },
                onDone = {
                    // Only if the composer is still on this edit with this text: by
                    // now the user may have cancelled it and started something else.
                    if (editingNow?.id == e.id && text.trim() == t) { text = ""; onSent() }
                    // The draft collector stops when the user leaves the chat; drop
                    // the applied edit text if that left it saved as their draft.
                    if (Drafts.load(ctx, channelId).trim() == t) Drafts.save(ctx, channelId, "")
                },
            )
            return
        }
        if (t.isEmpty() && pendingFiles.isEmpty()) return
        val nonce = again?.takeIf { it.isIn(text, pendingFiles, replyTo?.id) }?.nonce
        // With files a command is their caption, sent as it is (iPhone and website too).
        val call = if (pendingFiles.isEmpty()) SlashCommands.call(text) else null
        if (commandGuildId != null && call != null) {
            submitCommand(commandGuildId, call, text, replyTo?.id, nonce)
            return
        }
        again = null
        if (pendingFiles.isNotEmpty()) {
            store.sendMessageWithFiles(channelId, t, replyTo?.id, pendingFiles, nonce)
            pendingFiles = emptyList()
        } else {
            sendText(text, replyTo?.id, nonce)
        }
        text = ""
        onSent()
    }

    Column(
        Modifier
            .fillMaxWidth()
            .background(p.bg1)
            .windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars)),
    ) {
        // Hairline separating the composer from the stream (iOS
        // MessageViews.swift:1329 — a lineSoft rule along the composer's top).
        Box(Modifier.fillMaxWidth().height(1.dp).background(p.lineSoft))
        if (editing == null) SlashSuggestions(text, commandGuildId, store.botCommands) { text = it }
        refusedCommand?.takeIf { it.first == text && editing == null }?.let { (_, why) ->
            Text(
                why, color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 12.sp,
                modifier = Modifier.padding(start = 14.dp, end = 14.dp, top = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
        // @-mention suggestions (float above the input row; 8dp clear of the
        // hairline, as above).
        if (mentionSuggestions.isNotEmpty()) {
            Column(
                Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, top = 8.dp, bottom = 4.dp)
                    .clip(RoundedCornerShape(10.dp)).background(p.bg2),
            ) {
                mentionSuggestions.forEach { c ->
                    Row(
                        Modifier.fillMaxWidth().clickable { applyMention(c) }
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (c.special) {
                            Box(Modifier.size(24.dp).clip(CircleShape).background(p.accent.copy(alpha = 0.2f)), contentAlignment = Alignment.Center) {
                                Text("@", color = p.accent, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 13.sp)
                            }
                        } else {
                            Avatar(url = c.avatar, name = c.name, size = 24.dp)
                        }
                        Text(
                            if (c.special) "@${c.name}" else c.name,
                            color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 14.sp, fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(start = 8.dp),
                        )
                        c.username?.let {
                            Text("@$it", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp, modifier = Modifier.padding(start = 6.dp))
                        }
                    }
                }
            }
        }
        // Reply / edit banner — iOS MessageViews.swift:1157-1180: a bordered
        // bg3 card at radius 6, with "Replying to" in ink3 and the name in
        // semibold ink2. 8dp below the hairline, inside the composer's top
        // padding as on iOS: flush against it, the typing pill's dip covered
        // the card's top edge.
        if (replyTo != null || editing != null) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 12.dp, top = 8.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(p.bg3)
                    .border(1.dp, p.line, RoundedCornerShape(6.dp))
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    if (editing != null) Icons.Filled.Edit else Icons.AutoMirrored.Filled.Reply,
                    null, tint = p.accent, modifier = Modifier.size(14.dp),
                )
                if (editing != null) {
                    Text(
                        text = "Editing message",
                        color = ZkInk.ink2,
                        fontFamily = ZkSans,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(start = 8.dp).weight(1f),
                    )
                } else {
                    Text(
                        text = "Replying to ",
                        color = ZkInk.ink3,
                        fontFamily = ZkSans,
                        fontSize = 13.sp,
                        maxLines = 1,
                        modifier = Modifier.padding(start = 8.dp),
                    )
                    Text(
                        text = replyTo?.author?.bestName ?: "a message",
                        color = ZkInk.ink2,
                        fontFamily = ZkSans,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                }
                Icon(
                    Icons.Filled.Close, "Cancel", tint = ZkInk.ink3,
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable { if (editing != null) { text = ""; onCancelEdit() } else onCancelReply() }
                        .padding(4.dp)
                        .size(18.dp),
                )
            }
        }
        if (pendingFiles.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                pendingFiles.forEach { file ->
                    key(file) {
                        PendingFileTile(store, file) {
                            file.drop()
                            pendingFiles = pendingFiles - file
                        }
                    }
                }
            }
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // "+" menu (hidden while editing — edits are text-only). In E2EE DMs
            // photos/camera and voice notes ARE available — their bytes are
            // encrypted with the channel key before upload (.zke). Arbitrary
            // files and polls stay suppressed there (phase 2); scheduling
            // pre-encrypts.
            if (editing == null) {
                Box(
                    Modifier
                        .size(40.dp)
                        .clip(CircleShape)
                        .background(p.bg2)
                        .clickable { showAttachMenu = true },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Filled.Add, "Attach", tint = ZkInk.ink2, modifier = Modifier.size(20.dp))
                }
            }
            OutlinedTextField(
                value = box.value,
                onValueChange = {
                    val isNew = it.text != text // Or only the cursor has moved.
                    box.value = it
                    if (isNew && text.isNotBlank() && editing == null) store.noteTyping(channelId)
                },
                enabled = !e2eeLocked,
                modifier = Modifier.weight(1f).focusRequester(focusRequester),
                placeholder = { Text(if (e2eeLocked) "🔒 Unlock in settings to send" else placeholderName, color = ZkInk.ink4) },
                maxLines = 5,
                // iOS composer is a flat radius-8 box, not a pill
                // (MessageViews.swift:1301-1305).
                shape = RoundedCornerShape(8.dp),
                colors = zkFieldColors(),
                trailingIcon = if (e2eeLocked) null else ({
                    Icon(
                        Icons.Filled.Mood, "Emoji", tint = ZkInk.ink3,
                        modifier = Modifier.clip(CircleShape).clickable { showEmoji = true }.padding(4.dp).size(22.dp),
                    )
                }),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { submit() }),
            )
            val canSend = (text.isNotBlank() || pendingFiles.isNotEmpty()) && !e2eeLocked && !isCommandOnItsWay
            // iOS (MessageViews.swift:1297-1303) is a 26pt `arrow.up.circle.fill`
            // with no container — and that SF symbol is itself a FILLED disc with
            // the arrow knocked out of it. So "no container" means no button
            // chrome around the glyph, NOT a bare arrow: the disc is the glyph.
            // A 44dp transparent box keeps the tap target while the visible disc
            // stays 26dp. (Icons.Filled.ArrowCircleUp lives in
            // material-icons-extended, which this module doesn't depend on, so
            // the disc is composed from primitives rather than adding a dep.)
            Box(
                Modifier
                    .size(44.dp)
                    .clip(CircleShape)
                    .clickable(enabled = canSend) { submit() },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    Modifier
                        .size(26.dp)
                        .clip(CircleShape)
                        .background(if (canSend) p.accent else ZkInk.ink4),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Filled.KeyboardArrowUp,
                        contentDescription = "Send",
                        tint = p.bg0,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        }
    }

    if (showAttachMenu) {
        AttachMenuSheet(
            // Photos + camera work in E2EE DMs (encrypted before upload);
            // arbitrary files don't yet.
            allowMedia = true,
            allowFiles = !e2eeOn,
            // Polls are a guild-channel feature (not DMs) and can't be encrypted.
            allowPoll = state.currentChannel?.isDM == false && !e2eeOn,
            // Voice works in E2EE DMs too: the clip is encrypted with the DM
            // key before upload (AppStore.sendVoiceMessage), like photos.
            allowVoice = true,
            // E2EE: images only — encrypted video playback isn't wired yet, so
            // don't let a video slip into the (image-scoped) send path.
            mediaLabel = if (e2eeOn) "Photo" else "Photo or video",
            onDismiss = { showAttachMenu = false },
            onPhotoVideo = {
                showAttachMenu = false
                picker.launch(
                    PickVisualMediaRequest(
                        if (e2eeOn) ActivityResultContracts.PickVisualMedia.ImageOnly
                        else ActivityResultContracts.PickVisualMedia.ImageAndVideo,
                    ),
                )
            },
            onCamera = { showAttachMenu = false; captureFromCamera() },
            onFile = { showAttachMenu = false; filePicker.launch("*/*") },
            onSchedule = { showAttachMenu = false; showSchedule = true },
            onPoll = { showAttachMenu = false; showPoll = true },
            onVoice = { showAttachMenu = false; showVoice = true },
        )
    }
    if (showVoice) {
        androidx.compose.runtime.key(channelId) {
            VoiceRecordSheet(store, voiceNote, channelId, onDismiss = { showVoice = false })
        }
    }
    if (showPoll) {
        CreatePollSheet(store, state, channelId, onDismiss = { showPoll = false })
    }
    if (showSchedule) {
        val takeOut = { words: String ->
            if (text.trim() == words) text = ""
            if (Drafts.load(ctx, channelId).trim() == words) Drafts.save(ctx, channelId, "")
        }
        // It goes on without its form. The words leave with that, or they could
        // be sent a second time, and come back if they can't be scheduled.
        val close = {
            showSchedule = false
            notScheduled = null
            scheduling?.let { it.isFormGone = true; takeOut(it.words) }
        }
        DisposableEffect(channelId) { onDispose { if (showSchedule) close() } }
        ScheduleSheet(
            store = store,
            state = state,
            channelId = channelId,
            draft = text,
            busy = scheduling != null,
            refusal = notScheduled,
            onSchedule = { words, isoWhen ->
                val mine = Scheduling(words)
                scheduling = mine
                notScheduled = null
                store.scheduleMessage(channelId, words, isoWhen) { why ->
                    if (scheduling === mine) scheduling = null
                    if (!mine.isFormGone) {
                        if (why == null) { showSchedule = false; takeOut(words) } else notScheduled = why
                    } else if (why != null) {
                        store.giveBack(channelId, Unsent(emptyList(), words))
                        android.widget.Toast.makeText(ctx, why, android.widget.Toast.LENGTH_LONG).show()
                    }
                }
            },
            onDismiss = { close() },
        )
    }
    if (showEmoji) {
        EmojiPickerSheet(
            onDismiss = { showEmoji = false },
            // Insert the glyph (or :name: custom-emoji shortcode) into the draft.
            onPick = { text += it },
            serverEmojis = state.guildEmojis.map { it.name to (com.zekktris.data.Config.absoluteUrl(it.url) ?: it.url) },
            title = "Add emoji",
        )
    }
}

/** One of the tiles above the text box (iOS PendingAttachmentTile): a photo as
 *  the device has it from the first moment, a video or document as its icon,
 *  under a spinner until it has been read. */
@Composable
private fun PendingFileTile(store: AppStore, file: PendingFile, onRemove: () -> Unit) {
    val p = ZkTheme.palette
    val state by file.state.collectAsState()
    val isPhoto = state.mime?.startsWith("image/") != false
    val name = state.name ?: "photo"
    Box {
        Box(
            Modifier.size(56.dp).clip(RoundedCornerShape(10.dp)).background(p.bg2),
            contentAlignment = Alignment.Center,
        ) {
            if (state is PendingFile.Missing) {
                Icon(Icons.Filled.Warning, "Couldn't load $name", tint = ZkInk.ink2, modifier = Modifier.size(20.dp))
            } else if (isPhoto) {
                AsyncImage(
                    model = pictureOf(store, file), contentDescription = name,
                    contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize(),
                )
            } else {
                Icon(fileIcon(state.mime), name, tint = ZkInk.ink2, modifier = Modifier.size(20.dp))
            }
            if (state is PendingFile.Arriving) {
                if (isPhoto) Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.35f)))
                TransferRing(null, size = if (isPhoto) 22.dp else 38.dp, stroke = 2.5.dp, color = if (isPhoto) Color.White else ZkInk.ink3)
            }
        }
        Icon(
            Icons.Filled.Close, "Remove $name", tint = ZkInk.ink1,
            modifier = Modifier
                .align(Alignment.TopEnd)
                .clip(CircleShape)
                .clickable(onClick = onRemove)
                .padding(start = 8.dp, top = 2.dp, end = 2.dp, bottom = 8.dp)
                .clip(CircleShape)
                .background(p.bg0.copy(alpha = 0.7f))
                .padding(2.dp)
                .size(12.dp),
        )
    }
}

/** A photo of the user's own, once it is decoded (PendingFile.draw). */
@Composable
private fun pictureOf(store: AppStore, file: PendingFile): ImageRequest? {
    val drawn by file.drawn.collectAsState()
    return remember(file, drawn) { if (drawn != null) store.pictureOf(file) else null }
}

private fun fileIcon(mime: String?) =
    if (mime?.startsWith("video/") == true) Icons.Filled.Videocam else Icons.AutoMirrored.Filled.InsertDriveFile

@Composable
private fun AttachMenuSheet(
    allowMedia: Boolean,
    allowFiles: Boolean,
    allowPoll: Boolean,
    allowVoice: Boolean,
    mediaLabel: String,
    onDismiss: () -> Unit,
    onPhotoVideo: () -> Unit,
    onCamera: () -> Unit,
    onFile: () -> Unit,
    onSchedule: () -> Unit,
    onPoll: () -> Unit,
    onVoice: () -> Unit,
) {
    val p = ZkTheme.palette
    // The iOS attach menu's three groups, in the same order, words and
    // outline icons (a checklist for Poll, as on iOS): what you already have
    // (photo, camera, file), what you make here (voice, poll), and sending
    // later. A hairline separates the groups; a group with nothing to show
    // (no media or files allowed) drops out with its line.
    val haveGroup = allowMedia || allowFiles
    val makeGroup = allowVoice || allowPoll
    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2) {
        Column(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
            if (allowMedia) {
                SheetAction(Icons.Outlined.Image, mediaLabel, onClick = onPhotoVideo)
                SheetAction(Icons.Outlined.PhotoCamera, "Take photo", onClick = onCamera)
            }
            if (allowFiles) {
                SheetAction(Icons.AutoMirrored.Outlined.InsertDriveFile, "File", onClick = onFile)
            }
            if (haveGroup && makeGroup) AttachGroupDivider()
            if (allowVoice) SheetAction(Icons.Outlined.Mic, "Voice message", onClick = onVoice)
            if (allowPoll) SheetAction(Icons.Outlined.Checklist, "Poll", onClick = onPoll)
            if (haveGroup || makeGroup) AttachGroupDivider()
            SheetAction(Icons.Outlined.Schedule, "Schedule message", onClick = onSchedule)
        }
    }
}

/** The hairline between the attach sheet's groups, inset to the labels. */
@Composable
private fun AttachGroupDivider() {
    Box(
        Modifier
            .fillMaxWidth()
            .padding(start = 54.dp, top = 4.dp, bottom = 4.dp)
            .height(1.dp)
            .background(ZkTheme.palette.line),
    )
}

/** Record + send a voice message. Auto-starts recording on open (mic permission
 *  requested), shows a live timer, then Stop → Send / re-record / cancel. */
@Composable
private fun VoiceRecordSheet(
    store: AppStore, note: com.zekktris.voice.VoiceNote?, channelId: String, onDismiss: () -> Unit,
) {
    val p = ZkTheme.palette
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val recorder = remember { com.zekktris.voice.VoiceRecorder(ctx) }
    // States: idle → recording → stopped (it waits in the store) → sending.
    var recording by remember { mutableStateOf(false) }
    var elapsed by remember { mutableStateOf(0L) }
    val clip = note?.recording
    val busy = note?.isSending == true
    fun stop() {
        recording = false
        store.keepVoice(channelId, recorder.stop())
    }
    // Sent, by this try or, as it turns out, by the one before.
    var hadOne by remember { mutableStateOf(false) }
    LaunchedEffect(clip == null) { if (clip != null) hadOne = true else if (hadOne) onDismiss() }
    var permGranted by remember {
        mutableStateOf(androidx.core.content.ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED)
    }
    val permLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        permGranted = granted
        if (granted) { recording = recorder.start() }
    }

    // Start on open (or request permission first).
    LaunchedEffect(Unit) {
        if (clip != null) return@LaunchedEffect
        if (permGranted) recording = recorder.start() else permLauncher.launch(android.Manifest.permission.RECORD_AUDIO)
    }
    // Tick the timer + sample the waveform while recording. At the server's
    // limit (5 minutes — it refuses a longer clip, plaintext or encrypted) the
    // recording stops by itself and waits to be sent, as on web.
    LaunchedEffect(recording) {
        while (recording) {
            recorder.sample()
            elapsed = recorder.elapsedMs()
            if (elapsed >= com.zekktris.data.VoiceNotes.MAX_MS) {
                stop()
                break
            }
            kotlinx.coroutines.delay(100)
        }
    }
    // Closed by the user, or with the chat, it throws the recording away. Not
    // when it only is built anew, the phone being turned.
    DisposableEffect(Unit) {
        onDispose {
            val hasLeft = store.state.value.selectedChannelId != channelId || (ctx as? android.app.Activity)?.isFinishing == true
            if (recording && !hasLeft) store.keepVoice(channelId, recorder.stop())
            recorder.cancel()
        }
    }

    BottomSheet(
        onDismissRequest = {
            recording = false
            if (!busy) store.keepVoice(channelId, null)
            onDismiss()
        },
        containerColor = p.bg2,
    ) {
        Column(
            Modifier.fillMaxWidth().padding(24.dp).padding(bottom = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text("VOICE MESSAGE", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp)
            Spacer(Modifier.height(16.dp))
            val shownMs = if (clip != null) clip.durationSec * 1000L else elapsed
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (recording) Box(Modifier.size(10.dp).clip(CircleShape).background(ZkStatus.danger))
                Text(
                    "%d:%02d".format((shownMs / 1000) / 60, (shownMs / 1000) % 60),
                    color = ZkInk.ink1, fontFamily = ZkMono, fontSize = 34.sp, modifier = Modifier.padding(start = if (recording) 10.dp else 0.dp),
                )
            }
            Spacer(Modifier.height(6.dp))
            Text(
                when {
                    !permGranted -> "Microphone permission needed."
                    recording -> "Recording… tap Stop when done."
                    clip != null && clip.durationSec >= com.zekktris.data.VoiceNotes.MAX_SECONDS ->
                        "Voice messages can be up to 5 minutes. Ready to send."
                    clip != null -> "Ready to send."
                    else -> "Tap to record."
                },
                color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 12.sp,
            )
            Spacer(Modifier.height(20.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                if (recording) {
                    Box(
                        Modifier.size(64.dp).clip(CircleShape).background(ZkStatus.danger).clickable { stop() },
                        contentAlignment = Alignment.Center,
                    ) { Icon(Icons.Filled.Stop, "Stop", tint = Color.White, modifier = Modifier.size(28.dp)) }
                } else if (clip != null) {
                    // Re-record.
                    Box(Modifier.size(52.dp).clip(CircleShape).background(p.bg3).clickable(enabled = !busy) {
                        hadOne = false
                        store.keepVoice(channelId, null)
                        elapsed = 0L; recording = recorder.start()
                    }, contentAlignment = Alignment.Center) { Icon(Icons.Filled.Mic, "Re-record", tint = ZkInk.ink1, modifier = Modifier.size(24.dp)) }
                    // Send. A failure keeps the clip here for another try and
                    // says why (locked DM, the server's refusal, the network).
                    Box(
                        Modifier.size(64.dp).clip(CircleShape).background(if (busy) p.bg3 else p.accent)
                            .clickable(enabled = !busy) { store.sendVoiceMessage(channelId) },
                        contentAlignment = Alignment.Center,
                    ) { Icon(Icons.AutoMirrored.Filled.Send, "Send", tint = p.bg0, modifier = Modifier.size(26.dp)) }
                } else if (permGranted) {
                    // Idle (e.g. a too-short clip was discarded) → offer to record again.
                    Box(
                        Modifier.size(64.dp).clip(CircleShape).background(ZkStatus.danger).clickable {
                            elapsed = 0L; recording = recorder.start()
                        },
                        contentAlignment = Alignment.Center,
                    ) { Icon(Icons.Filled.Mic, "Record", tint = Color.White, modifier = Modifier.size(28.dp)) }
                }
            }
        }
    }
}

/** Compose a poll (guild channels only). Mirrors iOS CreatePollSheet: question,
 *  2–10 options, multiple-choice toggle, and a duration. */
@Composable
private fun CreatePollSheet(store: AppStore, state: AppState, channelId: String, onDismiss: () -> Unit) {
    val p = ZkTheme.palette
    val scope = rememberCoroutineScope()
    var question by remember { mutableStateOf("") }
    var options by remember { mutableStateOf(listOf("", "")) }
    var multiple by remember { mutableStateOf(false) }
    var durationHours by remember { mutableStateOf(24) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val durations = listOf(1 to "1h", 8 to "8h", 24 to "1d", 72 to "3d", 168 to "7d")
    val validOptions = options.map { it.trim() }.filter { it.isNotEmpty() }
    // The server requires 2+ UNIQUE options (max 80 chars each, enforced by the
    // input cap below), so mirror that here rather than 400ing on submit.
    val hasDupes = validOptions.size != validOptions.map { it.lowercase() }.toSet().size
    val canCreate = question.isNotBlank() && validOptions.size >= 2 && !hasDupes && !busy
    // The same poll's, for each try: a failed one can have been posted.
    var nonce by remember(question, validOptions, multiple, durationHours) { mutableStateOf(java.util.UUID.randomUUID().toString()) }
    // It did get there.
    val hasArrived = state.hasArrived(channelId, nonce)
    LaunchedEffect(hasArrived) { if (hasArrived) onDismiss() }

    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2, opensFully = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp)) {
            Text("CREATE A POLL", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp)
            Spacer(Modifier.height(10.dp))
            FilledTextField(question, { question = it.take(300); error = null }, "Ask a question", Modifier.fillMaxWidth())
            Spacer(Modifier.height(12.dp))
            Text("OPTIONS", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp)
            Spacer(Modifier.height(6.dp))
            options.forEachIndexed { i, opt ->
                Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                    FilledTextField(opt, { v -> options = options.toMutableList().also { it[i] = v.take(80) }; error = null }, "Option ${i + 1}", Modifier.weight(1f))
                    if (options.size > 2) {
                        Icon(
                            Icons.Filled.Close, "Remove", tint = ZkInk.ink3,
                            modifier = Modifier.padding(start = 6.dp).clip(CircleShape)
                                .clickable { options = options.filterIndexed { idx, _ -> idx != i } }.padding(4.dp).size(18.dp),
                        )
                    }
                }
            }
            if (options.size < 10) {
                Text(
                    "+ Add option", color = p.accent, fontFamily = ZkSans, fontWeight = FontWeight.Medium, fontSize = 13.sp,
                    modifier = Modifier.padding(top = 4.dp).clickable { options = options + "" },
                )
            }
            if (hasDupes) {
                Text("Options must be unique.", color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 11.sp, modifier = Modifier.padding(top = 4.dp))
            }
            Spacer(Modifier.height(12.dp))
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("Allow multiple choices", color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 14.sp, modifier = Modifier.weight(1f))
                androidx.compose.material3.Switch(checked = multiple, onCheckedChange = { multiple = it })
            }
            Spacer(Modifier.height(8.dp))
            Text("DURATION", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp)
            Spacer(Modifier.height(6.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                durations.forEach { (h, label) ->
                    val sel = h == durationHours
                    Text(
                        label, color = if (sel) p.bg0 else ZkInk.ink2, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 13.sp,
                        modifier = Modifier.clip(RoundedCornerShape(18.dp)).background(if (sel) p.accent else p.bg3).clickable { durationHours = h }.padding(horizontal = 14.dp, vertical = 7.dp),
                    )
                }
            }
            error?.let {
                Spacer(Modifier.height(8.dp))
                Text(it, color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 12.sp)
            }
            Spacer(Modifier.height(14.dp))
            PrimaryButton(if (busy) "Creating…" else "Create poll", enabled = canCreate) {
                busy = true; error = null
                scope.launch {
                    val err = store.sendPoll(channelId, question.trim(), validOptions, multiple, durationHours, nonce) {
                        nonce = java.util.UUID.randomUUID().toString()
                    }
                    busy = false
                    if (err == null) onDismiss() else error = err
                }
            }
        }
    }
}

/** Words on their way to be sent later. */
private class Scheduling(val words: String) { var isFormGone = false }

/**
 * Compose the current draft for future delivery + manage the pending queue.
 * Mirrors the iOS ScheduleSheet. E2EE DMs pre-encrypt in the store; the draft
 * shown here is the plaintext the user typed.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ScheduleSheet(
    store: AppStore,
    state: AppState,
    channelId: String,
    draft: String,
    /** One is being scheduled. */
    busy: Boolean,
    refusal: String?,
    onSchedule: (words: String, isoWhen: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val p = ZkTheme.palette
    val trimmed = draft.trim()
    // Default to one hour out; the DatePicker/TimePicker mutate this instant.
    var whenMillis by remember { mutableStateOf(System.currentTimeMillis() + 3_600_000L) }
    var showDate by remember { mutableStateOf(false) }
    var showTime by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) { store.loadScheduled() }

    val whenLabel = remember(whenMillis) {
        val fmt = java.text.SimpleDateFormat("EEE, MMM d · h:mm a", java.util.Locale.getDefault())
        fmt.format(java.util.Date(whenMillis))
    }

    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2, opensFully = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 24.dp)) {
            Text("SCHEDULE MESSAGE", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp)
            Spacer(Modifier.height(10.dp))
            if (trimmed.isEmpty()) {
                Text(
                    "Type a message in the composer first, then schedule it for later.",
                    color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp,
                )
            } else {
                Text(
                    draft,
                    color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 14.sp,
                    maxLines = 4, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(p.bg3).padding(10.dp),
                )
                Spacer(Modifier.height(12.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        Modifier.weight(1f).clip(RoundedCornerShape(10.dp)).background(p.bg3)
                            .clickable { showDate = true }.padding(vertical = 11.dp, horizontal = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Filled.CalendarMonth, null, tint = p.accent, modifier = Modifier.size(16.dp))
                        Text(whenLabel, color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 8.dp))
                    }
                    Box(
                        Modifier.clip(RoundedCornerShape(10.dp)).background(p.bg3)
                            .clickable { showTime = true }.padding(vertical = 11.dp, horizontal = 12.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Filled.Schedule, "Pick time", tint = p.accent, modifier = Modifier.size(16.dp))
                    }
                }
                Spacer(Modifier.height(12.dp))
                PrimaryButton(if (busy) "Scheduling…" else "Schedule", enabled = !busy) {
                    // Guard against a past instant (the picker can land in the past).
                    if (whenMillis <= System.currentTimeMillis() + 60_000L) {
                        error = "Pick a time in the future."
                        return@PrimaryButton
                    }
                    error = null
                    onSchedule(trimmed, java.time.Instant.ofEpochMilli(whenMillis).toString())
                }
                (error ?: refusal)?.let {
                    Spacer(Modifier.height(6.dp))
                    Text(it, color = ZkStatus.dangerSoft, fontFamily = ZkSans, fontSize = 12.sp)
                }
            }

            Spacer(Modifier.height(16.dp))
            Text("PENDING", color = ZkInk.ink3, fontFamily = ZkSans, fontWeight = FontWeight.Bold, fontSize = 11.sp)
            Spacer(Modifier.height(8.dp))
            val pending = state.scheduled
            if (pending.isEmpty()) {
                Text("No scheduled messages.", color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 13.sp)
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    pending.take(20).forEach { sm ->
                        Row(
                            Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(p.bg3).padding(10.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(
                                    sm.content?.let { store.renderContent(sm.channelId ?: channelId, it) } ?: "🔒 Encrypted message",
                                    color = ZkInk.ink1, fontFamily = ZkSans, fontSize = 14.sp, maxLines = 3, overflow = TextOverflow.Ellipsis,
                                )
                                Text(scheduledWhenLabel(sm.scheduledFor), color = p.accent, fontFamily = ZkSans, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp))
                            }
                            Icon(
                                Icons.Filled.Delete, "Cancel", tint = ZkStatus.dangerSoft,
                                modifier = Modifier.padding(start = 8.dp).clip(CircleShape).clickable { store.cancelScheduled(sm.id) }.padding(2.dp).size(16.dp),
                            )
                        }
                    }
                }
            }
        }
    }

    if (showDate) {
        val dateState = androidx.compose.material3.rememberDatePickerState(initialSelectedDateMillis = localDateAsUtcMillis(whenMillis))
        androidx.compose.material3.DatePickerDialog(
            onDismissRequest = { showDate = false },
            confirmButton = {
                androidx.compose.material3.TextButton(onClick = {
                    dateState.selectedDateMillis?.let { whenMillis = mergeDate(whenMillis, it) }
                    showDate = false
                }) { Text("OK", color = p.accent) }
            },
            dismissButton = { androidx.compose.material3.TextButton(onClick = { showDate = false }) { Text("Cancel", color = ZkInk.ink3) } },
        ) { androidx.compose.material3.DatePicker(state = dateState) }
    }
    if (showTime) {
        val cal = java.util.Calendar.getInstance().apply { timeInMillis = whenMillis }
        val timeState = androidx.compose.material3.rememberTimePickerState(
            initialHour = cal.get(java.util.Calendar.HOUR_OF_DAY),
            initialMinute = cal.get(java.util.Calendar.MINUTE),
            is24Hour = false,
        )
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { showTime = false },
            confirmButton = {
                androidx.compose.material3.TextButton(onClick = {
                    whenMillis = mergeTime(whenMillis, timeState.hour, timeState.minute)
                    showTime = false
                }) { Text("OK", color = p.accent) }
            },
            dismissButton = { androidx.compose.material3.TextButton(onClick = { showTime = false }) { Text("Cancel", color = ZkInk.ink3) } },
            containerColor = p.bg2,
            text = { androidx.compose.material3.TimePicker(state = timeState) },
        )
    }
}

/** UTC-midnight millis for the LOCAL calendar date of [base] — the form a
 *  Material3 DatePicker expects (and that mergeDate reads back), so the picker
 *  opens on the user's local date instead of drifting a day near midnight. */
private fun localDateAsUtcMillis(base: Long): Long {
    val local = java.util.Calendar.getInstance().apply { timeInMillis = base }
    return java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("UTC")).apply {
        clear()
        set(local.get(java.util.Calendar.YEAR), local.get(java.util.Calendar.MONTH), local.get(java.util.Calendar.DAY_OF_MONTH))
    }.timeInMillis
}

/** Replace the y/m/d of [base] with the calendar date encoded in [dateUtcMillis] (UTC midnight from the DatePicker), keeping [base]'s time-of-day. */
private fun mergeDate(base: Long, dateUtcMillis: Long): Long {
    val d = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("UTC")).apply { timeInMillis = dateUtcMillis }
    return java.util.Calendar.getInstance().apply {
        timeInMillis = base
        set(java.util.Calendar.YEAR, d.get(java.util.Calendar.YEAR))
        set(java.util.Calendar.MONTH, d.get(java.util.Calendar.MONTH))
        set(java.util.Calendar.DAY_OF_MONTH, d.get(java.util.Calendar.DAY_OF_MONTH))
    }.timeInMillis
}

/** Replace the time-of-day of [base] with [hour]:[minute] (seconds zeroed). */
private fun mergeTime(base: Long, hour: Int, minute: Int): Long =
    java.util.Calendar.getInstance().apply {
        timeInMillis = base
        set(java.util.Calendar.HOUR_OF_DAY, hour)
        set(java.util.Calendar.MINUTE, minute)
        set(java.util.Calendar.SECOND, 0)
        set(java.util.Calendar.MILLISECOND, 0)
    }.timeInMillis

/** Human "Mon, Jul 14 · 3:30 PM" for a scheduled ISO-8601 instant. */
private fun scheduledWhenLabel(iso: String): String = runCatching {
    val millis = java.time.Instant.parse(iso).toEpochMilli()
    java.text.SimpleDateFormat("EEE, MMM d · h:mm a", java.util.Locale.getDefault()).format(java.util.Date(millis))
}.getOrDefault(iso)

/** Channel-scoped message search (iOS SearchSheet, MessageViews.swift:3139-3226):
 *  submit → per-channel full-text search, result rows with author/time/preview;
 *  tapping a result jumps to the message. */
@Composable
private fun ChannelSearchSheet(
    store: AppStore,
    channel: Channel?,
    channelId: String,
    onJump: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val p = ZkTheme.palette
    val scope = rememberCoroutineScope()
    var query by remember { mutableStateOf("") }
    var results by remember { mutableStateOf<List<Message>?>(null) }
    var searching by remember { mutableStateOf(false) }
    fun search() {
        val q = query.trim()
        if (q.isEmpty()) return
        searching = true
        scope.launch {
            results = store.searchChannelMessages(channelId, q)
            searching = false
        }
    }
    BottomSheet(onDismissRequest = onDismiss, containerColor = p.bg2) {
        Column(Modifier.fillMaxWidth().heightIn(min = 320.dp).padding(start = 16.dp, end = 16.dp, bottom = 24.dp)) {
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                placeholder = {
                    Text(
                        if (channel?.isDM == true) "Search this conversation" else "Search this channel",
                        color = ZkInk.ink4,
                    )
                },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                colors = zkFieldColors(),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { search() }),
                modifier = Modifier.fillMaxWidth(),
            )
            val r = results
            when {
                searching -> Text("Searching…", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(vertical = 14.dp))
                r == null -> Text("Search messages in this conversation.", color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(vertical = 14.dp))
                r.isEmpty() -> Text("No results.", color = ZkInk.ink3, fontFamily = ZkSans, fontSize = 13.sp, modifier = Modifier.padding(vertical = 14.dp))
                else -> Column(Modifier.fillMaxWidth().heightIn(max = 480.dp).verticalScroll(rememberScrollState()).padding(top = 8.dp)) {
                    r.forEach { m ->
                        Row(
                            Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable { onJump(m.id) }.padding(vertical = 8.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Avatar(url = m.author?.avatarUrl, name = m.author?.bestName ?: "?", size = 30.dp, toneId = m.author?.id)
                            Column(Modifier.padding(start = 10.dp)) {
                                Row(verticalAlignment = Alignment.Bottom) {
                                    Text(m.author?.bestName ?: "Unknown", color = ZkInk.ink1, fontFamily = ZkSans, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                                    Text(shortTime(m.createdAt), color = ZkInk.ink4, fontFamily = ZkSans, fontSize = 11.sp, modifier = Modifier.padding(start = 6.dp))
                                }
                                val preview = when {
                                    m.content.isNotBlank() -> HiddenText.without(store.renderContent(m.channelId, m.content))
                                    m.poll != null -> "📊 Poll"
                                    m.attachments.isNotEmpty() -> "📎 Attachment"
                                    else -> "Message"
                                }
                                Text(preview, color = ZkInk.ink2, fontFamily = ZkSans, fontSize = 13.sp, maxLines = 3, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 1.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}
