package com.zekktris

import android.graphics.Bitmap
import android.graphics.drawable.BitmapDrawable
import android.util.LruCache
import androidx.core.graphics.drawable.toBitmap
import coil.imageLoader
import coil.memory.MemoryCache
import coil.request.ImageRequest
import coil.request.SuccessResult
import coil.size.Scale
import androidx.compose.ui.unit.IntSize
import com.zekktris.crypto.NotSent
import com.zekktris.crypto.Shown
import com.zekktris.crypto.TooLong
import com.zekktris.crypto.seal
import com.zekktris.data.ApiClient
import com.zekktris.data.ChannelMoves
import com.zekktris.data.ChatListAge
import com.zekktris.data.Disappearing
import com.zekktris.data.EmailVerification
import com.zekktris.data.FamilyOutcome
import com.zekktris.data.Gateway
import com.zekktris.data.HiddenText
import com.zekktris.data.LoginResult
import com.zekktris.data.PasswordChange
import com.zekktris.data.Pokes
import com.zekktris.data.RefreshOutcome
import com.zekktris.data.Reloads
import com.zekktris.data.BotCommands
import com.zekktris.data.SlashCommands
import com.zekktris.data.SendLine
import com.zekktris.data.ServerBarSaver
import com.zekktris.data.UnsavedServerBar
import com.zekktris.data.UpdateNeeded
import com.zekktris.data.ZekkPet
import com.zekktris.data.changedBy
import com.zekktris.data.isEmpty
import com.zekktris.data.without
import com.zekktris.data.model.AdminGuild
import com.zekktris.data.model.AdminStats
import com.zekktris.data.model.AdminUser
import com.zekktris.data.model.Channel
import com.zekktris.data.model.ChannelsWrap
import com.zekktris.data.model.ChildRestrictions
import com.zekktris.data.model.DiscoverableGuild
import com.zekktris.data.model.FamilySummary
import com.zekktris.data.model.InstanceMetrics
import com.zekktris.data.model.InvitePreview
import com.zekktris.data.model.Mention
import com.zekktris.data.model.MyEventItem
import com.zekktris.data.model.Relationship
import com.zekktris.data.model.SavedMessageItem
import com.zekktris.data.model.ScheduledMessage
import com.zekktris.data.model.Guild
import com.zekktris.data.model.GuildMember
import com.zekktris.data.model.Message
import com.zekktris.data.model.PublicUser
import com.zekktris.data.model.ReadState
import com.zekktris.data.model.SelfUser
import com.zekktris.data.model.ServerBar
import com.zekktris.media.PendingFile
import com.zekktris.media.SendAgain
import com.zekktris.media.Unsent
import com.zekktris.push.PushManager
import com.zekktris.ui.screens.Drafts
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.time.Instant
import java.util.UUID

enum class Phase { Loading, Auth, Ready }

/**
 * How a device-approval login ended on the LOGGED-OUT device.
 *
 * [Approved] carries the account the session landed in, and the app has NOT
 * entered [Phase.Ready] yet — the screen shows who was signed in and then calls
 * [AppStore.completeDeviceLogin]. That extra beat is the client half of a
 * residual risk the server cannot close: someone who guesses a userCode can
 * approve a stranger's device into THEIR account, so the new device has to say
 * out loud whose account it just joined.
 */
sealed class DeviceLoginOutcome {
    data class Approved(val user: SelfUser) : DeviceLoginOutcome()
    data object Denied : DeviceLoginOutcome()
    data object Expired : DeviceLoginOutcome()
    data class Failed(val message: String) : DeviceLoginOutcome()
}

/** Transient poke banner shown at the top of the app for
 *  [com.zekktris.data.Pokes.BANNER_MS]. */
data class PokeBanner(
    val id: String,
    val emoji: String,
    val name: String,
    val channelId: String,
    val pokeType: String,
)

/** A just-unlocked achievement, shown as a transient celebratory banner. */
data class AchievementBanner(
    val id: String,
    val name: String,
    val detail: String,
    val marker: String,
)

/** Full-screen overlays reachable from the server rail (mirror iOS railPage). */
enum class RailPage { Discover, CreateServer, JoinInvite, Admin, Family }

/** A ringing incoming 1:1 DM call (someone joined a DM we're a recipient of). */
data class IncomingCall(val channelId: String, val callerId: String, val callerName: String)

/** One row of a dragged channel order (ReorderChannelsSheet, ChannelMoves). [parentId] is the
 *  category to move it to, null for the top level, and only means anything
 *  when the drag changed it ([moved]). */
data class ChannelOrderEntry(
    val id: String,
    val position: Int,
    val parentId: String? = null,
    val moved: Boolean = false,
)

/** Which content the home (non-guild) view shows in the rail's content pane. */
enum class HomeTab { Dms, Mentions }

/**
 * A payload handed to us by the system share sheet, waiting for a composer to
 * pick it up. [channelId] is the conversation the user chose as a direct-share
 * target; null means they picked plain "Zekktris" instead, so the payload lands
 * in whichever conversation they open next.
 */
data class PendingShare(
    val channelId: String?,
    val text: String? = null,
    /** content:// URIs as strings — the state snapshot stays Parcelable-free. */
    val uris: List<String> = emptyList(),
    /** For the window it came in ([AppStore.dropShare]). */
    val id: String = UUID.randomUUID().toString(),
)

/** Where a picture goes: to you, to the server [guildId] or to your bot [botId];
 *  as the profile (server) picture, or as the banner, which bots don't have. */
data class PictureSpot(val guildId: String?, val banner: Boolean, val botId: String? = null)

// A single immutable snapshot the whole UI observes (Compose-friendly).
data class AppState(
    val phase: Phase = Phase.Loading,
    val me: SelfUser? = null,
    val guilds: List<Guild> = emptyList(),
    /** What was changed of the server bar here and isn't saved yet. */
    val unsavedBar: ServerBar = ServerBar(),
    val dms: List<Channel> = emptyList(),
    val channelsByGuild: Map<String, List<Channel>> = emptyMap(),
    /** What one may do in each server whose channels were loaded, as the server
     *  says (data/CopyIds.kt). Not worked out from the members here: those are
     *  only the first page. */
    val guildRights: Map<String, String> = emptyMap(),
    val membersByGuild: Map<String, List<GuildMember>> = emptyMap(),
    val rolesByGuild: Map<String, List<com.zekktris.data.model.Role>> = emptyMap(),
    // Custom emoji of the selected guild (for the picker + :name: rendering).
    val guildEmojis: List<com.zekktris.data.model.GuildEmoji> = emptyList(),
    // DM channel ids whose E2EE key is unlocked (held in the keystore) — drives
    // the lock UI + decrypt path. A separate flag so Compose recomposes on unlock.
    val e2eeUnlocked: Set<String> = emptySet(),
    val messagesByChannel: Map<String, List<Message>> = emptyMap(),
    // Optimistic sends whose POST failed → the row shows Failed/Retry/Delete.
    val failedSendIds: Set<String> = emptySet(),
    /** Sends that came to nothing, by chat: for its text box
     *  ([AppStore.takeUnsent]), like their words, which wait in Drafts. */
    val unsent: Map<String, Unsent> = emptyMap(),
    /** Recorded for a chat, and not yet sent. */
    val voiceNotes: Map<String, com.zekktris.voice.VoiceNote> = emptyMap(),
    // channelId → false once history pagination hit the oldest message.
    val hasMoreOlderByChannel: Map<String, Boolean> = emptyMap(),
    // channelId currently prepending an older page (top spinner row).
    val loadingOlderChannelIds: Set<String> = emptySet(),
    // channelId → where its gap starts, for a conversation whose rows are a
    // window around an older message (a reply, mention or notification jump)
    // that stops short of the newest: that window's newest row as fetched,
    // and the cursor its newer pages continue from. Past it is history
    // nothing has loaded. While a channel is here, nothing fills the gap
    // behind the reader's back: a live message isn't put in below the window
    // (it's counted in heldBelowGap) and the catch-ups (the 3 s poll, a push,
    // a resume, a foreground) stand aside — merged, each 50-row chunk was
    // followed by a reader at the window's bottom, and the chat walked
    // itself through history. Newer pages come in as the reader nears the
    // window's bottom (AppStore.loadNewerMessages), and the jump button reads
    // "Jump to present" (AppStore.loadLatestWindow). iOS openWindowIsGapped.
    val gappedWindows: Map<String, String> = emptyMap(),
    // channelId → live messages from others held back past a gapped window's
    // gap (see gappedWindows): the count on "Jump to present".
    val heldBelowGap: Map<String, Int> = emptyMap(),
    // channelId whose latest page is on its way in place of a gapped window
    // (Jump to present, a send, a re-tap): the button's spinner.
    val loadingLatestChannelIds: Set<String> = emptySet(),
    // Bumped each time the open conversation's gapped window is replaced by
    // its latest page: the reader's place went with the window's rows, so the
    // list lands at the bottom on each bump. iOS presentWindowToken.
    val presentWindowToken: Int = 0,
    // One-shot: message id to scroll to + flash when its channel opens
    // (mention tap / notification deep-link). Consumed by ChatScreen.
    val pendingJumpMessageId: String? = null,
    // One-shot: message id to prefill the composer's reply target with
    // (guild-channel notification tap, iOS openFromPush parity).
    val pendingReplyPrefillId: String? = null,
    // One-shot: text/attachments handed over by the system share sheet.
    // Taken by the composer (takePendingShare).
    val pendingShare: PendingShare? = null,
    // channelId → the frozen pre-ack read pointer captured when the channel was
    // opened; drives the "New messages" divider (iOS unreadBoundaryId).
    val unreadBoundaryByChannel: Map<String, String> = emptyMap(),
    val readStates: Map<String, ReadState> = emptyMap(),
    val presence: Map<String, String> = emptyMap(),
    // "channel:<id>" / "guild:<id>" → level (all|mentions|nothing).
    val notificationOverrides: Map<String, String> = emptyMap(),
    // channelId → (userId → typing-expiry epoch-millis); pruned on write + read.
    val typingByChannel: Map<String, Map<String, Long>> = emptyMap(),
    val pokeBanner: PokeBanner? = null,
    /**
     * 1:1 DM channelId → the poke waiting there for an answer (poke back,
     * a message, or the ×), which the DM list's strip, the row's badge, the
     * chat's pending bar, the header dot, the rail badge and the Mentions
     * pane's Pokes section all read.
     *
     * The banner is gone in seconds, so a poke sent while the phone was in a
     * pocket used to leave no trace. On a server with [pokeStateEnabled] this
     * is the server's state — hydrated from the DM list (`pendingPoke`), kept
     * live by POKE and POKE_STATE — so it survives a dead socket, a restart
     * and another device. On an older server it lives for the session only
     * and opening the DM clears it, as before ([com.zekktris.data.Pokes]).
     */
    val pendingPokes: Map<String, com.zekktris.data.model.PendingPoke> = emptyMap(),
    /** The poke whose emoji rises through the open chat (PokeBalloons). */
    val risingPoke: com.zekktris.data.RisingPoke? = null,
    /** When somebody last poked in a DM, they or we: its pet shakes. */
    val petShakes: Map<String, Double> = emptyMap(),
    /** The server keeps pending pokes (READY features.poke_state). */
    val pokeStateEnabled: Boolean = false,
    val achievementBanner: AchievementBanner? = null,
    val relationships: List<Relationship> = emptyList(),
    val profileUser: com.zekktris.data.model.PublicUser? = null,
    val mentions: List<Mention> = emptyList(),
    val saved: List<SavedMessageItem> = emptyList(),
    val savedIds: Set<String> = emptySet(),
    val scheduled: List<ScheduledMessage> = emptyList(),
    val myEvents: List<MyEventItem> = emptyList(),
    // userId → the viewer's personal nickname for that user (DM-only, private).
    val dmNicknames: Map<String, String> = emptyMap(),
    // DM channelId → its disappearing-messages timer in seconds (absent = off
    // or not fetched yet). Drives the header indicator, the settings row and
    // the optimistic send's timer icon. Fed by the settings GET on open,
    // DM_SETTINGS_UPDATE, the notice's MESSAGE_CREATE and our own saves.
    val dmTimerByChannel: Map<String, Int> = emptyMap(),
    // The timer values this server accepts (GET settings' maxTtlSeconds, or
    // the older 10..86400 without it); null until a settings fetch answered.
    val dmTimerBounds: Disappearing.Bounds? = null,
    // The server has Zekk Pets (READY features.zekk_pet). False before the
    // first READY and on servers without them: no pet UI at all then.
    val zekkPetEnabled: Boolean = false,
    // 1:1 DM channelId → its Zekk Pet (pet null = none) with whether the DM
    // may adopt one and its streak (absent = not fetched yet). Fed by GET /pet
    // when the DM opens, DM_PET_UPDATE (the pet alone: the eligibility from
    // the last fetch stays) and our own invite / accept / decline / rename.
    val dmPets: Map<String, com.zekktris.data.model.DmPetState> = emptyMap(),
    // Adopt / invite bars dismissed this session ([ZekkPet.bannerKey]).
    val petBannersDismissed: Set<String> = emptySet(),
    // The bots the current user owns (Settings → Bots).
    val bots: List<com.zekktris.data.model.Bot> = emptyList(),
    val selectedGuildId: String? = null, // null = DM/home
    val selectedChannelId: String? = null,
    val homeTab: HomeTab = HomeTab.Dms, // content when no guild selected (DMs vs Mentions)
    /** The chat that was opened from Mentions: "back" leads there. */
    val openedFromMentions: String? = null,
    val railPage: RailPage? = null,     // full-screen overlay from the rail
    /** The invite that was tapped in a chat, for [RailPage.JoinInvite]. */
    val inviteCode: String? = null,
    val discoverable: List<DiscoverableGuild> = emptyList(),
    val loadingDiscoverable: Boolean = false,
    val family: FamilySummary? = null,
    val loadingFamily: Boolean = false,
    val childRestrictions: Map<String, ChildRestrictions> = emptyMap(),
    /** The server asks accounts to confirm their email address (GET
     *  /auth/email-verification-required). Null until Settings asked, and on
     *  a server that doesn't say; see [com.zekktris.data.EmailVerification]. */
    val emailVerificationRequired: Boolean? = null,
    val adminStats: AdminStats? = null,
    val adminMetrics: InstanceMetrics? = null,
    val loadingAdmin: Boolean = false,
    val adminUsers: List<AdminUser> = emptyList(),
    val adminGuilds: List<AdminGuild> = emptyList(),
    val showSettings: Boolean = false,
    /** Spots whose new picture is on its way ([AppStore.setPicture]). */
    val picturesUploading: Set<PictureSpot> = emptySet(),
    /** Non-null ⇒ the full-screen Server Settings overlay for this guild id. */
    val guildSettingsFor: String? = null,
    /** Non-null ⇒ the full-screen channel permission-overrides editor for this channel id. */
    val channelPermsFor: String? = null,
    // voice — roster keyed by userId (channelId==null means left); the active
    // call is the channel we're connected to.
    val voiceStates: Map<String, com.zekktris.data.model.VoiceState> = emptyMap(),
    val activeVoiceChannelId: String? = null,
    /** A call's or stage's own page lies over everything else (MainScreen). */
    val callPageOpen: Boolean = false,
    val voiceConn: com.zekktris.voice.VoiceManager.ConnState = com.zekktris.voice.VoiceManager.ConnState.Idle,
    val speakingUserIds: Set<String> = emptySet(),
    val selfMuted: Boolean = false,
    val selfDeafened: Boolean = false,
    val mutedForMeIds: Set<String> = emptySet(),
    val pttEnabled: Boolean = false,
    val speakerOn: Boolean = true,
    val cameraOn: Boolean = false,
    val localVideo: io.livekit.android.room.track.VideoTrack? = null,
    val screenOn: Boolean = false,
    val localScreen: io.livekit.android.room.track.VideoTrack? = null,
    val remoteVideo: Map<String, io.livekit.android.room.track.VideoTrack> = emptyMap(),
    val remoteScreen: Map<String, io.livekit.android.room.track.VideoTrack> = emptyMap(),
    val voiceTokenMissing: Boolean = false,
    // The active call's channel once anyone else has been in it during this
    // call (com.zekktris.voice.Ringback.peerSeenLatch); null otherwise and
    // after the call. A 1:1 call whose peer answered and then left must not
    // ring back or flash "Calling…" while the auto-hangup runs.
    val callPeerSeenChannelId: String? = null,
    val incomingCall: IncomingCall? = null,
    val pendingVoiceChannelId: String? = null,
    // stage channels — speaker/audience rooms (iOS AppStore stage block).
    // activeStageChannelId is the stage we're connected to (mutually exclusive
    // with activeVoiceChannelId: one LiveKit room at a time).
    val activeStageChannelId: String? = null,
    val stageParticipants: List<com.zekktris.data.model.StageParticipant> = emptyList(),
    val stageConnecting: Boolean = false,
    val stageTokenMissing: Boolean = false,
    val myStageSpeaker: Boolean = false,
    val gatewayState: Gateway.ConnState = Gateway.ConnState.Disconnected,
    val authBusy: Boolean = false,
    val authError: String? = null,
    /**
     * True while [Phase.Loading] is retrying a cold-start `/auth/refresh` that
     * failed TRANSIENTLY (offline, timeout, 5xx). Distinguishes "restoring your
     * session" from "we can't reach the server" — and, crucially, from the old
     * behaviour where either one dumped the user on the login screen.
     */
    val reconnecting: Boolean = false,
    val pending2FAEmail: String? = null,
    val pending2FAPassword: String? = null,
) {
    /** The server bar as it is shown: the account's, with what isn't saved yet. */
    val serverBar: ServerBar get() = ServerBar(me?.guildOrder, me?.guildFolders).changedBy(unsavedBar)

    /** Whoever has a guardian can't take a block back; the server refuses it too. */
    val mayUnblock: Boolean get() = family?.supervisedBy.isNullOrEmpty()

    /** This device is in a call, a voice channel or a stage (or is joining). */
    val inCall: Boolean get() = activeVoiceChannelId != null || activeStageChannelId != null

    /** The chat whose messages can be seen: the open one, unless another page
     *  lies over it (iOS isShowingMessages). */
    val chatInView: String?
        get() = selectedChannelId.takeUnless {
            callPageOpen || incomingCall != null || showSettings || railPage != null ||
                guildSettingsFor != null || channelPermsFor != null
        }

    val currentChannel: Channel?
        get() = selectedChannelId?.let { id ->
            channelsByGuild.values.flatten().firstOrNull { it.id == id }
                ?: dms.firstOrNull { it.id == id }
        }

    /** The message of a send of ours is among the rows: it got there, whatever
     *  became of the answer. */
    fun hasArrived(channelId: String, nonce: String): Boolean =
        messagesByChannel[channelId]?.any { it.nonce == nonce && !it.id.startsWith("pending-") } == true
}

/** StateFlow store mirroring the iOS AppStore — the single source of UI truth. */
class AppStore(
    /** Application context — needed by MediaPrep's video export (Transformer
     *  takes a Context) and for its cacheDir scratch files. Application-scoped,
     *  so there is no Activity to leak. */
    private val appContext: android.content.Context,
    private val api: ApiClient,
    private val gateway: Gateway,
    private val push: PushManager,
    private val voice: com.zekktris.voice.VoiceManager,
    private val e2eeStore: com.zekktris.crypto.E2EEKeyStore,
    private val scope: CoroutineScope,
) {
    private val _state = MutableStateFlow(AppState())
    val state: StateFlow<AppState> = _state.asStateFlow()

    /** Decrypted E2EE attachment plaintext, IN MEMORY ONLY (LRU, 128 items /
     *  128 MB). Cleared on E2EE disable and sign-out — plaintext must never
     *  outlive the key, and must never be written to disk. */
    private val mediaCache = com.zekktris.crypto.DecryptedMediaCache()

    /** One's own photos as their bubble drew them, by attachment id: what a
     *  sent message shows from its first frame on, instead of nothing until
     *  the server's copies have loaded ([keepPictures]). In memory only, and
     *  forgotten with [mediaCache]: an encrypted chat's are among them. */
    private val ownPictures = object : LruCache<String, OwnPicture>(32 shl 20) {
        override fun sizeOf(key: String, value: OwnPicture) = value.bitmap.width * value.bitmap.height * 4
    }

    /** [isStill]: of something that moves (a GIF), until the server's copy is there. */
    class OwnPicture(val bitmap: Bitmap, val isStill: Boolean)

    fun ownPicture(attachmentId: String): OwnPicture? = ownPictures.get(attachmentId)

    /** Also when memory is short, or nobody sees the app any more. */
    fun forgetDecryptedMedia() {
        mediaCache.clear()
        ownPictures.evictAll()
    }

    /** Memory is getting short. */
    fun halveDecryptedMedia() {
        mediaCache.halve()
        ownPictures.trimToSize(ownPictures.size() / 2)
    }

    // ---- attachment sends in flight ------------------------------------------

    /**
     * Attachment sends in flight, by their optimistic row's id
     * ("pending-<nonce>"): the phase and byte counts the sending bubble draws
     * ([com.zekktris.data.TransferProgress.Upload]). A flow of its OWN, never
     * part of [AppState], on purpose: progress ticks up to ten times a second,
     * and every AppState emit recomposes the whole chat. Only the bubble's
     * progress views collect this, each for its own row, so a tick redraws a
     * ring and a percentage and nothing else (iOS UploadJob, web
     * state/uploadProgress.ts).
     */
    private val _uploads = MutableStateFlow<Map<String, com.zekktris.data.TransferProgress.Upload>>(emptyMap())
    val uploads: StateFlow<Map<String, com.zekktris.data.TransferProgress.Upload>> = _uploads.asStateFlow()

    /** The work behind an upload ([cancelUpload] stops it) or behind a reply
     *  from a notification. All of it ends with the sign-out ([stopSends]). */
    private val uploadWork = java.util.concurrent.ConcurrentHashMap<String, kotlinx.coroutines.Job>()

    /** What each sending attachment bubble draws, by row id: the files as the
     *  composer had them. Memory only, and dropped with the row. */
    private val uploadFiles = java.util.concurrent.ConcurrentHashMap<String, List<PendingFile>>()

    /** The try each of them is, by row id. A send's first has the send's nonce
     *  for its id, a repeated one ([SendAgain]) an id of its own. */
    private val uploadTries = java.util.concurrent.ConcurrentHashMap<String, String>()

    /** Tries the user cancelled. The × can race the last bytes, so such a
     *  message can still be posted: it is deleted when it comes in, by an echo
     *  (MESSAGE_CREATE) or, that lost, with a page ([onOwnRows]). Never one an
     *  earlier try of the same send had posted: that one has been sent. */
    private val cancelledTries: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    // ---- disappearing messages: state ----------------------------------------
    //
    // Declared ABOVE init on purpose: the expiry scheduler that init launches
    // runs on Main.immediate, i.e. synchronously during construction, and
    // reads these before its first suspension.

    /** messageId → when that row disappears (device clock). Kept HERE, not on
     *  the Message: every upsert replaces the whole row, and a later DTO
     *  without expiresAt (a POST echo, an edit, a reaction, the poll) must not
     *  cancel a countdown we already know. Passed deadlines stay for
     *  [Disappearing.RETAIN_MS] so a fetch in flight can't resurrect the row.
     *  Guarded by itself (written from Main and the Default-dispatched
     *  gateway decode). */
    private val expiryDeadlines = HashMap<String, Disappearing.Deadline>()

    /** Wakes the expiry scheduler to re-plan (a new deadline, the foreground). */
    private val expiryWake = kotlinx.coroutines.channels.Channel<Unit>(kotlinx.coroutines.channels.Channel.CONFLATED)

    /** server − device clock from the last MESSAGE_EXPIRY's server_now. */
    @Volatile
    private var expiryClockOffsetMs: Long? = null

    /** Per-DM change counter for [AppState.dmTimerByChannel]: a settings GET
     *  that started before a live change (or our own save) must not write
     *  its older answer over it. */
    private val dmTimerGen = java.util.concurrent.ConcurrentHashMap<String, Int>()

    /** Per-DM change counter for [AppState.dmPets], the same rule: a GET /pet
     *  that started before a DM_PET_UPDATE (or our own change) keeps the
     *  newer pet and takes only its eligibility and streak. */
    private val dmPetGen = java.util.concurrent.ConcurrentHashMap<String, Int>()

    /** channelId → the id this device last acked there: [ackOpenIfUnread]'s
     *  ack for a timed message whose countdown never started goes once per id. */
    private val lastAckedId = java.util.concurrent.ConcurrentHashMap<String, String>()

    /** channelId → the message the server wouldn't take as read. */
    private val refusedAckId = java.util.concurrent.ConcurrentHashMap<String, String>()

    /** Conversations whose loaded rows may stop short of the server's newest:
     *  cached before a fresh READY (it replays nothing missed while the socket
     *  was down), until a latest-window fetch tops them up. A row removed here
     *  never moves lastMessageId back ([rollBackLastMessage]). */
    private val tailGapped: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    /** Conversations whose latest page is asked for and isn't there, or couldn't
     *  be had. What came in live or was sent meanwhile stands below rows nobody
     *  has seen, and what is newer than it never brings them: the open one asks
     *  for its page again ([syncNewMessages]), and isn't read before that
     *  ([ack]), or messages that disappear would be gone unseen. */
    private val pageMissing: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    /** Conversations with a page of newer history on its way into their
     *  gapped window ([loadNewerMessages]). */
    private val loadingNewer: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    /** channelId → a count bumped each time a jump puts a window in place of
     *  the rows ([aroundWindow]). A latest page fetched before the jump landed
     *  must not replace the window the reader just jumped to: the later
     *  action wins ([loadLatestWindow]). */
    private val windowEpoch = java.util.concurrent.ConcurrentHashMap<String, Int>()

    init {
        // Fan gateway connection-state + dispatches into the store.
        scope.launch { gateway.state.collect { s -> _state.update { it.copy(gatewayState = s) } } }
        // Decode gateway frames off the main thread.
        scope.launch(Dispatchers.Default) { gateway.events.collect { onDispatch(it) } }
        scope.launch {
            _state.map { it.messagesByChannel }.distinctUntilChanged { a, b -> a === b }.collect(::onOwnRows)
        }
        // Mirror LiveKit connection / speaking / mute state into the snapshot.
        scope.launch {
            voice.connState.collect { s ->
                _state.update { it.copy(voiceConn = s) }
                // Perhaps the server took us off the stage.
                if (s == com.zekktris.voice.VoiceManager.ConnState.Failed) scope.launch { refreshStage() }
            }
        }
        scope.launch {
            voice.speaking.collect { s -> _state.update { it.copy(speakingUserIds = s) } }
        }
        // A call begins or ends here, possibly with the phone locked: that is
        // using the device, and its end counts as a touch.
        scope.launch {
            combine(_state, voice.connState) { _, _ -> inLiveCall() }.distinctUntilChanged().drop(1).collect {
                lastTouchAt = android.os.SystemClock.elapsedRealtime()
                evaluatePresence()
            }
        }
        scope.launch { voice.muted.collect { m -> _state.update { it.copy(selfMuted = m) } } }
        scope.launch { voice.deafened.collect { d -> _state.update { it.copy(selfDeafened = d) } } }
        scope.launch { voice.mutedForMe.collect { s -> _state.update { it.copy(mutedForMeIds = s) } } }
        scope.launch { voice.pttEnabled.collect { p -> _state.update { it.copy(pttEnabled = p) } } }
        scope.launch { voice.speakerOn.collect { s -> _state.update { it.copy(speakerOn = s) } } }
        scope.launch { voice.cameraOn.collect { c -> _state.update { it.copy(cameraOn = c) } } }
        scope.launch { voice.localVideo.collect { t -> _state.update { it.copy(localVideo = t) } } }
        scope.launch { voice.screenOn.collect { s -> _state.update { it.copy(screenOn = s) } } }
        scope.launch { voice.localScreen.collect { t -> _state.update { it.copy(localScreen = t) } } }
        scope.launch { voice.remoteVideo.collect { m -> _state.update { it.copy(remoteVideo = m) } } }
        scope.launch { voice.remoteScreen.collect { m -> _state.update { it.copy(remoteScreen = m) } } }
        // Ringback — what the caller hears while a 1:1 call rings out. Driven
        // HERE, at the store, never from a Composable: minimizing the call
        // screen must not silence it. One decision over the whole state
        // (Ringback.shouldRingback); distinctUntilChanged keeps the AudioTrack
        // work to the edges. The paths that end a call (leave, eviction) also
        // stop it synchronously, ahead of the hangup chime.
        scope.launch {
            _state.map { com.zekktris.voice.Ringback.shouldRingback(it) }
                .distinctUntilChanged()
                .collect { voice.setRingback(it) }
        }
        // Its cap: nobody answered within Ringback.CAP_MS → hang up with "No
        // answer". An ordinary leave, which the server records as a missed
        // call. Keyed on the call still ringing out (deafen doesn't stop the
        // clock, a reconnect doesn't restart it); an answer, a decline or a
        // hang-up cancels it.
        scope.launch {
            _state.map { com.zekktris.voice.Ringback.ringingOutChannel(it) }
                .distinctUntilChanged()
                .collectLatest { cid ->
                    if (cid == null) return@collectLatest
                    delay(com.zekktris.voice.Ringback.CAP_MS)
                    if (com.zekktris.voice.Ringback.ringingOutChannel(_state.value) != cid) return@collectLatest
                    leaveCurrentVoice()
                    android.widget.Toast.makeText(appContext, "No answer", android.widget.Toast.LENGTH_LONG).show()
                }
        }
        // Backup for a lost gateway frame: LiveKit itself saw the other person
        // (they joined the room or published audio), so the call was answered.
        // VoiceManager stops the tone at once; this latches it for the call.
        voice.onRemoteJoined = {
            _state.update { st ->
                val cid = st.activeVoiceChannelId
                if (cid == null || st.callPeerSeenChannelId == cid) st else st.copy(callPeerSeenChannelId = cid)
            }
        }
        // Premium camera-quality gate (iOS AppStore.start): give the voice layer
        // a LIVE read of the admin-configured matrix vs the signed-in tier. The
        // closure re-reads state on every call, so a gift, a lapse or a renewal
        // takes effect on the next publish with no re-assignment anywhere —
        // which is exactly what stops a lapsed subscription from still pushing
        // 4K, and what an assign-once-per-membership-change wiring would miss.
        voice.cameraQualityAllowed = { q -> cameraQualityAllowed(q) }
        // Safety net for the recurring DM-staleness bug: while the app is
        // FOREGROUND and a channel is open, reconcile it every 3s (matches
        // iOS). The gateway push is the fast path; when it silently fails
        // (dead socket after Doze, missed frame) this is the ONLY thing that
        // surfaces an incoming message into the open conversation. Cheap: an
        // after-cursor fetch that returns zero rows when already current.
        scope.launch {
            while (true) {
                delay(OPEN_CHANNEL_POLL_MS)
                if (!appForeground) continue
                _state.value.selectedChannelId?.let { syncNewMessages(it) }
            }
        }
        // A server whose channels couldn't be had: the line is often bad at the
        // very moment a notification is tapped. Asked for again while it is open.
        scope.launch {
            while (true) {
                delay(OPEN_CHANNEL_POLL_MS)
                val st = _state.value
                st.selectedGuildId?.takeIf { appForeground && st.channelsByGuild[it] == null }?.let { loadGuild(it) }
            }
        }
        // Disappearing messages: ONE scheduler for every countdown. It sleeps
        // until the earliest known deadline (or until a new deadline wakes
        // it), then removes whatever is due. The delay is uptime-based and
        // stalls in deep sleep, so it's only a trigger: [pruneExpired] reads
        // the wall clock, and the foreground wakes it too.
        scope.launch {
            while (true) {
                val next = synchronized(expiryDeadlines) {
                    Disappearing.nextDeadline(expiryDeadlines.values.map { it.atMs }, System.currentTimeMillis())
                }
                if (next == null) {
                    expiryWake.receive()
                } else {
                    val wait = (next - System.currentTimeMillis()).coerceAtLeast(0) + EXPIRY_SLACK_MS
                    withTimeoutOrNull(wait) { expiryWake.receive() }
                }
                pruneExpired()
            }
        }
    }

    /** Foreground/background flag fed by MainActivity (no AppState churn).
     *  Starts FALSE: an FCM-woken process runs no Activity, so a `true` default
     *  made [isForeground] lie to the push receiver and every incoming-call ring
     *  was dropped as "already ringing in-app". MainActivity.onStart calls
     *  [onAppForeground] on launch AND on every resume, so a real foreground
     *  still reports correctly. */
    @Volatile
    private var appForeground = false

    /** True while MainActivity is in the foreground. Read by the FCM receiver so
     *  a call push doesn't raise the full-screen ring on top of the in-app
     *  ringer (the gateway already rings a foregrounded, connected client). */
    val isForeground: Boolean get() = appForeground

    /** MainActivity's biometric app-lock screen is up: the conversation under
     *  it isn't being read, so [ack] waits for the unlock. */
    @Volatile
    private var appLocked = false

    // ---- device presence ----------------------------------------------------
    //
    // This device is "in use" while MainActivity is started and was touched
    // within 5 minutes, or while it is in a call; then "away" up to 30
    // minutes; otherwise, and at once in the background, nobody is there
    // (DevicePresence.use). Every evaluation reports that to the gateway
    // (Gateway.setDeviceUse), which rides in IDENTIFY/RESUME and sends op 3
    // only on a change, and only to a server whose READY carries
    // features.presence_activity. Such a server derives the status everyone
    // sees from the chosen status plus the use of EVERY device, so the phone
    // in use reads online even while a Mac would say away, and one put away
    // keeps nobody online. The app never writes the status itself; only the
    // status picker does. Older servers ignore all of it.

    /** elapsedRealtime of the last touch, key or typing. */
    @Volatile
    private var lastTouchAt = 0L

    /** What was last reported (null before the first evaluation). Lets a
     *  touch after "away" re-evaluate at once. */
    @Volatile
    private var reportedUse: com.zekktris.data.DeviceUse? = null

    /** Fires when this device turns "away", and "not there", by the clock. */
    private var presenceTimer: kotlinx.coroutines.Job? = null

    /** The person used this device: MainActivity.onUserInteraction (touch /
     *  key), typing in the composer (the IME's keys never reach the activity)
     *  and the app coming to the foreground. Cheap — it runs on every touch;
     *  only the first one after anything but "in use" evaluates, and the timer
     *  finds the others when it fires. */
    fun noteInteraction() {
        lastTouchAt = android.os.SystemClock.elapsedRealtime()
        if (reportedUse != com.zekktris.data.DeviceUse.InUse) evaluatePresence()
    }

    /** In a call that hasn't failed: a page that still offers to try again keeps
     *  nobody online who has put the phone away. */
    private fun inLiveCall(): Boolean =
        _state.value.inCall && voice.connState.value != com.zekktris.voice.VoiceManager.ConnState.Failed

    private fun evaluatePresence() {
        val since = android.os.SystemClock.elapsedRealtime() - lastTouchAt
        val inCall = inLiveCall()
        val use = com.zekktris.data.DevicePresence.use(appForeground, since, inCall)
        reportedUse = use
        gateway.setDeviceUse(use)
        presenceTimer?.cancel()
        presenceTimer = com.zekktris.data.DevicePresence.nextChange(appForeground, since, inCall)?.let { wait ->
            scope.launch { delay(wait); evaluatePresence() }
        }
    }

    /**
     * App returned to the foreground. Android commonly kills the socket in the
     * background with no close frame, and the heartbeat watchdog can take a
     * while to notice — so force a reconnect NOW and re-sync via REST, which is
     * independent of the socket (mirrors iOS foregroundReconnect): the open
     * conversation and the DM list converge within ~1s regardless of what the
     * socket does. A second delayed reconcile covers the race with the
     * reconnect's own resume/replay.
     */
    fun onAppForeground() {
        appForeground = true
        // Opening the app is using it: said in the reconnect's RESUME.
        noteInteraction()
        tellEnded()
        if (_state.value.phase != Phase.Ready) return
        gateway.forceReconnect()
        // A resume replays events but can't recover one that was never
        // buffered, so heal the on-screen server's voice roster directly.
        _state.value.selectedGuildId?.let { reconcileGuildVoice(it) }
        // Recency (and names/avatars) may have moved on another device.
        scope.launch { if (loadDms()) refreshShareShortcuts() }
        // The forced reconnect usually RESUMEs (RESUMED, not READY), so onReady's
        // reconcile never runs. Independently converge the state that live events
        // + resume-replay can't heal on wake:
        //  • read-states: REPLACE from server so a cross-device read CLEARS the
        //    local unread dot (the read advanced the server read-state with no
        //    live event) and @-mention badges — which never arrive from live
        //    MESSAGE_CREATE — appear/clear. Idempotent + socket-independent.
        //  • guilds: pick up joins/leaves/renames missed while suspended.
        //  • the selected guild's channels (closed-channel unread via
        //    channel.lastMessageId) + members (status dots): a fresh identify
        //    replays nothing and selectGuild won't refetch an already-cached guild.
        scope.launch {
            runCatching { api.listReadStates() }.getOrNull()?.let { rs ->
                _state.update { it.copy(readStates = rs.associateBy { s -> s.channelId }) }
            }
        }
        scope.launch {
            runCatching { api.listGuilds() }.getOrNull()?.let { g ->
                _state.update { it.copy(guilds = g) }
            }
        }
        scope.launch {
            val gid = _state.value.selectedGuildId
            _state.value.channelsByGuild.keys.toList().forEach { reloadGuildChannelsSafe(it) }
            if (gid != null) loadMembers(gid)
        }
        // Disappearing messages: the scheduler's delay doesn't run in deep
        // sleep, so anything that came due while we were away goes now.
        expiryWake.trySend(Unit)
        // A poke that came in meanwhile, in the chat that was left open.
        _state.value.chatInView?.let { lookAtPendingPoke(it, opened = false) }
        // The open DM's Zekk Pet: an event can be lost with a silently dead
        // socket, and its mood may have turned with the clock meanwhile.
        _state.value.selectedChannelId?.let { refreshDmPet(it) }
        // Guaranteed floor: pull the LATEST window for the open chat and merge
        // it, so a message that arrived while suspended can NEVER leave the open
        // conversation stale after a resume — even if the after-cursor sync
        // races or misses. Once now, once after the socket has settled. Each
        // then acks the chat the user is back to reading: nothing that came in
        // while we were in the background was acked (MESSAGE_CREATE, the push
        // sync and a selection that landed before the activity started all
        // skip it), and the later poll finds nothing new, so it wouldn't either.
        scope.launch {
            _state.value.selectedChannelId?.let { catchUp(it) }
        }
        scope.launch {
            delay(2_500)
            _state.value.selectedChannelId?.let { catchUp(it) }
        }
    }

    /** [changingConfigurations]: MainActivity is only being recreated
     *  (rotation, dark mode, locale, font scale) and its replacement starts at
     *  once — not put away, so nothing is reported. */
    fun onAppBackground(changingConfigurations: Boolean = false) {
        appForeground = false
        // Put away: nobody is there, at once (the socket may live on).
        if (!changingConfigurations) evaluatePresence()
    }

    /** MainActivity's app lock went up or came down. It goes up on the return
     *  to the foreground, before [onAppForeground]'s catch-up, which then
     *  waits; unlocking is when the user sees the open conversation, so it is
     *  brought up to date and acked here instead. */
    fun onAppLockChanged(locked: Boolean) {
        if (appLocked == locked) return
        appLocked = locked
        if (!locked && _state.value.phase == Phase.Ready) onChatInView()
    }

    /** The open chat can be seen again. */
    private fun onChatInView() {
        val channelId = _state.value.chatInView ?: return
        lookAtPendingPoke(channelId, opened = false)
        scope.launch {
            syncNewMessages(channelId)
            ackOpenIfUnread(channelId)
        }
    }

    /** Somebody has [channelId]'s messages before them. */
    private fun isLookedAt(channelId: String): Boolean =
        appForeground && !appLocked && _state.value.chatInView == channelId

    /** Whether a page of [channelId] may be asked for by itself. The server
     *  takes one of a direct chat for read, and the other side is told so:
     *  there it waits until somebody looks. */
    private fun mayFollow(channelId: String): Boolean =
        isLookedAt(channelId) || channelInMemory(channelId)?.isDM == false

    /** Bring the open chat up to date, now or as soon as somebody looks at it
     *  (then [syncNewMessages] does). */
    private suspend fun catchUp(channelId: String) {
        if (!mayFollow(channelId)) {
            if (channelId !in _state.value.gappedWindows) pageMissing += channelId
            return
        }
        refreshOpenChannelLatest(channelId)
        ackOpenIfUnread(channelId)
    }

    /**
     * FCM delivered a push for [channelId] while the process is alive. If that
     * conversation is open and on screen, sync it immediately and return true —
     * the caller suppresses the banner (the message paints in place instead of
     * notifying about the chat you're already reading).
     */
    fun onPushForChannel(channelId: String): Boolean {
        if (_state.value.phase != Phase.Ready) return false
        scope.launch { syncNewMessages(channelId) }
        return isLookedAt(channelId)
    }

    // ---- lifecycle ----------------------------------------------------------

    /**
     * Restore the session at launch.
     *
     * This client has NO persisted access token — only the refresh cookie
     * survives a process death — so every cold start stakes the whole session
     * on `/auth/refresh`. It used to collapse every way that call can fail into
     * `phase = Auth`: `runCatching{}.getOrNull()` swallowed a 30 s timeout, a
     * 502 mid-deploy and an offline radio exactly like a real 401, so opening
     * the app on a flaky connection was a guaranteed trip to the login screen.
     *
     * Now the three cases are distinct:
     *  • [RefreshOutcome.Success] → fetch the user and enter the app.
     *  • [RefreshOutcome.Fatal]   → 401 from `/auth/refresh` itself; the
     *    refresh token really is dead, so sign out (this is also the normal
     *    first-run path, where there is no cookie at all).
     *  • [RefreshOutcome.Transient] → keep the credentials, show "Reconnecting"
     *    and try again on an outer ladder. We never give up on our own; the
     *    user can still choose the login screen from [signInInstead].
     *
     * `getMe` failing is handled the same way: a genuinely dead refresh token
     * surfaces as Fatal (either from the call above or from the refresh that
     * `ApiClient.authorized` runs behind its 401), so anything else that gets
     * here is transient and worth another round.
     */
    fun bootstrap() {
        // The ONLY path that may end a session: /auth/refresh answered 401.
        api.onRefreshFatal = { forceSignOut() }
        api.onEncryptionNews = ::encryptionIsNews
        api.onUpdateNeeded = { update ->
            // Said once: everything that is refused for it says it again.
            if (updateSaid.compareAndSet(false, true)) updateNeeded.value = update
        }
        tellEnded()
        starting = scope.launch {
            _state.update { it.copy(phase = Phase.Loading, reconnecting = false) }
            var attempt = 0
            while (_state.value.phase == Phase.Loading) {
                val outcome = runCatching { api.refreshAccessToken() }
                    .getOrDefault(RefreshOutcome.Transient)
                if (outcome == RefreshOutcome.Fatal) return@launch // [forceSignOut] has it.
                if (outcome == RefreshOutcome.Success) {
                    val me = runCatching { api.getMe() }.getOrNull()
                    if (me != null) {
                        _state.update { it.copy(reconnecting = false) }
                        enterReady(me)
                        return@launch
                    }
                }
                // A sign-out (fatal refresh) moved us off Loading meanwhile.
                if (_state.value.phase != Phase.Loading) return@launch
                _state.update { it.copy(reconnecting = true) }
                val rung = BOOTSTRAP_RETRY_DELAYS_MS[
                    minOf(attempt, BOOTSTRAP_RETRY_DELAYS_MS.size - 1),
                ]
                attempt++
                delay(rung + kotlin.random.Random.nextLong(0, 500))
            }
        }
    }

    /** Restoring the session ([bootstrap]). */
    private var starting: kotlinx.coroutines.Job? = null

    /**
     * Abandon a stalled cold-start retry loop and show the sign-in screen: it
     * must not lead from there into the old account after all.
     *
     * Deliberately does NOT clear anything: the refresh cookie may well be
     * perfectly good and the server merely unreachable, so a later relaunch
     * (or a successful login) still works. This exists purely so an extended
     * outage can't trap the user on a spinner with no way forward.
     */
    fun signInInstead() {
        if (_state.value.phase != Phase.Loading) return
        starting?.cancel()
        _state.update { it.copy(phase = Phase.Auth, reconnecting = false) }
    }

    /**
     * Involuntary sign-out: the server told us the refresh token is revoked or
     * expired (401 from `/auth/refresh`).
     *
     * The E2EE keystore is deliberately KEPT (iOS `Session.logout` keeps its
     * keychain E2EE keys too): a session revoked from another device, or one
     * that simply aged past 30 days, shouldn't cost the user every DM password.
     * Those keys are sealed by the Android Keystore and useless without a
     * session, and gone as soon as it is somebody else's ([enterReady]). The
     * decrypted-plaintext cache is another matter and is dropped.
     */
    private fun forceSignOut() {
        scope.launch {
            if (_state.value.phase == Phase.Auth) return@launch
            api.endSession()
            forgetAccount()
            tellEnded()
        }
    }

    private var telling: kotlinx.coroutines.Job? = null

    /** Until the server knows of every session that ended here. */
    private fun tellEnded() {
        telling?.cancel()
        telling = scope.launch {
            var pause = TELL_AGAIN_MS
            while (!api.tellEnded()) {
                delay(pause)
                pause = (pause * 2).coerceAtMost(TELL_AGAIN_MAX_MS)
            }
        }
    }

    /** Nothing of this account's is left for whoever signs in next. In one go:
     *  what is sent or typed until then goes too. */
    private fun forgetAccount() {
        stopSends()
        gateway.stop()
        risenPokes.clear()
        scope.launch { voice.disconnect() }
        rings = com.zekktris.voice.CallRings(android.os.SystemClock::elapsedRealtime)
        forgetDecryptedMedia()
        clearDisappearingState()
        stopServerBar()
        botCommands.forget()
        forgetOnDevice()
        // (Push-to-talk is this device's, and is only told when it changes.)
        _state.value = AppState(phase = Phase.Auth, pttEnabled = voice.pttEnabled.value)
    }

    /** What the device keeps of an account besides the keys of its chats. */
    private fun forgetOnDevice() {
        // With the photos decrypted for them (held in memory for the system to
        // draw), and the plain ones on disk.
        push.signedOut()
        // Contact names + faces must not outlive the session in the SYSTEM
        // share sheet, which is outside the app and outside the app lock.
        clearShareShortcuts()
        // Same reasoning one step further in: a half-typed message is
        // plaintext on disk and must not be waiting for whoever signs in next.
        Drafts.clearAll(appContext)
        com.zekktris.ui.components.EmojiCatalog.forgetRecents(appContext)
        prefs.edit().remove(keptBar).apply()
    }

    private suspend fun enterReady(me: SelfUser) {
        // Whoever was here last may not have signed out themselves
        // ([forceSignOut]), or not at all ([signInInstead]).
        val last = prefs.getString(LAST_ACCOUNT, null)
        if (last != null && last != me.id) {
            e2eeStore.clearAll()
            forgetOnDevice()
        }
        prefs.edit().putString(LAST_ACCOUNT, me.id).apply()
        tellEnded()
        _state.update { it.copy(me = me, phase = Phase.Ready, authBusy = false, authError = null) }
        startServerBar(me.id)
        loadInitial()
        if (_state.value.me?.id != me.id) return // Signed out again since.
        // Decide whether anybody is here BEFORE the socket opens, so the first
        // IDENTIFY carries it (in a process woken by a push nobody is).
        evaluatePresence()
        gateway.start()
        // Now that we hold a valid session, (re)register this device for push.
        push.registerCurrentToken()
    }

    private suspend fun loadInitial() {
        // New session, nothing fetched yet: the share sheet must not treat the
        // previous account's (or the empty initial) relationship list as an
        // answer. Cleared here rather than at sign-out so it also covers a
        // restored session that never went through one.
        relationshipsLoaded = false
        locallyBlockedIds = emptySet()
        // Also after every reconnect: a list that doesn't come leaves the one
        // that is there.
        val me = _state.value.me?.id
        runCatching { api.listGuilds() }.getOrNull()?.let { guilds ->
            _state.update { if (it.me?.id == me) it.copy(guilds = guilds) else it }
        }
        loadDms()
        loadNotificationOverrides()
        loadDmNicknames()
        // Family/supervision snapshot at startup (iOS loadFamily parity) — the
        // rail's Family tile gating + minor red-dot need isMinor/restrictedHeavily,
        // and [shareShortcutsAllowed] reads its restrictions. Note that a missing
        // snapshot reads as ALLOWED (an unsupervised account has no restrictions
        // blob), so this is kicked off before the share refresh to give it a head
        // start, and the wipe in [refreshFamily] is what covers a snapshot that
        // lands after the publish and says no.
        loadFamily()
        // Relationships up front, as iOS does in start() (AppStore.swift:1009).
        // Blocked users are filtered out of the share sheet, so that list has to
        // exist before the first publish — not only after a visit to Friends.
        // Unlike the family snapshot, a missing one here is NOT treated as
        // permissive: the publish below blocks on [relationshipsLoaded] and this
        // fetch releases it.
        loadRelationships()
        // Offer these conversations as direct-share targets in the system sheet.
        refreshShareShortcuts()
        // Seed the entitlement matrix the publish-time camera clamp reads.
        // Fire-and-forget (iOS start()): the clamp falls back to the built-in
        // defaults until it lands, so nothing waits on it.
        scope.launch { getMonetization() }
    }

    /** The server is too new for this app. Whoever is signed in, or nobody. */
    val updateNeeded = MutableStateFlow<UpdateNeeded?>(null)
    private val updateSaid = java.util.concurrent.atomic.AtomicBoolean()

    /** Which chats are encrypted isn't what we have. */
    private fun encryptionIsNews() {
        dmsAge.forget()
        scope.launch { loadDms() }
    }

    /**
     * The list of chats as the server has it now; false if it can't be had. The
     * one there is stays then: an empty one would say of every chat that there
     * is no such chat, and so nothing of its encryption.
     */
    private suspend fun loadDms(): Boolean {
        val request = dmsAge.ask(gateway.connection)
        val me = _state.value.me?.id
        val presenceBefore = _state.value.presence
        val pokesBefore = _state.value.pendingPokes
        val dms = try {
            api.listDMs()
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            return false
        }
        if (me != null && _state.value.me?.id != me) return false // signed out meanwhile
        _state.update { it.copy(dms = sortDms(dmsAge.merge(request, dms, it.dms))) }
        dmsAge.answer(request)
        // A poke that landed (or was answered on another device) while the
        // socket was asleep reaches us through the list.
        hydratePendingPokes(dms, pokesBefore)
        seedPresence(dms.flatMap { it.recipients ?: emptyList() }, presenceBefore)
        registerE2EEPurgeProofsForDms()
        return true
    }

    private val dmsAge = ChatListAge()

    private fun isDmListUpToDate(): Boolean =
        dmsAge.isUpToDate(gateway.state.value == Gateway.ConnState.Connected, gateway.connection)

    /** Asks the server if need be. false: it can't be asked. */
    private suspend fun dmsAreUpToDate(): Boolean = isDmListUpToDate() || loadDms()

    private val sendLine = SendLine()

    // ---- personal DM nicknames ----------------------------------------------

    fun loadDmNicknames() {
        scope.launch {
            val map = runCatching { api.getDmNicknames() }.getOrNull() ?: return@launch
            _state.update { it.copy(dmNicknames = map) }
        }
    }

    /** The viewer's personal nickname for [userId] (non-blank), or null. */
    fun dmNickname(userId: String?): String? {
        val n = userId?.let { _state.value.dmNicknames[it] }
        return n?.takeIf { it.isNotBlank() }
    }

    /**
     * Set (non-blank) or clear (blank) the personal DM nickname for [userId].
     * Optimistic; reverts on failure. Returns null on success or an error string.
     */
    suspend fun setDmNickname(userId: String, nickname: String?): String? {
        val trimmed = nickname?.trim().orEmpty()
        val prev = _state.value.dmNicknames[userId]
        _state.update {
            val m = it.dmNicknames.toMutableMap()
            if (trimmed.isEmpty()) m.remove(userId) else m[userId] = trimmed
            it.copy(dmNicknames = m)
        }
        return try {
            if (trimmed.isEmpty()) api.clearDmNickname(userId) else api.setDmNickname(userId, trimmed)
            null
        } catch (e: kotlinx.coroutines.CancellationException) {
            // The caller's scope was cancelled (e.g. the profile sheet closed)
            // mid-write. The server may already have persisted it — DON'T revert
            // the optimistic state; just propagate the cancellation.
            throw e
        } catch (e: Exception) {
            _state.update {
                val m = it.dmNicknames.toMutableMap()
                if (prev == null) m.remove(userId) else m[userId] = prev
                it.copy(dmNicknames = m)
            }
            e.message ?: "Couldn't save nickname."
        }
    }

    // ---- bots (owner-facing management) -------------------------------------

    fun loadBots() {
        scope.launch {
            val list = runCatching { api.listBots() }.getOrNull() ?: return@launch
            _state.update { it.copy(bots = list) }
        }
    }

    /** Create a bot; returns the one-time plaintext token on success. */
    suspend fun createBot(username: String, displayName: String): Result<String> = try {
        val resp = api.createBot(username.trim(), displayName.trim())
        _state.update { it.copy(bots = it.bots + resp.bot) }
        Result.success(resp.token)
    } catch (e: Exception) {
        Result.failure(e)
    }

    /** Regenerate a bot's token; returns the new one-time token. */
    suspend fun regenerateBotToken(botId: String): Result<String> =
        runCatching { api.regenerateBotToken(botId) }

    suspend fun deleteBot(botId: String): Result<Unit> = try {
        api.deleteBot(botId)
        _state.update { it.copy(bots = it.bots.filterNot { b -> b.id == botId }) }
        Result.success(Unit)
    } catch (e: Exception) {
        Result.failure(e)
    }

    private fun replaceBot(now: com.zekktris.data.model.Bot) =
        _state.update { it.copy(bots = it.bots.map { b -> if (b.id == now.id) now else b }) }

    /** Its letters are shown again. Null once it is gone, else why it isn't. */
    suspend fun removeBotPicture(botId: String): String? = try {
        replaceBot(api.removeBotAvatar(botId))
        null
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: Exception) {
        uploadFailureReason(e)
    }

    suspend fun addBotToGuild(guildId: String, botId: String): Result<Unit> =
        runCatching { api.addBotToGuild(guildId, botId) }

    /** Set (url != null) or clear (url == null) a bot's event callback. Returns
     *  the signing secret (present only when a URL was set). */
    suspend fun setBotEventConfig(botId: String, url: String?): Result<String?> = try {
        val resp = api.setBotEventConfig(botId, url?.trim()?.takeIf { it.isNotEmpty() })
        _state.update {
            it.copy(bots = it.bots.map { b -> if (b.id == botId) b.copy(botEventUrl = resp.eventUrl) else b })
        }
        Result.success(resp.secret)
    } catch (e: Exception) {
        Result.failure(e)
    }

    // ---- auth ---------------------------------------------------------------

    fun login(email: String, password: String, code: String? = null) {
        scope.launch {
            _state.update { it.copy(authBusy = true, authError = null) }
            val r = runCatching { api.login(email, password, code) }
                .getOrElse { LoginResult.Failure("Can't reach Zekktris. Check your connection.") }
            when (r) {
                is LoginResult.Success -> enterReady(r.user)
                LoginResult.Requires2FA -> _state.update {
                    it.copy(authBusy = false, pending2FAEmail = email, pending2FAPassword = password)
                }
                is LoginResult.Failure -> _state.update { it.copy(authBusy = false, authError = r.message) }
            }
        }
    }

    fun submit2FA(code: String) {
        val email = _state.value.pending2FAEmail ?: return
        val pw = _state.value.pending2FAPassword ?: return
        login(email, pw, code)
    }

    fun cancel2FA() {
        _state.update { it.copy(pending2FAEmail = null, pending2FAPassword = null, authError = null) }
    }

    // ── Device-approval login: the REQUESTER half (this device is logged out) ─

    /**
     * Open a device-login request and poll it to a terminal outcome, handing
     * the displayable code back through [onCodeReady] as soon as it exists.
     *
     * Deliberately a plain suspend function rather than state on [AppState]:
     *
     *  - The SECRET `deviceCode` lives in a local for the life of this call and
     *    nowhere else. It is never written to [AppState] (which the whole UI
     *    tree reads), never persisted, never logged. Only `userCode` escapes.
     *  - The caller owns cancellation. Backing out of the screen cancels the
     *    coroutine, which ends the poll loop — no orphaned timer, no dangling
     *    request being collected behind the user's back.
     *
     * Returning [DeviceLoginOutcome.Approved] does NOT enter the app: the
     * screen shows which account was joined first, then calls
     * [completeDeviceLogin]. Entering here would flip the phase to Ready and
     * unmount the very screen awaiting this call, cancelling us mid-`loadInitial`.
     */
    suspend fun runDeviceLogin(
        deviceName: String? = android.os.Build.MODEL,
        onCodeReady: (com.zekktris.data.model.DeviceLoginStart) -> Unit,
    ): DeviceLoginOutcome {
        val start = try {
            api.deviceLoginStart(deviceName)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            return DeviceLoginOutcome.Failed(
                if ((e as? com.zekktris.data.ApiException)?.status == 429) {
                    "Too many login requests from this network. Try again in a few minutes."
                } else {
                    "Can't reach Zekktris. Check your connection."
                },
            )
        }
        onCodeReady(start)

        // Clamp everything the server hands us: this drives a loop, and a bad
        // or hostile value here would either hammer the api or hang the screen.
        var interval = start.interval.coerceIn(1, 60)
        val deadline = System.currentTimeMillis() +
            (start.expiresIn.coerceIn(30, 900) + GRACE_SECONDS) * 1000L
        // Consecutive "couldn't ask" answers. A handful is a flaky radio; a
        // sustained run means we're offline and the code is expiring unseen.
        var unreachable = 0

        while (System.currentTimeMillis() < deadline) {
            // Wait FIRST. Polling the instant the code appears earns a
            // `slow_down` from the server's own interval enforcement, and the
            // user cannot possibly have approved yet.
            delay(interval * 1000L)
            when (val answer = api.deviceLoginPoll(start.deviceCode)) {
                is com.zekktris.data.DeviceLoginPoll.Pending -> {
                    unreachable = 0
                    interval = answer.interval.coerceIn(1, 60)
                }
                is com.zekktris.data.DeviceLoginPoll.Approved ->
                    return DeviceLoginOutcome.Approved(answer.user)
                com.zekktris.data.DeviceLoginPoll.Denied -> return DeviceLoginOutcome.Denied
                com.zekktris.data.DeviceLoginPoll.Expired -> return DeviceLoginOutcome.Expired
                is com.zekktris.data.DeviceLoginPoll.Failed ->
                    return DeviceLoginOutcome.Failed(answer.message)
                com.zekktris.data.DeviceLoginPoll.Unavailable -> {
                    unreachable++
                    if (unreachable >= MAX_UNREACHABLE_POLLS) {
                        return DeviceLoginOutcome.Failed("Can't reach Zekktris. Check your connection.")
                    }
                }
            }
        }
        // The grant may have been approved in the last moments and be sitting
        // uncollected, but its 60s terminal TTL is nearly up and the user has
        // been staring at a dead code — treat it as expired and offer a retry.
        return DeviceLoginOutcome.Expired
    }

    /**
     * Finish a device-approval login once the user has seen whose account they
     * landed in. Runs on the store's scope so the phase flip — which unmounts
     * the calling screen — cannot cancel `loadInitial()` half-way and leave a
     * signed-in app with no guilds or DMs. Same shape as [login]'s tail.
     */
    fun completeDeviceLogin(user: SelfUser) {
        scope.launch { enterReady(user) }
    }

    // ---- passkeys (WebAuthn via CredentialManager) ---------------------------
    // [activity] must be an Activity context so the system passkey sheet presents.

    /** Sign in with a passkey. Silent no-op on user cancellation. */
    fun loginWithPasskey(activity: android.content.Context) {
        scope.launch {
            _state.update { it.copy(authBusy = true, authError = null) }
            try {
                val opt = api.passkeyLoginOptions()
                val responseJson = com.zekktris.auth.PasskeyManager.authenticate(activity, opt.options.toString())
                val user = api.passkeyLoginVerify(opt.challengeId, responseJson)
                enterReady(user)
            } catch (e: com.zekktris.auth.PasskeyCancelled) {
                _state.update { it.copy(authBusy = false) }
            } catch (e: com.zekktris.auth.PasskeyNoneAvailable) {
                _state.update { it.copy(authBusy = false, authError = "No passkey found on this device.") }
            } catch (e: Exception) {
                _state.update { it.copy(authBusy = false, authError = "Passkey sign-in failed.") }
            }
        }
    }

    suspend fun fetchPasskeys(): com.zekktris.data.model.PasskeysWrap? =
        runCatching { api.listPasskeys() }.getOrNull()

    /** Register a new passkey (password step-up required, and a [code] if the
     *  account has two-factor on). Returns null on success,
     *  a sentinel-free error string, or null on user cancellation. */
    suspend fun addPasskey(activity: android.content.Context, currentPassword: String, code: String?): String? = try {
        val opt = api.passkeyRegisterOptions()
        val responseJson = com.zekktris.auth.PasskeyManager.register(activity, opt.options.toString())
        api.passkeyRegisterVerify(opt.challengeId, responseJson, deviceName = android.os.Build.MODEL, currentPassword, code)
        null
    } catch (e: com.zekktris.auth.PasskeyCancelled) {
        null
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: Exception) {
        e.message ?: "Couldn't add passkey."
    }

    suspend fun removePasskey(id: String, currentPassword: String): String? = try {
        api.deletePasskey(id, currentPassword)
        null
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: Exception) {
        e.message ?: "Couldn't remove passkey."
    }

    fun register(email: String, username: String, displayName: String, password: String, dateOfBirth: String, code: String? = null) {
        scope.launch {
            _state.update { it.copy(authBusy = true, authError = null) }
            val r = runCatching { api.register(email, username, displayName, password, dateOfBirth, code) }
                .getOrElse { LoginResult.Failure("Can't reach Zekktris. Check your connection.") }
            when (r) {
                is LoginResult.Success -> enterReady(r.user)
                LoginResult.Requires2FA -> _state.update { it.copy(authBusy = false) }
                is LoginResult.Failure -> _state.update { it.copy(authBusy = false, authError = r.message) }
            }
        }
    }

    fun clearAuthError() = _state.update { it.copy(authError = null) }

    /** Signed out at once. The server, which may be slow or out of reach, hears
     *  of it behind that. */
    fun logout() {
        if (_state.value.phase != Phase.Ready) return
        scope.launch {
            // One still being joined counts: the server may have them in it already.
            val call = joiningVoice ?: _state.value.activeVoiceChannelId
            val stage = joiningStage.get() ?: _state.value.activeStageChannelId
            val token = api.endSession()
            // Drop all cached E2EE keys on sign-out (mirrors iOS keychain wipe).
            runCatching { e2eeStore.clearAll() }
            forgetAccount()
            if (token != null) api.leaveCalls(token, call, stage)
            tellEnded()
        }
    }

    /**
     * Route in from a tapped notification. On a cold start we may not be
     * authenticated yet, so wait until the app reaches [Phase.Ready] before
     * opening the conversation. One-shot; harmless if never reached.
     */
    fun openFromNotification(channelId: String, messageId: String? = null) {
        scope.launch {
            // Not for whoever signs in then: it was the last one's.
            if (state.first { it.phase != Phase.Loading }.phase != Phase.Ready) return@launch
            uncoverChats()
            selectChannel(channelId, jumpToMessageId = messageId, isToAnswer = messageId != null)
        }
    }

    // ---- system share sheet (Sharing Shortcuts) ------------------------------

    /** Debounces [refreshShareShortcuts]: a busy DM re-ranks on every message. */
    private var shareShortcutJob: kotlinx.coroutines.Job? = null

    /**
     * Has `GET /relationships` come back at least once THIS session?
     *
     * The blocked-peer filter in [refreshShareShortcuts] reads
     * `state.relationships`, which starts empty — so before the first successful
     * fetch, "no blocked users" and "we don't know yet" are the same value, and
     * publishing on the second one puts BLOCKED contacts in the system share
     * sheet. On a cold start those two things race: [loadInitial] kicks off the
     * fetch and arms the publish debounce back to back, and the debounce is only
     * [SHARE_SHORTCUT_DEBOUNCE_MS].
     *
     * So publishing waits for the answer instead of guessing at it, and
     * [refreshRelationships] republishes once it has one. A relationship fetch
     * that never succeeds therefore means no share targets at all this session —
     * deliberately: this is a convenience feature, and the failure direction that
     * costs a menu entry is strictly better than the one that leaks a contact the
     * user has blocked.
     */
    @Volatile
    private var relationshipsLoaded = false

    /**
     * Peers blocked from THIS device whose block the server has not yet echoed
     * back into `state.relationships`.
     *
     * Without this, "don't republish when the refresh fails" only holds until the
     * next unrelated trigger: the very next incoming DM calls
     * [refreshShareShortcuts], which filters on a relationship list that still
     * says this peer is fine — and the shortcut [blockUser] revoked comes back.
     * Unioning it into the filter makes a block stick for the session no matter
     * how long the server takes to agree.
     *
     * Erring toward over-filtering is the correct direction here: the worst case
     * is a conversation missing from a menu, versus a blocked person's name and
     * face still offered as a share target.
     */
    @Volatile
    private var locallyBlockedIds: Set<String> = emptySet()

    /** Peer ids that must never be published as share targets. */
    private fun blockedPeerIds(): Set<String> =
        _state.value.relationships.asSequence()
            .filter { it.type == "blocked" }
            .map { it.user.id }
            .toSet() + locallyBlockedIds

    /**
     * May we offer this account's conversations as share targets at all?
     * Mirrors iOS `shareSuggestionsAllowed` (AppStore.swift:1877-1882).
     *
     * Every published entry is a contact's name + face sitting in the share
     * sheet of EVERY other app on the device — outside Zekktris, and outside the
     * biometric app lock — so a supervised account that isn't allowed to DM must
     * not publish at all. An unsupervised account has no restrictions blob and
     * is always allowed.
     */
    private val shareShortcutsAllowed: Boolean
        get() {
            val f = _state.value.family ?: return true
            if (f.restrictedHeavily == true) return false
            val r = f.restrictions ?: return true
            return r.allowMessaging && r.dmPolicy != "none"
        }

    /** Latches the supervision wipe to the TRANSITION into "not allowed", so a
     *  restricted account doesn't re-run it on every DM event it receives. */
    private var shareShortcutsSuppressed = false

    /**
     * Apply [shareShortcutsAllowed]. Returns true when publishing may proceed;
     * on the way into "not allowed" it also wipes whatever is already published,
     * because supervision can be revoked long after the donations landed (a
     * parent flips a switch, the grace period lapses into restricted-heavily).
     * iOS does the same at the end of loadFamily (AppStore.swift:4347).
     */
    private fun enforceShareShortcutSupervision(): Boolean {
        if (shareShortcutsAllowed) {
            shareShortcutsSuppressed = false
            return true
        }
        if (!shareShortcutsSuppressed) {
            shareShortcutsSuppressed = true
            clearShareShortcuts()
        }
        return false
    }

    /**
     * (Re)publish the most recent 1:1 DMs as direct-share targets in the system
     * share sheet. Debounced, and a no-op when the ordering/names/avatars are
     * unchanged (see [ShareShortcuts.publish]).
     *
     * Group DMs are deliberately excluded: a Sharing Shortcut carries a single
     * [androidx.core.app.Person], and putting a whole group's members behind one
     * system-level entry is both wrong semantically and a wider name leak than
     * this feature is worth.
     */
    fun refreshShareShortcuts() {
        if (_state.value.phase != Phase.Ready) return
        // Supervision gate — and, on the transition, the retroactive wipe.
        if (!enforceShareShortcutSupervision()) return
        com.zekktris.share.ShareShortcuts.enable()
        shareShortcutJob?.cancel()
        shareShortcutJob = scope.launch {
            delay(SHARE_SHORTCUT_DEBOUNCE_MS)
            // Re-read the supervision verdict after the wait: on a cold start the
            // family snapshot is still in flight when this is first scheduled.
            // (If it landed and said no, refreshFamily has already cancelled this
            // job — this is the belt to that pair of braces.)
            if (!shareShortcutsAllowed) return@launch
            // Same shape of race, for the blocked-peer filter: an empty
            // `relationships` means "not fetched yet" just as often as it means
            // "nobody blocked", and this delay is easily shorter than the fetch.
            // Bail rather than publish an unfiltered set — the fetch republishes
            // when it lands (see [relationshipsLoaded]).
            if (!relationshipsLoaded) return@launch
            // Read the list AFTER the delay so a burst publishes once, in its
            // final order.
            val meId = _state.value.me?.id
            // A blocked peer must not stay published as a share target.
            val blocked = blockedPeerIds()
            val contacts = _state.value.dms.asSequence()
                .filter { it.type == "dm" }
                .mapNotNull { ch ->
                    val peer = ch.recipients?.firstOrNull { it.id != meId }
                        ?: ch.recipients?.firstOrNull()
                        ?: return@mapNotNull null
                    if (peer.id in blocked) return@mapNotNull null
                    com.zekktris.share.ShareShortcuts.Contact(
                        channelId = ch.id,
                        userId = peer.id,
                        // The viewer's private DM nickname wins, exactly as it
                        // does in the DM list and chat header.
                        name = dmNickname(peer.id) ?: peer.bestName,
                        avatarUrl = peer.avatarUrl,
                    )
                }
                .take(com.zekktris.share.ShareShortcuts.maxCount(appContext))
                .toList()
            com.zekktris.share.ShareShortcuts.publish(appContext, contacts)
        }
    }

    /** Revoke every published share target. Both sign-out paths call this. */
    private fun clearShareShortcuts() {
        shareShortcutJob?.cancel()
        shareShortcutJob = null
        runCatching { com.zekktris.share.ShareShortcuts.removeAll(appContext) }
    }

    /**
     * Withdraw the share targets of every currently-blocked peer.
     *
     * A republish alone is not enough: it drops them from the DYNAMIC set but
     * does not evict the system's CACHED copy of a long-lived shortcut, so the
     * blocked person's name and face can survive in the share sheet. Explicit
     * removal is the only thing that evicts it.
     *
     * Uses `removePublished`, which intersects with the persisted id set, so this
     * is a no-op (no system write, no forced republish) once the revocation has
     * happened — cheap enough to run on every relationship refresh.
     */
    private fun revokeBlockedShareShortcuts() {
        val blocked = blockedPeerIds()
        if (blocked.isEmpty()) return
        val ids = _state.value.dms
            .filter { ch -> ch.type == "dm" && ch.recipients.orEmpty().any { it.id in blocked } }
            .map { it.id }
        runCatching { com.zekktris.share.ShareShortcuts.removePublished(appContext, ids) }
    }

    /** The share on its way to a chat ([handleShare]), and its id. */
    private var shareWork: Pair<String, kotlinx.coroutines.Job>? = null

    /**
     * The system share sheet handed us a payload: for the contact the user
     * picked, or for the chat they open next when they chose the app itself
     * rather than a direct-share target.
     *
     * Like [openFromNotification] this can arrive on a cold start before the
     * session is restored, so it waits for [Phase.Ready] rather than dropping
     * the payload. If nobody is signed in it is for whoever signs in next, else
     * for nobody but the one who was here ([signInInstead]).
     */
    fun handleShare(share: PendingShare) {
        val whose = if (_state.value.phase == Phase.Auth) null else prefs.getString(LAST_ACCOUNT, null)
        shareWork?.second?.cancel()
        shareWork = share.id to scope.launch {
            val me = state.first { it.phase == Phase.Ready }.me?.id
            if (whose != null && me != whose) return@launch
            val channelId = share.channelId
            if (channelId != null) {
                // The target may have aged out of the cached list (opened on
                // another device, or the shortcut outlived a closed DM).
                if (_state.value.dms.none { it.id == channelId }) loadDms()
                if (_state.value.dms.any { it.id == channelId }) {
                    clearOverlaysForShare()
                    selectChannel(channelId)
                    _state.update { it.copy(pendingShare = share) }
                    return@launch
                }
                // Target really is gone: drop the stale shortcut and fall
                // through, so the user picks a conversation instead of losing
                // whatever they were sharing.
                runCatching { com.zekktris.share.ShareShortcuts.remove(appContext, channelId) }
            }
            clearOverlaysForShare()
            _state.update {
                it.copy(
                    selectedChannelId = null,
                    homeTab = HomeTab.Dms,
                    pendingShare = share.copy(channelId = null),
                )
            }
            android.widget.Toast.makeText(appContext, "Choose a chat to share to.", android.widget.Toast.LENGTH_LONG).show()
        }
    }

    /** The window that share [id] came in was closed, and with it goes the right
     *  to read its files. If no text box has them yet, none gets them. */
    fun dropShare(id: String) {
        if (shareWork?.first == id) shareWork?.second?.cancel()
        _state.update { if (it.pendingShare?.id == id) it.copy(pendingShare = null) else it }
    }

    /** Drop everything that lies above the chats, so what opens is on screen. */
    private fun uncoverChats() = _state.update {
        it.copy(
            showSettings = false,
            railPage = null,
            guildSettingsFor = null,
            channelPermsFor = null,
            profileUser = null,
        )
    }

    /** The list of chats, for a share that still has to find its own. */
    private fun clearOverlaysForShare() {
        uncoverChats()
        _state.update { it.copy(selectedGuildId = null) }
    }

    /** What was shared, for the text box of [channelId], once that is the chat
     *  on screen. The first to ask has it. */
    fun takePendingShare(channelId: String): PendingShare? {
        val st = _state.value
        val share = st.pendingShare?.takeIf { st.selectedChannelId == channelId && (it.channelId ?: channelId) == channelId }
        if (share != null) _state.update { it.copy(pendingShare = null) }
        return share
    }

    // ---- navigation ---------------------------------------------------------

    /**
     * Re-read who is in voice across a whole server and replace our copy.
     *
     * The voice lists under channel rows were built from VOICE_STATE_UPDATE
     * frames alone, so one dropped frame left people invisible to everyone
     * outside the call until somebody joined — whose snapshot then made them
     * all appear at once. Other servers and DM calls are left alone.
     */
    fun reconcileGuildVoice(guildId: String) {
        scope.launch {
            val states = runCatching { api.listGuildVoiceStates(guildId) }.getOrNull() ?: return@launch
            val present = states.map { it.userId }.toSet()
            _state.update { st ->
                val next = st.voiceStates
                    .filterNot { (userId, vs) -> vs.guildId == guildId && userId !in present }
                    .toMutableMap()
                for (vs in states) if (vs.channelId != null) next[vs.userId] = vs
                if (next == st.voiceStates) st else st.copy(voiceStates = next)
            }
        }
    }

    fun selectGuild(guildId: String?) = enterGuild(guildId, openChannelId = null)

    /** [openChannelId] is the chat that stays on screen: it is what led there. */
    private fun enterGuild(guildId: String?, openChannelId: String?) {
        // Heal the voice roster for the server being opened: that is exactly
        // when the user looks at who is in its voice channels.
        guildId?.let { reconcileGuildVoice(it) }
        // Switching context drops back to the list (never jumps into another chat).
        // Only wipe the custom emoji when moving to a DIFFERENT guild — re-selecting
        // the same guild must keep them so a re-entered chat doesn't flash literal
        // :name: before the re-fetch resolves.
        _state.update {
            it.copy(
                selectedGuildId = guildId, selectedChannelId = openChannelId, railPage = null,
                guildEmojis = if (guildId != it.selectedGuildId) emptyList() else it.guildEmojis,
            )
        }
        if (guildId != null) scope.launch { loadGuild(guildId) }
    }

    /** What we don't have yet of the server being opened. */
    private suspend fun loadGuild(guildId: String) {
        if (_state.value.channelsByGuild[guildId] == null) {
            reloadGuildChannelsSafe(guildId) ?: return
            loadMembers(guildId)
        }
        if (_state.value.rolesByGuild[guildId] == null) loadRoles(guildId)
        // Fetch the guild's custom emoji only when we don't already hold them
        // (best-effort; empty if none/denied).
        if (_state.value.guildEmojis.isEmpty()) {
            val emojis = runCatching { api.listGuildEmojis(guildId) }.getOrDefault(emptyList())
            if (_state.value.selectedGuildId == guildId) {
                _state.update { it.copy(guildEmojis = emojis) }
            }
        }
    }

    /** Rail: DMs bubble — home content shows the DM list. */
    fun showDMs() = _state.update {
        it.copy(selectedGuildId = null, homeTab = HomeTab.Dms, railPage = null, guildEmojis = emptyList())
    }

    /** Rail: @ bubble — home content shows Mentions. */
    fun showMentions() = _state.update {
        it.copy(selectedGuildId = null, homeTab = HomeTab.Mentions, railPage = null, guildEmojis = emptyList())
    }

    /** Open a full-screen rail overlay (Discover / Create / Join / Admin / Family). */
    fun openRailPage(page: RailPage) = _state.update { it.copy(railPage = page, inviteCode = null) }
    fun openInvite(code: String) = _state.update { it.copy(railPage = RailPage.JoinInvite, inviteCode = code) }
    fun closeRailPage() = _state.update { it.copy(railPage = null) }

    // ---- discovery / invites / create server --------------------------------

    /** Normalize a pasted invite ("https://<server>/invite/abc" → "abc"). */
    private fun cleanInviteCode(raw: String): String {
        val t = raw.trim()
        return t.substringAfterLast("/").ifBlank { t }
    }

    fun loadDiscoverable(query: String? = null, category: String? = null) {
        scope.launch {
            _state.update { it.copy(loadingDiscoverable = true) }
            val list = runCatching { api.listDiscoverable(query, category) }.getOrDefault(emptyList())
            _state.update { it.copy(discoverable = list, loadingDiscoverable = false) }
        }
    }

    fun joinDiscoverable(guildId: String) {
        scope.launch {
            runCatching { api.joinDiscoverable(guildId) }
            val guilds = runCatching { api.listGuilds() }.getOrDefault(_state.value.guilds)
            _state.update { s -> s.copy(guilds = guilds, discoverable = s.discoverable.filterNot { it.id == guildId }) }
            selectGuild(guildId)
        }
    }

    /** Look up an invite for preview (suspend so the screen can await it). */
    suspend fun previewInvite(code: String): InvitePreview? =
        runCatching { api.previewInvite(cleanInviteCode(code)) }.getOrNull()

    /** Accept an invite; on success reloads guilds + navigates in. */
    fun joinByInvite(code: String, onDone: (Boolean) -> Unit) {
        scope.launch {
            val res = runCatching { api.acceptInvite(cleanInviteCode(code)) }.getOrNull()
            if (res != null) {
                val guilds = runCatching { api.listGuilds() }.getOrDefault(_state.value.guilds)
                _state.update { it.copy(guilds = guilds) }
                selectGuild(res.guildId)
            }
            onDone(res != null)
        }
    }

    /** Create a server; on success reloads guilds + navigates in.
     *  Optional icon/banner are uploaded to the fresh guild BEFORE the reload —
     *  mirrors iOS AppStore.createServer, so the loaded guild already carries
     *  the images. One that is refused doesn't fail the create: the server is
     *  there, and [onPictureError] gets why the picture isn't. [onDone] gets
     *  why there is no server, null if there is. */
    fun createGuild(
        name: String,
        description: String?,
        icon: ApiClient.UploadFilePart? = null,
        banner: ApiClient.UploadFilePart? = null,
        onPictureError: (String) -> Unit,
        onDone: (String?) -> Unit,
    ) {
        scope.launch {
            val result = runCatching { api.createGuild(name, description) }
            result.getOrNull()?.let { g ->
                icon?.let { file -> uploadPicture(PictureSpot(g.id, banner = false)) { file } }?.let(onPictureError)
                banner?.let { file -> uploadPicture(PictureSpot(g.id, banner = true)) { file } }?.let(onPictureError)
                val guilds = runCatching { api.listGuilds() }.getOrDefault(_state.value.guilds)
                _state.update { it.copy(guilds = guilds) }
                // A GIF can take the server a while. Whoever has gone
                // elsewhere meanwhile stays there.
                if (_state.value.railPage == RailPage.CreateServer) selectGuild(g.id)
            }
            onDone(result.exceptionOrNull()?.let { whyNot(it, "Couldn't create the server. Check your connection and try again.") })
        }
    }

    // ---- family / parental controls -----------------------------------------

    private suspend fun refreshFamily() {
        val f = runCatching { api.familyMe() }.getOrNull()
        // Keep the last good snapshot when the fetch fails, as iOS does (its
        // loadFamily `catch` leaves `family` untouched). Nulling it out would
        // read as "unsupervised" and silently re-open every supervision gate —
        // including [shareShortcutsAllowed] below.
        _state.update { it.copy(family = f ?: it.family, loadingFamily = false) }
        // Supervision can revoke DMs at any time, and anything published while
        // messaging was still allowed is sitting in the SYSTEM share sheet right
        // now. Withdraw it here (mirrors the tail of iOS `loadFamily`).
        //
        // `family` only ever changes when [refreshFamily] runs, so this is where
        // the wipe lands: at startup ([loadInitial]), on opening Parental
        // Controls, after a family mutation made from this device, and on a
        // FAMILY_* gateway event. That last trigger now includes
        // FAMILY_SUPERVISION_UPDATE — pushed to the subject after ANY write that
        // changes what they may do — so "the parent flips the switch on theirs"
        // and "the wipe runs here" are a round-trip apart rather than a cold
        // start apart. The other [enforceShareShortcutSupervision] caller
        // ([refreshShareShortcuts]) wipes on the same transition off the same
        // snapshot, so it is a second place the wipe can fire, not a second
        // clock. With the socket down it degrades to the old polled behavior:
        // an already-published set stays in the sheet until the next trigger.
        // (A failed fetch keeps the last good snapshot above, so an outage can
        // neither trigger this wipe nor silently re-open the gate.)
        enforceShareShortcutSupervision()
    }

    fun loadFamily() {
        scope.launch { _state.update { it.copy(loadingFamily = true) }; refreshFamily() }
    }

    fun familyRequestLink(username: String, onDone: (FamilyOutcome) -> Unit = {}) =
        familyWrite(onDone) { api.familyRequestLink(username.trim()) }

    fun familyRemove(otherId: String, onDone: (FamilyOutcome) -> Unit = {}) =
        familyWrite(onDone) { api.familyRemoveLink(otherId) }

    fun familyAcceptLink(parentId: String, onDone: (FamilyOutcome) -> Unit = {}) =
        familyWrite(onDone) { api.familyAcceptLink(parentId) }

    /** [FamilyOutcome.ConfirmEmailFirst] while this account's email address
     *  isn't confirmed: the child's request was addressed to it by email. */
    fun familyAcceptChild(childId: String, onDone: (FamilyOutcome) -> Unit = {}) =
        familyWrite(onDone) { api.familyAcceptChild(childId) }

    fun familyRequestParent(email: String, onDone: (FamilyOutcome) -> Unit = {}) =
        familyWrite(onDone) { api.familyRequestParent(email.trim()) }

    /** A guardian's yes or no to another one. */
    fun familyAnswerGuardian(childId: String, userId: String, allow: Boolean, onDone: (FamilyOutcome) -> Unit = {}) =
        familyWrite(onDone) { api.familyAnswerGuardian(childId, userId, allow) }

    /**
     * One family write, then a fresh summary whichever way it went (a refusal
     * can still mean the lists moved: the other side answered first). Runs on
     * the store's scope, so leaving the screen mid-request doesn't cut it
     * short; [onDone] gets how it ended, the server's reason included.
     */
    private fun familyWrite(onDone: (FamilyOutcome) -> Unit, write: suspend () -> Unit) {
        scope.launch {
            val error = try {
                write()
                null
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                e
            }
            val outcome = FamilyOutcome.of(error)
            if (outcome == FamilyOutcome.ConfirmEmailFirst) {
                // The server just said this address isn't confirmed, so
                // Settings shouldn't go on showing what an older fetch said.
                _state.update { st -> st.copy(me = st.me?.copy(emailVerified = false)) }
            }
            refreshFamily()
            onDone(outcome)
        }
    }

    /**
     * Ask the server to mail this account a fresh confirmation link. [onDone]
     * gets what to tell the person: sent, or the server's reason it wasn't.
     */
    fun resendVerificationEmail(onDone: (EmailVerification.ResendResult) -> Unit) {
        scope.launch {
            val error = try {
                api.resendVerificationEmail()
                null
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                e
            }
            onDone(EmailVerification.resendResult(error))
            // Whatever it said, look again: a refusal can mean the address was
            // confirmed meanwhile (on the web), and then "Not confirmed" goes.
            refreshEmailVerificationNow()
        }
    }

    /** Fetch whether this server wants addresses confirmed and whether ours
     *  is, for Settings' "Not confirmed". */
    fun refreshEmailVerification() {
        scope.launch { refreshEmailVerificationNow() }
    }

    private suspend fun refreshEmailVerificationNow() {
        val accountId = _state.value.me?.id ?: return
        // Server config: one answer per session is plenty.
        val required = _state.value.emailVerificationRequired
            ?: runCatching { api.emailVerificationRequired() }.getOrNull()
        val fresh = runCatching { api.getMe() }.getOrNull()
        _state.update { st ->
            val me = st.me
            // Signed out (or into another account) while this was out: none
            // of it applies to whoever is here now.
            if (me == null || me.id != accountId) return@update st
            st.copy(
                emailVerificationRequired = required ?: st.emailVerificationRequired,
                // Only the address and its state: the rest of `me` has its
                // own, livelier sources.
                me = if (fresh != null && fresh.id == me.id) {
                    me.copy(email = fresh.email ?: me.email, emailVerified = fresh.emailVerified ?: me.emailVerified)
                } else me,
            )
        }
    }

    fun loadChildRestrictions(childId: String) {
        scope.launch {
            val r = runCatching { api.childRestrictions(childId) }.getOrNull() ?: return@launch
            _state.update { it.copy(childRestrictions = it.childRestrictions + (childId to r)) }
        }
    }

    /** Optimistically apply a child's toggles, then PATCH and reconcile with the echo. */
    fun setChildRestrictions(childId: String, r: ChildRestrictions) {
        _state.update { it.copy(childRestrictions = it.childRestrictions + (childId to r)) }
        scope.launch {
            val echoed = runCatching { api.setChildRestrictions(childId, r) }.getOrNull()
            if (echoed != null) {
                _state.update { it.copy(childRestrictions = it.childRestrictions + (childId to echoed)) }
            }
        }
    }

    // ---- family child oversight (screen-local, suspend-fetch pattern) -------

    suspend fun familyWatchWords(childId: String): List<String> =
        runCatching { api.familyWatchWords(childId) }.getOrDefault(emptyList())
    suspend fun familyAddWatchWord(childId: String, word: String): List<String>? =
        runCatching { api.addWatchWord(childId, word.trim()) }.getOrNull()
    suspend fun familyRemoveWatchWord(childId: String, word: String): List<String>? =
        runCatching { api.removeWatchWord(childId, word) }.getOrNull()
    suspend fun familyChildFlags(childId: String): List<com.zekktris.data.model.FamilyFlag> =
        runCatching { api.familyChildFlags(childId) }.getOrDefault(emptyList())
    fun familyMarkFlagReviewed(flagId: String, onDone: () -> Unit = {}) {
        scope.launch { runCatching { api.markFlagReviewed(flagId) }; onDone() }
    }
    suspend fun familyChildGuilds(childId: String): List<com.zekktris.data.model.ChildGuild> =
        runCatching { api.familyChildGuilds(childId) }.getOrDefault(emptyList())
    suspend fun familySetGuildBlocked(childId: String, guildId: String, blocked: Boolean): Boolean =
        runCatching { api.familySetGuildBlocked(childId, guildId, blocked) }.isSuccess
    suspend fun familyChildFriends(childId: String): List<com.zekktris.data.model.ChildRelationship> =
        runCatching { api.familyChildFriends(childId) }.getOrDefault(emptyList())
    suspend fun familySetUserBlocked(childId: String, userId: String, blocked: Boolean): Boolean =
        runCatching { api.familySetUserBlocked(childId, userId, blocked) }.isSuccess
    suspend fun familyChildDMs(childId: String): List<com.zekktris.data.model.ChildDM> =
        runCatching { api.familyChildDMs(childId) }.getOrDefault(emptyList())
    suspend fun familyChildDMMessages(childId: String, channelId: String): List<com.zekktris.data.model.PeekMessage> =
        runCatching { api.familyChildDMMessages(childId, channelId) }.getOrDefault(emptyList())

    // ---- admin instance -----------------------------------------------------

    fun loadAdminOverview() {
        scope.launch {
            _state.update { it.copy(loadingAdmin = true) }
            val s = runCatching { api.adminStats() }.getOrNull()
            val m = runCatching { api.adminMetrics() }.getOrNull()
            _state.update { it.copy(adminStats = s, adminMetrics = m, loadingAdmin = false) }
        }
    }

    fun loadAdminUsers(query: String? = null, bannedOnly: Boolean = false) {
        scope.launch {
            val u = runCatching { api.adminUsers(query, bannedOnly) }.getOrDefault(emptyList())
            _state.update { it.copy(adminUsers = u) }
        }
    }

    fun loadAdminGuilds(query: String? = null) {
        scope.launch {
            val g = runCatching { api.adminGuilds(query) }.getOrDefault(emptyList())
            _state.update { it.copy(adminGuilds = g) }
        }
    }

    fun adminBan(userId: String, duration: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminBanUser(userId, duration) }; reload() }
    }

    /**
     * [ADMIN ONLY] Who this user exchanges 1:1 DMs with. Suspend rather than
     * fire-and-forget because the screen renders the result directly. `api` is
     * private, so screens reach it through here.
     */
    suspend fun adminUserDmPeers(userId: String) = api.adminUserDmPeers(userId)

    /**
     * Admin → Account Info. One passthrough rather than a wrapper per endpoint:
     * the page runs each call itself so it can report the SERVER's message
     * inline ("That username is taken.") instead of the fire-and-forget
     * pattern above, which swallows failures. `api` stays private.
     */
    suspend fun <T> adminCall(block: suspend com.zekktris.data.ApiClient.() -> T): T = api.block()

    /** Keep the Users list in step with what the Account Info page just did. */
    fun patchAdminUser(userId: String, transform: (com.zekktris.data.model.AdminUser) -> com.zekktris.data.model.AdminUser) {
        _state.update { st -> st.copy(adminUsers = st.adminUsers.map { if (it.id == userId) transform(it) else it }) }
    }

    fun removeAdminUser(userId: String) {
        _state.update { st -> st.copy(adminUsers = st.adminUsers.filterNot { it.id == userId }) }
    }

    fun adminUnban(userId: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminUnbanUser(userId) }; reload() }
    }

    fun adminSetRole(userId: String, role: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminSetRole(userId, role) }; reload() }
    }

    fun adminDeleteUser(userId: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminDeleteUser(userId) }; reload() }
    }

    fun adminLogoutUser(userId: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminLogoutUser(userId) }; reload() }
    }

    fun adminResetDobLock(userId: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminResetDobLock(userId) }; reload() }
    }

    fun adminGiftSubscription(userId: String, tier: String, duration: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminGiftSubscription(userId, tier, duration) }; reload() }
    }

    fun adminRemoveSubscription(userId: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminRemoveSubscription(userId) }; reload() }
    }

    fun adminDeleteGuild(guildId: String, reload: () -> Unit) {
        scope.launch { runCatching { api.adminDeleteGuild(guildId) }; reload() }
    }

    suspend fun adminActivity(): com.zekktris.data.model.AdminActivity? =
        runCatching { api.adminActivity() }.getOrNull()

    suspend fun adminPeekGuild(guildId: String): com.zekktris.data.model.PeekGuildResult? =
        runCatching { api.adminPeekGuild(guildId) }.getOrNull()
    suspend fun adminPeekMessages(channelId: String): List<com.zekktris.data.model.PeekMessage> =
        runCatching { api.adminPeekMessages(channelId) }.getOrDefault(emptyList())

    // ---- pokes / per-DM settings ---------------------------------------------

    /** Send a poke; the server's refusal (the 429 rate limit, a block, a
     *  supervision restriction) surfaces via onError. Poking back answers the
     *  poke waiting for us in that DM, so it goes at once — the server
     *  resolves it in the same step, and our other devices hear POKE_STATE. */
    fun poke(channelId: String, pokeType: String, onError: (String) -> Unit = {}) {
        scope.launch {
            runCatching { api.poke(channelId, pokeType) }
                .onSuccess { answerPendingPoke(channelId) }
                .onFailure { onError((it as? com.zekktris.data.ApiException)?.message ?: "Couldn't poke.") }
        }
    }

    /** The DM's recent pokes for the poke sheet. Listing them marks them seen
     *  on the server, which on a poke_state server includes the DM's pending
     *  poke (still pending, now seen): mirrored here at once rather than on
     *  the POKE_STATE that follows. */
    suspend fun pokeHistory(channelId: String): List<com.zekktris.data.model.PokeHistoryEntry> {
        val wrap = runCatching { api.listPokes(channelId) }.getOrNull() ?: return emptyList()
        if (_state.value.pokeStateEnabled) updatePendingPoke(channelId) { it?.let(Pokes::seen) }
        return wrap.pokes
    }

    fun dismissPokeBanner() = _state.update { it.copy(pokeBanner = null) }

    /** The list of direct messages is the page on screen. */
    @Volatile
    private var dmListShown = false

    /** The list of direct messages comes on screen, or goes. A poke shows there
     *  by itself, as its emoji on the person's picture, and nothing may lie over
     *  the list (the owner's wish): no poke banner then. */
    fun onDmList(shown: Boolean) {
        dmListShown = shown
        if (shown) dismissPokeBanner()
    }

    fun dismissAchievementBanner() = _state.update { it.copy(achievementBanner = null) }

    /** Tap the banner body: open the sender's DM. */
    fun openPokeSender() {
        val banner = _state.value.pokeBanner ?: return
        dismissPokeBanner()
        if (banner.channelId.isEmpty()) return
        uncoverChats()
        openPokeDm(banner.channelId)
    }

    /** Tap the banner's emoji chip: send the SAME variant back. */
    fun pokeBack() {
        val banner = _state.value.pokeBanner ?: return
        dismissPokeBanner()
        if (banner.channelId.isNotEmpty()) poke(banner.channelId, banner.pokeType)
    }

    /** The strip's / pending bar's Poke back: the same variant as the poke
     *  waiting in [channelId]. */
    fun pokeBack(channelId: String, onError: (String) -> Unit = {}) {
        val pending = _state.value.pendingPokes[channelId] ?: return
        poke(channelId, pending.pokeType, onError)
    }

    /**
     * A poke notification's Poke back, from [com.zekktris.push.PokeBackReceiver]
     * — possibly in a process the broadcast just woke, where nothing is loaded
     * (the request refreshes its own session, as a quick reply's does).
     * [onDone]: null once the poke went, or why it didn't.
     */
    fun pokeBackFromNotification(channelId: String, pokeType: String, onDone: (String?) -> Unit) {
        scope.launch {
            val r = runCatching { api.poke(channelId, pokeType) }
            if (r.isSuccess) answerPendingPoke(channelId)
            onDone(r.exceptionOrNull()?.let { (it as? com.zekktris.data.ApiException)?.message ?: "Couldn't poke back." })
        }
    }

    /**
     * The × on the strip / pending bar: seen it, not poking back. Gone here at
     * once; on a poke_state server the dismiss reaches our other devices
     * (POKE_STATE). An older server has no such route (false): the session
     * state was all there was. A failed request leaves it dismissed here — the
     * next DM list brings it back if the server still holds it.
     */
    fun dismissPoke(channelId: String) {
        val serverKeepsIt = _state.value.pokeStateEnabled
        updatePendingPoke(channelId) { null }
        push.clearPokeNotification(channelId)
        if (serverKeepsIt) scope.launch { runCatching { api.dismissPoke(channelId) } }
    }

    /** Open the DM a poke came from (a strip row, the Mentions section, the
     *  banner). A DM this device hasn't loaded (closed here, or new) is
     *  opened through its poker, the way the friends list opens one. */
    fun openPokeDm(channelId: String) {
        val st = _state.value
        val known = st.dms.any { it.id == channelId }
        val initiator = st.pendingPokes[channelId]?.initiatorId?.takeIf { it.isNotEmpty() }
        // One of Mentions leads back there, like a mention.
        val inMentions = st.homeTab == HomeTab.Mentions && st.selectedGuildId == null && st.selectedChannelId == null
        if (!known && initiator != null) return openDM(initiator, fromMentions = inMentions)
        selectChannel(channelId)
        if (inMentions) _state.update { it.copy(openedFromMentions = channelId) }
    }

    /** A DM whose notifications are off ('nothing'): its pokes stay off the
     *  banner, the strip and the badges (the server skips their push too). */
    fun isDmMuted(channelId: String): Boolean = channelLevel(channelId, null) == "nothing"

    /** Answered (poked back / a message from us): nothing pending there any
     *  more, and its notification goes. */
    private fun answerPendingPoke(channelId: String) {
        if (_state.value.pendingPokes.containsKey(channelId)) updatePendingPoke(channelId) { null }
        push.clearPokeNotification(channelId)
    }

    /** The pokes whose emoji has risen: once for each. */
    private val risenPokes = HashSet<String>()

    /** Their poke, unseen until now, in the chat that is on the screen: its
     *  emoji rises through it, once. */
    private fun raisePoke(channelId: String) {
        val poke = _state.value.pendingPokes[channelId] ?: return
        if (poke.seen || !isLookedAt(channelId) || !risenPokes.add(poke.id)) return
        val rising = com.zekktris.data.RisingPoke(channelId, poke.id, poke.emoji, poke.count, com.zekktris.data.PetMotion.now())
        _state.update { it.copy(risingPoke = rising, petShakes = it.petShakes + (channelId to rising.start)) }
        scope.launch {
            delay((com.zekktris.data.PokeBalloon.LONGEST * 1_000).toLong())
            _state.update { if (it.risingPoke == rising) it.copy(risingPoke = null) else it }
        }
    }

    /**
     * The DM is being looked at (opened, or a poke landed in it while open);
     * nothing happens while something covers it. Its emoji rises. On a
     * poke_state server that marks its pending poke seen — still pending until
     * answered — through GET …/pokes, which is also what tells our other
     * devices (POKE_STATE); only when there is something unseen, so opening a
     * DM costs no request otherwise. On an older server [opened] clears it, as
     * opening a DM always did; one that lands in the open DM is just seen.
     */
    private fun lookAtPendingPoke(channelId: String, opened: Boolean) {
        if (!isLookedAt(channelId)) return
        // "Tap to open" is done, and it would cover the bar.
        if (_state.value.pokeBanner?.channelId == channelId) dismissPokeBanner()
        raisePoke(channelId)
        val st = _state.value
        val pending = st.pendingPokes[channelId] ?: return
        if (!st.pokeStateEnabled) {
            updatePendingPoke(channelId) { if (opened) null else it?.let(Pokes::seen) }
            return
        }
        if (pending.seen) return
        updatePendingPoke(channelId) { it?.let(Pokes::seen) }
        scope.launch { runCatching { api.listPokes(channelId) } }
    }

    private fun updatePendingPoke(
        channelId: String,
        change: (com.zekktris.data.model.PendingPoke?) -> com.zekktris.data.model.PendingPoke?,
    ) {
        _state.update { st ->
            val cur = st.pendingPokes[channelId]
            val next = change(cur)
            when {
                next == cur -> st
                next == null -> st.copy(pendingPokes = st.pendingPokes - channelId)
                else -> st.copy(pendingPokes = st.pendingPokes + (channelId to next))
            }
        }
    }

    /** A DM list came back: take its pending pokes (see [Pokes.hydrate]).
     *  [before]: the map when the request left. */
    private fun hydratePendingPokes(dms: List<Channel>, before: Map<String, com.zekktris.data.model.PendingPoke>) {
        _state.update { st ->
            val auth = Pokes.authoritative(st.pokeStateEnabled, dms)
            val next = Pokes.hydrate(st.pendingPokes, before, dms, auth)
            if (next == st.pendingPokes) st else st.copy(pendingPokes = next)
        }
        // One the list brought into the DM on screen is being looked at — a
        // notification tap on a cold start opens the DM before the list is in.
        _state.value.selectedChannelId?.let { lookAtPendingPoke(it, opened = false) }
    }

    /** The DM's settings (null = request failed). Also refreshes the
     *  disappearing timer the header shows and the bounds the Disappearing
     *  Messages screen offers. */
    suspend fun getDmSettings(channelId: String): com.zekktris.data.model.DmChannelSettings? {
        val gen = dmTimerGen[channelId] ?: 0
        val s = runCatching { api.getDmSettings(channelId) }.getOrNull() ?: return null
        // A live change (or our own save) since the request left is newer.
        if ((dmTimerGen[channelId] ?: 0) == gen) setDmTimer(channelId, s.ttlSecondsAfterRead)
        val bounds = Disappearing.boundsFor(s.maxTtlSeconds)
        if (_state.value.dmTimerBounds != bounds) _state.update { it.copy(dmTimerBounds = bounds) }
        return s
    }

    /** Record a DM's disappearing timer; null / non-positive = off. */
    private fun setDmTimer(channelId: String, seconds: Int?) {
        val next = seconds?.takeIf { it > 0 }
        _state.update { st ->
            if (st.dmTimerByChannel[channelId] == next) st
            else st.copy(
                dmTimerByChannel = if (next == null) st.dmTimerByChannel - channelId
                else st.dmTimerByChannel + (channelId to next),
            )
        }
    }

    /** A live change to [channelId]'s timer: supersedes any settings GET in flight. */
    private fun noteDmTimerChange(channelId: String, seconds: Int?) {
        dmTimerGen.merge(channelId, 1, Int::plus)
        setDmTimer(channelId, seconds)
    }

    // ---- Zekk Pet ------------------------------------------------------------
    //
    // The shared pet of a 1:1 DM (never a group DM), on a server whose READY
    // has features.zekk_pet. The server decides everything (ZekkPet.kt has the
    // words); the store only keeps what it last said, per DM.

    /** Whether [channelId] is a 1:1 DM on a server with Zekk Pets. */
    private fun petsIn(channelId: String): Boolean {
        val st = _state.value
        return st.zekkPetEnabled && st.dms.any { it.id == channelId && it.type == "dm" }
    }

    /** Fetch a 1:1 DM's pet into [AppState.dmPets] (null = request failed). */
    suspend fun loadDmPet(channelId: String): com.zekktris.data.model.DmPetState? {
        val gen = dmPetGen[channelId] ?: 0
        val s = runCatching { api.getDmPet(channelId) }.getOrNull() ?: return null
        // A DM_PET_UPDATE (or our own change) since the request left is
        // newer, even on a DM's first fetch ([ZekkPet.afterFetch]).
        val keepPet = (dmPetGen[channelId] ?: 0) != gen
        _state.update { st ->
            val prev = st.dmPets[channelId]
            val next = ZekkPet.afterFetch(prev, s, keepPet)
            if (prev == next) st else st.copy(dmPets = st.dmPets + (channelId to next))
        }
        return s
    }

    /** [loadDmPet] on the store's scope, when [channelId] can have a pet: on
     *  open, on reconnect and foreground, when the streak moves, at the clock
     *  boundaries the mood turns on. */
    fun refreshDmPet(channelId: String) {
        if (petsIn(channelId)) scope.launch { loadDmPet(channelId) }
    }

    /** A DM's pet from DM_PET_UPDATE or our own change (null = no pet any
     *  more), as [ZekkPet.withPet] leaves it: an entry even for no pet. */
    private fun setDmPet(channelId: String, pet: com.zekktris.data.model.PetDTO?) {
        dmPetGen.merge(channelId, 1, Int::plus)
        _state.update { st ->
            val prev = st.dmPets[channelId]
            val next = ZekkPet.withPet(prev, pet)
            if (prev == next) st else st.copy(dmPets = st.dmPets + (channelId to next))
        }
    }

    /**
     * Invite the other person to adopt, accept their invite, decline / cancel
     * it, or rename the pet. The server's answer goes into [AppState.dmPets];
     * [onDone] gets null on success, else the reason to show. A failure
     * (409 / 404: this view was behind — the other person invited or
     * accepted first, the invite expired) resyncs first. Runs on the store's
     * scope, so closing the sheet mid-change doesn't cut it short.
     */
    fun changeDmPet(channelId: String, change: ZekkPet.Change, onDone: (String?) -> Unit = {}) {
        scope.launch {
            val gen = dmPetGen[channelId] ?: 0
            val error = try {
                val pet = when (change) {
                    ZekkPet.Change.Invite -> api.inviteDmPet(channelId)
                    ZekkPet.Change.Accept -> api.acceptDmPet(channelId)
                    ZekkPet.Change.Decline -> api.declineDmPet(channelId)
                    is ZekkPet.Change.Rename -> api.renameDmPet(channelId, change.name)
                }
                // A DM_PET_UPDATE came in meanwhile: the server publishes the
                // change's own event before it answers, and the socket keeps
                // order, so the pet from events is this change's or a newer
                // one (a send that fed it while we waited). The answer, on
                // its own connection, may be older; leave it. No event
                // (socket down, a no-op rename): the answer goes in.
                if ((dmPetGen[channelId] ?: 0) == gen) setDmPet(channelId, pet)
                // No pet any more: whether the DM may invite again (and its
                // streak) only comes with a fetch.
                if (pet == null) scope.launch { loadDmPet(channelId) }
                null
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                scope.launch { loadDmPet(channelId) }
                (e as? com.zekktris.data.ApiException)?.message ?: ZekkPet.failedMessage(change)
            }
            onDone(error)
        }
    }

    /** Hide an adopt / invite bar for the rest of the session. */
    fun dismissPetBanner(channelId: String, kind: ZekkPet.BannerKind) {
        val key = ZekkPet.bannerKey(channelId, kind)
        _state.update { if (key in it.petBannersDismissed) it else it.copy(petBannersDismissed = it.petBannersDismissed + key) }
    }

    /** One page of the shared-media gallery (newest-first; null = request
     *  failed). `kind` = "media"/"files" server-filters by content type; E2EE
     *  channels pass null (ciphertext hides the real type) and the gallery
     *  buckets by the inner `.zke` filename instead. */
    suspend fun channelAttachments(
        channelId: String,
        before: String? = null,
        kind: String? = null,
    ): List<com.zekktris.data.model.Attachment>? =
        runCatching { api.listChannelAttachments(channelId, before = before, kind = kind) }.getOrNull()

    /**
     * Set the DM's disappearing-messages timer for NEW messages (seconds, null
     * = off). The header updates at once and rolls back if the server refuses
     * it; [onDone] gets null on success, else the reason to show. Runs on the
     * store's scope, so closing the screen mid-save doesn't cut it short. The
     * notice row is the server's: it arrives as MESSAGE_CREATE, never posted
     * here.
     */
    fun setDisappearingTimer(channelId: String, seconds: Int?, onDone: (String?) -> Unit = {}) {
        val before = _state.value.dmTimerByChannel[channelId]
        val wanted = seconds?.takeIf { it > 0 }
        noteDmTimerChange(channelId, wanted)
        scope.launch {
            val error = try {
                api.setDmTtl(channelId, wanted)
                null
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                (e as? com.zekktris.data.ApiException)?.message
                    ?: "Couldn't change disappearing messages. Check your connection and try again."
            }
            if (error != null) {
                // Back to what it was, unless a live update replaced our value meanwhile.
                _state.update { st ->
                    if (st.dmTimerByChannel[channelId] != wanted) st
                    else st.copy(
                        dmTimerByChannel = if (before == null) st.dmTimerByChannel - channelId
                        else st.dmTimerByChannel + (channelId to before),
                    )
                }
            }
            onDone(error)
        }
    }

    suspend fun setNotificationPreview(channelId: String, showContent: Boolean?): Boolean =
        runCatching { api.setNotificationPreview(channelId, showContent) }.isSuccess

    /** Close (hide) a DM, then drop it from the list + deselect. */
    fun closeDm(channelId: String) {
        scope.launch {
            runCatching { api.closeDm(channelId) }
            _state.update {
                it.copy(
                    dms = it.dms.filterNot { d -> d.id == channelId },
                    selectedChannelId = if (it.selectedChannelId == channelId) null else it.selectedChannelId,
                )
            }
            // A closed conversation must stop being offered by the system share
            // sheet immediately — the long-lived shortcut would otherwise keep
            // showing that person's name and face there indefinitely.
            runCatching { com.zekktris.share.ShareShortcuts.remove(appContext, channelId) }
            refreshShareShortcuts()
        }
    }

    // ---- E2EE (shared-key DM encryption) -------------------------------------

    private fun dmById(channelId: String): Channel? =
        _state.value.dms.firstOrNull { it.id == channelId }
            ?: _state.value.channelsByGuild.values.asSequence().flatten().firstOrNull { it.id == channelId }

    /**
     * The stored key for [channelId], but ONLY while it still matches the
     * channel's CURRENT verifier (iOS `e2eeKey(for: channel)`). When the peer
     * turns encryption off and back on with a new passphrase the DM is re-keyed,
     * and the stale local key would otherwise fail every decrypt forever without
     * the UI ever re-prompting for the password. Drop it — and the plaintext
     * derived from it — so the conversation re-locks and asks. Verifier absent
     * (channel not loaded yet, e.g. an FCM-woken process) ⇒ trust the key.
     */
    private fun e2eeKeyFor(channelId: String): ByteArray? {
        val key = e2eeStore.key(channelId) ?: return null
        val expected = dmById(channelId)?.e2eeVerifier ?: return key
        if (com.zekktris.crypto.E2EE.verifier(key) != expected) {
            e2eeStore.remove(channelId)
            forgetDecryptedMedia()
            push.dropNotificationImages(channelId)
            markUnlocked(channelId, false)
            return null
        }
        return key
    }

    /** How whatever goes to [channelId] has to go: with this key, or readable
     *  (null), or not at all ([com.zekktris.crypto.NotSent]). */
    private suspend fun sendingKey(channelId: String): ByteArray? =
        com.zekktris.crypto.sendingKey({ channelInMemory(channelId) }, { e2eeKeyFor(channelId) }, ::dmsAreUpToDate)

    /** [text] the way it has to go to [channelId]. */
    private suspend fun forTheWire(channelId: String, text: String): String = seal(text, sendingKey(channelId))

    /** True when we hold this DM's key locally (can read + send encrypted). */
    fun hasE2EEKey(channelId: String): Boolean = e2eeKeyFor(channelId) != null

    /** Render a stored message for display: decrypt E2EE content when unlocked,
     *  else a lock tombstone; non-encrypted content passes through unchanged. */
    fun renderContent(channelId: String, content: String): String {
        if (!com.zekktris.crypto.E2EE.isEncrypted(content)) return content
        val key = e2eeKeyFor(channelId)
        if (key != null && com.zekktris.crypto.E2EE.isDecryptable(content)) {
            return com.zekktris.crypto.E2EE.decrypt(content, key) ?: "🔒 Couldn't decrypt"
        }
        return "🔒 Encrypted message"
    }

    private fun markUnlocked(channelId: String, unlocked: Boolean) {
        _state.update {
            it.copy(e2eeUnlocked = if (unlocked) it.e2eeUnlocked + channelId else it.e2eeUnlocked - channelId)
        }
    }

    /** Reflect stored-key state into e2eeUnlocked when a DM opens (for the UI). */
    fun refreshE2EEUnlocked(channelId: String) {
        if (hasE2EEKey(channelId)) markUnlocked(channelId, true)
        registerE2EEPurgeProofIfNeeded(channelId)
    }

    // "channelId:verifier" pairs already tried this session: a refusal (409, a
    // different proof already registered) is final; a network error retries next launch.
    private val purgeProofAttempts: MutableSet<String> = java.util.Collections.synchronizedSet(mutableSetOf())

    /**
     * A DM encrypted before purge proofs existed (or by an older client) has none on
     * the server (`e2eePurgeProofSet == false`), and until one is registered the
     * server still purges it on the public verifier alone. Register ours (first
     * registration wins) as soon as we hold the CURRENT key: on DM open, unlock,
     * every DM list load and a DM's CHANNEL_UPDATE (iOS
     * `registerE2EEPurgeProofIfNeeded`). The server's CHANNEL_UPDATE flips the flag.
     */
    private fun registerE2EEPurgeProofIfNeeded(channelId: String) {
        val ch = dmById(channelId) ?: return
        if (!ch.isE2EE || ch.e2eePurgeProofSet != false) return
        val verifier = ch.e2eeVerifier ?: return
        val key = e2eeKeyFor(channelId) ?: return
        if (!purgeProofAttempts.add("$channelId:$verifier")) return
        val proof = com.zekktris.crypto.E2EE.purgeProof(key)
        scope.launch { runCatching { api.registerDmE2EEPurgeProof(channelId, verifier, proof) } }
    }

    /** [registerE2EEPurgeProofIfNeeded] for every loaded DM, after a DM list load
     *  (a cold start can open a DM before the list is there, so dmById misses it). */
    private fun registerE2EEPurgeProofsForDms() {
        _state.value.dms.forEach { registerE2EEPurgeProofIfNeeded(it.id) }
    }

    /**
     * Fetch + decrypt an encrypted (.zke) attachment with the channel key.
     * Plaintext lives in [mediaCache] ONLY (in-memory LRU) — never on disk.
     * Null when the key isn't held, the download fails, or the blob doesn't
     * verify. Crypto runs off-main; safe to call from a LaunchedEffect.
     *
     * [onProgress]: (bytes received, length or null) while the ciphertext
     * downloads — for a determinate ring; not called on a cache hit. Called
     * on the network thread.
     */
    suspend fun decryptedAttachment(
        channelId: String,
        att: com.zekktris.data.model.Attachment,
        onProgress: (suspend (Long, Long?) -> Unit)? = null,
    ): ByteArray? {
        mediaCache.get(att.id)?.let { return it }
        val key = e2eeKeyFor(channelId) ?: return null
        val url = com.zekktris.data.Config.absoluteUrl(att.url) ?: return null
        val blob = api.fetchBytes(url, onProgress) ?: return null
        val plain = withContext(Dispatchers.Default) { com.zekktris.crypto.E2EE.decryptBytes(blob, key) }
            ?: return null
        // Don't cache stale plaintext if the key vanished while we were off-main
        // (E2EE disabled / signed out / re-keyed mid-download).
        if (e2eeKeyFor(channelId) == null) return null
        mediaCache.put(att.id, plain)
        return plain
    }

    /**
     * Fetch + decrypt the SMALL encrypted thumbnail (thumb.zke) for an
     * attachment — far fewer bytes than the full blob, used by inline rows.
     * Cached under "<id>:thumb" so it never collides with the full image.
     * Null when there's no thumbnail (older messages) — callers fall back to
     * [decryptedAttachment].
     */
    suspend fun decryptedThumbnail(channelId: String, att: com.zekktris.data.model.Attachment): ByteArray? {
        val thumbUrl = att.thumbnailUrl ?: return null
        val cacheKey = att.id + ":thumb"
        mediaCache.get(cacheKey)?.let { return it }
        val key = e2eeKeyFor(channelId) ?: return null
        val url = com.zekktris.data.Config.absoluteUrl(thumbUrl) ?: return null
        val blob = api.fetchBytes(url) ?: return null
        val plain = withContext(Dispatchers.Default) { com.zekktris.crypto.E2EE.decryptBytes(blob, key) }
            ?: return null
        if (e2eeKeyFor(channelId) == null) return null
        mediaCache.put(cacheKey, plain)
        return plain
    }

    /** Enable E2EE on a DM: derive a key from [password], register salt+verifier,
     *  and store the key. onResult(true) on success. */
    fun enableE2EE(channelId: String, password: String, onResult: (Boolean) -> Unit) {
        scope.launch {
            val salt = com.zekktris.crypto.E2EE.generateSalt()
            val key = withContext(kotlinx.coroutines.Dispatchers.Default) { com.zekktris.crypto.E2EE.deriveKey(password, salt) }
            if (key == null) { onResult(false); return@launch }
            val verifier = com.zekktris.crypto.E2EE.verifier(key)
            val purgeProof = com.zekktris.crypto.E2EE.purgeProof(key)
            val ok = runCatching { api.enableDmE2EE(channelId, salt, verifier, purgeProof) }.isSuccess
            if (ok) {
                e2eeStore.put(channelId, key)
                dmsAge.hear(channelId)
                _state.update { st ->
                    st.copy(
                        dms = st.dms.map { if (it.id == channelId) it.copy(e2eeEnabled = true, e2eeSalt = salt, e2eeVerifier = verifier) else it },
                        e2eeUnlocked = st.e2eeUnlocked + channelId,
                    )
                }
            }
            onResult(ok)
        }
    }

    /** Unlock an already-E2EE DM: derive from [password] + the channel salt and
     *  verify against the stored verifier before caching the key. */
    fun unlockE2EE(channelId: String, password: String, onResult: (Boolean) -> Unit) {
        scope.launch {
            val ch = dmById(channelId)
            val salt = ch?.e2eeSalt
            val verifier = ch?.e2eeVerifier
            if (salt == null || verifier == null) { onResult(false); return@launch }
            val key = withContext(kotlinx.coroutines.Dispatchers.Default) { com.zekktris.crypto.E2EE.deriveKey(password, salt) }
            if (key == null || com.zekktris.crypto.E2EE.verifier(key) != verifier) { onResult(false); return@launch }
            e2eeStore.put(channelId, key)
            markUnlocked(channelId, true)
            registerE2EEPurgeProofIfNeeded(channelId)
            onResult(true)
        }
    }

    /** Turn E2EE off (server purges encrypted history). Requires the key: the
     *  server checks the purge proof derived from it (the verifier is public). */
    fun disableE2EE(channelId: String, onResult: (Boolean) -> Unit) {
        scope.launch {
            val key = e2eeKeyFor(channelId)
            if (key == null) { onResult(false); return@launch }
            val verifier = com.zekktris.crypto.E2EE.verifier(key)
            val purgeProof = com.zekktris.crypto.E2EE.purgeProof(key)
            val ok = runCatching { api.disableDmE2EE(channelId, verifier, purgeProof) }.isSuccess
            if (ok) {
                e2eeStore.remove(channelId)
                // Decrypted media is plaintext derived from the (now-dropped)
                // key — it must not outlive it (a notification's photo neither).
                forgetDecryptedMedia()
                push.dropNotificationImages(channelId)
                dmsAge.hear(channelId)
                _state.update { st ->
                    st.copy(
                        dms = st.dms.map { if (it.id == channelId) it.copy(e2eeEnabled = false, e2eeSalt = null, e2eeVerifier = null) else it },
                        e2eeUnlocked = st.e2eeUnlocked - channelId,
                    )
                }
            }
            onResult(ok)
        }
    }

    fun setDmReadReceipts(enabled: Boolean) = patchProfile(
        com.zekktris.data.model.ProfilePatch(dmReadReceiptsEnabled = enabled),
    )

    // Account-level Notification / Privacy toggles — each is a partial
    // PATCH /users/@me; unset fields drop out of the JSON body. (Only the
    // toggles iOS actually exposes: no notifyReactions / allowDms controls.)
    fun setNotifyAchievements(enabled: Boolean) = patchProfile(
        com.zekktris.data.model.ProfilePatch(notifyAchievements = enabled),
    )
    fun setAchievementsPublic(enabled: Boolean) = patchProfile(
        com.zekktris.data.model.ProfilePatch(achievementsPublic = enabled),
    )
    fun setShowSubscriptionTier(enabled: Boolean) = patchProfile(
        com.zekktris.data.model.ProfilePatch(showSubscriptionTier = enabled),
    )

    /** Optimistically flip `me` then PATCH; reconcile with the server echo. */
    private fun patchProfile(patch: com.zekktris.data.model.ProfilePatch) {
        scope.launch {
            val updated = runCatching { api.updateProfile(patch) }.getOrNull()
            if (updated != null) _state.update { it.copy(me = updated) }
        }
    }

    /** Set the cosmetic avatar decoration ("none" clears it). */
    fun setAvatarDecoration(id: String) = patchProfile(com.zekktris.data.model.ProfilePatch(avatarDecoration = id))

    /** Set (or clear via blank label) the name tag pill + its color. */
    fun setNameTag(label: String, color: String?) = patchProfile(
        com.zekktris.data.model.ProfilePatch(tagLabel = label, tagColor = if (label.isBlank()) null else color),
    )

    /** Staff-only display-name shimmer color (#rrggbb to enable, null to turn
        off). Uses the explicit-null API path so "off" actually clears it. */
    fun setStaffShimmer(hex: String?) {
        scope.launch {
            val updated = runCatching { api.setStaffColor(hex) }.getOrNull()
            if (updated != null) _state.update { it.copy(me = updated) }
        }
    }

    fun setStaffGlow(on: Boolean) {
        scope.launch {
            val updated = runCatching { api.setStaffGlow(on) }.getOrNull()
            if (updated != null) _state.update { it.copy(me = updated) }
        }
    }

    /** Put the [picked] picture in [spot]. [onError] gets why it isn't there. */
    fun setPicture(spot: PictureSpot, picked: android.net.Uri, onError: (String) -> Unit) {
        scope.launch {
            _state.update { it.copy(picturesUploading = it.picturesUploading + spot) }
            val error = uploadPicture(spot) { com.zekktris.media.MediaPrep.readPicture(appContext, picked) }
            _state.update { it.copy(picturesUploading = it.picturesUploading - spot) }
            error?.let(onError)
        }
    }

    /** Null once it is in its [spot], else why it isn't: the server's own
     *  words, or what is wrong with the file. */
    private suspend fun uploadPicture(spot: PictureSpot, read: suspend () -> ApiClient.UploadFilePart): String? {
        val whose = _state.value.me?.id
        return try {
            val file = read()
            if (_state.value.me?.id != whose) return null // Nobody waits for it any more.
            if (spot.botId != null) {
                replaceBot(api.uploadBotAvatar(spot.botId, file.filename, file.mime, file.bytes))
            } else if (spot.guildId == null) {
                val send = if (spot.banner) api::uploadMyBanner else api::uploadMyAvatar
                val saved = send(file.filename, file.mime, file.bytes)
                // One that moves can take a while. The other picture may have
                // changed since, or somebody else signed in.
                _state.update { st ->
                    val me = st.me?.takeIf { it.id == saved.id } ?: return@update st
                    st.copy(me = if (spot.banner) me.copy(bannerUrl = saved.bannerUrl) else me.copy(avatarUrl = saved.avatarUrl))
                }
            } else {
                val send = if (spot.banner) api::uploadGuildBanner else api::uploadGuildIcon
                replaceGuild(send(spot.guildId, file.filename, file.mime, file.bytes))
            }
            null
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            uploadFailureReason(e)
        }
    }

    /** Save (or clear) the custom status. Blank text clears it. [onDone] gets
     *  why it isn't saved, null if it is. */
    fun setCustomStatus(text: String, emoji: String, expiresAt: String?, onDone: (String?) -> Unit = {}) {
        scope.launch {
            val result = runCatching { api.updateCustomStatus(text, emoji, expiresAt) }
            result.getOrNull()?.let { updated -> _state.update { it.copy(me = updated) } }
            onDone(result.exceptionOrNull()?.let { whyNot(it, "Couldn't save your status. Check your connection and try again.") })
        }
    }

    // ---- admin security / monetization (screen-local, iOS pattern) ----------

    // The three READS hand back the Result: a 403/500 must not be swallowed into
    // an empty list, which the Security tab would render as "nothing logged" —
    // indistinguishable from a genuinely clean instance. Sole caller is
    // ui/screens/AdminSecurityTabs.kt, which surfaces the failure.
    suspend fun adminSecurityEvents(kind: String?) = runCatching { api.adminSecurityEvents(kind) }
    suspend fun adminSecurityConfig() = runCatching { api.adminSecurityConfig() }
    suspend fun adminSecurityWords() = runCatching { api.adminSecurityWords() }
    suspend fun adminSecurityWordPreset() = runCatching { api.adminSecurityWordPreset() }

    // Mutations keep the null-on-failure shape: the caller re-renders the last
    // good list rather than clobbering it.
    suspend fun adminPatchSecurityConfig(c: com.zekktris.data.model.SecurityConfig) =
        runCatching { api.adminPatchSecurityConfig(c) }.getOrNull()
    suspend fun adminAddSecurityWord(word: String, severity: String) =
        runCatching { api.adminAddSecurityWord(word, severity) }.getOrNull()
    suspend fun adminRemoveSecurityWord(word: String) =
        runCatching { api.adminRemoveSecurityWord(word) }.getOrNull()
    suspend fun adminApplyWordPreset() = runCatching { api.adminApplyWordPreset() }.getOrNull()
    // Both also refresh the entitlement cache below, so an admin editing the
    // matrix (or any screen simply reading it) can't leave the publish-time
    // camera clamp running on a stale one. A failure leaves the last good
    // config in place: a flaky network must not change entitlement mid-session.
    suspend fun getMonetization() =
        runCatching { api.getMonetization() }.getOrNull()?.also { monetizationConfig = it }
    suspend fun putMonetization(c: com.zekktris.data.model.MonetizationConfig) =
        runCatching { api.putMonetization(c) }.getOrNull()?.also { monetizationConfig = it }

    // ---- camera-quality entitlement (iOS requiredCameraTier/cameraQualityAllowed)

    /** Last-known monetization matrix. Null = not loaded (or the fetch failed)
     *  ⇒ the built-in defaults, exactly like iOS's optional config. */
    @Volatile
    private var monetizationConfig: com.zekktris.data.model.MonetizationConfig? = null

    private fun tierRank(id: String?): Int = when (id) {
        "scout" -> 1
        "guardian" -> 2
        "legend" -> 3
        else -> 0
    }

    /** Minimum perk tier required to publish the camera at [q] per the
     *  admin-configured matrix — or the built-in defaults (1080p for everyone,
     *  2K Guardian, 4K Legend) when no config is loaded. Null = free. 720p and
     *  below are ALWAYS free (never configurable). Mirrors the Settings
     *  picker's own gate (SettingsScreen VoiceVideoTab) so the two can't drift. */
    private fun requiredCameraTier(q: String): String? {
        val cam = monetizationConfig?.camera
        val required = when (q) {
            "high" -> cam?.p1080 ?: "none"
            "k2" -> cam?.k2 ?: "guardian"
            "k4" -> cam?.k4 ?: "legend"
            else -> return null
        }
        return required.takeIf { it != "none" }
    }

    /** True when the signed-in user's tier meets the configured minimum for
     *  camera quality [q]. Wired into VoiceManager's publish-time clamp. */
    private fun cameraQualityAllowed(q: String): Boolean {
        val required = requiredCameraTier(q) ?: return true
        // A profile we haven't loaded yet is UNKNOWN, not "free": failing closed
        // on it would downgrade a tier holder whose /users/@me is merely slow
        // (or who joined a call from a push-woken process). Only a KNOWN
        // tier can fail the check.
        val me = _state.value.me ?: return true
        return tierRank(me.subscriptionTier) >= tierRank(required)
    }

    /** What a session at [rank] gets, for the Settings perk list. Screen share
     *  runs on web and desktop only; defaults match the server's. */
    fun perkLines(rank: Int): List<String> {
        val s = monetizationConfig?.stream ?: com.zekktris.data.model.MonetizationConfig().stream
        val screen = listOf("4K" to s.k4, "2K" to s.k2, "1080p" to s.p1080)
            .firstOrNull { rank >= tierRank(it.second) }?.first ?: "720p"
        val fps = if (rank >= tierRank(s.fps60 ?: "scout")) 60 else 30
        val cam = monetizationConfig?.camera
        val camera = listOf("4K" to (cam?.k4 ?: "legend"), "2K" to (cam?.k2 ?: "guardian"), "1080p" to (cam?.p1080 ?: "none"))
            .firstOrNull { rank >= tierRank(it.second) }?.first ?: "720p"
        return listOf("Screen share up to $screen at $fps fps on web & desktop", "Camera up to $camera")
    }

    // ---- profile edit -------------------------------------------------------

    /** [onDone] gets why it isn't saved, null if it is. */
    fun updateProfile(displayName: String?, bio: String?, onDone: (String?) -> Unit) {
        scope.launch {
            val result = runCatching { api.updateProfile(com.zekktris.data.model.ProfilePatch(displayName, bio)) }
            result.getOrNull()?.let { updated -> _state.update { it.copy(me = updated) } }
            onDone(result.exceptionOrNull()?.let { whyNot(it, "Couldn't save your profile. Check your connection and try again.") })
        }
    }

    /** Set the status the user picked in the status picker. Marked manual
     *  ([com.zekktris.data.model.ProfilePatch.statusPick]) so a server with
     *  multi-device presence keeps a picked Away after the last device
     *  disconnects instead of treating it as an automatic away. */
    fun setStatus(status: String) {
        scope.launch {
            val updated = runCatching {
                api.updateProfile(com.zekktris.data.model.ProfilePatch.statusPick(status))
            }.getOrNull()
            if (updated != null) _state.update { it.copy(me = updated) }
        }
    }

    fun closeChannel() {
        if (_state.value.run { selectedChannelId != null && selectedChannelId == openedFromMentions }) showMentions()
        _state.update { it.copy(selectedChannelId = null, openedFromMentions = null, risingPoke = null) }
    }

    /** MainScreen shows the page of a call, or no longer does. */
    fun onCallPage(open: Boolean) {
        _state.update { it.copy(callPageOpen = open) }
        if (!open) onChatInView()
    }

    fun openSettings() = _state.update { it.copy(showSettings = true) }
    fun closeSettings() = _state.update { it.copy(showSettings = false) }
    fun openGuildSettings(guildId: String) = _state.update { it.copy(guildSettingsFor = guildId) }
    fun closeGuildSettings() = _state.update { it.copy(guildSettingsFor = null) }
    fun openChannelPerms(channelId: String) = _state.update { it.copy(channelPermsFor = channelId) }
    fun closeChannelPerms() = _state.update { it.copy(channelPermsFor = null) }

    private suspend fun loadMembers(guildId: String) {
        val presenceBefore = _state.value.presence
        val members = runCatching { api.listMembers(guildId) }.getOrNull() ?: return
        _state.update { it.copy(membersByGuild = it.membersByGuild + (guildId to members)) }
        seedPresence(members.map { it.user }, presenceBefore)
    }

    /** Fill the presence map from REST user snapshots. The REST value is
     *  authoritative EXCEPT for a user whose live entry changed DURING the
     *  in-flight fetch — a PRESENCE_UPDATE that landed mid-request must win.
     *  [presenceBefore] is the presence map captured immediately BEFORE the
     *  network call: a user whose current entry still equals its pre-fetch value
     *  received no live delta during the fetch, so the REST value is applied —
     *  which REPAIRS a stale/missed entry (the old "live map always wins" merge
     *  pinned a single missed PRESENCE_UPDATE forever). A user whose entry
     *  changed mid-fetch keeps the live value. Mirrors iOS's diff-across-await
     *  rule. Keeps the map complete from first load so no surface has to fall
     *  back to a per-object embedded status (the online/offline split-brain). */
    private fun seedPresence(
        users: List<com.zekktris.data.model.PublicUser>,
        presenceBefore: Map<String, String> = emptyMap(),
    ) {
        if (users.isEmpty()) return
        _state.update { st ->
            val next = HashMap(st.presence)
            var changed = false
            users.forEach { u ->
                val s = u.status ?: return@forEach
                val changedDuringFetch = st.presence[u.id] != presenceBefore[u.id]
                if (!changedDuringFetch && next[u.id] != s) {
                    next[u.id] = s
                    changed = true
                }
            }
            if (changed) st.copy(presence = next) else st
        }
    }

    private suspend fun loadRoles(guildId: String) {
        val roles = runCatching { api.listRoles(guildId) }.getOrNull() ?: return
        _state.update { it.copy(rolesByGuild = it.rolesByGuild + (guildId to roles)) }
    }

    /** Public roles refresh — the member sheet re-fetches on open so a role
     *  fetch that failed on guild-select recovers without re-selecting. */
    suspend fun refreshRoles(guildId: String) = loadRoles(guildId)

    /** My full achievement catalog (earned + locked with progress). */
    suspend fun fetchMyAchievements(): List<com.zekktris.data.model.Achievement> =
        runCatching { api.myAchievements() }.getOrDefault(emptyList())

    /** Another user's public earned achievements. */
    suspend fun fetchUserAchievements(userId: String): List<com.zekktris.data.model.Achievement> =
        api.userAchievements(userId)

    private fun channelInMemory(id: String): Channel? = dmById(id) ?: threads[id]

    /** Counts the chats opened by [selectChannel]: the same one can be opened again. */
    private var openings = 0

    /** [then] gets the channel being opened: at once, or, if no list here has it
     *  (its server was never opened, the app has just started), as soon as the
     *  server has said what it is, and only while it is still open. */
    private fun withOpened(channelId: String, then: (Channel) -> Unit) {
        val opening = ++openings
        fun isStillOpen() = opening == openings && _state.value.selectedChannelId == channelId
        channelInMemory(channelId)?.let { return then(it) }
        scope.launch {
            while (isStillOpen()) {
                val knowsDms = dmsAreUpToDate()
                val found = channelInMemory(channelId) ?: runCatching { api.channel(channelId) }.getOrElse { e ->
                    // It says so of every direct chat, too.
                    if (knowsDms && isRefusal(e)) {
                        if (isStillOpen()) {
                            closeChannel()
                            tell("This channel isn't available any more.")
                        }
                        return@launch
                    }
                    null
                }
                if (found != null) {
                    if (!found.isDM) threads[found.id] = found
                    if (isStillOpen()) then(found)
                    return@launch
                }
                do delay(OPEN_CHANNEL_POLL_MS) while (!appForeground)
            }
        }
    }

    /** One of Mentions, at its message (iOS openMention). */
    fun openMention(mention: Mention) {
        selectChannel(mention.channelId, jumpToMessageId = mention.id)
        _state.update { it.copy(openedFromMentions = mention.channelId) }
    }

    /** [isToAnswer]: in a server, what is written next is a reply to
     *  [jumpToMessageId] (iOS openFromPush). A direct chat just opens. */
    fun selectChannel(channelId: String, jumpToMessageId: String? = null, isToAnswer: Boolean = false) {
        // Freeze the pre-ack read pointer as the unread boundary for the
        // "New messages" divider (iOS unreadBoundaryId) — ack() below moves it.
        val preAckPointer = _state.value.readStates[channelId]?.lastMessageId
        val chanLastMessageId = (_state.value.dms.firstOrNull { it.id == channelId }
            ?: _state.value.channelsByGuild.values.asSequence().flatten().firstOrNull { it.id == channelId })
            ?.lastMessageId
        _state.update { cur ->
            val st = openingFresh(cur, channelId)
            val boundaries = if (preAckPointer != null && chanLastMessageId != null && preAckPointer < chanLastMessageId) {
                st.unreadBoundaryByChannel + (channelId to preAckPointer)
            } else {
                st.unreadBoundaryByChannel - channelId
            }
            st.copy(
                selectedChannelId = channelId,
                openedFromMentions = st.openedFromMentions?.takeIf { it == channelId && it == st.selectedChannelId },
                pendingJumpMessageId = jumpToMessageId,
                pendingReplyPrefillId = null, // Another opening's.
                unreadBoundaryByChannel = boundaries,
                risingPoke = st.risingPoke?.takeIf { it.channelId == channelId },
            )
        }
        // Opening a conversation looks at its poke: seen, but still waiting
        // for an answer (the chat's pending bar offers one). Separate from the
        // read path: a poke creates no message, so a DM with nothing unread is
        // never acked. An older server's session-only poke is cleared, as
        // opening the DM always did.
        lookAtPendingPoke(channelId, opened = true)
        // Its server comes along, or the open one goes: the page takes its name,
        // the people, roles and emoji from there, and "back" leads there.
        withOpened(channelId) { channel ->
            if (channel.guildId != _state.value.selectedGuildId) enterGuild(channel.guildId, openChannelId = channelId)
            if (channel.isDM) _state.update { it.copy(homeTab = HomeTab.Dms) }
            if (isToAnswer && !channel.isDM) _state.update { it.copy(pendingReplyPrefillId = jumpToMessageId) }
        }
        refreshE2EEUnlocked(channelId)
        // Opening a conversation reads it — dismiss any lingering notifications.
        push.clearChannelNotifications(channelId)
        // Opening a DM is a strong recency signal for the system share sheet.
        if (_state.value.dms.any { it.id == channelId }) {
            refreshShareShortcuts()
            // Its disappearing timer, for the header (a change made while we
            // were away arrives only through this).
            scope.launch { getDmSettings(channelId) }
            // Its Zekk Pet (1:1 DMs on a server with them).
            refreshDmPet(channelId)
        }
        scope.launch {
            val fetched = topUpOpened(channelId, jumping = jumpToMessageId != null)
            // A newest message that was deleted or disappeared before this
            // device could load it is acked past, or its dot would stay.
            ack(channelId, Disappearing.pastTailAck(chanLastMessageId, fetched))
        }
    }

    /**
     * [st] about to open [channelId]. A window around an older message left
     * there ([AppState.gappedWindows]) isn't its latest page, so it isn't
     * painted from the cache — old history first, swapped for the present a
     * moment later, with the open's landing spent on the old rows: it goes,
     * with its gap, and the open loads the latest page cold. Sends still in
     * flight stay. Re-selecting the conversation already open keeps it (the
     * open's top-up puts the present in its place instead). iOS drops such a
     * window from its cache the same way (snapshotCurrentChannel).
     */
    private fun openingFresh(st: AppState, channelId: String): AppState {
        if (channelId == st.selectedChannelId || channelId !in st.gappedWindows) return st
        val sending = st.messagesByChannel[channelId].orEmpty().filter { it.id.startsWith("pending-") }
        return st.copy(
            messagesByChannel = if (sending.isEmpty()) st.messagesByChannel - channelId
            else st.messagesByChannel + (channelId to sending),
            gappedWindows = st.gappedWindows - channelId,
            heldBelowGap = st.heldBelowGap - channelId,
            // The window may have found the start of history; the latest page
            // learns its own (older paging decides from what it fetched).
            hasMoreOlderByChannel = st.hasMoreOlderByChannel - channelId,
        )
    }

    /**
     * Top up a conversation being opened. Returns the rows kept, or null
     * when the fetch failed or stood aside.
     *  - Not loaded: its latest page.
     *  - A gapped window (only the conversation already open keeps one, see
     *    [openingFresh] — a notification tap into it): the present in its
     *    place, as its "Jump to present" would. Not when [jumping]: the jump
     *    target decides where the reader lands.
     *  - Cached: paint instantly from cache, then merge the LATEST window
     *    (not the after-cursor sync), so a re-open — or a notification tap
     *    into the chat you're already in — can NEVER show the stale cache;
     *    this is the one recovery that always works. Without it, re-opening
     *    a DM showed the STALE cache until the safety-net poll fired (or
     *    never).
     */
    private suspend fun topUpOpened(channelId: String, jumping: Boolean): List<Message>? = when {
        _state.value.messagesByChannel[channelId] == null -> loadMessages(channelId)
        !jumping && channelId in _state.value.gappedWindows -> loadLatestWindow(channelId)
        else -> refreshOpenChannelLatest(channelId)
    }

    /** Open (or create) a 1:1 DM and select it. With [thenCall], immediately
     *  requests a voice call on it — the same path the DM header's call button
     *  takes (MainScreen consumes pendingVoiceChannelId, asks for the mic, then
     *  joins). Used by the friends list, which knows a user id but no channel. */
    fun openDM(recipientId: String, thenCall: Boolean = false, fromMentions: Boolean = false) {
        val from = place()
        scope.launch {
            val ch = runCatching { api.openDM(recipientId) }.getOrNull() ?: return@launch
            if (place() != from) return@launch // They have gone somewhere else since.
            _state.update {
                val (known, others) = it.dms.partition { d -> d.id == ch.id }
                val newest = Disappearing.laterId(known.firstOrNull()?.lastMessageId, ch.lastMessageId)
                it.copy(dms = listOf(ch.copy(lastMessageId = newest)) + others)
            }
            selectChannel(ch.id)
            if (fromMentions) _state.update { it.copy(openedFromMentions = ch.id) }
            if (thenCall) requestVoice(ch.id)
        }
    }

    /** Where in the app they are. */
    private fun place(): List<Any?> = _state.value.run {
        listOf(openings, selectedChannelId, selectedGuildId, homeTab, railPage, showSettings, guildSettingsFor, channelPermsFor)
    }

    /** Returns the rows kept, or null when the fetch failed: then nobody knows
     *  what is in the conversation, and the next sync asks again. */
    private suspend fun loadMessages(channelId: String): List<Message>? {
        pageMissing += channelId
        // API returns newest-first; store ascending (oldest→newest) for the chat view.
        val page = runCatching { api.listMessages(channelId, limit = 50) }.getOrElse {
            // Refused: for this reader there is nothing in it.
            if (isRefusal(it)) emptyList() else return null
        }
        val msgs = dropExpired(page.reversed())
        _state.update {
            it.copy(
                // What was sent before it came stays below it.
                messagesByChannel = it.messagesByChannel +
                    (channelId to Disappearing.replaceWithLatest(it.messagesByChannel[channelId].orEmpty(), msgs)),
                // The latest page: no gap below it, whatever window was here
                // before its rows were dropped (AppState.gappedWindows).
                gappedWindows = it.gappedWindows - channelId,
                heldBelowGap = it.heldBelowGap - channelId,
            )
        }
        tailGapped -= channelId
        pageMissing -= channelId
        return msgs
    }

    /**
     * Replace [channelId]'s gapped window ([AppState.gappedWindows]) with its
     * latest page — the list's "Jump to present", a send from the window, a
     * notification tap into it — and land the list at the bottom
     * ([AppState.presentWindowToken]: the reader's place went with the
     * window). Sends in flight stay, and so does our own row that landed below
     * the window while this was in flight ([Disappearing.replaceWithLatest]).
     * A jump that put another window in place meanwhile wins: nothing
     * changes. Returns the page kept (ascending), or null when the fetch
     * failed (the window stays, and so does its button) or was superseded.
     * iOS loadLatestWindow.
     */
    suspend fun loadLatestWindow(channelId: String): List<Message>? {
        val epoch = windowEpoch[channelId]
        _state.update { it.copy(loadingLatestChannelIds = it.loadingLatestChannelIds + channelId) }
        try {
            val page = try {
                api.listMessages(channelId, limit = 50)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                return null
            }
            if (windowEpoch[channelId] != epoch) return null
            val fetched = dropExpired(page.reversed()) // API is newest-first → ascending
            _state.update { st ->
                st.copy(
                    messagesByChannel = st.messagesByChannel +
                        (channelId to Disappearing.replaceWithLatest(st.messagesByChannel[channelId].orEmpty(), fetched)),
                    // A full page has older history behind it; the window's
                    // own answer (maybe the start of history) is gone with it.
                    hasMoreOlderByChannel = st.hasMoreOlderByChannel + (channelId to (page.size >= 50)),
                    gappedWindows = st.gappedWindows - channelId,
                    heldBelowGap = st.heldBelowGap - channelId,
                    // Landed on whenever it is the conversation on screen,
                    // even if newer paging met the present meanwhile: the
                    // rows the reader was on are gone either way.
                    presentWindowToken = if (st.selectedChannelId == channelId) {
                        st.presentWindowToken + 1
                    } else st.presentWindowToken,
                )
            }
            tailGapped -= channelId           // the loaded rows reach the tail again
            pageMissing -= channelId
            reconcilePointer(channelId, page) // advance unread pointer + recency
            return fetched
        } finally {
            _state.update { it.copy(loadingLatestChannelIds = it.loadingLatestChannelIds - channelId) }
        }
    }

    /**
     * Page NEWER history into [channelId]'s gapped window
     * ([AppState.gappedWindows]): the rows after where its gap starts, put in
     * below. ChatScreen asks as the reader nears the window's bottom; the
     * rows go in below them, so they read on from where they are. An empty
     * page means the window now meets the present: the gap closes, and the
     * poll and live messages carry on as usual. (A short page doesn't close
     * it yet, as it does on iOS: closed by the same update that put the rows
     * in, the list's follow would take a reader near the bottom straight
     * down past them. The reader's next approach to the bottom asks once more
     * and closes it without moving anything.) What a page brings is on
     * screen below the reader, as a latest window's rows are on an open, so
     * the open conversation reads it (iOS ackCaughtUpRows).
     */
    fun loadNewerMessages(channelId: String) {
        val st0 = _state.value
        val after = st0.gappedWindows[channelId] ?: return
        // The present is on its way in its place: a page for this window
        // would be dropped on arrival.
        if (channelId in st0.loadingLatestChannelIds) return
        if (!loadingNewer.add(channelId)) return
        scope.launch {
            try {
                val page = try {
                    api.listMessages(channelId, limit = NEWER_PAGE, after = after)
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (_: Exception) {
                    return@launch
                }
                // `after=` comes back oldest-first; sorted all the same (by
                // length first: the ids grew a digit once).
                val ascending = dropExpired(page.sortedWith(compareBy({ it.id.length }, { it.id })))
                var applied = false
                _state.update { st ->
                    // The window it continues is still the one loaded: not
                    // replaced (the present, another jump) and not extended by
                    // another page meanwhile.
                    applied = st.gappedWindows[channelId] == after
                    when {
                        !applied -> st
                        page.isEmpty() -> st.copy(
                            gappedWindows = st.gappedWindows - channelId,
                            heldBelowGap = st.heldBelowGap - channelId,
                        )
                        else -> {
                            var rows = st.messagesByChannel[channelId].orEmpty()
                            ascending.forEach { rows = Disappearing.upsertRow(rows, it) }
                            st.copy(
                                messagesByChannel = st.messagesByChannel + (channelId to rows),
                                // Still short of the present: the gap now
                                // starts after this page (as fetched, so a row
                                // expired here doesn't move it back).
                                gappedWindows = st.gappedWindows +
                                    (channelId to (Disappearing.newestConfirmedId(page) ?: after)),
                            )
                        }
                    }
                }
                if (!applied) return@launch
                if (page.isEmpty()) {
                    tailGapped -= channelId // the loaded rows reach the tail again
                    return@launch
                }
                reconcilePointer(channelId, ascending.asReversed())
                // Launched apart: this page's request must be over before the
                // list asks for the next (it asks as soon as these rows are
                // laid out, if the reader is still near the bottom).
                if (appForeground && _state.value.selectedChannelId == channelId) scope.launch { ack(channelId) }
            } finally {
                loadingNewer.remove(channelId)
            }
        }
    }

    /** Sending from a gapped window ([AppState.gappedWindows]): the message
     *  goes to the end of the conversation, not the end of this window, so
     *  the present comes in — concurrently: the send's own row is kept by the
     *  replace and lands at the bottom of the latest page. Discord and Slack
     *  do the same. iOS leaveGappedWindow. */
    private fun leaveGappedWindow(channelId: String) {
        val st = _state.value
        if (channelId !in st.gappedWindows || channelId in st.loadingLatestChannelIds) return
        scope.launch { loadLatestWindow(channelId) }
    }

    fun refreshMessages(channelId: String) {
        scope.launch { loadMessages(channelId) }
    }

    // ---- history pagination (iOS loadOlderMessages parity) -------------------

    /** Prepend the next older page (before the oldest confirmed id). Re-entrant
     *  calls and exhausted channels are no-ops; dedup by id so an overlap can't
     *  double-insert. A page that lands after the list was replaced is dropped
     *  and paging restarts from the new list. LazyColumn keyed items keep the
     *  scroll anchored. */
    fun loadOlderMessages(channelId: String) {
        val st = _state.value
        if (st.loadingOlderChannelIds.contains(channelId)) return
        if (st.hasMoreOlderByChannel[channelId] == false) return
        val oldest = st.messagesByChannel[channelId]?.firstOrNull { !it.id.startsWith("pending-") }?.id ?: return
        _state.update { it.copy(loadingOlderChannelIds = it.loadingOlderChannelIds + channelId) }
        scope.launch {
            val older = runCatching { api.listMessages(channelId, limit = OLDER_PAGE, before = oldest) }.getOrNull()
            val ascending = older?.let { dropExpired(it.reversed()) } // API is newest-first
            var stale = false
            _state.update { s ->
                var next = s.copy(loadingOlderChannelIds = s.loadingOlderChannelIds - channelId)
                stale = false
                if (older != null && ascending != null) {
                    val cur = next.messagesByChannel[channelId] ?: emptyList()
                    // Null when the list was replaced meanwhile: the page is
                    // dropped, and hasMore stays as the replace set it.
                    val merged = Disappearing.prependOlderPage(cur, oldest, ascending)
                    if (merged == null) {
                        stale = true
                    } else {
                        next = next.copy(
                            messagesByChannel = next.messagesByChannel + (channelId to merged),
                            hasMoreOlderByChannel = next.hasMoreOlderByChannel + (channelId to (older.size >= OLDER_PAGE)),
                        )
                    }
                }
                next
            }
            // Page again from the new list's oldest row: dropping the page
            // changed nothing the paging effect watches, so it won't.
            if (stale) loadOlderMessages(channelId)
        }
    }

    /** Consume the one-shot jump target for [channelId]'s open (mention tap /
     *  push deep-link). Returns null when there's nothing pending. */
    fun consumePendingJump(): String? {
        val id = _state.value.pendingJumpMessageId ?: return null
        _state.update { it.copy(pendingJumpMessageId = null) }
        return id
    }

    /** Consume the one-shot reply-prefill target (guild push tap). */
    fun consumePendingReplyPrefill(): String? {
        val id = _state.value.pendingReplyPrefillId ?: return null
        _state.update { it.copy(pendingReplyPrefillId = null) }
        return id
    }

    /** Load a window AROUND [messageId] and show it, for jump targets outside
     *  the loaded window (iOS `loadMessages` around: fetch). Returns true when
     *  the target is now present. */
    suspend fun loadAround(channelId: String, messageId: String): Boolean =
        aroundWindow(channelId, messageId, onlyIfFound = false) == JumpResult.Shown

    /** What [jumpToOriginal] found. */
    enum class JumpResult { Shown, Missing, Failed }

    /**
     * A tap on a reply's quote whose original isn't loaded (iOS
     * jumpToMessage): fetch a window around it BEFORE touching anything, and
     * only when the original is in it put that window in place of the rows
     * ([loadAround]'s rules) — [JumpResult.Shown]. When it's gone (deleted, or
     * past its disappearing deadline: `around` still returns its neighbours)
     * the reader stays where they are — [JumpResult.Missing]. A fetch that
     * failed (or a conversation left meanwhile) is [JumpResult.Failed].
     */
    suspend fun jumpToOriginal(channelId: String, messageId: String): JumpResult =
        aroundWindow(channelId, messageId, onlyIfFound = true)

    private suspend fun aroundWindow(channelId: String, messageId: String, onlyIfFound: Boolean): JumpResult {
        val batch = try {
            api.listMessages(channelId, limit = AROUND_PAGE, around = messageId)
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            return JumpResult.Failed
        }
        // SORT, never reverse. Only the no-cursor and `before=` forms come back
        // newest-first; the `around=` branch already returns oldest-first, so a
        // blind reverse inverts the whole transcript. iOS sorts for the same
        // reason (AppStore.swift:1836). Snowflakes grew a digit in Oct 2024, so
        // order by length first — a bare string compare comes apart across that
        // rollover.
        val window = dropExpired(batch.sortedWith(compareBy({ it.id.length }, { it.id })))
        // The fetch suspends, so the user may have switched channels meanwhile.
        // Committing anyway would swap a live conversation for a mid-history
        // slice of a different one (iOS guards the same way at AppStore.swift:1835).
        if (_state.value.selectedChannelId != channelId) return JumpResult.Failed
        val found = window.any { it.id == messageId }
        if (onlyIfFound && !found) return JumpResult.Missing
        // A window ends about 25 rows past its target, so it may stop short of
        // the newest messages: then past its last row is a gap nothing has
        // loaded (AppState.gappedWindows), starting after its newest row as
        // fetched. iOS marks its jump windows the same way.
        val gapEnd = if (Disappearing.aroundWindowReachesNewest(batch, messageId, AROUND_PAGE, knownLastMessageId(channelId))) {
            null
        } else {
            Disappearing.newestConfirmedId(batch)
        }
        // A latest page fetched before this lands mustn't replace it.
        windowEpoch.merge(channelId, 1, Int::plus)
        // REPLACE the channel's list, never merge (iOS replaces `messages` with
        // the around window). The window is a slice from the MIDDLE of history,
        // so keeping the loaded newest page alongside it leaves an unbridgeable
        // hole between the two: `before=` paging would then walk back from the
        // window's oldest row, skipping the missing span forever (newer paging
        // continues from the window's own end, [loadNewerMessages]), and the
        // transcript reads as continuous while silently jumping in time.
        // Only optimistic sends survive — dropping a
        // message the user is still sending would look like a lost send.
        _state.update { st ->
            val nonces = window.mapNotNullTo(HashSet()) { it.nonce }
            val pending = (st.messagesByChannel[channelId] ?: emptyList()).filter {
                it.id.startsWith("pending-") && (it.nonce == null || it.nonce !in nonces)
            }
            st.copy(
                messagesByChannel = st.messagesByChannel + (channelId to (window + pending)),
                // Older history behind the window when its half up to the target
                // came back full; without this a channel already paged to its
                // start stays flagged exhausted and could never page back from
                // the new window. Not the whole page's size: a target within
                // half a page of the newest comes back short, and older paging
                // then never started there (Disappearing.aroundWindowHasOlder).
                hasMoreOlderByChannel = st.hasMoreOlderByChannel +
                    (channelId to Disappearing.aroundWindowHasOlder(batch, messageId, AROUND_PAGE)),
                gappedWindows = if (gapEnd != null) st.gappedWindows + (channelId to gapEnd)
                else st.gappedWindows - channelId,
                heldBelowGap = st.heldBelowGap - channelId,
            )
        }
        // A slice from the middle of history doesn't reach the newest rows: a
        // deletion in it must not roll the unread pointer back onto it
        // ([rollBackLastMessage]'s reachTail) until a latest-window fetch tops
        // the rows up again (refreshOpenChannelLatest clears this). iOS marks
        // its jump windows the same way.
        tailGapped += channelId
        pageMissing -= channelId
        return if (found) JumpResult.Shown else JumpResult.Missing
    }

    /** Highest-position colored role → RGB int for the member's display name
     *  (mirrors iOS AppStore.memberColor / web memberDisplayColor). Null when
     *  the member has no colored role (render ink1). */
    fun memberColorRGB(guildId: String?, userId: String?): Int? {
        if (guildId == null || userId == null) return null
        val member = _state.value.membersByGuild[guildId]?.firstOrNull { it.userId == userId } ?: return null
        val roles = _state.value.rolesByGuild[guildId] ?: return null
        val ids = member.roleIds.toSet()
        return roles
            .filter { it.id in ids && it.color != 0 }
            .maxByOrNull { it.position }
            ?.color
            ?.coerceIn(0, 0xFFFFFF)
    }

    /** The newest message id this device knows of in [channelId] (its DM or
     *  guild channel's lastMessageId), or null. */
    private fun knownLastMessageId(channelId: String): String? {
        val st = _state.value
        return (st.dms.firstOrNull { it.id == channelId }
            ?: st.channelsByGuild.values.asSequence().flatten().firstOrNull { it.id == channelId })
            ?.lastMessageId
    }

    /** Pull messages newer than what we hold and merge them (no clobber, no scroll thrash). */
    private suspend fun syncNewMessages(channelId: String) {
        if (!mayFollow(channelId)) return
        // A window around an older message (AppState.gappedWindows): "newer
        // than the newest loaded" is its gap, not a catch-up. Filling it 50
        // rows a tick — each chunk followed down by a reader at the window's
        // bottom — was the chat that walked itself through history after a
        // reply or mention jump. The reader pages it in (loadNewerMessages)
        // or jumps to the present. Covers the 3 s poll, a push and a resume.
        if (channelId in _state.value.gappedWindows) return
        if (channelId in pageMissing) {
            topUpOpened(channelId, jumping = false)
            ackOpenIfUnread(channelId)
            return
        }
        val lastReal = _state.value.messagesByChannel[channelId]?.let(Disappearing::newestConfirmedId)
        val fresh = runCatching { api.listMessages(channelId, limit = 50, after = lastReal) }.getOrNull() ?: return
        if (fresh.isEmpty()) {
            // Nothing in it at all, if its page couldn't be had until now.
            _state.update {
                if (channelId in it.messagesByChannel) it
                else it.copy(messagesByChannel = it.messagesByChannel + (channelId to emptyList()))
            }
            // What came in while it couldn't be seen, and an ack that got lost.
            ackOpenIfUnread(channelId)
            return
        }
        // (Or became one while this was in flight: a jump replaced the rows.)
        if (channelId in _state.value.gappedWindows) return
        // SORT, don't reverse. The shape depends on the cursor: `after=` comes
        // back OLDEST-first, but the no-cursor form (lastReal == null, an empty
        // channel) comes back NEWEST-first — so neither a blind reverse nor a
        // blind pass-through is right for both. A blind reverse was appending
        // this batch backwards on every `after=` poll, which only stayed hidden
        // while the cursor sat at the true tail and the fetch returned nothing.
        val ordered = fresh.sortedWith(compareBy({ it.id.length }, { it.id }))
        ordered.forEach { upsertMessage(channelId, it) }
        // reconcilePointer reads the newest as batch.first(), so hand it the
        // reversed view rather than the ascending one.
        reconcilePointer(channelId, ordered.asReversed())
        // Mirror the live foreground-open ack (MESSAGE_CREATE, 2320) so the open
        // chat can't flip to unread under the user and no phantom dot forms. MUST
        // stay gated: syncNewMessages is also called for non-open channels via
        // onPushForChannel, where an unconditional ack would clear a real unread.
        if (appForeground && _state.value.selectedChannelId == channelId) ack(channelId)
    }

    /** Move a DM/channel's unread pointer + recency forward from a REST catch-up
     *  batch (poll / push-sync / foreground refresh), mirroring the live
     *  MESSAGE_CREATE reconciliation (2294-2295). `batch` is API order
     *  (newest-first). No-op when nothing genuinely newer arrived. */
    private fun reconcilePointer(channelId: String, batch: List<Message>) {
        // Zekk Pet notices don't count, as on the live path.
        val newest = batch.firstOrNull { it.id.all(Char::isDigit) && !ZekkPet.isNotice(it) }?.id ?: return
        val cur = _state.value.dms.firstOrNull { it.id == channelId }?.lastMessageId
        if (cur == null || newest > cur) {
            advanceLastMessage(channelId, newest) // self-guards monotonicity
            bumpRecency(channelId)                 // only on a genuinely newer message
        }
    }

    /** BULLETPROOF catch-up: fetch the LATEST window (exactly what re-opening
        does — the recovery that always works) and MERGE it via upsert, so a
        missed message surfaces even when the after-cursor [syncNewMessages]
        misses (slow/failed cursor fetch, socket-resume race). Merge, not
        replace → never clobbers loaded history or thrashes scroll, unless the
        window doesn't reach the cached rows (then it replaces them). Used at the
        high-stakes moments the user actually hits staleness: re-opening a
        cached conversation (incl. a notification tap) and every foreground.
        Returns the window kept (ascending), or null when the fetch failed. */
    private suspend fun refreshOpenChannelLatest(channelId: String): List<Message>? {
        // A window around an older message (AppState.gappedWindows): the
        // reader is reading it. Merged below it, the latest page would sit
        // under a hole nothing fills; replacing it would pull the reader out.
        // Its "Jump to present" — or a send — brings the present in.
        if (channelId in _state.value.gappedWindows) return null
        pageMissing += channelId
        val latest = runCatching { api.listMessages(channelId, limit = 50) }.getOrElse {
            if (isRefusal(it)) emptyList() else return null // As [loadMessages].
        }
        // (Or became one while this was in flight: a jump replaced the rows.)
        if (channelId in _state.value.gappedWindows) return null
        pageMissing -= channelId
        if (latest.isEmpty()) return latest
        // Disappeared rows are dropped BEFORE the window is computed, so a
        // cached copy inside it is pruned below like any other deletion.
        val fetched = dropExpired(latest.reversed())     // API is newest-first → ascending
        if (fetched.isEmpty()) {
            reconcilePointer(channelId, latest)
            return fetched
        }
        val fetchedIds = fetched.mapTo(HashSet()) { it.id }
        val minId = fetched.first().id                    // oldest in window
        val maxId = fetched.last().id                     // newest in window
        _state.update { st ->
            val cur = st.messagesByChannel[channelId] ?: emptyList()
            // More than a page missed: merged, the window sat above the cache
            // with a hole between that no paging reaches, and the ack after
            // this started the hidden rows' countdowns. REPLACE instead, as
            // loadAround does (sends in flight stay), so older paging walks
            // back from the window into what was missed.
            if (Disappearing.latestLeavesGap(cur, latest, 50, kept = fetched)) {
                return@update st.copy(
                    messagesByChannel = st.messagesByChannel +
                        (channelId to (fetched + cur.filter { it.id.startsWith("pending-") })),
                    hasMoreOlderByChannel = st.hasMoreOlderByChannel + (channelId to true),
                )
            }
            // Drop non-pending cached messages that fall inside the fetched window
            // [minId..maxId] but the server no longer returns → deleted while we
            // were disconnected. The latest-50 is a contiguous newest range, so any
            // still-existing server message with id >= minId is in `fetched`; an
            // in-range cached id absent from it is genuinely deleted. Pending
            // optimistic sends and history older than minId are left untouched.
            // String comparison of snowflake ids matches advanceLastMessage.
            val pruned = cur.filterNot { m ->
                !m.id.startsWith("pending-") &&
                    m.id !in fetchedIds &&
                    m.id >= minId && m.id <= maxId
            }
            val kept = pruned.mapTo(HashSet()) { it.id }
            val gone = cur.mapNotNullTo(HashSet()) { m -> m.id.takeIf { it !in kept } }
            rollBackLastMessage(
                st.copy(messagesByChannel = st.messagesByChannel + (channelId to pruned)),
                channelId, gone, pruned + fetched, reachTail = true, // the latest window is in it
            )
        }
        fetched.forEach { upsertMessage(channelId, it) }  // add in id order / overwrite
        tailGapped -= channelId                           // the loaded rows reach the tail again
        reconcilePointer(channelId, latest)               // advance unread pointer + recency
        return fetched
    }

    /**
     * Mark [channelId] read up to its newest confirmed message. Reading is what
     * starts disappearing messages' countdowns on the server, so only a
     * foreground, unlocked app acks: a push sync, a resume, a selection that
     * lands before the activity starts or a message that arrives behind the
     * app-lock screen must never mark a message seen. What a skipped ack
     * covered is acked by [catchUp], [onChatInView] or the poll if
     * the conversation is on screen then. [pastTail]: an id past the loaded rows
     * to ack instead when it is later ([Disappearing.pastTailAck]); when the
     * server refuses it, the newest loaded row is acked after all
     * ([Disappearing.ackCandidates]).
     */
    private suspend fun ack(channelId: String, pastTail: String? = null) {
        if (!canBeSeen(channelId)) return
        // The highest id, not the last row. Optimistic rows have no server id to ack.
        val newest = _state.value.messagesByChannel[channelId]?.let(Disappearing::newestConfirmedId)
        for (last in Disappearing.ackCandidates(newest, pastTail)) {
            val rs = runCatching { api.ackMessage(channelId, last) }.getOrElse {
                if (isRefusal(it)) refusedAckId[channelId] = last
                null
            } ?: continue
            lastAckedId[channelId] = last
            _state.update { it.copy(readStates = it.readStates + (channelId to rs)) }
            startCountdownsLocally(channelId, last)
            return
        }
    }

    /** Whether somebody can see [channelId]'s messages now. */
    private fun canBeSeen(channelId: String): Boolean =
        isLookedAt(channelId) && channelId !in pageMissing && !hidesTimedMessages(channelId)

    /** An encrypted chat this phone has no key for shows none of its messages:
     *  their countdowns wait for the key. Without any, reading it goes on as
     *  usual, or its dot could never be cleared here (as on iOS). */
    private fun hidesTimedMessages(channelId: String): Boolean {
        val st = _state.value
        if (dmById(channelId)?.isE2EE != true || hasE2EEKey(channelId)) return false
        return channelId in st.dmTimerByChannel || st.messagesByChannel[channelId].orEmpty()
            .any { it.expireAfterSeconds != null && (it.authorId ?: it.author?.id) != st.me?.id }
    }

    private fun isRefusal(e: Throwable) = (e as? com.zekktris.data.ApiException)?.status in listOf(403, 404)

    /**
     * Ack [channelId] if it is the open conversation and shows a message its
     * read pointer doesn't cover. For the REST catch-ups no live event acks: a
     * resume (messages that came in while we were in the background) and a
     * reconnect's READY (messages missed while the socket was down). A pointer
     * that already covers it usually means the server recorded that read, so
     * no POST is sent, unless someone else's timed message shows no countdown:
     * our own row moved the pointer without being a read (a scheduled message
     * firing, a streak warning), and that message is acked once
     * ([Disappearing.ackTarget]).
     */
    private suspend fun ackOpenIfUnread(channelId: String) {
        val st = _state.value
        if (st.selectedChannelId != channelId) return
        val rows = st.messagesByChannel[channelId] ?: return
        val target = Disappearing.ackTarget(
            rows, st.readStates[channelId]?.lastMessageId, st.me?.id, lastAckedId[channelId],
        ) { id -> synchronized(expiryDeadlines) { expiryDeadlines.containsKey(id) } }
        if (target != null && target != refusedAckId[channelId]) ack(channelId)
    }

    // ---- sending ------------------------------------------------------------

    /** [again]: the nonce of the send this repeats ([SendAgain]). */
    fun sendMessage(channelId: String, content: String, replyToId: String? = null, again: String? = null) {
        val text = content.trim()
        if (text.isEmpty()) return
        val nonce = again ?: UUID.randomUUID().toString()
        val me = _state.value.me
        val optimistic = Message(
            id = "pending-$nonce",
            channelId = channelId,
            createdAt = Instant.now().toString(),
            authorId = me?.id,
            author = me?.toPublicUser(),
            // Readable in an encrypted chat too: this row never leaves the device.
            content = text,
            replyToId = replyToId,
            nonce = nonce,
            // The server stamps the DM's timer at send; mirror the known one so
            // the timer icon shows before the echo (which replaces it by nonce).
            expireAfterSeconds = _state.value.dmTimerByChannel[channelId],
        )
        sentHere += nonce
        upsertMessage(channelId, optimistic)
        bumpRecency(channelId)
        leaveGappedWindow(channelId)
        scope.launch { post(optimistic) }
    }

    /** Sends the text of our own [row], and flips the row to FAILED (red
     *  'Failed to send' + Retry/Delete in its footer — iOS markSendFailed
     *  parity) if that doesn't work. */
    private suspend fun post(row: Message) {
        val hasToWait = sendLine.isAnyoneFor(row.channelId) ||
            dmById(row.channelId)?.isE2EE == false && !isDmListUpToDate()
        val place = if (hasToWait) sendLine.join(row.channelId) else null
        var failure: Exception? = null
        val sent = try {
            var wire = forTheWire(row.channelId, row.content)
            if (place != null) {
                sendLine.turn(place)
                wire = forTheWire(row.channelId, row.content)
            }
            // That can take a while. Nobody's words go out in the next one's name.
            if (_state.value.me?.id != row.authorId) return
            api.sendMessage(row.channelId, wire, row.nonce, row.replyToId)
        } catch (e: TooLong) {
            discardFailedSend(row.channelId, row.id)
            giveBack(row.channelId, Unsent(emptyList(), row.content, row.replyToId))
            tell(e.message)
            return
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            failure = e
            null
        } finally {
            place?.let(sendLine::leave)
        }
        if (_state.value.me?.id != row.authorId) return
        if (sent != null) onSent(row.channelId, sent)
        if (sent != null || _state.value.hasArrived(row.channelId, row.nonce!!)) {
            _state.update { it.copy(failedSendIds = it.failedSendIds - row.id) }
            return
        }
        sentHere -= row.nonce
        // (Sent, then deleted: what Retry sends is another message.)
        val failed = if (!isDeletedSince(failure)) row else {
            val next = UUID.randomUUID().toString()
            row.copy(id = "pending-$next", nonce = next)
        }
        _state.update { st ->
            val rows = st.messagesByChannel.mapValues { (id, rows) ->
                if (id != row.channelId || failed === row) rows else rows.map { if (it.id == row.id) failed else it }
            }
            st.copy(messagesByChannel = rows, failedSendIds = st.failedSendIds + failed.id)
        }
        tell(refusal(failure))
    }

    /** Why the server, or this app, wouldn't have it. Null if the server just
     *  couldn't be reached: that error's own text is for developers. */
    private fun refusal(e: Throwable?): String? =
        e?.takeIf { it is NotSent || it is com.zekktris.data.ApiException && it.code != null }?.message

    private fun tell(why: String?) {
        if (why != null) android.widget.Toast.makeText(appContext, why, android.widget.Toast.LENGTH_LONG).show()
    }

    /** The server's answer to a send of ours: the message takes its bubble's
     *  place, or, stored by an earlier try, its own. If that is beyond what is
     *  loaded, only the bubble goes ([Disappearing.isBeforeWindow]). */
    private fun onSent(channelId: String, sent: Message) {
        val st = _state.value
        val hasMoreOlder = st.hasMoreOlderByChannel[channelId] != false
        if (Disappearing.isBeforeWindow(st.messagesByChannel[channelId].orEmpty(), sent.id, hasMoreOlder)) {
            discardFailedSend(channelId, "pending-${sent.nonce}")
        } else {
            upsertMessage(channelId, sent)
        }
    }

    /** What is sent here, by nonce. Not once it has come to nothing: should it
     *  turn up after all, it comes in like anyone's, and nobody is taken to it
     *  who reads elsewhere by then. */
    private val sentHere = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    /** [row] is our own: was it sent just now, and here? Without a nonce it
     *  wasn't: a scheduled message that goes out, a call from another device.
     *  Only a pet's notice never has one. */
    fun isSentHere(row: Message): Boolean =
        row.id.startsWith("pending-") || row.nonce?.let { it in sentHere } ?: com.zekktris.data.ZekkPet.isNotice(row)

    /** What matters if one of our sends comes in with a page of the chat: its
     *  echo was lost with the connection. (Only our own rows have a nonce.) */
    private fun onOwnRows(byChannel: Map<String, List<Message>>) {
        val voiceNotes = _state.value.voiceNotes
        if (cancelledTries.isEmpty() && uploadFiles.isEmpty() && voiceNotes.isEmpty()) return
        for ((channelId, rows) in byChannel) for (row in rows) {
            if (row.nonce == null || row.id.startsWith("pending-")) continue
            if (cancelledTries.remove(row.nonce)) deleteMessage(channelId, row.id) else keepPictures(channelId, row)
            val voice = voiceNotes[channelId]
            if (voice?.recording?.nonce == row.nonce && !voice.isSending) keepVoice(channelId, null)
        }
    }

    /** Re-POST a failed optimistic message with its ORIGINAL nonce (server
     *  dedupes), mirroring iOS retrySend. */
    fun retrySend(channelId: String, pendingId: String) {
        val msg = _state.value.messagesByChannel[channelId]?.firstOrNull { it.id == pendingId } ?: return
        _state.update { it.copy(failedSendIds = it.failedSendIds - pendingId) }
        msg.nonce?.let(sentHere::add)
        scope.launch { post(msg) }
    }

    /** Drop a failed optimistic message locally (iOS discardFailed). */
    fun discardFailedSend(channelId: String, pendingId: String) {
        _state.update { st ->
            val list = st.messagesByChannel[channelId]?.filterNot { it.id == pendingId }
            st.copy(
                messagesByChannel = if (list != null) st.messagesByChannel + (channelId to list) else st.messagesByChannel,
                failedSendIds = st.failedSendIds - pendingId,
            )
        }
    }

    /** Send with attachments (multipart). The bubble goes in at once with the
     *  attachments drawn from the device — the user's own photos under a
     *  progress ring each, videos and documents as rows with a bar — and its
     *  footer says where the send is: Loading i/n (what hasn't been read yet) →
     *  Preparing → Encrypting i/n (E2EE) → Uploading NN% → Processing
     *  ([uploads]; ChatScreen's PendingUploadMedia). The server's echo replaces
     *  it by nonce, as for a text send. The bubble's × ([cancelUpload]) stops
     *  the send until the last byte is up. A send that comes to nothing gives
     *  everything back to the chat's text box ([giveBack]). [again]: the nonce
     *  of the send this repeats ([SendAgain]). */
    fun sendMessageWithFiles(
        channelId: String, content: String, replyToId: String?, files: List<PendingFile>, again: String? = null,
    ) {
        val wasE2EE = dmById(channelId)?.isE2EE == true
        val nonce = again ?: UUID.randomUUID().toString()
        val pendingId = "pending-$nonce"
        val me = _state.value.me
        val optimistic = Message(
            id = pendingId,
            channelId = channelId,
            createdAt = Instant.now().toString(),
            authorId = me?.id,
            author = me?.toPublicUser(),
            content = content.trim(),
            replyToId = replyToId,
            nonce = nonce,
            expireAfterSeconds = _state.value.dmTimerByChannel[channelId],
            // The attachments as they will land, so the real message replaces
            // the bubble without a jump. Their urls stand for the device's own
            // copy (TransferProgress.localUrl) and are never fetched; plaintext
            // names and types, even in an E2EE DM — this row never leaves the
            // device.
            attachments = files.mapIndexed { i, f ->
                com.zekktris.data.model.Attachment(
                    id = "$pendingId-$i",
                    url = com.zekktris.data.TransferProgress.localUrl(nonce, i),
                    filename = f.state.value.name,
                    contentType = f.state.value.mime,
                    size = f.part?.bytes?.size?.toLong(),
                )
            },
        )
        sentHere += nonce
        uploadFiles[pendingId] = files
        uploadTries[pendingId] = if (again == null) nonce else UUID.randomUUID().toString()
        _uploads.update { it + (pendingId to com.zekktris.data.TransferProgress.Upload()) }
        upsertMessage(channelId, optimistic)
        bumpRecency(channelId)
        leaveGappedWindow(channelId)
        // Lazy, so the work is registered before it can end (or be cancelled).
        val job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            try {
                sendAttachments(optimistic, files, wasE2EE)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                giveBack(optimistic, uploadFailureReason(e), canHaveArrived = !isDeletedSince(e))
            } finally {
                endUpload(pendingId)
            }
        }
        uploadWork[pendingId] = job
        job.start()
    }

    /** The steps of one attachment send ([sendMessageWithFiles]), each moving
     *  its upload's phase. Runs as the upload's own job, so the bubble's ×
     *  reaches whichever step it is in: a video export, the encryption, or
     *  the request. Throws if it comes to nothing ([uploadFailureReason]). */
    private suspend fun sendAttachments(row: Message, files: List<PendingFile>, wasE2EE: Boolean) {
        val pendingId = row.id
        // STEP 0 — Send doesn't have to wait until everything chosen has been
        // read: that is waited for here, with the bubble on screen.
        combine(files.map { it.state }) { it.toList() }.first { all ->
            val here = all.count { it is PendingFile.Here }
            if (here < all.size) {
                updateUpload(pendingId) {
                    it.copy(phase = com.zekktris.data.TransferProgress.Phase.Loading, step = here, steps = all.size)
                }
            }
            here == all.size || all.any { it is PendingFile.Missing }
        }
        val parts = files.mapNotNull { it.part }
        if (parts.size < files.size) {
            throw NotSent("${PendingFile.note(files) ?: "Couldn't read these attachments."} The message wasn't sent.")
        }
        updateUpload(pendingId) { it.copy(phase = com.zekktris.data.TransferProgress.Phase.Preparing) }

        // STEP 1 — shrink the media BEFORE anything else touches it, and in
        // particular BEFORE encryption. Once a blob is encrypted it is
        // opaque `application/octet-stream` to the server, which skips both
        // the WebP backstop and the nightly compression sweep, and holds no
        // key anyway — so this is the ONLY moment an E2EE photo or video
        // can be made smaller. See MediaPrep for the measured 37x gap this
        // closes. The plain path gets it too: it saves the same bytes on
        // the way UP, and the server asks clients to do it regardless.
        //
        // MediaPrep does its own dispatching (image work on Default, the
        // video export on Main for Transformer's Looper), so nothing heavy
        // runs on this Main.immediate coroutine.
        // OOM is caught rather than left to kill the process: a batch of
        // large photos or a long video can exceed the heap while preparing
        // or encrypting, and a crash loses the user's whole draft with no
        // explanation.
        val media = try {
            com.zekktris.media.MediaPrep.prepareAll(
                appContext,
                parts.map { com.zekktris.media.MediaPrep.Input(it.bytes, it.filename, it.mime) },
                // A video export's own percentage: "Preparing 42%…".
                onProgress = { f ->
                    updateUpload(pendingId) {
                        if (it.phase == com.zekktris.data.TransferProgress.Phase.Preparing) it.copy(prepared = f) else it
                    }
                },
            )
        } catch (oom: OutOfMemoryError) {
            throw NotSent("Ran out of memory preparing these attachments. Try sending fewer at once.")
        }
        com.zekktris.media.MediaPrep.logOutcome(media)

        // E2EE DM: every attachment is encrypted with the channel key before
        // anything leaves the device (.zke suffix, same iv‖ct‖tag wire as iOS/
        // web), and the caption ships as ciphertext too. By the conversation's
        // state NOW, as the steps above can take a while — but what was meant
        // for an encrypted one never goes readable.
        val e2eeKey = sendingKey(row.channelId)
        if (wasE2EE && e2eeKey == null) {
            throw NotSent("This conversation isn't encrypted any more, so your message wasn't sent.")
        }
        // Encrypt off the main thread — AES-GCM over multi-MB images plus
        // the thumbnail re-encode would jank the composer on Main.immediate.
        val prepared: List<EncryptedPart> = if (e2eeKey != null) {
            try {
                withContext(Dispatchers.Default) {
                    encryptAll(media, e2eeKey) { step, steps ->
                        updateUpload(pendingId) {
                            it.copy(phase = com.zekktris.data.TransferProgress.Phase.Encrypting, step = step, steps = steps)
                        }
                    }
                }
            } catch (oom: OutOfMemoryError) {
                throw NotSent("Ran out of memory encrypting these attachments. Try sending fewer at once.")
            }
        } else {
            // Plain uploads carry no client metadata: the server measures
            // the pixels and generates the thumbnail itself.
            media.map { EncryptedPart(ApiClient.UploadFilePart(it.filename, it.mime, it.bytes), it.bytes, null) }
        }
        val caption = seal(row.content, e2eeKey)
        // Each attachment's size as it goes up (an encrypted image with its
        // encrypted thumbnail) — what the file rows' "x of y MB" count against.
        val sizes = prepared.map { it.part.bytes.size.toLong() + (it.part.thumbBytes?.size ?: 0) }
        if (sizes.sum() > PendingFile.MAX_BYTES) {
            throw NotSent("Together these files are over ${PendingFile.MAX_MB} MB. Take one out and send again.")
        }
        updateUpload(pendingId) {
            it.copy(
                phase = com.zekktris.data.TransferProgress.Phase.Uploading,
                fileSizes = sizes,
                perFile = sizes.map { 0f },
            )
        }
        val meter = UploadMeter(pendingId)
        val sent = api.sendMessageMultipart(
            row.channelId, caption, row.nonce!!, row.replyToId, prepared.map { it.part },
            attemptId = uploadTries[pendingId],
            onProgress = { meter.onReading(it) },
        )
        // Seed the in-memory cache with the plaintext we still hold, so
        // the sender's own encrypted images render instantly with no
        // re-download + re-decrypt (iOS optimistic-preview behavior).
        // Positional: the server returns attachment rows in files order
        // (thumbnails are separate isThumbnail rows excluded from the
        // message DTO).
        if (e2eeKey != null) {
            sent.attachments.forEachIndexed { i, att ->
                prepared.getOrNull(i)?.let { p ->
                    mediaCache.put(att.id, p.plainBytes)
                    p.plainThumb?.let { mediaCache.put(att.id + ":thumb", it) }
                }
            }
        }
        onSent(row.channelId, sent)
    }

    /** The send behind bubble [row] came to nothing: the bubble goes, and what
     *  was in it is the chat's again, for another go. [why] is said wherever
     *  the user is by now (null: they stopped it themselves). */
    private fun giveBack(row: Message, why: String?, canHaveArrived: Boolean) {
        val files = uploadFiles.remove(row.id) ?: return
        sentHere -= row.nonce!!
        // Only the answer was lost: the message itself has come in.
        if (_state.value.hasArrived(row.channelId, row.nonce)) return
        discardFailedSend(row.channelId, row.id)
        files.forEach { it.wasSent = why != null }
        val again = if (canHaveArrived) SendAgain(row.nonce, row.content, files, row.replyToId) else null
        giveBack(row.channelId, Unsent(files.filterNot { it.isMissing }, row.content, row.replyToId, again))
        tell(why)
    }

    /** … to the text box of [channelId], once it is there ([takeUnsent]). */
    fun giveBack(channelId: String, back: Unsent) {
        if (_state.value.phase == Phase.Auth) return back.files.forEach { it.drop() }
        Drafts.giveBack(appContext, channelId, back.text)
        if (back.text.isNotEmpty()) Drafts.remember(appContext, channelId, back.again)
        _state.update { it.copy(unsent = it.unsent + (channelId to (it.unsent[channelId]?.plus(back) ?: back))) }
    }

    /** The server has had this send: its message has been deleted since. The
     *  same nonce would only hear that again; a new one posts it anew. */
    private fun isDeletedSince(e: Throwable?) = (e as? com.zekktris.data.ApiException)?.reason == "deleted"

    /** What [giveBack] has for the text box of [channelId], once that is the
     *  chat on screen: a page on its way out would take it along. */
    fun takeUnsent(channelId: String): Unsent? {
        val st = _state.value
        if (st.selectedChannelId != channelId) return null
        val back = st.unsent[channelId]
        val words = Drafts.takeBack(appContext, channelId)
        if (back != null) _state.update { it.copy(unsent = it.unsent - channelId) }
        val again = if (back != null) back.again else Drafts.remembered(appContext, channelId)
        if (back == null && words.isEmpty() && again == null) return null
        return Unsent(back?.files.orEmpty(), words, back?.replyToId ?: again?.replyToId, again)
    }

    /** Signing out: what is still on its way was this account's. */
    private fun stopSends() {
        val files = uploadFiles.values.flatten()
        uploadFiles.clear()
        uploadTries.clear()
        cancelledTries.clear()
        sentHere.clear()
        failedForward = null
        files.forEach { it.drop() }
        uploadWork.values.forEach { it.cancel() }
    }

    /** Move upload [pendingId] on — only while it is still in flight, so a
     *  reading that lands after the send ended can't bring it back. */
    private fun updateUpload(
        pendingId: String,
        change: (com.zekktris.data.TransferProgress.Upload) -> com.zekktris.data.TransferProgress.Upload,
    ) {
        _uploads.update { all -> all[pendingId]?.let { all + (pendingId to change(it)) } ?: all }
    }

    /** The send behind [pendingId] is over (sent, failed or cancelled). */
    private fun endUpload(pendingId: String) {
        uploadWork.remove(pendingId)
        uploadFiles.remove(pendingId)
        uploadTries.remove(pendingId)
        _uploads.update { it - pendingId }
    }

    /**
     * Readings from one upload's request, down to what the bubble can use
     * ([com.zekktris.data.TransferProgress.shouldPublish]: about ten a second,
     * in 1% steps, the end and a restart always). The body is up once every
     * byte is written: Processing then — indeterminate, and no more Cancel.
     * Called on the request's writer coroutine.
     */
    private inner class UploadMeter(private val pendingId: String) {
        private var lastFraction: Float? = null
        private var lastAtMs = 0L

        @Synchronized
        fun onReading(r: com.zekktris.data.TransferProgress.Reading) {
            val total = r.total
            val fraction = if (total != null && total > 0) (r.sent.toFloat() / total).coerceIn(0f, 1f) else 0f
            val now = android.os.SystemClock.elapsedRealtime()
            if (!com.zekktris.data.TransferProgress.shouldPublish(lastFraction, lastAtMs, fraction, now)) return
            lastFraction = fraction
            lastAtMs = now
            val done = total != null && total > 0 && r.sent >= total
            updateUpload(pendingId) {
                it.copy(
                    phase = if (done) com.zekktris.data.TransferProgress.Phase.Processing
                    else com.zekktris.data.TransferProgress.Phase.Uploading,
                    sentBytes = r.sent,
                    totalBytes = total,
                    perFile = r.perFile,
                )
            }
        }
    }

    /** The files of a sending attachment bubble, as many as it has attachments
     *  ([sendMessageWithFiles]); none for any other row. */
    fun filesOf(pendingId: String): List<PendingFile> = uploadFiles[pendingId] ?: emptyList()

    /** The server's message takes the place of a bubble of ours: its photos
     *  are the ones the bubble drew. Positional: attachments come back in the
     *  order of the files. */
    private fun keepPictures(channelId: String, sent: Message) {
        val pendingId = "pending-${sent.nonce ?: return}"
        val files = uploadFiles[pendingId]
        if (sent.id == pendingId || files?.size != sent.attachments.size) return
        val drawn = appContext.imageLoader.memoryCache ?: return
        files.zip(sent.attachments) { file, att ->
            if (com.zekktris.ui.components.isZke(att) && e2eeKeyFor(channelId) == null) return
            drawn[MemoryCache.Key(file.key)]?.let { ownPictures.put(att.id, OwnPicture(it.bitmap, STILL in it.extras)) }
        }
    }

    /** The request for the picture of [file]: the same wherever it is drawn. */
    fun pictureOf(file: PendingFile, from: Any = file.picture): ImageRequest =
        ImageRequest.Builder(appContext).data(from).memoryCacheKey(file.key).size(720).scale(Scale.FIT).build()

    /** Decodes what was chosen. Not in one line with every other picture of the
     *  app, which one that never comes to an end (a cloud's, offline) would
     *  hold up; PendingFile sees to it that there aren't too many at a time. */
    private val chosenLoader by lazy {
        appContext.imageLoader.newBuilder().bitmapFactoryMaxParallelism(Int.MAX_VALUE).build()
    }

    /** Reads what was chosen in a composer. Not in the composer's own scope:
     *  a send takes the files along when the composer goes. */
    fun readFiles(files: List<PendingFile>, onDone: () -> Unit) {
        files.forEach { file ->
            scope.launch {
                file.draw {
                    val picture = (chosenLoader.execute(pictureOf(file, it)) as? SuccessResult)?.drawable
                    // Coil doesn't keep one that moves. Every place shows its
                    // first frame, until the server's copy is there.
                    if (picture != null && picture !is BitmapDrawable) {
                        appContext.imageLoader.memoryCache?.set(
                            MemoryCache.Key(file.key), MemoryCache.Value(picture.toBitmap(), mapOf(STILL to true)),
                        )
                    }
                    picture?.run { IntSize(intrinsicWidth, intrinsicHeight) }
                }
            }
        }
        files.forEach { scope.launch { it.read() } }
        scope.launch {
            files.forEach { it.settled() }
            onDone()
        }
    }

    /**
     * The sending bubble's ×: stop that send, as after a failure but with
     * nothing to say. Refused once every byte is up
     * ([com.zekktris.data.TransferProgress.Upload.canCancel]): the server may
     * be storing the message by then. A cancel that still races the last
     * bytes has its message deleted ([cancelledTries]).
     */
    fun cancelUpload(pendingId: String) {
        if (_uploads.value[pendingId]?.canCancel != true) return
        val row = _state.value.messagesByChannel.values.asSequence().flatten().firstOrNull { it.id == pendingId } ?: return
        uploadTries[pendingId]?.let { cancelledTries += it }
        giveBack(row, why = null, canHaveArrived = false)
        uploadWork[pendingId]?.cancel()
    }

    /** What to say about a multipart send that didn't go through: the
     *  composer's files, or a new profile picture, server picture or banner. */
    private fun uploadFailureReason(e: Exception): String = when (e) {
        // Already a readable sentence: our own, or from the server's error
        // envelope (`file "clip.mp4" exceeds 100 MB limit`), or "HTTP <status>".
        is com.zekktris.data.ApiException, is NotSent -> e.message ?: "Upload failed."
        // The whole-upload limit, or a minute with no bytes moving.
        is io.ktor.client.plugins.HttpRequestTimeoutException,
        is java.net.SocketTimeoutException ->
            "The upload timed out. Try a smaller file or a stronger connection."
        // Never got a connection: offline, DNS failure, refused, or the 15 s
        // connect timeout — Ktor's ConnectTimeoutException is a
        // ConnectException, NOT a SocketTimeoutException, so the branch above
        // misses it. Their own messages are developer text carrying the API
        // URL ("Connect timeout has expired [url=…]"), and "try a smaller
        // file" is the wrong advice when no byte left the phone.
        is java.net.ConnectException,
        is java.net.UnknownHostException ->
            "Couldn't reach the server. Check your connection and try again."
        // Our own guard against plain http to an internet host. Its message is
        // already a readable sentence.
        is com.zekktris.data.CleartextPolicy.Refused -> e.message ?: "Upload failed."
        // The connection broke after it opened: a network switch, a proxy reset,
        // the server closing the socket mid-body, or a TLS failure. OkHttp's text
        // here is developer text ("Broken pipe", "unexpected end of stream on
        // https://<host>/...", "Write error: ssl=0x…"), and Ktor passes it through.
        is java.io.IOException ->
            "The connection to the server was lost. Check your connection and try again."
        else -> "Upload failed."
    }

    /** One prepared (possibly encrypted) upload part, keeping the plaintext
     *  around so the sender can seed [mediaCache] after a successful send. */
    private class EncryptedPart(
        val part: ApiClient.UploadFilePart,
        val plainBytes: ByteArray,
        val plainThumb: ByteArray?,
    )

    /**
     * Encrypt a whole prepared batch for an E2EE DM, or refuse the batch.
     *
     * A THUMBNAIL IS MANDATORY for an E2EE image. The server cannot generate
     * one — it only ever sees ciphertext — so an image shipped without one is a
     * preview-less original forever, which is exactly how 90 of the 268 E2EE
     * images on the live server ended up with no thumbnail at all. That used to
     * be best-effort and silent. Failing the send loudly is the lesser harm:
     * everything is back in the composer, so the user just retries.
     */
    private fun encryptAll(
        media: List<com.zekktris.media.MediaPrep.Prepared>,
        key: ByteArray,
        // Before each attachment: (1-based index, count) — "Encrypting 2/3…".
        onStep: (Int, Int) -> Unit = { _, _ -> },
    ): List<EncryptedPart> = media.mapIndexed { i, m ->
        onStep(i + 1, media.size)
        if (m.isImage && m.thumbnail == null) {
            throw NotSent(
                "Couldn't build a preview for ${m.filename}. Try again, or without it.",
            )
        }
        encryptUploadPart(m, key) ?: throw NotSent("Encryption failed.")
    }

    /**
     * Encrypt one already-[com.zekktris.media.MediaPrep]-prepared part for an
     * E2EE DM: bytes → iv‖ct‖tag, filename → "<name>.zke", mime →
     * octet-stream.
     *
     * The pixel dims and the 480 px preview both come from MediaPrep now,
     * rather than being measured/derived here off the raw camera-roll bytes.
     * That matters twice over: the dims describe the DOWNSCALED bytes we are
     * actually uploading (and are EXIF-corrected, so a portrait photo reserves
     * a portrait slot), and the preview is produced once for both the E2EE and
     * plain paths instead of being re-derived per call site.
     *
     * The caller has already refused to proceed if an image arrived without a
     * preview, so `thumbBytes` is null here only for non-images. Returns null
     * on any crypto failure — the caller aborts the send (never plaintext).
     */
    private fun encryptUploadPart(m: com.zekktris.media.MediaPrep.Prepared, key: ByteArray): EncryptedPart? {
        val enc = com.zekktris.crypto.E2EE.encryptBytes(m.bytes, key) ?: return null
        var thumbEnc: ByteArray? = null
        if (m.thumbnail != null) {
            thumbEnc = com.zekktris.crypto.E2EE.encryptBytes(m.thumbnail, key) ?: return null
        }
        return EncryptedPart(
            ApiClient.UploadFilePart(
                filename = m.filename + ".zke",
                mime = "application/octet-stream",
                bytes = enc,
                width = m.width,
                height = m.height,
                thumbBytes = thumbEnc,
            ),
            plainBytes = m.bytes,
            plainThumb = if (thumbEnc != null) m.thumbnail else null,
        )
    }

    /** The recording that waits in [channelId]; null: it is thrown away. */
    fun keepVoice(channelId: String, recording: com.zekktris.voice.VoiceRecorder.Recording?) =
        setVoice(channelId, recording?.let { com.zekktris.voice.VoiceNote(it) })

    private fun setVoice(channelId: String, note: com.zekktris.voice.VoiceNote?) = _state.update {
        it.copy(voiceNotes = if (note == null || it.me == null) it.voiceNotes - channelId else it.voiceNotes + (channelId to note))
    }

    /**
     * Send the recording that waits in [channelId] (audio + duration/waveform
     * metadata). It goes once it is sent; a failure says why, and leaves it
     * there for another try, which can't post it twice (its nonce).
     *
     * In an E2EE DM the clip is encrypted with the DM key first (iv‖ct‖tag,
     * "<name>.zke", declared audio/mp4 — see [com.zekktris.data.VoiceNotes]).
     * Duration and waveform stay plaintext metadata, as on iOS and web: the
     * server checks the duration. Locked (no key) → refused with the reason,
     * NEVER sent in the clear.
     */
    fun sendVoiceMessage(channelId: String) {
        val note = _state.value.voiceNotes[channelId]?.takeUnless { it.isSending } ?: return
        val rec = note.recording
        val nonce = rec.nonce
        setVoice(channelId, note.copy(isSending = true))
        sentHere += nonce
        val vm = buildJsonObject {
            put("durationSeconds", JsonPrimitive(com.zekktris.data.VoiceNotes.clampSeconds(rec.durationSec)))
            put("waveform", JsonPrimitive(rec.waveform))
        }
        leaveGappedWindow(channelId)
        scope.launch {
            uploadWork[nonce] = coroutineContext.job // Ends with the sign-out.
            try {
                val key = sendingKey(channelId)
                val bytes = if (key == null) rec.bytes else {
                    // AES-GCM over a clip of up to 5 minutes (~2.5 MB) is off Main.
                    withContext(Dispatchers.Default) { com.zekktris.crypto.E2EE.encryptBytes(rec.bytes, key) }
                        ?: throw NotSent("Encryption failed.")
                }
                val part = com.zekktris.data.VoiceNotes.part(rec.filename, bytes, encrypted = key != null)
                val sent = api.sendMessageMultipart(channelId, "", nonce, null, listOf(part), vm)
                // Our own clip plays from the plaintext we still hold — no
                // download and decrypt of what we just sent (memory only, as
                // every decrypted attachment).
                if (key != null) sent.attachments.firstOrNull()?.let { mediaCache.put(it.id, rec.bytes) }
                onSent(channelId, sent)
                bumpRecency(channelId)
                keepVoice(channelId, null)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                sentHere -= nonce
                if (_state.value.hasArrived(channelId, nonce)) return@launch keepVoice(channelId, null)
                if (isDeletedSince(e)) rec.nonce = UUID.randomUUID().toString()
                keepVoice(channelId, rec)
                tell(uploadFailureReason(e))
            } finally {
                uploadWork.remove(nonce)
            }
        }
    }

    // ---- message actions ----------------------------------------------------

    /** Toggle my reaction. Optimistic patch (idempotent, so the gateway echo of
     *  our own event can't double-count), then the API call. */
    fun toggleReaction(channelId: String, messageId: String, emoji: String) {
        val msg = _state.value.messagesByChannel[channelId]?.firstOrNull { it.id == messageId } ?: return
        val mine = msg.reactions.firstOrNull { it.emoji == emoji }?.me == true
        patchReaction(channelId, messageId, emoji, add = !mine, mine = true)
        scope.launch {
            runCatching {
                if (mine) api.removeReaction(channelId, messageId, emoji)
                else api.addReaction(channelId, messageId, emoji)
            }
        }
    }

    /** Apply one reaction delta to the aggregates. Idempotent for our own
     *  reactions: adding when `me` is already set (or removing when clear) is a
     *  no-op, so optimistic-then-echo applies exactly once. */
    private fun patchReaction(channelId: String, messageId: String, emoji: String, add: Boolean, mine: Boolean) {
        _state.update { st ->
            val list = st.messagesByChannel[channelId] ?: return@update st
            val idx = list.indexOfFirst { it.id == messageId }
            if (idx < 0) return@update st
            val msg = list[idx]
            val existing = msg.reactions.firstOrNull { it.emoji == emoji }
            if (mine && add && existing?.me == true) return@update st
            if (mine && !add && existing?.me != true) return@update st
            val next = if (add) {
                if (existing == null) msg.reactions + com.zekktris.data.model.ReactionAggregate(emoji, 1, mine)
                else msg.reactions.map {
                    if (it.emoji == emoji) it.copy(count = it.count + 1, me = it.me || mine) else it
                }
            } else {
                msg.reactions.mapNotNull {
                    if (it.emoji != emoji) it
                    else {
                        val c = it.count - 1
                        if (c <= 0) null else it.copy(count = c, me = if (mine) false else it.me)
                    }
                }
            }
            val newList = list.toMutableList().also { it[idx] = msg.copy(reactions = next) }
            st.copy(messagesByChannel = st.messagesByChannel + (channelId to newList))
        }
    }

    /** Edit a message. The server runs the participation gates (onboarding,
     *  timeout, supervision) and banned words / automod on an edit, so a
     *  rejection reaches [onError] with the server's reason. */
    /** [onDone] runs only once the server accepted the edit, so the composer
     *  can keep the edited text (and stay in edit mode) when it's refused. */
    fun editMessage(
        channelId: String, messageId: String, content: String,
        onError: (String) -> Unit = {}, onDone: () -> Unit = {},
    ) {
        scope.launch {
            runCatching { api.editMessage(channelId, messageId, forTheWire(channelId, content)) }
                .onSuccess { upsertMessage(channelId, it); onDone() }
                .onFailure { onError(refusal(it) ?: "Couldn't edit the message.") }
        }
    }

    fun deleteMessage(channelId: String, messageId: String) {
        // Optimistic remove; the MESSAGE_DELETE broadcast confirms.
        _state.update { st ->
            val list = st.messagesByChannel[channelId] ?: return@update st
            st.copy(messagesByChannel = st.messagesByChannel + (channelId to list.filterNot { it.id == messageId }))
        }
        scope.launch { runCatching { api.deleteMessage(channelId, messageId) } }
    }

    // ---- commands of a server's bots ----------------------------------------

    /** Whose bots can be given commands in this chat: a channel, a thread or a
     *  post of a server. Null in a direct chat. */
    fun commandGuildOf(channelId: String): String? = channelInMemory(channelId)?.takeIf { !it.isDM }?.guildId

    val botCommands = BotCommands(scope, android.os.SystemClock::elapsedRealtime) { api.guildCommands(it) }

    /**
     * Gives a text that looks like a bot's command to its bot. [onMessage]: no
     * bot here has it, so it is a message like any other. [onDone]: the server
     * has taken it, or why not.
     */
    fun sendCommand(guildId: String, channelId: String, call: SlashCommands.Call, onMessage: () -> Unit, onDone: (why: String?) -> Unit) {
        scope.launch {
            if (botCommands.ask(guildId).await().none { it.name == call.name }) return@launch onMessage()
            runCatching { api.invokeCommand(guildId, channelId, call) }
                .onSuccess {
                    onDone(null)
                    tell("Sent /${it.commandName} to ${it.botName}")
                }
                .onFailure { onDone(refusal(it) ?: "Couldn't send the command.") }
        }
    }

    // ---- channel management + notification levels ----------------------------

    fun loadNotificationOverrides() {
        scope.launch {
            val ov = runCatching { api.getNotificationOverrides() }.getOrNull() ?: return@launch
            val map = ov.mapNotNull { o -> o.level?.let { "${o.targetType}:${o.targetId}" to it } }.toMap()
            _state.update { it.copy(notificationOverrides = map) }
        }
    }

    /** Effective level: channel override › guild override › "all". */
    fun channelLevel(channelId: String, guildId: String?): String {
        val o = _state.value.notificationOverrides
        return o["channel:$channelId"] ?: guildId?.let { o["guild:$it"] } ?: "all"
    }

    fun setChannelLevel(channelId: String, level: String) {
        _state.update { it.copy(notificationOverrides = it.notificationOverrides + ("channel:$channelId" to level)) }
        scope.launch { runCatching { api.setNotificationOverride("channel", channelId, level) } }
    }

    fun isGuildMuted(guildId: String) = _state.value.notificationOverrides["guild:$guildId"] == "nothing"

    fun setGuildMuted(guildId: String, muted: Boolean) {
        _state.update {
            val m = it.notificationOverrides.toMutableMap()
            if (muted) m["guild:$guildId"] = "nothing" else m.remove("guild:$guildId")
            it.copy(notificationOverrides = m)
        }
        scope.launch { runCatching { api.setNotificationOverride("guild", guildId, if (muted) "nothing" else null) } }
    }

    // ---- the server bar -----------------------------------------------------

    private var barSaver: ServerBarSaver? = null

    /** The bar as the server has it, for all we know. */
    private var accountBar: ServerBar
        get() = _state.value.me.let { ServerBar(it?.guildOrder, it?.guildFolders) }
        set(bar) = _state.update { st ->
            st.copy(me = st.me?.copy(guildOrder = bar.guildOrder, guildFolders = bar.guildFolders))
        }

    /** Changes the bar, at once on screen. [onRefused] gets the server's reason if it refuses. */
    fun changeServerBar(change: ServerBar, onRefused: (String) -> Unit) {
        val saving = barSaver?.save(change) ?: return
        scope.launch { saving.await()?.let(onRefused) }
    }

    fun changeFolders(
        onRefused: (String) -> Unit,
        change: (List<com.zekktris.data.model.GuildFolder>) -> List<com.zekktris.data.model.GuildFolder>,
    ) = changeServerBar(ServerBar(guildFolders = change(_state.value.serverBar.guildFolders.orEmpty())), onRefused)

    /** What the server says of the bar: on connecting, or when it was changed
     *  (on this device too). What waits here is sent now, unless the account's
     *  has been changed since. */
    private fun followServerBar(bar: ServerBar) {
        scope.launch {
            barSaver?.follow(bar.without(accountBar))
            accountBar = accountBar.changedBy(bar)
            keepUnsavedBar()
            barSaver?.save()
        }
    }

    /** What was changed here and couldn't be saved, across a restart of the app. */
    @Serializable
    private data class KeptBar(val user: String, val unsaved: UnsavedServerBar, val account: ServerBar)

    private val keptBar = "zk.unsavedServerBar"
    private val prefs by lazy { appContext.getSharedPreferences("zk_prefs", android.content.Context.MODE_PRIVATE) }

    private fun keepUnsavedBar() {
        val unsaved = barSaver?.kept ?: UnsavedServerBar()
        val me = _state.value.me?.id.takeUnless { unsaved.change.isEmpty }
        prefs.edit().putString(keptBar, me?.let { api.json.encodeToString(KeptBar(it, unsaved, accountBar)) }).apply()
    }

    /** For whoever has just signed in. */
    private fun startServerBar(me: String) {
        stopServerBar()
        val kept = prefs.getString(keptBar, null)
            ?.let { runCatching { api.json.decodeFromString<KeptBar>(it) }.getOrNull() }
            ?.takeIf { it.user == me }
        val saver = ServerBarSaver(
            scope, kept?.unsaved ?: UnsavedServerBar(),
            keep = { bar -> _state.update { it.copy(unsavedBar = bar.change) }; keepUnsavedBar() },
            send = { sendServerBar(it, me) },
        )
        barSaver = saver
        _state.update { it.copy(unsavedBar = saver.unsaved) }
        // Unless it was changed elsewhere since.
        if (kept != null) saver.follow(accountBar.without(kept.account))
    }

    private fun stopServerBar() {
        barSaver?.stop()
        barSaver = null
    }

    private suspend fun sendServerBar(part: ServerBar, who: String): ServerBarSaver.Outcome {
        if (_state.value.me?.id != who) return ServerBarSaver.Outcome.NotReached
        val before = accountBar
        return try {
            val saved = ServerBar(
                part.guildOrder?.let { api.updateGuildOrder(it) },
                part.guildFolders?.let { api.updateGuildFolders(it) },
            )
            // Where the gateway had news meanwhile, it knows what came last.
            if (_state.value.me?.id == who) accountBar = accountBar.changedBy(saved).changedBy(accountBar.without(before))
            ServerBarSaver.Outcome.Saved
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e !is com.zekktris.data.ApiException || e.status !in 400..499 || e.status in setOf(401, 408, 429)) {
                ServerBarSaver.Outcome.NotReached
            } else {
                ServerBarSaver.Outcome.Refused(e.message.takeIf { e.code != null } ?: "Couldn't save it.")
            }
        }
    }

    fun markGuildRead(guildId: String) {
        scope.launch {
            val rs = runCatching { api.markGuildRead(guildId) }.getOrDefault(emptyList())
            if (rs.isNotEmpty()) _state.update { it.copy(readStates = it.readStates + rs.associateBy { s -> s.channelId }) }
        }
    }

    fun leaveGuild(guildId: String) {
        scope.launch {
            runCatching { api.leaveGuild(guildId) }
            _state.update {
                val leftSelected = it.selectedGuildId == guildId
                it.copy(
                    guilds = it.guilds.filterNot { g -> g.id == guildId },
                    selectedGuildId = if (leftSelected) null else it.selectedGuildId,
                    selectedChannelId = if (leftSelected) null else it.selectedChannelId,
                )
            }
        }
    }

    /**
     * Persist a whole channel order as `{id, position, parentId}` rows.
     *
     * `position` is the index WITHIN the sibling group — top-level categories,
     * top-level channels and each category's children are numbered
     * independently. That is what the server stores and what iOS and the web
     * send, so all three clients agree on what a position means.
     *
     * Optimistic: the sidebar renders straight off `channelsByGuild`, so the
     * new order is applied locally first and a failure refetches the server's
     * version rather than trying to invert the change.
     */
    /**
     * Ask for a password-reset email. The server deliberately answers the same
     * way whether or not the address exists, so this only ever reports that the
     * request went out.
     */
    /**
     * Accept the selected server's rules.
     *
     * Without this the app is unusable in any server that has rules: the member
     * sits in 'pending' and the server rejects every message with
     * PENDING_ACKNOWLEDGMENT — a state Android had no way out of, because it
     * never showed the prompt.
     */
    fun acknowledgeOnboarding(guildId: String, onDone: (String?) -> Unit = {}) {
        val me = _state.value.me?.id
        scope.launch {
            val error = runCatching { api.acknowledgeOnboarding(guildId) }.exceptionOrNull()
            if (error == null && me != null) {
                // Flip our own member row locally so the gate closes without a
                // refetch; the server has already made it authoritative.
                _state.update { st ->
                    val members = st.membersByGuild[guildId] ?: return@update st
                    st.copy(
                        membersByGuild = st.membersByGuild + (
                            guildId to members.map {
                                if (it.userId == me) it.copy(membershipState = "active") else it
                            }
                        ),
                    )
                }
            }
            onDone(error?.message)
        }
    }

    /**
     * Set the account's date of birth. Only possible while `canChangeDob` is
     * true: the server locks it the moment it is set, and answers a later
     * attempt with FORBIDDEN — so the UI only offers this to an account that
     * can still act on it.
     */
    fun updateDateOfBirth(dateOfBirth: String, onDone: (String?) -> Unit) {
        scope.launch {
            val result = runCatching { api.updateDateOfBirth(dateOfBirth) }
            result.getOrNull()?.let { user -> _state.update { it.copy(me = user) } }
            onDone(result.exceptionOrNull()?.let {
                (it as? com.zekktris.data.ApiException)?.message
                    ?: "Couldn't update your date of birth."
            })
        }
    }

    /** True while our membership in [guildId] is still pending rules acceptance. */
    fun isPendingOnboarding(guildId: String): Boolean {
        val me = _state.value.me?.id ?: return false
        val mine = _state.value.membersByGuild[guildId]?.firstOrNull { it.userId == me }
        return mine?.membershipState == "pending"
    }

    fun requestPasswordReset(email: String, onDone: (String?) -> Unit) {
        scope.launch {
            val error = runCatching { api.forgotPassword(email) }.exceptionOrNull()
            onDone(error?.let { "Couldn't send the reset email. Check the address and try again." })
        }
    }

    /** Finish a reset with the emailed code. Returns the server's reason on failure. */
    fun resetPassword(token: String, newPassword: String, onDone: (String?) -> Unit) {
        scope.launch {
            val error = runCatching { api.resetPassword(token, newPassword) }.exceptionOrNull()
            onDone(error?.message ?: if (error != null) "That reset code didn't work." else null)
        }
    }

    /** Save a dragged channel order, shown at once. When the server refuses it
     *  the old order is put back before [onError] gets the reason: the refused
     *  one used to stay on screen as if saved, with a channel shown in a
     *  (private) category it never moved to. It doesn't refuse rows this
     *  member can't manage but leaves them out: [onError] hears of that, too. */
    fun applyChannelOrder(
        guildId: String,
        entries: List<ChannelOrderEntry>,
        onError: (String) -> Unit = {},
    ) {
        val byId = entries.associateBy { it.id }
        fun inOrder(channels: List<Channel>) = channels.map { ch ->
            val e = byId[ch.id] ?: return@map ch
            ch.copy(position = e.position, parentId = if (e.moved) e.parentId else ch.parentId)
        }
        val before = _state.value.channelsByGuild[guildId]
        _state.update { st ->
            val current = st.channelsByGuild[guildId] ?: return@update st
            st.copy(channelsByGuild = st.channelsByGuild + (guildId to inOrder(current)))
        }
        val wanted = _state.value.channelsByGuild[guildId].orEmpty()
        // The server names only the rows it moved, and the page for this sends all.
        val moves = wanted.minus(before.orEmpty().toSet()).map { it.id }
        val list = channelList(guildId)
        scope.launch {
            // An explicit JSON null is "move to the top level"; omitting the key
            // means "leave the parent alone", for a row the drag didn't move.
            val wire = entries.map { e ->
                Triple<String, Int, kotlinx.serialization.json.JsonElement?>(
                    e.id,
                    e.position,
                    when {
                        !e.moved -> null
                        e.parentId == null -> kotlinx.serialization.json.JsonNull
                        else -> JsonPrimitive(e.parentId)
                    },
                )
            }
            val shown = before?.let { ChannelsWrap(it, _state.value.guildRights[guildId]) }
            val saved = runCatching {
                list.save(shown, { it.copy(channels = inOrder(it.channels)) }) { api.reorderChannels(guildId, wire) }
            }
            val error = saved.exceptionOrNull()
            val now = list.reload()?.channels
            if (error != null) {
                val refusal = (error as? com.zekktris.data.ApiException)?.takeIf { it.status in 400..499 }?.message
                onError(if (refusal != null) "Couldn't save the new order: $refusal" else "Couldn't save the new order.")
                return@launch
            }
            // It also leaves out a channel that one moved out of one's own sight.
            val moved = saved.getOrDefault(emptyList()).mapTo(mutableSetOf()) { it.id }
            if (now != null && !moved.containsAll(moves) && !ChannelMoves(wanted).sameOrder(ChannelMoves(now))) {
                onError("Some channels stay where they were: you can't manage them")
            }
        }
    }

    /** The channels of each server, loaded again on every event about one of them. */
    private val channelLists = mutableMapOf<String, Reloads<ChannelsWrap>>()

    private fun channelList(guildId: String) = channelLists.getOrPut(guildId) {
        Reloads(
            scope,
            load = { runCatching { api.listChannels(guildId) }.getOrNull() },
            show = { all ->
                _state.update {
                    it.copy(
                        channelsByGuild = it.channelsByGuild + (guildId to all.channels),
                        guildRights = if (all.permissions == null) it.guildRights - guildId else it.guildRights + (guildId to all.permissions),
                    )
                }
            },
        )
    }

    /** Channel refetch: overwrite [guildId]'s cached channels with server truth
     *  (fresh per-channel lastMessageId → closed-channel unread reconciles, and
     *  channels made private while offline drop out) but ONLY on a successful
     *  fetch. Returns the fetched list, or null on failure so callers never
     *  clobber the cache or pop the user out of a still-valid channel on a
     *  transient error/403. */
    private suspend fun reloadGuildChannelsSafe(guildId: String): List<Channel>? = channelList(guildId).reload()?.channels

    /** What one may do in a server comes with its channels. */
    private fun reloadRights(guildId: String) {
        if (guildId in _state.value.channelsByGuild) scope.launch { reloadGuildChannelsSafe(guildId) }
    }

    fun createChannel(guildId: String, type: String, name: String, parentId: String? = null, linkUrl: String? = null, onDone: (String?) -> Unit = {}) {
        scope.launch {
            val ch = runCatching { api.createChannel(guildId, type, name.trim(), parentId = parentId, linkUrl = linkUrl?.trim()?.ifBlank { null }) }.getOrNull()
            if (ch != null) reloadGuildChannelsSafe(guildId)
            onDone(ch?.id)
        }
    }

    /** What to say when a channel change didn't go through: the server's own
        reason when it refused, else [otherwise]. */
    private fun whyNot(e: Throwable, otherwise: String): String =
        (e as? com.zekktris.data.ApiException)?.takeIf { it.status in 400..499 }?.message ?: otherwise

    fun deleteChannel(channelId: String, guildId: String, onError: (String) -> Unit = {}) {
        scope.launch {
            runCatching { api.deleteChannel(channelId) }.onFailure { e ->
                // It is still there, so stay in it.
                onError(whyNot(e, "Couldn't delete it. Check your connection and try again."))
                return@launch
            }
            reloadGuildChannelsSafe(guildId)
            _state.update { if (it.selectedChannelId == channelId) it.copy(selectedChannelId = null) else it }
        }
    }

    // ---- guild settings (owner / MANAGE_GUILD) -------------------------------

    private fun replaceGuild(g: Guild) {
        _state.update { it.copy(guilds = it.guilds.map { gg -> if (gg.id == g.id) g else gg }) }
    }

    /** A nullable text field → wire value: blank clears it (JSON null), else the
        trimmed text. Always sent, so a cleared field round-trips. */
    private fun clearableText(s: String): JsonElement =
        if (s.isBlank()) JsonNull else JsonPrimitive(s.trim())

    /** Rename / edit description + rules. Name blank is ignored (can't clear). */
    fun editGuild(guildId: String, name: String, description: String, rulesContent: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val g = runCatching {
                api.patchGuild(
                    guildId,
                    name = name.trim().ifBlank { null },
                    description = clearableText(description),
                    rulesContent = clearableText(rulesContent),
                )
            }.getOrNull()
            if (g != null) replaceGuild(g)
            onDone(g != null)
        }
    }

    fun setGuildDiscovery(guildId: String, discoverable: Boolean, description: String?, category: String?, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val g = runCatching { api.setGuildDiscovery(guildId, discoverable, description?.trim()?.ifBlank { null }, category) }.getOrNull()
            if (g != null) replaceGuild(g)
            onDone(g != null)
        }
    }

    /** Owner-only delete of the current guild (evicts it from the rail). */
    fun deleteGuild(guildId: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val ok = runCatching { api.deleteGuild(guildId) }.isSuccess
            if (ok) _state.update {
                val wasSelected = it.selectedGuildId == guildId
                it.copy(
                    guilds = it.guilds.filterNot { g -> g.id == guildId },
                    selectedGuildId = if (wasSelected) null else it.selectedGuildId,
                    selectedChannelId = if (wasSelected) null else it.selectedChannelId,
                )
            }
            onDone(ok)
        }
    }

    // ---- channel + category management ---------------------------------------

    /** Edit a channel/category. Name blank ignored; topic blank clears it.
        `parentId`: null = don't touch, JsonNull = move out of a category,
        JsonPrimitive = move into that category (so "None" actually un-parents). */
    /** [onDone] gets null once saved, else why it wasn't (the server's words). */
    fun editChannel(channelId: String, guildId: String, name: String, topic: String, parentId: JsonElement?, nsfw: Boolean?, slowmode: Int?, onDone: (String?) -> Unit = {}) {
        scope.launch {
            val result = runCatching {
                api.patchChannel(
                    channelId,
                    name = name.trim().ifBlank { null },
                    topic = clearableText(topic),
                    parentId = parentId,
                    nsfw = nsfw,
                    rateLimitPerUser = slowmode,
                )
            }
            if (result.isSuccess) reloadGuildChannelsSafe(guildId)
            onDone(result.exceptionOrNull()?.let { whyNot(it, "Couldn't save the changes. Check your connection and try again.") })
        }
    }

    fun purgeChannel(channelId: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val ok = runCatching { api.purgeChannel(channelId) }.isSuccess
            // Emptied: nothing left for a gap to sit below (a mark left behind
            // would hold back every new message).
            if (ok) _state.update {
                it.copy(
                    messagesByChannel = it.messagesByChannel + (channelId to emptyList()),
                    gappedWindows = it.gappedWindows - channelId,
                    heldBelowGap = it.heldBelowGap - channelId,
                )
            }
            onDone(ok)
        }
    }

    // ---- threads + forums ----------------------------------------------------

    /** Those that have been listed or opened, by id: they are in no other list. */
    private val threads = java.util.concurrent.ConcurrentHashMap<String, Channel>()

    suspend fun threadsFor(channelId: String): List<Channel> =
        runCatching { api.listThreads(channelId) }.getOrDefault(emptyList()).onEach { threads[it.id] = it }

    /** Start a thread off a message and open it. [onDone] gets null on
     *  success, else the server's reason (timed out, name blocked by automod…). */
    fun createThreadFromMessage(channelId: String, messageId: String, name: String?, onDone: (String?) -> Unit = {}) {
        scope.launch {
            runCatching { api.createThread(channelId, messageId, name) }
                .onSuccess { threads[it.id] = it; selectChannel(it.id); onDone(null) }
                .onFailure { onDone((it as? com.zekktris.data.ApiException)?.message ?: "Couldn't create the thread.") }
        }
    }

    /** Create a forum post (thread + opening message) and open it. [onDone]
     *  gets null on success, else the server's reason, so the composer can keep
     *  the draft open and say why. */
    fun createForumPost(forumChannelId: String, title: String, content: String, onDone: (String?) -> Unit = {}) {
        scope.launch {
            runCatching { api.createForumPost(forumChannelId, title, content) }
                .onSuccess { threads[it.post.id] = it.post; selectChannel(it.post.id); onDone(null) }
                .onFailure { onDone((it as? com.zekktris.data.ApiException)?.message ?: "Couldn't create the post.") }
        }
    }

    // ---- roles (MANAGE_ROLES) ------------------------------------------------

    fun createRole(guildId: String, name: String, color: Int, hoist: Boolean, mentionable: Boolean, permissions: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val r = runCatching { api.createRole(guildId, name.trim(), color, hoist, mentionable, permissions) }.getOrNull()
            if (r != null) refreshRoles(guildId)
            onDone(r != null)
        }
    }

    fun editRole(guildId: String, roleId: String, name: String, color: Int, hoist: Boolean, mentionable: Boolean, selfAssignable: Boolean, permissions: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val r = runCatching { api.patchRole(guildId, roleId, name.trim(), color, hoist, mentionable, selfAssignable, permissions) }.getOrNull()
            if (r != null) refreshRoles(guildId)
            onDone(r != null)
        }
    }

    fun deleteRole(guildId: String, roleId: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val ok = runCatching { api.deleteRole(guildId, roleId) }.isSuccess
            if (ok) refreshRoles(guildId)
            onDone(ok)
        }
    }

    /** Toggle a role on a member — reads their current set, flips one, sends the
        whole set (server diffs). Optimistically patches the roster. */
    fun toggleMemberRole(guildId: String, userId: String, roleId: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val members = _state.value.membersByGuild[guildId] ?: emptyList()
            val cur = members.firstOrNull { it.userId == userId }?.roleIds ?: emptyList()
            val next = if (cur.contains(roleId)) cur - roleId else cur + roleId
            val m = runCatching { api.patchMemberRoles(guildId, userId, next) }.getOrNull()
            if (m != null) {
                _state.update { st ->
                    val list = (st.membersByGuild[guildId] ?: emptyList()).map { if (it.userId == userId) m else it }
                    st.copy(membersByGuild = st.membersByGuild + (guildId to list))
                }
            }
            onDone(m != null)
        }
    }

    // ---- member moderation (KICK/BAN/MODERATE) -------------------------------

    private fun removeMemberFromRoster(guildId: String, userId: String) {
        _state.update { st ->
            val list = (st.membersByGuild[guildId] ?: return@update st).filterNot { it.userId == userId }
            st.copy(membersByGuild = st.membersByGuild + (guildId to list))
        }
    }

    fun kickMember(guildId: String, userId: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val ok = runCatching { api.kickMember(guildId, userId) }.isSuccess
            if (ok) removeMemberFromRoster(guildId, userId)
            onDone(ok)
        }
    }

    fun banMember(guildId: String, userId: String, reason: String?, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val ok = runCatching { api.banMember(guildId, userId, reason?.trim()?.ifBlank { null }) }.isSuccess
            if (ok) removeMemberFromRoster(guildId, userId)
            onDone(ok)
        }
    }

    /** Time a member out for `minutes` (0 clears the timeout). */
    fun timeoutMember(guildId: String, userId: String, minutes: Int, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val until = if (minutes > 0) java.time.Instant.now().plusSeconds(minutes * 60L).toString() else null
            val m = runCatching { api.timeoutMember(guildId, userId, until) }.getOrNull()
            if (m != null) _state.update { st ->
                val list = (st.membersByGuild[guildId] ?: emptyList()).map { if (it.userId == userId) m else it }
                st.copy(membersByGuild = st.membersByGuild + (guildId to list))
            }
            onDone(m != null)
        }
    }

    // ---- audit log + reports (moderator) -------------------------------------

    suspend fun auditLog(guildId: String, actionPrefix: String? = null): List<com.zekktris.data.model.AuditEntry> =
        runCatching { api.auditLog(guildId, actionPrefix) }.getOrDefault(emptyList())

    suspend fun listReports(guildId: String, status: String = "open"): com.zekktris.data.model.ReportsWrap =
        runCatching { api.listReports(guildId, status) }.getOrDefault(com.zekktris.data.model.ReportsWrap())

    fun handleReport(guildId: String, reportId: String, action: String, moderation: String = "none", onDone: (Boolean) -> Unit = {}) {
        scope.launch { onDone(runCatching { api.handleReport(guildId, reportId, action, moderation) }.isSuccess) }
    }

    // ---- self-assignable ("Get Roles") ---------------------------------------

    suspend fun selfAssignableRoles(guildId: String): List<com.zekktris.data.model.Role> =
        runCatching { api.listSelfAssignableRoles(guildId) }.getOrDefault(emptyList())

    /** Toggle a self-assignable role on myself (reads my membership set). */
    fun toggleSelfRole(guildId: String, roleId: String, has: Boolean, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val ok = runCatching {
                if (has) api.removeSelfRole(guildId, roleId) else api.addSelfRole(guildId, roleId)
            }.isSuccess
            if (ok) refreshMembers(guildId)
            onDone(ok)
        }
    }

    // ---- reaction roles (admin) ----------------------------------------------

    suspend fun reactionRoles(guildId: String): List<com.zekktris.data.model.ReactionRoleMapping> =
        runCatching { api.listReactionRoles(guildId) }.getOrDefault(emptyList())

    fun addReactionRole(guildId: String, messageId: String, channelId: String, emoji: String, roleId: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch { onDone(runCatching { api.addReactionRole(guildId, messageId, channelId, emoji, roleId) }.isSuccess) }
    }

    fun removeReactionRole(guildId: String, messageId: String, emoji: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch { onDone(runCatching { api.removeReactionRole(guildId, messageId, emoji) }.isSuccess) }
    }

    // ---- custom emoji (MANAGE_EMOJIS) ----------------------------------------

    private suspend fun reloadGuildEmojis(guildId: String) {
        val list = runCatching { api.listGuildEmojis(guildId) }.getOrNull() ?: return
        _state.update { if (it.selectedGuildId == guildId) it.copy(guildEmojis = list) else it }
    }

    fun uploadGuildEmoji(guildId: String, name: String, filename: String, mime: String, bytes: ByteArray, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val e = runCatching { api.uploadGuildEmoji(guildId, name.trim(), filename, mime, bytes) }.getOrNull()
            if (e != null) reloadGuildEmojis(guildId)
            onDone(e != null)
        }
    }

    fun deleteGuildEmoji(guildId: String, emojiId: String, onDone: (Boolean) -> Unit = {}) {
        scope.launch {
            val ok = runCatching { api.deleteGuildEmoji(guildId, emojiId) }.isSuccess
            if (ok) reloadGuildEmojis(guildId)
            onDone(ok)
        }
    }

    // ---- channel permission overrides ----------------------------------------

    suspend fun channelPermissions(channelId: String): List<com.zekktris.data.model.PermissionOverride> =
        runCatching { api.listChannelPermissions(channelId) }.getOrDefault(emptyList())

    /** [onDone] gets null once the override is saved, else why it wasn't. */
    fun setChannelPermission(channelId: String, targetId: String, type: String, allow: String, deny: String, onDone: (String?) -> Unit = {}) {
        scope.launch {
            val result = runCatching { api.setChannelPermission(channelId, targetId, type, allow, deny) }
            onDone(result.exceptionOrNull()?.let { whyNot(it, "Couldn't save the override. Check your connection and try again.") })
        }
    }

    /** [onDone] gets null once the override is gone, else why it isn't. */
    fun clearChannelPermission(channelId: String, targetId: String, type: String, onDone: (String?) -> Unit = {}) {
        scope.launch {
            val result = runCatching { api.deleteChannelPermission(channelId, targetId, type) }
            onDone(result.exceptionOrNull()?.let { whyNot(it, "Couldn't remove the override. Check your connection and try again.") })
        }
    }

    // ---- pinned messages -----------------------------------------------------

    /** Toggle a poll vote; optimistically record OUR ballot (myVotes) since the
        MESSAGE_UPDATE broadcast carries no per-user vote state. */
    fun togglePollVote(message: Message, optionId: String) {
        val cid = message.channelId
        val poll = message.poll ?: return
        val voted = poll.myVotes.contains(optionId)
        _state.update { st ->
            val list = st.messagesByChannel[cid] ?: return@update st
            st.copy(
                messagesByChannel = st.messagesByChannel + (cid to list.map { m ->
                    if (m.id == message.id && m.poll?.id == poll.id) {
                        val p = m.poll!!
                        val next = if (voted) p.myVotes - optionId
                        else (if (p.multipleChoice) p.myVotes else emptyList()) + optionId
                        m.copy(poll = p.copy(myVotes = next))
                    } else m
                }),
            )
        }
        scope.launch {
            runCatching {
                if (voted) api.removePollVote(cid, poll.id, optionId) else api.voteOnPoll(cid, poll.id, optionId)
            }
        }
    }

    /** Post a poll to [channelId]. Returns null on success or an error string.
     *  The returned message is inserted immediately (deduped by the gateway echo).
     *  [nonce]: the same for another try of the same poll, but for one after
     *  [onDeleted]: it was posted, and has been deleted since. */
    suspend fun sendPoll(
        channelId: String, question: String, options: List<String>, multipleChoice: Boolean, durationHours: Int, nonce: String,
        onDeleted: () -> Unit,
    ): String? {
        leaveGappedWindow(channelId)
        sentHere += nonce
        return try {
            // Its votes are counted by the server, which would have to read it.
            if (sendingKey(channelId) != null) return "Polls can't be sent in an encrypted conversation."
            val msg = api.sendPoll(channelId, question.trim(), options, multipleChoice, durationHours, nonce)
            onSent(channelId, msg)
            bumpRecency(channelId)
            null
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            sentHere -= nonce
            if (isDeletedSince(e)) onDeleted()
            if (_state.value.hasArrived(channelId, nonce)) null
            else refusal(e) ?: "Couldn't create the poll. Check your connection and try again."
        }
    }

    suspend fun loadPins(channelId: String): List<Message> =
        runCatching { api.listPinnedMessages(channelId) }.getOrDefault(emptyList())

    /** Toggle pin; optimistic flag flip in the open list, revert on failure.
        The server enforces MANAGE_MESSAGES and 403s in DMs. */
    fun togglePin(channelId: String, message: Message) {
        val pin = !message.pinned
        setPinnedFlag(channelId, message.id, pin)
        scope.launch {
            val ok = runCatching {
                if (pin) api.pinMessage(channelId, message.id) else api.unpinMessage(channelId, message.id)
            }.isSuccess
            if (!ok) setPinnedFlag(channelId, message.id, !pin)
        }
    }

    private fun setPinnedFlag(channelId: String, messageId: String, pinned: Boolean) {
        _state.update { st ->
            val list = st.messagesByChannel[channelId] ?: return@update st
            st.copy(
                messagesByChannel = st.messagesByChannel +
                    (channelId to list.map { if (it.id == messageId) it.copy(pinned = pinned) else it }),
            )
        }
    }

    // ---- invites (create / manage) -------------------------------------------

    suspend fun createInvite(channelId: String, maxUses: Int?, ttlSeconds: Int?): com.zekktris.data.model.Invite? =
        runCatching { api.createInvite(channelId, maxUses, ttlSeconds) }.getOrNull()

    suspend fun guildInvites(guildId: String): List<com.zekktris.data.model.Invite> =
        runCatching { api.listGuildInvites(guildId) }.getOrDefault(emptyList())

    fun revokeInvite(code: String, onDone: () -> Unit = {}) {
        scope.launch { runCatching { api.revokeInvite(code) }; onDone() }
    }

    /** Public members refresh for the roster sheet (loadMembers is private). */
    suspend fun refreshMembers(guildId: String) = loadMembers(guildId)

    // ---- voice calls ---------------------------------------------------------

    /** User tapped a voice channel / call button — stash it so the UI can
        request the mic permission, then call [confirmPendingVoice]. */
    fun requestVoice(channelId: String) = _state.update { it.copy(pendingVoiceChannelId = channelId) }
    fun cancelPendingVoice() {
        val cid = _state.value.pendingVoiceChannelId ?: return
        _state.update { it.copy(pendingVoiceChannelId = null) }
        tell("To join, allow the microphone for Zekktris.")
        notAnswered(cid)
    }

    fun confirmPendingVoice() {
        val cid = _state.value.pendingVoiceChannelId ?: return
        _state.update { it.copy(pendingVoiceChannelId = null) }
        // Stage channels join through the speaker/audience flow, not plain voice
        // (iOS openVoice routes on channel.isStage the same way).
        val ch = _state.value.channelsByGuild.values.flatten().firstOrNull { it.id == cid }
        if (ch?.isStage == true) joinStage(cid) else joinVoice(cid)
    }

    /** REST-join the room, then connect LiveKit with the returned token.
     *  Single-flight: a second tap while a join/switch is mid-flight is dropped,
     *  so two overlapping connect sequences can never race the WebRTC teardown. */
    @Volatile private var joiningVoice: String? = null
    fun joinVoice(channelId: String) {
        joiningVoice?.let { if (it != channelId) notAnswered(channelId); return }
        joiningVoice = channelId
        val isAnswer = rings.answering == channelId
        // Whoever called has hung up since: joining now would call them back.
        fun isOver() = isAnswer && rings.answering != channelId
        scope.launch {
            try {
                // E2EE DM: resolve the media key BEFORE touching the server, so a
                // locked conversation fails cleanly here instead of joining a call
                // whose encrypted peer can't decode us — or, worse, sending our
                // media through the SFU in the clear (iOS openVoice, web
                // 'e2ee_locked').
                val e2eeKey = try {
                    sendingKey(channelId)
                } catch (e: NotSent) {
                    android.widget.Toast.makeText(appContext, e.message, android.widget.Toast.LENGTH_LONG).show()
                    return@launch
                }
                // Switching channels: leave the current one first. Otherwise the
                // server keeps our old voice_state (we linger as a ghost others
                // can still hear) and, worse, we'd spin up a second LiveKit Room
                // before the old one finishes tearing down its native WebRTC peer
                // — the crash seen when hopping between calls. A clean leave gives
                // the SFU and the WebRTC stack a settled state to reconnect from.
                // One room at a time: a REAL stage leave first (server + SFU) —
                // otherwise the server keeps us in the stage roster and the old
                // LiveKit room stays connected under the new call (iOS joinVoice).
                val prevStage = _state.value.activeStageChannelId
                if (prevStage != null) {
                    voice.disconnect()
                    runCatching { api.leaveStage(prevStage) }
                    _state.update { it.copy(activeStageChannelId = null, stageParticipants = emptyList(), myStageSpeaker = false, stageTokenMissing = false, stageConnecting = false) }
                }
                val prev = _state.value.activeVoiceChannelId
                if (prev != null && prev != channelId) {
                    voice.disconnect()
                    runCatching { api.leaveVoice(prev) }
                    _state.update {
                        it.copy(
                            activeVoiceChannelId = null,
                            callPeerSeenChannelId = null,
                            speakingUserIds = emptySet(),
                            selfMuted = false,
                            voiceStates = it.voiceStates - (it.me?.id ?: ""),
                        )
                    }
                } else if (prev == channelId &&
                    voice.connState.value != com.zekktris.voice.VoiceManager.ConnState.Idle &&
                    voice.connState.value != com.zekktris.voice.VoiceManager.ConnState.Failed) {
                    // Already live (or actively (re)connecting) in this exact
                    // channel — re-tapping shouldn't renegotiate. But an Idle/Failed
                    // room is a dropped call, so fall through and let a re-tap /
                    // Rejoin reconnect.
                    return@launch
                }
                val me = _state.value.me?.id
                // In it on another device: then that one stays, if this fails.
                val isThere = _state.value.voiceStates[me]?.channelId == channelId
                if (isOver()) return@launch
                val res = try {
                    api.joinVoice(channelId)
                } catch (e: Exception) {
                    if (e is kotlinx.coroutines.CancellationException) throw e
                    tell(refusal(e) ?: "Couldn't join. Try again.")
                    // The server may have let us in all the same.
                    if (!isThere) runCatching { api.leaveVoice(channelId) }
                    return@launch
                }
                if (_state.value.me?.id != me) return@launch // Nobody's call any more.
                if (isOver()) {
                    if (!isThere) runCatching { api.leaveVoice(channelId) }
                    return@launch
                }
                if (isAnswer) rings.answering = null
                // Seed the roster from the join snapshot.
                _state.update { st ->
                    val seeded = st.voiceStates.toMutableMap()
                    res.channelVoiceStates.forEach { seeded[it.userId] = it }
                    res.voiceState?.let { seeded[it.userId] = it }
                    st.copy(
                        voiceStates = seeded,
                        activeVoiceChannelId = channelId,
                        // A new call (a rejoin too): seen only if someone is
                        // in it already — answering a call has the caller
                        // there, so the callee never hears a ringback.
                        callPeerSeenChannelId = com.zekktris.voice.Ringback.peerSeenLatch(
                            null, channelId, st.me?.id, seeded.values,
                        ),
                        incomingCall = null,
                        voiceTokenMissing = res.token == null || res.wsUrl == null,
                    )
                }
                val token = res.token
                val url = res.wsUrl
                if (token != null && url != null) {
                    // Its base64 (padded, RFC 4648), byte for byte the string
                    // web (getCallKeyString) and iOS (Voice.swift) hand LiveKit,
                    // so all three derive the same media key (voice/CallEncryption).
                    voice.connect(url, token, e2eeKey = e2eeKey?.let { android.util.Base64.encodeToString(it, android.util.Base64.NO_WRAP) })
                    // The server's roster starts everyone unmuted and only learns
                    // otherwise from a POST — but we can join with the mic already
                    // CLOSED (push-to-talk, or a deafen carried over from the last
                    // call), which showed a PTT user to everyone else as
                    // unmuted-but-silent for the whole call. Read the state AFTER
                    // connect settles so a toggle made during the handshake is what
                    // lands, and post only when it differs from the join snapshot.
                    // Gate on the CONNECTION, not on activeVoiceChannelId — that
                    // is set before connect() and so is still true after a failed
                    // handshake, which would post a mute for a call never entered.
                    if (voice.connState.value == com.zekktris.voice.VoiceManager.ConnState.Connected &&
                        _state.value.activeVoiceChannelId == channelId
                    ) {
                        val mute = voice.muted.value
                        val deaf = voice.deafened.value
                        if (mute != (res.voiceState?.selfMute == true) || deaf != (res.voiceState?.selfDeaf == true)) {
                            runCatching { api.setVoiceState(channelId, selfMute = mute, selfDeaf = deaf) }
                        }
                    }
                }
            } finally {
                joiningVoice = null
                notAnswered(channelId)
            }
        }
    }

    /** Leave the active call (single-flight): disconnect LiveKit + REST leave. */
    @Volatile private var leavingVoice = false
    fun leaveCurrentVoice() {
        val cid = _state.value.activeVoiceChannelId ?: return
        if (leavingVoice) return
        leavingVoice = true
        // Silence the ringback NOW, before the teardown below plays the hangup
        // chime: the state that drives it only changes once the leave is done.
        voice.setRingback(false)
        scope.launch {
            voice.disconnect()
            runCatching { api.leaveVoice(cid) }
            _state.update {
                it.copy(
                    activeVoiceChannelId = null,
                    callPeerSeenChannelId = null,
                    speakingUserIds = emptySet(),
                    selfMuted = false,
                    voiceTokenMissing = false,
                    voiceStates = it.voiceStates - (it.me?.id ?: ""),
                )
            }
            leavingVoice = false
        }
    }

    fun toggleVoiceMute() {
        val cid = _state.value.activeVoiceChannelId ?: return
        val next = !_state.value.selfMuted
        scope.launch {
            voice.setMuted(next)
            runCatching { api.setVoiceState(cid, selfMute = next, selfDeaf = null) }
        }
    }

    /** Deafen also mutes the mic, so push BOTH selfMute and selfDeaf. */
    fun toggleVoiceDeafen() {
        val cid = _state.value.activeVoiceChannelId ?: return
        scope.launch {
            voice.toggleDeafen()
            runCatching { api.setVoiceState(cid, selfMute = voice.muted.value, selfDeaf = voice.deafened.value) }
        }
    }

    /** Silence a single participant for you only (local, not synced to the server). */
    fun toggleMutedForMe(userId: String) {
        voice.setMutedForMe(userId, !_state.value.mutedForMeIds.contains(userId))
    }

    /** Set push-to-talk from Settings (works in or out of a call). Routed through
     *  VoiceManager rather than writing the pref directly: it is the single writer
     *  of `_pttEnabled`, so a direct pref write left a mid-call user with the
     *  switch off but the mic still PTT-gated — talking with nothing held and
     *  nobody hearing them until they rejoined. */
    fun setPushToTalk(on: Boolean) {
        scope.launch {
            voice.setPttEnabled(on) // persists the pref + reconciles the mic
            val cid = _state.value.activeVoiceChannelId ?: return@launch
            runCatching { api.setVoiceState(cid, selfMute = voice.muted.value, selfDeaf = null) }
        }
    }

    /** Toggle push-to-talk; enabling closes the mic, so sync selfMute too. */
    fun toggleVoicePtt() {
        val cid = _state.value.activeVoiceChannelId ?: return
        val next = !_state.value.pttEnabled
        scope.launch {
            voice.setPttEnabled(next)
            runCatching { api.setVoiceState(cid, selfMute = voice.muted.value, selfDeaf = null) }
        }
    }

    /** Press/release the Talk button (PTT). Local-only — a held/released mic is
     *  transient, so we DON'T post selfMute on every press (avoids a network race
     *  between the press and release posts; the mic itself is reconciled locally). */
    fun setVoicePttHeld(held: Boolean) {
        if (_state.value.activeVoiceChannelId == null) return
        scope.launch { voice.setPttHeld(held) }
    }

    fun setVoiceSpeaker(on: Boolean) = voice.setSpeaker(on)

    /** Publish/unpublish the local camera (CAMERA permission requested by the UI). */
    fun toggleVoiceCamera() {
        if (_state.value.activeVoiceChannelId == null) return
        scope.launch { voice.toggleCamera() }
    }

    fun flipVoiceCamera() {
        scope.launch { voice.flipCamera() }
    }

    /** Start screen share with the MediaProjection permission result (from the
        UI's system consent dialog). The LiveKit SDK runs its own FG service. */
    fun startVoiceScreenShare(resultData: android.content.Intent) {
        if (_state.value.activeVoiceChannelId == null) return
        scope.launch { voice.startScreenShare(resultData) }
    }

    fun stopVoiceScreenShare() {
        scope.launch { voice.stopScreenShare() }
    }

    /** Attach the LiveKit EGL context to a video renderer view. */
    fun voiceInitRenderer(view: io.livekit.android.renderer.TextureViewRenderer) = voice.initRenderer(view)

    // ---- stage channels ------------------------------------------------------
    // Speaker/audience rooms (iOS AppStore.swift "Stage channels" block). The
    // LiveKit publish grant is gated server-side on the speaker bit; a
    // promotion/demotion re-fetches a token and reconnects.

    /** Single-flight stage join (mirrors joinVoice's guard). Shared with the
     *  promotion reconnect in [applyStageParticipants] — that path is a re-join
     *  too, so both must sit behind ONE gate or they overlap on the LiveKit room.
     *
     *  Atomic (not a plain @Volatile flag) because the two claimants run on
     *  different threads: taps arrive on Main.immediate, while the gateway's
     *  STAGE_PARTICIPANTS_UPDATE — the promotion trigger — is dispatched on
     *  Dispatchers.Default (see the collector in init). A check-then-set would
     *  let both through; compareAndSet cannot. */
    private val joiningStage = java.util.concurrent.atomic.AtomicReference<String?>(null)
    fun joinStage(channelId: String) {
        if (!joiningStage.compareAndSet(null, channelId)) return
        scope.launch {
            try {
                // One LiveKit room at a time: REALLY leave plain voice first
                // (server + SFU), or the server keeps our old voice_state and the
                // old room's audio keeps playing under the stage UI.
                val prevVoice = _state.value.activeVoiceChannelId
                if (prevVoice != null) {
                    voice.disconnect()
                    runCatching { api.leaveVoice(prevVoice) }
                    _state.update {
                        it.copy(
                            activeVoiceChannelId = null,
                            callPeerSeenChannelId = null,
                            speakingUserIds = emptySet(),
                            selfMuted = false,
                            voiceTokenMissing = false,
                            voiceStates = it.voiceStates - (it.me?.id ?: ""),
                        )
                    }
                }
                val prevStage = _state.value.activeStageChannelId
                if (prevStage == channelId &&
                    voice.connState.value != com.zekktris.voice.VoiceManager.ConnState.Idle &&
                    voice.connState.value != com.zekktris.voice.VoiceManager.ConnState.Failed) {
                    // Already live (or connecting) on this stage — re-tap is a no-op.
                    return@launch
                }
                if (prevStage != null && prevStage != channelId) {
                    voice.disconnect()
                    runCatching { api.leaveStage(prevStage) }
                    _state.update { it.copy(activeStageChannelId = null, stageParticipants = emptyList(), myStageSpeaker = false, stageTokenMissing = false) }
                }
                _state.update { it.copy(stageConnecting = true) }
                val me = _state.value.me?.id
                val res = runCatching { api.joinStage(channelId) }.getOrNull() ?: return@launch
                if (_state.value.me?.id != me) return@launch
                _state.update {
                    it.copy(
                        activeStageChannelId = channelId,
                        myStageSpeaker = res.participant.isSpeaker,
                        stageTokenMissing = res.token == null || res.wsUrl == null,
                        incomingCall = null,
                    )
                }
                val token = res.token
                val url = res.wsUrl
                if (token != null && url != null) voice.connect(url, token, publishMic = res.participant.isSpeaker)
                refreshStage()
            } finally {
                _state.update { it.copy(stageConnecting = false) }
                joiningStage.set(null)
            }
        }
    }

    /** Re-pull the stage roster (gateway push is the fast path; the screen also
     *  polls this every 4s as a safety net, matching iOS). Whoever isn't in it
     *  any more, or may not see it, has been taken off the stage. */
    suspend fun refreshStage() {
        val cid = _state.value.activeStageChannelId ?: return
        val res = runCatching { api.listStageParticipants(cid) }
        val list = res.getOrNull()?.participants
        val status = (res.exceptionOrNull() as? com.zekktris.data.ApiException)?.status
        val meId = _state.value.me?.id ?: return
        val off = if (list == null) status == 403 || status == 404 else list.none { it.userId == meId }
        if (!off) applyStageParticipants(cid, list ?: return)
        else if (_state.value.activeStageChannelId == cid) leaveStage(notifyServer = false)
    }

    /** Replace the roster + reconcile our own speaker bit: if a moderator flipped
     *  it, re-join for a token gated on the new role and reconnect (audience ↔
     *  speaker needs a new publish grant at the SFU). */
    private fun applyStageParticipants(channelId: String, list: List<com.zekktris.data.model.StageParticipant>) {
        if (_state.value.activeStageChannelId != channelId) return
        _state.update { it.copy(stageParticipants = list) }
        val meId = _state.value.me?.id ?: return
        val me = list.firstOrNull { it.userId == meId }
        if (me == null) {
            // Taken off it, or this list is from before we came: ask.
            scope.launch { refreshStage() }
            return
        }
        if (me.isSpeaker != _state.value.myStageSpeaker) {
            // Behind the SAME single-flight as joinStage: a promotion reconnect is
            // a re-join. Two rapid moderator flips (or a flip racing a tap/leave)
            // used to start two overlapping LiveKit connects on one room — the
            // WebRTC "teardown while still in use" crash class.
            //
            // Claim the gate BEFORE writing myStageSpeaker: if we bail here having
            // already stored the new bit, the difference is gone and no later poll
            // would ever reconnect, leaving a "speaker" with an audience token that
            // cannot publish. Leaving the bit alone means the 4s poll retries.
            if (!joiningStage.compareAndSet(null, channelId)) return
            _state.update { it.copy(myStageSpeaker = me.isSpeaker) }
            scope.launch {
                try {
                    val again = runCatching { api.joinStage(channelId) }.getOrNull() ?: return@launch
                    val token = again.token
                    val url = again.wsUrl
                    if (token == null || url == null) return@launch
                    // Re-check AFTER the await: leaving (or hopping to another
                    // stage/call) mid-flight must not reconnect us into a stage we
                    // already left.
                    if (_state.value.activeStageChannelId != channelId) return@launch
                    voice.connect(url, token, publishMic = again.participant.isSpeaker)
                    // ...and again after the connect await — a leave that landed
                    // during the SFU handshake already ran its disconnect(), so the
                    // room we just built would linger with no stage behind it.
                    if (_state.value.activeStageChannelId != channelId) voice.disconnect()
                } finally {
                    joiningStage.set(null)
                }
            }
        }
    }

    /** Leave the stage (single-flight): disconnect LiveKit + REST leave, unless
     *  the server has taken us off it already. */
    @Volatile private var leavingStage = false
    fun leaveStage(notifyServer: Boolean = true) {
        val cid = _state.value.activeStageChannelId ?: return
        if (leavingStage) return
        leavingStage = true
        scope.launch {
            _state.update {
                it.copy(
                    activeStageChannelId = null,
                    stageParticipants = emptyList(),
                    myStageSpeaker = false,
                    stageTokenMissing = false,
                    stageConnecting = false,
                    speakingUserIds = emptySet(),
                    selfMuted = false,
                )
            }
            voice.disconnect()
            if (notifyServer) runCatching { api.leaveStage(cid) }
            leavingStage = false
        }
    }

    /** Audience "request to speak" toggle. */
    fun raiseStageHand() {
        val cid = _state.value.activeStageChannelId ?: return
        scope.launch { runCatching { api.raiseStageHand(cid) }; refreshStage() }
    }

    fun lowerStageHand() {
        val cid = _state.value.activeStageChannelId ?: return
        scope.launch { runCatching { api.lowerStageHand(cid) }; refreshStage() }
    }

    /** Moderator promote/demote (server enforces MANAGE_CHANNELS). */
    fun setStageSpeaker(userId: String, isSpeaker: Boolean) {
        val cid = _state.value.activeStageChannelId ?: return
        scope.launch { runCatching { api.setStageSpeaker(cid, userId, isSpeaker) }; refreshStage() }
    }

    /** Speaker mute toggle. Local-only — stage join doesn't create a voice_state
     *  row, so there is no /voice/state to sync (iOS toggleVoiceMute's REST post
     *  is likewise skipped when voiceChannelId is nil). */
    fun toggleStageMute() {
        if (_state.value.activeStageChannelId == null || !_state.value.myStageSpeaker) return
        scope.launch { voice.toggleStageMute() }
    }

    @Volatile private var rings = com.zekktris.voice.CallRings(android.os.SystemClock::elapsedRealtime)

    /** Accept a ringing call → join it. Decline → REST decline + clear. */
    fun acceptCall() {
        _state.value.incomingCall?.let { answerCallChannel(it.channelId) }
    }

    fun declineCall() {
        _state.value.incomingCall?.let { declineCallChannel(it.channelId) }
    }

    /** An answered call that isn't joined after all (locked, no microphone, no
     *  way through): whoever calls isn't to wait for it. */
    private fun notAnswered(channelId: String) {
        if (rings.answering != channelId) return
        rings.answering = null
        if (_state.value.activeVoiceChannelId != channelId) declineCallChannel(channelId)
    }

    private fun stopRinging(channelId: String) {
        _state.update { if (it.incomingCall?.channelId == channelId) it.copy(incomingCall = null) else it }
        clearRingFor(channelId)
    }

    // ---- notification-driven actions (background / cold start) ---------------
    // These are called from FCM receivers where the app may have JUST been woken
    // from a killed state, so they key off the push's own channel id
    // instead of assuming `state` (DMs, incomingCall) is loaded yet.

    /** Answer a call from a full-screen ring / push action by channel id. Routes
     *  through the normal pending-voice flow so the UI still requests the mic. */
    fun answerCallChannel(channelId: String) {
        _state.update { if (it.incomingCall?.channelId == channelId) it.copy(incomingCall = null) else it }
        rings.answering = channelId
        requestVoice(channelId)
    }

    /** A call's push has come, with what declines that very call. */
    fun ringCame(channelId: String, declineToken: String) = rings.came(channelId, declineToken)

    /** Decline a call by channel id — REST-declines even if we never held the
     *  incomingCall in state (killed process woken only by the ring push).
     *  [onDone] fires once the request has settled so a BroadcastReceiver can
     *  keep its process alive until then (see [sendQuickReply]). */
    fun declineCallChannel(channelId: String, onDone: () -> Unit = {}) {
        stopRinging(channelId)
        val declining = rings.declining
        declining += channelId
        scope.launch {
            api.declineCall(channelId, rings.tokenFor(channelId))
            declining -= channelId
            onDone()
        }
    }

    /** Decrypt an E2EE push-preview ciphertext for [channelId] with the stored
     *  channel key, or null if we don't hold it (locked / not set up on this
     *  device). Lets a notification show the real preview instead of "Encrypted
     *  message" without the server ever seeing plaintext. Hidden words stay
     *  hidden there, as in the text the server sends for other chats. */
    fun decryptPushPreview(channelId: String, wire: String): String? {
        val key = e2eeKeyFor(channelId) ?: return null
        return runCatching { com.zekktris.crypto.E2EE.decrypt(wire, key) }.getOrNull()?.let(HiddenText::without)
    }

    /**
     * The photo of an E2EE push: fetch the ENCRYPTED thumbnail at [url] (the
     * push's `e2eeImageUrl` — only sent while previews are on for this DM)
     * and decrypt it with the channel key, in memory: the plaintext never
     * touches disk (com.zekktris.push.NotificationImages serves it to the
     * system from memory). Null without the key on this device, over
     * [PUSH_IMAGE_MAX_BYTES] (a 480px thumbnail is a few dozen KB), on a
     * failed download or a blob that doesn't verify. The caller bounds the time.
     */
    suspend fun decryptPushImage(channelId: String, url: String): ByteArray? {
        val key = e2eeKeyFor(channelId) ?: return null
        val blob = api.fetchBytesCapped(url, PUSH_IMAGE_MAX_BYTES) ?: return null
        return withContext(Dispatchers.Default) { com.zekktris.crypto.E2EE.decryptBytes(blob, key) }
    }

    /** Send an inline notification quick-reply. [isE2EE] is what the push said
     *  of the chat: if it was encrypted then, nothing goes out readable. That it
     *  wasn't counts for nothing. [shown] is what stood on the notification.
     *  [onDone] fires once the POST has landed or failed, so a
     *  BroadcastReceiver can keep its process alive until then. */
    fun sendQuickReply(channelId: String, text: String, isE2EE: Boolean, shown: Shown, onDone: () -> Unit) {
        val nonce = UUID.randomUUID().toString()
        scope.launch {
            uploadWork[nonce] = coroutineContext.job // Ends with the sign-out.
            sentHere += nonce
            try {
                runCatching {
                    val key = sendingKey(channelId)
                    if (key == null) {
                        check(!isE2EE) { "would go readable" }
                        // Without an encrypted chat there is none to take it for.
                        val isClear = shown.names(channelInMemory(channelId)) ||
                            dmsAreUpToDate() && _state.value.dms.none { it.isE2EE }
                        if (!isClear) throw NotSent("This chat isn't encrypted, and the notification didn't name it.")
                    }
                    api.sendMessage(channelId, seal(text, key), nonce, null)
                }.onSuccess {
                    onSent(channelId, it)
                    bumpRecency(channelId)
                }.onFailure {
                    if (it is kotlinx.coroutines.CancellationException) throw it
                    sentHere -= nonce
                    val again = if (isDeletedSince(it)) null else SendAgain(nonce, text, emptyList(), null)
                    if (_state.value.phase == Phase.Auth) return@onFailure tell("Open Zekktris to reply.")
                    giveBack(channelId, Unsent(emptyList(), text, again = again))
                    tell("${refusal(it) ?: "Your reply wasn't sent."} What you wrote is in the chat's text box.")
                }
            } finally {
                uploadWork.remove(nonce)
                onDone()
            }
        }
    }

    /** Take down a posted incoming-call ring for [channelId]. The ring is an
     *  ONGOING notification (unswipeable), so nothing but this dismisses it —
     *  and it must work in a push-woken process where `incomingCall` was never
     *  set. Idempotent: a no-op when no ring is showing. */
    fun clearRingFor(channelId: String) {
        push.cancelIncomingCall(channelId)
    }

    /** The server dropped us from our own call → tear down LiveKit locally.
     *  A declined outgoing call ends here (the decline evicts the caller):
     *  the ringback stops at once, before the teardown's hangup chime. */
    private fun handleSelfVoiceEnd() {
        voice.setRingback(false)
        scope.launch { voice.disconnect() }
        // A ring posted by the push (cold process) outlives the call itself —
        // clear it here too or it hangs around after the call has ended.
        _state.value.activeVoiceChannelId?.let { clearRingFor(it) }
        _state.update {
            it.copy(
                activeVoiceChannelId = null, callPeerSeenChannelId = null,
                speakingUserIds = emptySet(), selfMuted = false, voiceTokenMissing = false,
            )
        }
    }

    /** Ring when someone joins a 1:1 DM we're a recipient of and we're free. */
    private fun maybeRing(vs: com.zekktris.data.model.VoiceState) {
        val st = _state.value
        if (st.activeVoiceChannelId != null || st.incomingCall != null) return
        val dm = st.dms.firstOrNull { it.id == vs.channelId } ?: return
        if (dm.type != "dm") return
        val caller = dm.recipients?.firstOrNull { it.id == vs.userId } ?: return
        if (!rings.isNew(dm.id, mine = st.voiceStates[st.me?.id]?.channelId)) return
        _state.update { it.copy(incomingCall = IncomingCall(dm.id, vs.userId, caller.bestName)) }
    }

    /** Stop ringing if the caller who was ringing us has left voice. */
    private fun maybeCancelRing(userId: String) {
        // Resolve the channel WITHOUT requiring `incomingCall`: when the ring came
        // from a push into a cold process the in-memory call state was never set,
        // and keying off it left the ongoing (unswipeable) ring on screen forever
        // after the caller hung up. Fall back to the 1:1 DM shared with them —
        // iOS handleIncomingCall does exactly this on a channelId==null state.
        val call = _state.value.incomingCall
        val channelId = call?.takeIf { it.callerId == userId }?.channelId
            ?: _state.value.dms.firstOrNull { dm ->
                dm.type == "dm" && dm.recipients?.any { r -> r.id == userId } == true
            }?.id
            ?: return
        stopRinging(channelId)
        if (rings.answering == channelId) {
            rings.answering = null
            _state.update { if (it.pendingVoiceChannelId == channelId) it.copy(pendingVoiceChannelId = null) else it }
        }
    }

    /** 1:1 auto-hangup: when the peer leaves our active DM call, hang up too. */
    private fun maybeAutoHangup() {
        val st = _state.value
        val cid = st.activeVoiceChannelId ?: return
        val dm = st.dms.firstOrNull { it.id == cid } ?: return // guild voice never auto-hangs
        if (dm.type != "dm") return
        val meId = st.me?.id
        val others = st.voiceStates.values.count { it.channelId == cid && it.userId != meId }
        if (others == 0) leaveCurrentVoice()
    }

    /** Throttled typing signal — at most one POST per 4s of continuous typing. */
    private var lastTypingSentAt = 0L
    fun noteTyping(channelId: String) {
        noteInteraction()
        val now = System.currentTimeMillis()
        if (now - lastTypingSentAt < 3_000) return
        lastTypingSentAt = now
        scope.launch { api.sendTyping(channelId) }
    }

    // ---- friends / mentions / saved / scheduled / events ---------------------

    // ---- user profile card --------------------------------------------------

    /** Open the profile card for a user; refresh relationships + fetch the full
        profile (bio/banner/canMessage/tier that list-derived users lack). */
    fun openProfile(user: com.zekktris.data.model.PublicUser) {
        _state.update { it.copy(profileUser = user) }
        loadRelationships()
        scope.launch {
            val full = runCatching { api.getUserProfile(user.id) }.getOrNull()
            if (full != null) _state.update { if (it.profileUser?.id == user.id) it.copy(profileUser = full) else it }
        }
    }

    fun openProfileById(userId: String) {
        loadRelationships()
        scope.launch {
            val u = runCatching { api.getUserProfile(userId) }.getOrNull() ?: return@launch
            _state.update { it.copy(profileUser = u) }
        }
    }

    fun closeProfile() = _state.update { it.copy(profileUser = null) }

    /** Message from the profile card: close it, then open/create the DM. */
    fun messageFromProfile(userId: String) { closeProfile(); openDM(userId) }

    /** Call from the profile card: open the DM, then start a voice call in it. */
    fun callFromProfile(userId: String) { closeProfile(); openDM(userId, thenCall = true) }

    /** Null once the moderators have it, else why they don't. */
    suspend fun reportUser(guildId: String, userId: String, reason: String, details: String): String? =
        runCatching { api.reportUser(guildId, userId, reason, details) }.exceptionOrNull()
            ?.let { (it as? com.zekktris.data.ApiException)?.message ?: "Couldn't send the report. Check your connection." }

    /**
     * Refetch the friend/blocked list. Returns true only when the fetch actually
     * succeeded — callers that are about to act on the blocked set (see
     * [blockUser]) must be able to tell a real answer from a kept-stale one.
     */
    private suspend fun refreshRelationships(): Boolean {
        val presenceBefore = _state.value.presence
        val r = runCatching { api.listRelationships() }.getOrNull() ?: return false
        _state.update { it.copy(relationships = r) }
        seedPresence(r.map { rel -> rel.user }, presenceBefore)
        relationshipsLoaded = true
        // The share sheet filters on this list, so a completed refresh is the
        // trigger that both (a) releases the cold-start publish that was waiting
        // on [relationshipsLoaded], and (b) reacts to a block made on ANOTHER
        // device, which reaches this client only through this list. Revoke first
        // — the republish cannot evict a cached long-lived shortcut on its own.
        revokeBlockedShareShortcuts()
        refreshShareShortcuts()
        return true
    }

    fun loadRelationships() {
        scope.launch { refreshRelationships() }
    }

    /** Send a friend request. Calls back null on success, or an error string. */
    fun addFriend(username: String, onResult: (String?) -> Unit) {
        scope.launch {
            val err = runCatching { api.addFriend(username.trim()) }
                .fold(onSuccess = { null }, onFailure = {
                    if ((it as? com.zekktris.data.ApiException)?.status == 404) "No user with that username."
                    else "Couldn't send the request."
                })
            if (err == null) loadRelationships()
            onResult(err)
        }
    }

    fun acceptFriend(targetId: String) {
        scope.launch {
            runCatching { api.acceptFriend(targetId) }
            refreshPetsWithUser(targetId)
            loadRelationships()
        }
    }

    /** Remove friend / decline incoming / cancel outgoing — one endpoint. */
    fun removeFriend(targetId: String) {
        scope.launch {
            runCatching { api.removeFriend(targetId) }
            refreshPetsWithUser(targetId)
            loadRelationships()
        }
    }

    fun blockUser(targetId: String) {
        scope.launch {
            // Record the intent BEFORE the request: from here on the share-sheet
            // filter excludes this peer whether or not the server ever confirms.
            locallyBlockedIds = locallyBlockedIds + targetId
            runCatching { api.blockUser(targetId) }
            refreshPetsWithUser(targetId)
            // Blocking someone must also pull them out of the SYSTEM share sheet,
            // where their name + face would otherwise stay published as a direct
            // share target. Explicitly, not via the republish: a republish drops
            // them from the dynamic set but does NOT evict the system's CACHED
            // copy of a long-lived shortcut.
            //
            // Order matters. Kill any debounced publish still armed BEFORE
            // revoking (cancelAndJoin, so it cannot be mid-write and land after
            // us) — it was scheduled against a relationship list that still says
            // this peer is fine to publish.
            // (Bare, not wrapped in runCatching — `join` never rethrows the
            // joined job's failure, so the only thing that can throw here is
            // OUR OWN cancellation, which must propagate rather than be eaten.)
            shareShortcutJob?.let { job ->
                shareShortcutJob = null
                job.cancelAndJoin()
            }
            // `remove`, not `removePublished`: this is the one moment the user
            // explicitly asked for this person to go away, so the removal is
            // unconditional rather than gated on our own published-id
            // bookkeeping (whose write is itself best-effort — if it was ever
            // lost, the intersecting variant would skip a shortcut the system
            // still has cached).
            _state.value.dms
                .filter { ch -> ch.type == "dm" && ch.recipients.orEmpty().any { it.id == targetId } }
                .forEach { ch -> runCatching { com.zekktris.share.ShareShortcuts.remove(appContext, ch.id) } }
            // On success this republishes from the fresh list (which now filters
            // this peer out). On FAILURE it deliberately publishes nothing: the
            // cached list still has this peer as unblocked, so republishing from
            // it would restore the very shortcut just revoked. Leaving the
            // removal standing until some later refresh succeeds is the safe
            // direction — the entry is gone either way, and re-earning it costs
            // nothing but a menu slot.
            refreshRelationships()
        }
    }

    fun unblockUser(targetId: String) {
        scope.launch {
            runCatching { api.unblockUser(targetId) }
            locallyBlockedIds = locallyBlockedIds - targetId
            refreshPetsWithUser(targetId)
            // Eligible to be a share target again — but only republish off a
            // list we actually re-fetched, which refreshRelationships does for
            // us on success. On failure the peer stays absent from the sheet.
            refreshRelationships()
        }
    }

    /** A block or unblock opens or closes the pet actions of our DMs with
     *  [targetId] (GET's canAct), and so does a friendship starting or
     *  ending (accept / remove) when either side's DMs are friends-only
     *  under supervision. No event says so: re-read their pets once the
     *  request has answered, whether or not it worked — the GET is the
     *  truth either way. Mirrors web's applyRelationship. */
    private fun refreshPetsWithUser(targetId: String) {
        val st = _state.value
        ZekkPet.dmIdsWithUser(st.dms, st.dmPets, targetId).forEach(::refreshDmPet)
    }

    fun loadMentions() {
        scope.launch {
            val m = runCatching { api.listMentions() }.getOrNull() ?: return@launch
            _state.update { it.copy(mentions = m) }
        }
    }

    fun dismissMention(messageId: String) {
        _state.update { it.copy(mentions = it.mentions.filterNot { m -> m.id == messageId }) }
        scope.launch { runCatching { api.dismissMention(messageId) } }
    }

    fun clearMentions() {
        _state.update { it.copy(mentions = emptyList()) }
        scope.launch { runCatching { api.clearMentions() } }
    }

    fun loadSaved() {
        scope.launch {
            val s = runCatching { api.listSaved() }.getOrNull() ?: return@launch
            _state.update { it.copy(saved = s, savedIds = s.map { m -> m.message.id }.toSet()) }
        }
    }

    fun unsave(messageId: String) {
        _state.update { it.copy(saved = it.saved.filterNot { s -> s.message.id == messageId }, savedIds = it.savedIds - messageId) }
        scope.launch { runCatching { api.unsaveMessage(messageId) } }
    }

    /** Toggle bookmark from the message action sheet (optimistic saved-id set). */
    fun toggleSave(message: Message) {
        val id = message.id
        val saved = _state.value.savedIds.contains(id)
        _state.update { it.copy(savedIds = if (saved) it.savedIds - id else it.savedIds + id) }
        scope.launch { runCatching { if (saved) api.unsaveMessage(id) else api.saveMessage(id) } }
    }

    /** The last forward that came to nothing (what and where to), and its nonce:
     *  only the answer can have been lost, and done again it isn't posted twice. */
    private var failedForward: Pair<String, String>? = null

    /** Forward a message into another channel (sends an empty message carrying
        forwardFromMessageId), then jump there. A rejected forward (timed out in
        the destination, snapshot blocked by its automod…) stays put and hands
        the server's reason to [onError]. */
    fun forwardMessage(message: Message, channelId: String, onError: (String) -> Unit = {}) {
        val what = "${message.id} to $channelId"
        val nonce = failedForward?.takeIf { it.first == what }?.second ?: UUID.randomUUID().toString()
        failedForward = null
        sentHere += nonce
        val from = _state.value.selectedChannelId
        scope.launch {
            uploadWork[nonce] = coroutineContext.job // Ends with the sign-out.
            val sent = runCatching { api.sendMessage(channelId, "", nonce, null, message.id) }
            uploadWork.remove(nonce)
            sent
                // (Unless they have gone somewhere else meanwhile.)
                .onSuccess { if (_state.value.selectedChannelId == from) selectChannel(channelId) }
                .onFailure {
                    if (it is kotlinx.coroutines.CancellationException) throw it
                    sentHere -= nonce
                    if (!isDeletedSince(it)) failedForward = what to nonce
                    onError(refusal(it) ?: "Couldn't forward the message.")
                }
        }
    }

    fun loadScheduled() {
        scope.launch {
            val s = runCatching { api.listScheduled() }.getOrNull() ?: return@launch
            _state.update { it.copy(scheduled = s.sortedBy { m -> m.scheduledFor }) }
        }
    }

    /**
     * Queue [content] for delivery to [channelId] at [isoWhen] (ISO-8601).
     * [onDone] gets null, or a user-facing error string. In an E2EE DM the
     * plaintext is pre-encrypted here (the server stores + fires the ciphertext
     * verbatim; the recipient decrypts on receipt like any encrypted message).
     */
    fun scheduleMessage(channelId: String, content: String, isoWhen: String, onDone: (String?) -> Unit) {
        val work = UUID.randomUUID().toString()
        scope.launch {
            uploadWork[work] = coroutineContext.job // Ends with the sign-out.
            val why = try {
                val sm = api.scheduleMessage(channelId, forTheWire(channelId, content), isoWhen)
                _state.update { it.copy(scheduled = (it.scheduled + sm).sortedBy { m -> m.scheduledFor }) }
                null
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                refusal(e) ?: "Couldn't schedule this message. Check your connection and try again."
            } finally {
                uploadWork.remove(work)
            }
            onDone(why)
        }
    }

    fun cancelScheduled(id: String) {
        _state.update { it.copy(scheduled = it.scheduled.filterNot { s -> s.id == id }) }
        scope.launch { runCatching { api.cancelScheduled(id) } }
    }

    fun loadMyEvents() {
        scope.launch {
            val e = runCatching { api.listMyEvents() }.getOrNull() ?: return@launch
            _state.update { it.copy(myEvents = e) }
        }
    }

    /** Cross-DM search; suspend so the screen can await results on submit. */
    /** Channel-scoped message search (iOS store.searchMessages). */
    suspend fun searchChannelMessages(channelId: String, query: String): List<Message> =
        runCatching { api.searchMessages(channelId, query) }.getOrDefault(emptyList())

    suspend fun searchDms(query: String): List<Message> =
        runCatching { api.searchDms(query) }.getOrDefault(emptyList())

    // ---- account security (suspend wrappers; null = success, else message) ---

    private fun securityError(e: Throwable, wrongPw: String = "Incorrect password."): String {
        val status = (e as? com.zekktris.data.ApiException)?.status
        return when (status) {
            401 -> wrongPw
            429 -> "Too many attempts — try again in a few minutes."
            else -> "Something went wrong. Check your details and try again."
        }
    }

    /**
     * Change the password, then register this device for push again: the
     * server signs out every other session, and may drop this device's own
     * push registration along with theirs (see [PasswordChange]). Runs on the
     * store's scope, so leaving the screen while the answer is on its way
     * can't skip the registration once the server has changed the password.
     */
    suspend fun changePassword(current: String, new: String): String? =
        scope.async {
            PasswordChange.changeThenRegisterPush(
                change = { api.changePassword(current, new) },
                registerPush = { push.registerCurrentToken() },
            )
        }.await()?.let { securityError(it) }

    suspend fun changeUsername(username: String, currentPassword: String): String? =
        runCatching { api.changeUsername(username, currentPassword) }
            .fold({ updated -> _state.update { it.copy(me = updated) }; null }, { securityError(it) })

    suspend fun requestEmailChange(newEmail: String, currentPassword: String): String? =
        runCatching { api.requestEmailChange(newEmail, currentPassword) }
            .fold({ null }, { securityError(it) })

    suspend fun totpStatus() = runCatching { api.totpStatus() }.getOrNull()
    suspend fun totpBegin() = runCatching { api.totpBegin() }.getOrNull()
    suspend fun totpConfirm(code: String, currentPassword: String) =
        runCatching { api.totpConfirm(code, currentPassword) }.getOrNull()
    suspend fun totpDisable(code: String): Boolean =
        runCatching { api.totpDisable(code) }.isSuccess

    // ── Device-approval login: the APPROVER half (this device is signed in) ──
    // Endpoints shared with iOS/web. See runDeviceLogin below for the other
    // half, and apps/api/src/auth/device-login-store.ts for why the approval
    // screen is a security control rather than a formality.

    /** Look up what a scanned/typed code is asking for. Null when the code is
     *  unknown or expired (404) — deliberately indistinguishable, so this is
     *  never an oracle for "does this code exist". */
    suspend fun lookupDeviceLogin(userCode: String): com.zekktris.data.model.DeviceLoginRequestInfo? =
        runCatching { api.deviceLoginLookup(userCode) }.getOrNull()

    /** Approve. Returns null on success, else a message to show. */
    suspend fun approveDeviceLogin(userCode: String): String? =
        decideDeviceLogin(userCode, approve = true)

    /** Deny. Returns null on success, else a message to show. */
    suspend fun denyDeviceLogin(userCode: String): String? =
        decideDeviceLogin(userCode, approve = false)

    private suspend fun decideDeviceLogin(userCode: String, approve: Boolean): String? = try {
        if (approve) api.deviceLoginApprove(userCode) else api.deviceLoginDeny(userCode)
        null
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: com.zekktris.data.ApiException) {
        when (e.status) {
            404 -> "That request expired. Ask the other device for a new code."
            // Approve and deny race to a single atomic outcome; whoever lost
            // needs to know the decision was already made, not retry.
            409 -> "That request was already answered."
            429 -> "Too many attempts. Wait a moment and try again."
            else -> "Couldn't reach Zekktris. Try again."
        }
    } catch (e: Exception) {
        "Couldn't reach Zekktris. Try again."
    }

    suspend fun listSessions() = runCatching { api.listSessions() }.getOrDefault(emptyList())
    suspend fun revokeSession(id: String): Boolean =
        runCatching { api.revokeSession(id) }.isSuccess

    // ---- gateway dispatch ---------------------------------------------------

    /** A message as it comes in: its nonce means something only on our own
     *  (every member gets it, and anyone can send any nonce), so anyone
     *  else's loses it, and no row of theirs can be taken for one of our
     *  sends ([Disappearing.isRowOf], the open chat's timed-row cleanup). */
    private fun ownNonceOnly(m: Message): Message {
        val me = _state.value.me?.id ?: return m
        return if (m.nonce != null && (m.authorId ?: m.author?.id) != me) m.copy(nonce = null) else m
    }

    private fun onDispatch(d: Gateway.Dispatch) {
        when (d.type) {
            "READY" -> onReady(d.data)
            "RESUMED" -> {
                _state.value.selectedChannelId?.let { id -> scope.launch { syncNewMessages(id) } }
                followServerBar(ServerBar())
                // A resume replays buffered dispatches, but read-states advanced
                // by a cross-device read (no live event) and @-mention badges
                // (never carried by live MESSAGE_CREATE) don't converge from the
                // replay — REPLACE them from server truth. Idempotent.
                scope.launch {
                    runCatching { api.listReadStates() }.getOrNull()?.let { rs ->
                        _state.update { it.copy(readStates = rs.associateBy { s -> s.channelId }) }
                    }
                }
            }
            "MESSAGE_CREATE", "MESSAGE_UPDATE" -> decodeMessage(d.data)?.let(::ownNonceOnly)?.let { m ->
                // The echo of an attachment send the user cancelled, which beat
                // the cancel to the server: cancelled means not sent, so it is
                // deleted rather than shown (its MESSAGE_DELETE follows). Every
                // member gets the nonce, so only our own message counts. (A
                // server that doesn't say the try is from before 2026-12-13:
                // there each posts a message of its own.)
                if (d.type == "MESSAGE_CREATE" && m.nonce != null) {
                    val tryId = ((d.data as? JsonObject)?.get("attemptId") as? JsonPrimitive)?.contentOrNull ?: m.nonce
                    if (cancelledTries.remove(tryId)) {
                        scope.launch { runCatching { api.deleteMessage(m.channelId, m.id) } }
                        return@let
                    }
                }
                // An update (an edit, an embed resolving, a poll tally) only
                // patches a row that is loaded, as web does: one for a row
                // older than the loaded window would otherwise land at its
                // top, and history paging would skip everything between.
                // A new message past a gapped window's gap is held back
                // (upsertMessage), not put in below it.
                val held = upsertMessage(m.channelId, m, insert = d.type == "MESSAGE_CREATE")
                if (d.type == "MESSAGE_CREATE") {
                    // Advance the channel/DM's lastMessageId so unread state is
                    // computed against the true latest — not a pointer that only
                    // listDMs/READY refreshes. Without this, reading a chat and
                    // then a later refresh (or the next message) flips it back to
                    // unread because the read-state was ahead of the stale channel.
                    // A Zekk Pet notice moves neither: the server leaves the DM's
                    // last_message_id alone for one (it never makes the DM unread
                    // or reorders the list), so a bump would light a dot that only
                    // the next channel list took back.
                    if (!ZekkPet.isNotice(m)) {
                        advanceLastMessage(m.channelId, m.id)
                        bumpRecency(m.channelId)
                    }
                    // A disappearing-timer notice carries the new value: keeps
                    // the header right even if DM_SETTINGS_UPDATE was missed.
                    if (Disappearing.isNotice(m)) {
                        Disappearing.noticeTimer(m)?.let { noteDmTimerChange(m.channelId, it) }
                    }
                    val authorId = m.authorId ?: m.author?.id
                    // A pet notice we didn't cause — the sweep's 'asleep' /
                    // 'ran_away' is authored by the DM's user A only nominally
                    // — is not our message: it neither ends our typing nor
                    // moves our read marker past what the other person sent.
                    val petNoticeByOther = ZekkPet.isNoticeNotBy(m, _state.value.me?.id)
                    // A user's message supersedes their typing indicator.
                    if (!petNoticeByOther) authorId?.let { uid -> clearTyping(m.channelId, uid) }
                    // Our OWN message (sent from THIS or another device) must never
                    // light an unread dot for us. The server advances our read-state
                    // on create but emits NO CHANNEL_ACK, and a CLOSED channel never
                    // reaches the foreground ack below — so advance the local marker
                    // here (mirrors iOS/web). Monotonic string guard so an
                    // out-of-order echo can't regress it; require a numeric id to
                    // skip Android's optimistic "pending-$nonce" ids.
                    if (authorId != null && authorId == _state.value.me?.id && !petNoticeByOther &&
                        m.id.isNotEmpty() && m.id.all(Char::isDigit)) {
                        _state.update { st ->
                            val prev = st.readStates[m.channelId]?.lastMessageId
                            if (prev == null || m.id > prev) {
                                st.copy(readStates = st.readStates + (m.channelId to ReadState(
                                    channelId = m.channelId, lastMessageId = m.id, mentionCount = 0,
                                )))
                            } else st
                        }
                    }
                    // Our own live message in a 1:1 DM answers the poke waiting
                    // there, from whichever of our devices sent it (the server
                    // says so in POKE_STATE too; this is just sooner). Not a
                    // scheduled message firing: Pokes.answeredBy. Only 1:1 DMs
                    // ever hold one, so holding one is the 1:1 test.
                    val pokeWaits = m.channelId in _state.value.pendingPokes
                    if (Pokes.answeredBy(m, _state.value.me?.id, pokeWaits)) answerPendingPoke(m.channelId)
                    if (held) {
                        // Below a gapped window's gap: counted on "Jump to
                        // present" — not our own (from another device), nor a
                        // quiet notice — and never acked: that would start a
                        // disappearing countdown for a row the reader can't
                        // see. Counted only while the gap is still there.
                        if (authorId != _state.value.me?.id && !Disappearing.isNotice(m) && !ZekkPet.isNotice(m)) {
                            _state.update { st ->
                                if (m.channelId !in st.gappedWindows) st
                                else st.copy(heldBelowGap = st.heldBelowGap +
                                    (m.channelId to ((st.heldBelowGap[m.channelId] ?: 0) + 1)))
                            }
                        }
                    } else if (appForeground && _state.value.selectedChannelId == m.channelId) {
                        // A message arriving in the conversation we're actively
                        // viewing is already read — advance the ack so an open
                        // chat can never flip to unread under us.
                        scope.launch { ack(m.channelId) }
                    }
                }
            }
            "TYPING_START" -> {
                // Server payload is snake_case: { channel_id, user_id }.
                val obj = d.data?.jsonObject ?: return
                val cid = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                val uid = obj["user_id"]?.jsonPrimitive?.contentOrNull ?: return
                if (uid == _state.value.me?.id) return
                val until = System.currentTimeMillis() + 8_000
                _state.update {
                    val ch = (it.typingByChannel[cid] ?: emptyMap()) + (uid to until)
                    it.copy(typingByChannel = it.typingByChannel + (cid to ch))
                }
                // Expire ~8s after the LATEST signal (later events bump the stamp).
                scope.launch {
                    delay(8_100)
                    _state.update { st ->
                        val ch = st.typingByChannel[cid] ?: return@update st
                        if ((ch[uid] ?: 0L) > System.currentTimeMillis()) return@update st
                        st.copy(typingByChannel = st.typingByChannel + (cid to (ch - uid)))
                    }
                }
            }
            "VOICE_STATE_UPDATE" -> {
                // camelCase VoiceState; channelId == null ⇒ that user left voice.
                val vs = decode<com.zekktris.data.model.VoiceState>(d.data) ?: return
                val meId = _state.value.me?.id
                // The channel this user was in BEFORE we mutate the roster — needed
                // to decide whether a leave actually emptied OUR call.
                val priorChannelId = _state.value.voiceStates[vs.userId]?.channelId
                _state.update { st ->
                    val map = st.voiceStates.toMutableMap()
                    if (vs.channelId == null) map.remove(vs.userId) else map[vs.userId] = vs
                    // Latched in this same update, so the ringback can't see the
                    // peer gone without having seen them there: a quick answer
                    // and hang-up mustn't ring the caller again.
                    st.copy(
                        voiceStates = map,
                        callPeerSeenChannelId = com.zekktris.voice.Ringback.peerSeenLatch(
                            st.callPeerSeenChannelId, st.activeVoiceChannelId, meId, map.values,
                        ),
                    )
                }
                if (vs.userId == meId && vs.channelId == null && _state.value.activeVoiceChannelId != null) {
                    handleSelfVoiceEnd(); return
                }
                // Our own join fans out to every device we have, so a join into a
                // channel we weren't already in means the call was answered (here
                // or elsewhere) — take this device's ring down. Nothing else can:
                // the ring notification is ongoing.
                val selfJoined = if (vs.userId == meId) vs.channelId else null
                if (selfJoined != null && priorChannelId != selfJoined) stopRinging(selfJoined)
                // Ambient join/leave blips for the call we're IN. Deliberately
                // narrow, because this event also fires for mute/deafen changes:
                //  - never for ourselves (our own arrival/exit is CONNECT/HANGUP;
                //    doubling them is wrong),
                //  - only when the user's channel actually CHANGED (priorChannelId
                //    differs), so a peer toggling their mic stays silent,
                //  - only for OUR active channel — other channels are silent.
                // Deafen suppression + the 300 ms rate limit live in VoiceManager.
                val activeVoice = _state.value.activeVoiceChannelId
                if (vs.userId != meId && activeVoice != null && priorChannelId != vs.channelId) {
                    if (vs.channelId == activeVoice) voice.playPeerJoined()
                    else if (priorChannelId == activeVoice) voice.playPeerLeft()
                }
                if (vs.userId != meId && vs.channelId != null) maybeRing(vs)
                // The ringing caller gave up (left voice) before we answered →
                // stop ringing instead of looping the ringtone forever.
                if (vs.userId != meId && vs.channelId == null) maybeCancelRing(vs.userId)
                // Auto-hang-up ONLY when a PEER actually LEFT the DM call we're in.
                // Firing on every update (incl. joins/updates, or a reconnect that
                // momentarily blanks the roster) would drop a live 1:1 call the
                // instant the peer flickered out of voiceStates — the reported
                // "switching chats drops the call / won't reconnect" bug.
                if (vs.userId != meId && vs.channelId == null &&
                    priorChannelId != null && priorChannelId == _state.value.activeVoiceChannelId) {
                    maybeAutoHangup()
                }
            }
            "STAGE_PARTICIPANTS_UPDATE" -> {
                // Snake_case envelope { guild_id, channel_id, participants } with a
                // camelCase StageParticipantDTO list — the full post-mutation roster
                // (bulk replace). Only relevant for the stage we're connected to.
                val obj = d.data?.jsonObject ?: return
                val cid = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                if (cid != _state.value.activeStageChannelId) return
                val list = decode<List<com.zekktris.data.model.StageParticipant>>(obj["participants"]) ?: return
                applyStageParticipants(cid, list)
            }
            "MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE" -> {
                // Snake_case: { channel_id, message_id, user_id, emoji }.
                val obj = d.data?.jsonObject ?: return
                val cid = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                val mid = obj["message_id"]?.jsonPrimitive?.contentOrNull ?: return
                val emoji = obj["emoji"]?.jsonPrimitive?.contentOrNull ?: return
                val uid = obj["user_id"]?.jsonPrimitive?.contentOrNull
                patchReaction(cid, mid, emoji, add = d.type == "MESSAGE_REACTION_ADD", mine = uid == _state.value.me?.id)
            }
            "POKE" -> {
                // Snake_case: { channel_id, poke_type, emoji, initiator_id,
                // initiator_name, id, created_at } (no id / created_at from a
                // server without poke_state). Broadcast to the whole DM
                // audience INCLUDING the poker.
                val e = Pokes.parseEvent(d.data) ?: return
                val cid = e.channelId
                if (e.initiatorId == _state.value.me?.id) {
                    // Our own poke, from this or another of our devices. Poking
                    // back answers the poke waiting for us there (a poke_state
                    // server also says so in POKE_STATE).
                    if (cid.isNotEmpty()) {
                        answerPendingPoke(cid)
                        _state.update { it.copy(petShakes = it.petShakes + (cid to com.zekktris.data.PetMotion.now())) }
                    }
                    return
                }
                val openOnScreen = cid.isNotEmpty() && isLookedAt(cid)
                val muted = cid.isNotEmpty() && isDmMuted(cid)
                // The pending poke outlives the banner: it is what the poke
                // leaves behind for someone who wasn't looking at the screen.
                if (cid.isNotEmpty()) {
                    updatePendingPoke(cid) {
                        Pokes.afterPoke(it, e, Instant.now().toString(), "local-${UUID.randomUUID()}")
                    }
                    // Landed in the DM on screen: its pending bar shows it, so
                    // it has been seen. After a beat: the server stores the
                    // poke just AFTER sending this event, and the listing that
                    // marks it seen must find it there.
                    if (openOnScreen) {
                        raisePoke(cid)
                        scope.launch {
                            delay(POKE_SEEN_DELAY_MS)
                            lookAtPendingPoke(cid, opened = false)
                        }
                    }
                }
                // (The list can't show a poke that names no chat.)
                val listOnScreen = cid.isNotEmpty() && dmListShown &&
                    _state.value.let { !it.callPageOpen && it.incomingCall == null }
                if (!Pokes.showsBanner(openOnScreen, listOnScreen, muted)) return
                val banner = PokeBanner(
                    id = UUID.randomUUID().toString(),
                    emoji = e.emoji,
                    name = e.initiatorName,
                    channelId = cid,
                    pokeType = e.pokeType,
                )
                _state.update { it.copy(pokeBanner = banner) }
                // Auto-dismiss (the same time on every platform); a newer poke
                // mid-display owns dismissal.
                scope.launch {
                    delay(Pokes.BANNER_MS)
                    _state.update { if (it.pokeBanner?.id == banner.id) it.copy(pokeBanner = null) else it }
                }
            }
            "POKE_STATE" -> {
                // Our pending poke on one DM, now — seen, answered or
                // dismissed on any of our devices (servers with poke_state;
                // only ever sent to our own connections). A new poke comes as
                // POKE, never here.
                val s = Pokes.parseState(d.data) ?: return
                updatePendingPoke(s.channelId) { cur -> Pokes.afterState(cur, s.pending) }
                // Answered or dismissed elsewhere: its notification goes too.
                if (s.pending == null) push.clearPokeNotification(s.channelId)
            }
            "ACHIEVEMENT_UNLOCK" -> {
                // Only sent to our own connections. Payload (snake-free): { id,
                // name, description, marker }. Celebrate with a transient banner.
                val obj = d.data?.jsonObject ?: return
                val name = obj["name"]?.jsonPrimitive?.contentOrNull ?: return
                val banner = AchievementBanner(
                    id = obj["id"]?.jsonPrimitive?.contentOrNull ?: UUID.randomUUID().toString(),
                    name = name,
                    detail = obj["description"]?.jsonPrimitive?.contentOrNull ?: "",
                    marker = obj["marker"]?.jsonPrimitive?.contentOrNull ?: "🏅",
                )
                _state.update { it.copy(achievementBanner = banner) }
                scope.launch {
                    delay(6_000)
                    _state.update { if (it.achievementBanner?.id == banner.id) it.copy(achievementBanner = null) else it }
                }
            }
            "MESSAGE_DELIVERED", "MESSAGE_VIEWED" -> {
                // Snake_case: { channel_id, message_ids[], delivered_at|viewed_at }.
                val obj = d.data?.jsonObject ?: return
                val cid = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                val ids = obj["message_ids"]?.let { el ->
                    runCatching { el.jsonArray.mapNotNull { it.jsonPrimitive.contentOrNull } }.getOrNull()
                } ?: return
                val stampKey = if (d.type == "MESSAGE_DELIVERED") "delivered_at" else "viewed_at"
                val stamp = obj[stampKey]?.jsonPrimitive?.contentOrNull ?: Instant.now().toString()
                _state.update { st ->
                    val list = st.messagesByChannel[cid] ?: return@update st
                    val idSet = ids.toSet()
                    val next = list.map { m ->
                        if (m.id !in idSet) m
                        else if (d.type == "MESSAGE_DELIVERED") m.copy(deliveredAt = m.deliveredAt ?: stamp)
                        else m.copy(viewedAt = m.viewedAt ?: stamp, deliveredAt = m.deliveredAt ?: stamp)
                    }
                    st.copy(messagesByChannel = st.messagesByChannel + (cid to next))
                }
            }
            "MESSAGE_REACTION_REMOVE_ALL" -> {
                val obj = d.data?.jsonObject ?: return
                val cid = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                val mid = obj["message_id"]?.jsonPrimitive?.contentOrNull ?: return
                _state.update { st ->
                    val list = st.messagesByChannel[cid] ?: return@update st
                    val idx = list.indexOfFirst { it.id == mid }
                    if (idx < 0) return@update st
                    val newList = list.toMutableList().also { it[idx] = it[idx].copy(reactions = emptyList()) }
                    st.copy(messagesByChannel = st.messagesByChannel + (cid to newList))
                }
            }
            "MESSAGE_DELETE" -> {
                val obj = d.data?.jsonObject ?: return
                val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return
                val chId = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                _state.update {
                    val list = it.messagesByChannel[chId] ?: return@update it
                    val rest = list.filterNot { m -> m.id == id }
                    // The disappearing sweep deletes this way too.
                    rollBackLastMessage(
                        it.copy(messagesByChannel = it.messagesByChannel + (chId to rest)),
                        chId, if (rest.size < list.size) setOf(id) else emptySet(), rest,
                    )
                }
            }
            "CHANNEL_ACK" -> decode<ReadState>(d.data)?.let { rs ->
                _state.update { it.copy(readStates = it.readStates + (rs.channelId to rs)) }
            }
            "PRESENCE_UPDATE" -> {
                val obj = d.data?.jsonObject ?: return
                val uid = obj["user_id"]?.jsonPrimitive?.contentOrNull ?: return
                val status = obj["status"]?.jsonPrimitive?.contentOrNull ?: return
                _state.update { st ->
                    val next = st.copy(presence = st.presence + (uid to status))
                    // Our own: on a server with multi-device presence these
                    // frames carry our EFFECTIVE status (the own dot, also via
                    // `presence` above), and the guild_id=null one to our own
                    // connections also carries chosen_status, so a pick made
                    // on another device reaches the Settings picker. The pick
                    // goes to both chosenStatus and status (which carries the
                    // pick too). Older servers' frames leave `me` alone (there
                    // its status is the choice).
                    val me = st.me
                    if (me == null || me.id != uid) return@update next
                    val own = com.zekktris.data.DevicePresence.selfFields(
                        status = status,
                        frameChosen = obj["chosen_status"]?.jsonPrimitive?.contentOrNull,
                        knownChosen = me.chosenStatus,
                    ) ?: return@update next
                    next.copy(me = me.copy(chosenStatus = own.chosen, status = own.chosen, effectiveStatus = own.effective))
                }
            }
            "USER_UPDATE" -> onUserUpdate(d.data)
            "SERVER_BAR_UPDATE" -> decode<ServerBar>(d.data)?.let(::followServerBar)
            "MESSAGE_DELETE_BULK" -> {
                // Snake_case: { ids[], channel_id, guild_id }. Server sends this on
                // a channel purge / bulk mod-delete instead of N MESSAGE_DELETE
                // events. Drop them from the cache whether or not it's the open
                // channel (more correct than iOS's open-only guard).
                val obj = d.data?.jsonObject ?: return
                val chId = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                val ids = obj["ids"]?.let { el ->
                    runCatching { el.jsonArray.mapNotNull { it.jsonPrimitive.contentOrNull } }.getOrNull()
                } ?: return
                val idSet = ids.toSet()
                _state.update {
                    val list = it.messagesByChannel[chId] ?: return@update it
                    val rest = list.filterNot { m -> m.id in idSet }
                    val gone = list.mapNotNullTo(HashSet()) { m -> m.id.takeIf { m.id in idSet } }
                    rollBackLastMessage(it.copy(messagesByChannel = it.messagesByChannel + (chId to rest)), chId, gone, rest)
                }
            }
            "CHANNEL_CREATE", "CHANNEL_UPDATE" -> decode<Channel>(d.data)?.let { ch ->
                if (ch.guildId == null) {
                    // A brand-new DM must appear in the DM list the instant it's
                    // created (otherwise the first MESSAGE_CREATE upserts into a
                    // channel the DM list never heard of, and advanceLastMessage/
                    // bumpRecency both no-op → invisible until a refetch). A
                    // CHANNEL_UPDATE also propagates E2EE enable/disable/re-key.
                    // Guard on isDM so a non-DM private channel can't land here.
                    if (ch.isDM) {
                        dmsAge.hear(ch.id)
                        _state.update {
                            val dms = sortDms(listOf(ch) + it.dms.filterNot { d2 -> d2.id == ch.id })
                            it.copy(dms = dms)
                        }
                        if (d.type == "CHANNEL_CREATE") seedPresence(ch.recipients ?: emptyList())
                        registerE2EEPurgeProofIfNeeded(ch.id)
                        // A new/renamed DM belongs in the share sheet too.
                        refreshShareShortcuts()
                    }
                } else {
                    // Guild channel add/rename/topic/perms change — refetch the
                    // guild's channels so the sidebar reflects it. Only if that
                    // guild is already loaded (an unopened guild loads lazily).
                    val gid = ch.guildId
                    if (_state.value.channelsByGuild.containsKey(gid)) {
                        scope.launch { reloadGuildChannelsSafe(gid) }
                    }
                }
            }
            "CHANNEL_DELETE" -> decode<Channel>(d.data)?.let { ch ->
                if (ch.id == _state.value.activeStageChannelId) scope.launch { refreshStage() }
                if (ch.guildId == null) {
                    if (ch.isDM) {
                        _state.update { it.copy(dms = it.dms.filterNot { d2 -> d2.id == ch.id }) }
                        // Revoke its system share-sheet entry with it, else a
                        // deleted conversation keeps leaking a name + face there.
                        runCatching { com.zekktris.share.ShareShortcuts.remove(appContext, ch.id) }
                        refreshShareShortcuts()
                    }
                } else {
                    val gid = ch.guildId
                    // Drop cached history (so it can't flash on a later reopen) and
                    // pop out on a direct match.
                    _state.update { st ->
                        val cleared = st.copy(messagesByChannel = st.messagesByChannel - ch.id)
                        if (cleared.selectedChannelId == ch.id) cleared.copy(selectedChannelId = null)
                        else cleared
                    }
                    // A CHANNEL_DELETE also arrives when a channel is made PRIVATE
                    // for us (override / category cascade), which may drop a
                    // DIFFERENT open channel without a direct id match. Refetch the
                    // filtered list and pop the open channel if it lost visibility.
                    if (_state.value.channelsByGuild.containsKey(gid)) {
                        val openChannel = _state.value.currentChannel
                        scope.launch {
                            val channels = reloadGuildChannelsSafe(gid)
                            if (channels != null && openChannel != null &&
                                openChannel.guildId == gid && channels.none { it.id == openChannel.id }) {
                                _state.update { it.copy(messagesByChannel = it.messagesByChannel - openChannel.id) }
                                closeChannel()
                            }
                        }
                    }
                }
            }
            "GUILD_CREATE", "GUILD_DELETE" -> {
                // Joined/created/left/deleted a guild — refetch the rail. On a
                // delete of the selected guild, drop the selection (mirrors the
                // leave-guild reducer). Act only on a successful list.
                val evtGuildId = d.data?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull
                // The stage we're on may have been that one's.
                scope.launch { refreshStage() }
                scope.launch {
                    val guilds = runCatching { api.listGuilds() }.getOrNull() ?: return@launch
                    _state.update { st ->
                        val gone = d.type == "GUILD_DELETE" && evtGuildId != null && st.selectedGuildId == evtGuildId
                        st.copy(
                            guilds = guilds,
                            selectedGuildId = if (gone) null else st.selectedGuildId,
                            selectedChannelId = if (gone) null else st.selectedChannelId,
                        )
                    }
                }
            }
            "GUILD_UPDATE" -> decode<Guild>(d.data)?.let { g ->
                // Full guild DTO: name/icon/banner/description edits, live.
                _state.update { it.copy(guilds = it.guilds.map { cur -> if (cur.id == g.id) g else cur }) }
            }
            "GUILD_MEMBER_ADD", "GUILD_MEMBER_UPDATE" -> decode<GuildMember>(d.data)?.let { m ->
                // Upsert the member into its guild's cached roster so a role /
                // hoist / timeout change and freshly-joined members appear live.
                // Only if that guild's members are already loaded (else it loads
                // on open). membersByGuild is keyed by guildId (a List), not uid.
                val gid = m.guildId ?: _state.value.selectedGuildId ?: return
                val before = _state.value.membersByGuild[gid]?.find { it.userId == m.userId }
                // With other roles one may do something else here (guildRights).
                if (m.userId == _state.value.me?.id && before?.roleIds != m.roleIds) reloadRights(gid)
                if (_state.value.membersByGuild.containsKey(gid)) {
                    _state.update { st ->
                        val list = st.membersByGuild[gid] ?: return@update st
                        val idx = list.indexOfFirst { it.userId == m.userId }
                        val next = if (idx >= 0) list.toMutableList().also { it[idx] = m } else list + m
                        st.copy(membersByGuild = st.membersByGuild + (gid to next))
                    }
                }
            }
            "GUILD_MEMBER_REMOVE" -> {
                // Snake_case: { guild_id, user_id }. Remove from the cached roster.
                val obj = d.data?.jsonObject ?: return
                val gid = obj["guild_id"]?.jsonPrimitive?.contentOrNull ?: return
                val uid = obj["user_id"]?.jsonPrimitive?.contentOrNull ?: return
                if (_state.value.membersByGuild.containsKey(gid)) {
                    _state.update { st ->
                        val list = st.membersByGuild[gid] ?: return@update st
                        st.copy(membersByGuild = st.membersByGuild + (gid to list.filterNot { it.userId == uid }))
                    }
                }
            }
            "GUILD_ROLE_CREATE", "GUILD_ROLE_UPDATE" -> decode<com.zekktris.data.model.Role>(d.data)?.let { r ->
                // Full role DTO: color / name / permission edits, live. Drives
                // member name colors + hoisted sections. Only if the guild's roles
                // are already loaded.
                val gid = r.guildId ?: _state.value.selectedGuildId ?: return
                if (_state.value.rolesByGuild[gid]?.find { it.id == r.id }?.permissions != r.permissions) reloadRights(gid)
                if (_state.value.rolesByGuild.containsKey(gid)) {
                    _state.update { st ->
                        val list = st.rolesByGuild[gid] ?: return@update st
                        val idx = list.indexOfFirst { it.id == r.id }
                        val next = if (idx >= 0) list.toMutableList().also { it[idx] = r } else list + r
                        st.copy(rolesByGuild = st.rolesByGuild + (gid to next))
                    }
                }
            }
            "GUILD_ROLE_DELETE" -> {
                // Snake_case: { guild_id, role_id }.
                val obj = d.data?.jsonObject ?: return
                val gid = obj["guild_id"]?.jsonPrimitive?.contentOrNull ?: return
                val rid = obj["role_id"]?.jsonPrimitive?.contentOrNull ?: return
                reloadRights(gid)
                if (_state.value.rolesByGuild.containsKey(gid)) {
                    _state.update { st ->
                        val list = st.rolesByGuild[gid] ?: return@update st
                        st.copy(rolesByGuild = st.rolesByGuild + (gid to list.filterNot { it.id == rid }))
                    }
                }
            }
            "GUILD_EMOJIS_UPDATE" -> {
                // Snake_case: { guild_id }. Reload the picker set if it's the open guild.
                val gid = d.data?.jsonObject?.get("guild_id")?.jsonPrimitive?.contentOrNull ?: return
                if (gid == _state.value.selectedGuildId) scope.launch { reloadGuildEmojis(gid) }
            }
            "MESSAGE_POLL_UPDATE" -> {
                // Snake_case: { channel_id, message_id, closed_at }. Patch the one
                // message's poll.closedAt in place (keep myVotes/options/tallies).
                val obj = d.data?.jsonObject ?: return
                val cid = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                val mid = obj["message_id"]?.jsonPrimitive?.contentOrNull ?: return
                val closedAt = obj["closed_at"]?.jsonPrimitive?.contentOrNull ?: return
                _state.update { st ->
                    val list = st.messagesByChannel[cid] ?: return@update st
                    val idx = list.indexOfFirst { it.id == mid }
                    if (idx < 0) return@update st
                    val msg = list[idx]
                    val poll = msg.poll ?: return@update st
                    if (poll.closedAt == closedAt) return@update st
                    val next = list.toMutableList().also { it[idx] = msg.copy(poll = poll.copy(closedAt = closedAt)) }
                    st.copy(messagesByChannel = st.messagesByChannel + (cid to next))
                }
            }
            "DM_SETTINGS_UPDATE" -> {
                // camelCase { channelId, ttlSecondsAfterRead } (older than the
                // snake_case events): the disappearing timer NEW messages get,
                // changed by either side on any device. null = off.
                val u = Disappearing.parseSettingsUpdate(d.data) ?: return
                noteDmTimerChange(u.channelId, u.seconds)
            }
            "DM_PET_UPDATE" -> {
                // camelCase { channelId, pet } like DM_SETTINGS_UPDATE: the
                // DM's Zekk Pet changed (either person, the server's daily
                // check, another device of ours). null = no pet any more.
                val u = ZekkPet.parseUpdate(d.data, api.json) ?: return
                val loaded = _state.value.dmPets.containsKey(u.channelId)
                setDmPet(u.channelId, u.pet)
                // Gone (declined, expired, ran away): may the DM adopt again?
                if (u.pet == null && loaded) refreshDmPet(u.channelId)
            }
            "MESSAGE_EXPIRY" -> {
                // Snake_case { channel_id, expiries: [{ id, expires_at }],
                // server_now }: a read started these messages' countdowns. Ours
                // always (we read them, here or on another device); the
                // author's only when the reader has read receipts on.
                val ev = Disappearing.parseExpiry(d.data) ?: return
                Disappearing.offsetFrom(ev.serverNow, System.currentTimeMillis())?.let { expiryClockOffsetMs = it }
                val offset = clockOffsetMs()
                synchronized(expiryDeadlines) {
                    ev.expiries.forEach { (id, iso) ->
                        // The server's time is the truth; it replaces a local
                        // estimate made after our own ack.
                        Disappearing.localDeadline(iso, offset)?.let { at ->
                            expiryDeadlines[id] = Disappearing.Deadline(ev.channelId, at)
                        }
                    }
                }
                expiryWake.trySend(Unit)
            }
            "DM_STREAK_UPDATE" -> {
                // Snake_case: { channel_id, streak }. Update the streak chip live.
                val obj = d.data?.jsonObject ?: return
                val cid = obj["channel_id"]?.jsonPrimitive?.contentOrNull ?: return
                val streak = (obj["streak"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull() ?: return
                _state.update { st ->
                    val idx = st.dms.indexOfFirst { it.id == cid }
                    if (idx < 0) return@update st
                    val next = st.dms.toMutableList().also { it[idx] = it[idx].copy(streak = streak) }
                    st.copy(dms = next)
                }
                // A DM without a pet may just have become able to adopt one
                // (or the adopt bar's streak count moved), and an open invite
                // may be acceptable again (its streak was rebuilt).
                // DM_PET_UPDATE doesn't cover that, so refetch the
                // eligibility and streak of a DM already loaded.
                val petState = _state.value.dmPets[cid]
                if (petState != null && (petState.pet == null || petState.pet.status == "invited")) refreshDmPet(cid)
            }
            "FAMILY_REQUEST_CREATE", "FAMILY_FLAG_CREATE" -> {
                // Parental-controls activity dispatched to the parent's user
                // audience: refresh the summary if it's already loaded so the
                // Family badge/list updates without reopening the screen. Mirrors
                // iOS. loadFamily() launches its own coroutine (non-suspend here).
                if (_state.value.family != null) loadFamily()
            }
            "FAMILY_SUPERVISION_UPDATE" -> {
                // OUR OWN supervision changed — a guardian edited restrictions, a
                // link was accepted or ended, a server was blocked/unblocked, or
                // the 18+ sweep released us. The server addresses this one to the
                // subject alone, so receiving it means every local supervision
                // gate is stale.
                //
                // Deliberately NOT conditioned on `family != null` like the two
                // above: the gates this feeds (DM/messaging policy, the rail's
                // minor state, and [enforceShareShortcutSupervision] at the end
                // of [refreshFamily], which withdraws already-published share
                // targets) must tighten even if the startup snapshot never
                // landed and the Family screen was never opened.
                //
                // The frame carries the new effective restrictions, but `family`
                // is a FamilySummary — it also holds the guardian list and grace
                // fields this payload deliberately omits — so re-read /family/me
                // rather than splice a partial shape in. [refreshFamily] keeps
                // the last good snapshot when that fetch fails, so a revoked
                // permission can never be re-opened by a failed refresh.
                loadFamily()
                // Which of its chats are encrypted hangs on that too.
                encryptionIsNews()
                // A restriction applied or lifted also opens or closes the
                // open DM's pet actions (GET's canAct), which no pet event
                // covers. A DM that isn't open re-reads its pet when it opens.
                // Mirrors web.
                _state.value.let { st ->
                    st.selectedChannelId?.takeIf { it in st.dmPets }?.let(::refreshDmPet)
                }
            }
        }
    }

    private fun onReady(d: JsonElement?) {
        // Every conversation cached so far may have missed messages while the
        // socket was down. Marked before any later dispatch is handled, so a
        // live message removed meanwhile can't move lastMessageId back past
        // them; the open one's refresh below clears its mark.
        tailGapped += _state.value.messagesByChannel.keys
        // Whether this server keeps pending pokes, settled BEFORE the DM list
        // below is fetched: that list's pending pokes replace ours only when
        // it does (Pokes.authoritative).
        val pokeStateOn = (d as? kotlinx.serialization.json.JsonObject)?.get("features")
            ?.let { runCatching { api.json.decodeFromJsonElement<com.zekktris.data.model.ReadyFeatures>(it) }.getOrNull() }
            ?.pokeState == true
        if (_state.value.pokeStateEnabled != pokeStateOn) _state.update { it.copy(pokeStateEnabled = pokeStateOn) }
        // Changed on another device while this one was away.
        decode<ServerBar>((d as? kotlinx.serialization.json.JsonObject)?.get("user"))
            ?.let(::followServerBar)
        // guilds/private_channels in READY are ID-only stubs; refetch the real
        // trees, and reconcile the open channel (a fresh READY replays nothing).
        scope.launch {
            loadInitial()
            // A fresh IDENTIFY replays nothing, so guild surfaces cached from
            // before the drop are frozen: closed-channel unread (never advances
            // without a live MESSAGE_CREATE), member status dots, and role/member
            // changes never self-heal (selectGuild only fetches when the cache is
            // null). Reconcile every guild we hold cached — acting ONLY on a
            // successful fetch so a transient error can't clobber the cache or pop
            // the user out of a still-valid channel. On the first (cold) READY
            // channelsByGuild is empty and selectedGuildId is null, so this is a
            // no-op; it only does work on a reconnect. Mirrors iOS's repeat-READY
            // reconcile (loadChannels/loadMembers + open-channel re-validate).
            val gid = _state.value.selectedGuildId
            _state.value.channelsByGuild.keys.toList().forEach { g ->
                val open = _state.value.currentChannel
                val channels = reloadGuildChannelsSafe(g)
                // Re-validate the OPEN channel's visibility: a channel made
                // private while we were offline is never delivered as a per-user
                // CHANNEL_DELETE — a reconnect refresh is the only thing that
                // catches it (like iOS/web). Pop out only on a successful list
                // that no longer contains it, and only if it is this server's.
                if (channels != null && open?.guildId == g && channels.none { it.id == open.id } &&
                    _state.value.selectedChannelId == open.id
                ) {
                    closeChannel()
                }
            }
            // Missed PRESENCE_UPDATE / member / role deltas are unrecoverable on a
            // fresh READY — refetch the selected guild's members + roles so status
            // dots and role/member changes converge from the REST snapshot.
            // loadMembers seeds presence with the diff-across-await rule, so a
            // dot that went stale while suspended (its missed delta is NOT
            // "changed during fetch") gets repaired from the REST status.
            if (gid != null) {
                loadMembers(gid)
                loadRoles(gid)
            }
            // A fresh IDENTIFY (>60s drop) replays no MESSAGE_DELETE/UPDATE, so the
            // after-cursor sync would miss deletions/edits/reactions on already-
            // loaded rows. Route the open-channel catch-up through the latest-window
            // reconcile (matches onAppForeground) so those heal on reconnect too,
            // and ack what it brought in: the user is reading it (no-op in the
            // background), and the next poll finds nothing new to ack on.
            _state.value.selectedChannelId?.let { catchUp(it) }
        }
        val obj = d?.jsonObject ?: return
        // Capabilities come with every READY (a RESUMED keeps the last): a
        // server without Zekk Pets shows no pet UI. On a reconnect the open
        // DM's pet is refetched — a DM_PET_UPDATE may have been missed, and a
        // DM selected before the first READY couldn't fetch it yet.
        val features = obj["features"]
            ?.let { runCatching { api.json.decodeFromJsonElement<com.zekktris.data.model.ReadyFeatures>(it) }.getOrNull() }
        val petsOn = features?.zekkPet == true
        if (_state.value.zekkPetEnabled != petsOn) _state.update { it.copy(zekkPetEnabled = petsOn) }
        _state.value.selectedChannelId?.let { refreshDmPet(it) }
        // Our chosen status may have been changed on another device while this
        // one was away. Only the choice: READY's `effectiveStatus` can predate
        // this connection's own recompute, whose PRESENCE_UPDATE follows.
        (obj["user"] as? kotlinx.serialization.json.JsonObject)?.get("chosenStatus")
            ?.let { (it as? JsonPrimitive)?.contentOrNull }
            ?.let { chosen ->
                _state.update { st ->
                    val me = st.me ?: return@update st
                    if (me.chosenStatus == chosen && me.status == chosen) st
                    else st.copy(me = me.copy(chosenStatus = chosen, status = chosen))
                }
            }
        obj["read_state"]?.let { arr ->
            val states = runCatching { api.json.decodeFromJsonElement<List<ReadState>>(arr) }.getOrDefault(emptyList())
            if (states.isNotEmpty()) {
                _state.update { it.copy(readStates = it.readStates + states.associateBy { s -> s.channelId }) }
            }
        }
        // Snake_case `voice_states` (elements are camelCase VoiceState DTOs) —
        // rebuild the voice roster on (re)connect.
        obj["voice_states"]?.let { arr ->
            val vs = runCatching {
                api.json.decodeFromJsonElement<List<com.zekktris.data.model.VoiceState>>(arr)
            }.getOrDefault(emptyList())
            _state.update { st ->
                val snapshot = vs.associateBy { v -> v.userId }
                val active = st.activeVoiceChannelId
                    ?: return@update st.copy(voiceStates = snapshot) // not in a call → snapshot is truth
                // In a call: a possibly-lagging reconnect snapshot must NOT blank
                // the live roster of OUR channel (that would trip auto-hangup and
                // kill the call). Keep any of our participants the snapshot omitted.
                val merged = snapshot.toMutableMap()
                st.voiceStates.forEach { (uid, cur) ->
                    if (cur.channelId == active && !merged.containsKey(uid)) merged[uid] = cur
                }
                st.copy(voiceStates = merged)
            }
            // Answered on another device while this one was away.
            _state.value.let { it.voiceStates[it.me?.id]?.channelId }?.let(::stopRinging)
        }
    }

    private fun decodeMessage(d: JsonElement?): Message? = decode(d)
    private inline fun <reified T> decode(d: JsonElement?): T? =
        d?.let { runCatching { api.json.decodeFromJsonElement<T>(it) }.getOrNull() }

    // ---- helpers ------------------------------------------------------------

    /** Merge [msg] into [channelId]'s rows, kept in id order with optimistic
     *  sends last ([Disappearing.upsertRow]). [insert] false: only replace a
     *  row that is already there. Returns true when a new row was held back
     *  instead: it lies past a gapped window's gap ([AppState.gappedWindows]),
     *  where it would sit under a hole nothing fills — it comes in with the
     *  window's newer pages or the present. Decided in the same update as the
     *  write, so a jump landing on another thread can't slip in between. A
     *  row already there (an edit, an optimistic send's echo) still updates. */
    private fun upsertMessage(channelId: String, msg: Message, insert: Boolean = true): Boolean {
        keepPictures(channelId, msg)
        // A row whose disappearing deadline has passed is gone: never
        // (re)inserted, and an existing copy goes with it.
        val expired = dropExpired(listOf(msg)).isEmpty()
        var held = false
        _state.update { st ->
            held = false
            val list = st.messagesByChannel[channelId] ?: if (insert) emptyList() else return@update st
            val idx = Disappearing.rowIndex(list, msg)
            if (expired) {
                // Every row it stands for: its id's and an optimistic copy.
                val (gone, rest) = list.partition { Disappearing.isRowOf(it, msg) }
                if (gone.isEmpty()) return@update st
                return@update rollBackLastMessage(
                    st.copy(messagesByChannel = st.messagesByChannel + (channelId to rest)),
                    channelId, gone.mapTo(mutableSetOf(msg.id)) { it.id }, rest,
                )
            }
            if (idx < 0 && !insert) return@update st
            if (idx < 0 && Disappearing.isPastGap(msg.id, st.gappedWindows[channelId])) {
                held = true
                return@update st
            }
            st.copy(messagesByChannel = st.messagesByChannel + (channelId to Disappearing.upsertRow(list, msg)))
        }
        return held
    }

    // ---- disappearing messages: local expiry ---------------------------------

    /** Sign-out: the countdowns belong to that account's conversations. */
    private fun clearDisappearingState() {
        synchronized(expiryDeadlines) { expiryDeadlines.clear() }
        dmTimerGen.clear()
        lastAckedId.clear()
        refusedAckId.clear()
        tailGapped.clear()
        pageMissing.clear()
    }

    /** server − device clock: MESSAGE_EXPIRY's precise value, else the last
     *  message page's Date header, else none. */
    private fun clockOffsetMs(): Long = expiryClockOffsetMs ?: api.dateClockOffsetMs ?: 0L

    /** The server's clock now (epoch ms), from this device's and the last
     *  offset seen ([clockOffsetMs]): what the open DM's pet refetch times
     *  18:00 and midnight UTC on, so a phone whose clock is off doesn't
     *  refetch before the server's mood turns and then wait a whole day. */
    fun serverNowMs(): Long = System.currentTimeMillis() + clockOffsetMs()

    /**
     * Ingest filter for every path that writes rows: record the deadlines REST
     * rows carry ([Message.expiresAt], the server's truth) and drop the rows
     * whose deadline has passed.
     */
    private fun dropExpired(list: List<Message>): List<Message> {
        if (list.isEmpty()) return list
        val now = System.currentTimeMillis()
        var learned = false
        val offset = if (list.any { it.expiresAt != null }) clockOffsetMs() else 0L
        val kept = synchronized(expiryDeadlines) {
            list.filter { m ->
                Disappearing.localDeadline(m.expiresAt, offset)?.let { at ->
                    if (expiryDeadlines[m.id]?.atMs != at) {
                        expiryDeadlines[m.id] = Disappearing.Deadline(m.channelId, at)
                        learned = true
                    }
                }
                !Disappearing.isExpired(expiryDeadlines[m.id]?.atMs, now)
            }
        }
        if (learned) expiryWake.trySend(Unit)
        return if (kept.size == list.size) list else kept
    }

    /**
     * Our ack started the countdown of every timed message up to [upToId]
     * that someone else sent. MESSAGE_EXPIRY brings the server's deadlines
     * within moments; this covers a socket that misses it, with device-now +
     * the timer — taken after the ack answered, so never before the server's.
     */
    private fun startCountdownsLocally(channelId: String, upToId: String) {
        val meId = _state.value.me?.id ?: return
        val rows = _state.value.messagesByChannel[channelId] ?: return
        val now = System.currentTimeMillis()
        var added = false
        synchronized(expiryDeadlines) {
            rows.forEach { m ->
                if (Disappearing.startsOnAck(m, meId, upToId, known = expiryDeadlines.containsKey(m.id))) {
                    expiryDeadlines[m.id] = Disappearing.Deadline(channelId, now + m.expireAfterSeconds!! * 1000L)
                    added = true
                }
            }
        }
        if (added) expiryWake.trySend(Unit)
    }

    /**
     * Remove every row whose deadline has passed — across all conversations,
     * in ONE state update — and forget deadlines that passed long ago. The
     * open chat's sheets and composer drop a vanished row on their own
     * (ChatScreen watches the list).
     */
    private fun pruneExpired() {
        val now = System.currentTimeMillis()
        val due = HashMap<String, MutableSet<String>>()
        synchronized(expiryDeadlines) {
            val iter = expiryDeadlines.entries.iterator()
            while (iter.hasNext()) {
                val (id, d) = iter.next()
                if (d.atMs > now) continue
                due.getOrPut(d.channelId) { HashSet() } += id
                if (d.atMs < now - Disappearing.RETAIN_MS) iter.remove()
            }
        }
        if (due.isEmpty()) return
        _state.update { st ->
            val next = st.messagesByChannel.toMutableMap()
            val gone = HashMap<String, Set<String>>()
            for ((cid, ids) in due) {
                val list = next[cid] ?: continue
                val hit = list.mapNotNullTo(HashSet()) { m -> m.id.takeIf { m.id in ids } }
                if (hit.isEmpty()) continue
                next[cid] = list.filterNot { it.id in hit }
                gone[cid] = hit
            }
            // A disappeared newest message takes its unread dot with it.
            gone.entries.fold(if (gone.isEmpty()) st else st.copy(messagesByChannel = next)) { acc, (cid, ids) ->
                rollBackLastMessage(acc, cid, ids, next.getValue(cid))
            }
        }
    }

    private fun bumpRecency(channelId: String) {
        // getAndUpdate returns the state the WINNING CAS replaced, so "did it
        // move?" can be decided from that. A flag set INSIDE the lambda could
        // not: update re-invokes the lambda on contention, and a losing attempt
        // would leave the flag set for a winner that changed nothing.
        val before = _state.getAndUpdate { st ->
            val dm = st.dms.firstOrNull { it.id == channelId } ?: return@getAndUpdate st
            if (st.dms.firstOrNull()?.id == channelId) return@getAndUpdate st
            st.copy(dms = listOf(dm) + st.dms.filterNot { it.id == channelId })
        }
        // Same two conditions the lambda decides on, applied to the pre-state it
        // actually won against.
        val moved = before.dms.firstOrNull()?.id != channelId &&
            before.dms.any { it.id == channelId }
        // The share sheet is ordered by DM recency, so re-rank it when the order
        // actually changed. Debounced in refreshShareShortcuts — a busy
        // conversation would otherwise hit the shortcut service per message.
        if (moved) refreshShareShortcuts()
    }

    /** Move a channel/DM's lastMessageId forward as new messages arrive so the
     *  unread computation (channel.lastMessageId vs readState.lastMessageId) tracks
     *  the true latest. Never regresses — snowflake ids are monotonic strings, and
     *  the DM list already relies on that ordering. */
    private fun advanceLastMessage(channelId: String, messageId: String) {
        _state.update { st ->
            var changed = false
            fun bump(c: Channel): Channel =
                if (c.id == channelId && (c.lastMessageId == null || messageId > c.lastMessageId!!)) {
                    changed = true; c.copy(lastMessageId = messageId)
                } else c
            val dms = st.dms.map(::bump)
            val chans = st.channelsByGuild.mapValues { (_, list) -> list.map(::bump) }
            if (changed) st.copy(dms = dms, channelsByGuild = chans) else st
        }
    }

    /** [st] with [channelId]'s lastMessageId moved back when the [removed]
     *  rows (deleted, or disappeared) took out the one it pointed at, leaving
     *  [remaining] loaded — the server rolls its own back the same way, but
     *  tells no client. Left on a row nobody can load, the dot it lights would
     *  outlast every read. Unchanged when it pointed anywhere else, or when
     *  [remaining] may not reach the tail ([tailGapped]): the dot then stays
     *  until the open acks past it or a channel list brings the server's. */
    private fun rollBackLastMessage(
        st: AppState,
        channelId: String,
        removed: Set<String>,
        remaining: List<Message>,
        reachTail: Boolean = channelId !in tailGapped,
    ): AppState {
        if (removed.isEmpty()) return st
        fun back(c: Channel): Channel {
            val last = Disappearing.lastAfterRemoval(c.lastMessageId, removed, remaining, reachTail)
            return if (last == c.lastMessageId) c else c.copy(lastMessageId = last)
        }
        val di = st.dms.indexOfFirst { it.id == channelId }
        if (di >= 0) {
            val ch = back(st.dms[di])
            return if (ch === st.dms[di]) st else st.copy(dms = st.dms.toMutableList().also { it[di] = ch })
        }
        for ((gid, list) in st.channelsByGuild) {
            val i = list.indexOfFirst { it.id == channelId }
            if (i < 0) continue
            val ch = back(list[i])
            return if (ch === list[i]) st
            else st.copy(channelsByGuild = st.channelsByGuild + (gid to list.toMutableList().also { it[i] = ch }))
        }
        return st
    }

    private fun clearTyping(channelId: String, userId: String) {
        _state.update { st ->
            val ch = st.typingByChannel[channelId] ?: return@update st
            if (userId !in ch) return@update st
            st.copy(typingByChannel = st.typingByChannel + (channelId to (ch - userId)))
        }
    }

    /** Somebody's name, picture, banner, bio or status has changed. There is no
     *  one place for people here: everyone who is on screen somewhere has a
     *  snapshot of their own there, and each is brought up to date. */
    private fun onUserUpdate(d: JsonElement?) {
        val change = com.zekktris.data.ProfileChange.from(d) ?: return
        val id = change.userId
        _state.update { st ->
            // A list without this person stays the same object, or everything
            // that shows it would be drawn again.
            val dms = st.dms.map { ch ->
                if (ch.recipients?.any { it.id == id } != true) ch
                else ch.copy(recipients = ch.recipients.map { if (it.id == id) change.applyTo(it) else it })
            }
            val msgs = st.messagesByChannel.mapValues { (_, list) ->
                if (list.none { it.author?.id == id }) list
                else list.map { m -> m.author?.takeIf { it.id == id }?.let { m.copy(author = change.applyTo(it)) } ?: m }
            }
            val members = st.membersByGuild.mapValues { (_, list) ->
                if (list.none { it.user.id == id }) list
                else list.map { if (it.user.id == id) it.copy(user = change.applyTo(it.user)) else it }
            }
            val friends =
                if (st.relationships.none { it.user.id == id }) st.relationships
                else st.relationships.map { if (it.user.id == id) it.copy(user = change.applyTo(it.user)) else it }
            st.copy(
                dms = dms, messagesByChannel = msgs, membersByGuild = members, relationships = friends,
                profileUser = st.profileUser?.let { if (it.id == id) change.applyTo(it) else it },
                me = st.me?.let { if (it.id == id) change.applyTo(it) else it },
            )
        }
    }

    private fun sortDms(dms: List<Channel>): List<Channel> =
        dms.sortedByDescending { it.lastMessageId ?: "" }

    private companion object {
        /** Marks a picture of ours in Coil's memory: a frame of one that moves. */
        const val STILL = "still"

        const val OPEN_CHANNEL_POLL_MS = 3_000L

        const val TELL_AGAIN_MS = 10_000L
        const val TELL_AGAIN_MAX_MS = 300_000L

        /** Who was signed in last, in `zk_prefs`. */
        const val LAST_ACCOUNT = "zk.lastAccount"

        /** Rows per older-history page (the server's cap, as on iOS): half
         *  the round trips while scrolling up, and a page lands well before a
         *  fast flick reaches the top. A full page means more lies behind it. */
        const val OLDER_PAGE = 100

        /** Rows fetched `around` a jump target (mention, notification,
         *  reply), as on iOS: half before it, half after. */
        const val AROUND_PAGE = 50

        /** Rows per newer page paged into a gapped jump window
         *  ([loadNewerMessages]), as an older page (and iOS). */
        const val NEWER_PAGE = 100

        /** The expiry scheduler wakes a hair after a deadline, so the
         *  wall-clock re-check in [pruneExpired] sees it as passed. */
        const val EXPIRY_SLACK_MS = 50L

        /** The most ciphertext [decryptPushImage] will hold for a
         *  notification's photo: an encrypted thumbnail is 480px (tens of
         *  KB); anything near this isn't one. */
        const val PUSH_IMAGE_MAX_BYTES = 3L * 1024 * 1024

        /** How long a poke that lands in the open DM waits before it is
         *  marked seen (GET …/pokes): the server sends the event before it
         *  stores the poke. */
        const val POKE_SEEN_DELAY_MS = 1_500L

        /**
         * How long [refreshShareShortcuts] waits before republishing. Every
         * trigger (open, send, receive, foreground re-sync) collapses into one
         * ShortcutManager write, and the contact list is read after the wait so
         * the published order is the settled one.
         */
        const val SHARE_SHORTCUT_DEBOUNCE_MS = 1_200L

        /**
         * Outer ladder for a cold start whose `/auth/refresh` keeps coming back
         * TRANSIENT, in ms between rounds (the last rung repeats forever).
         *
         * Much longer than [ApiClient]'s inner ladder on purpose. The inner one
         * must finish inside the window where the server still reads a
         * superseded refresh token as benign concurrency; this one re-presents
         * a *fresh* cookie each round, so it is free to wait out a real outage
         * — an app left open on a train through a tunnel comes back by itself
         * instead of having thrown the session away.
         */
        val BOOTSTRAP_RETRY_DELAYS_MS = longArrayOf(2_000, 5_000, 10_000, 20_000, 30_000)

        /**
         * Extra seconds [runDeviceLogin] keeps polling past the server's stated
         * expiry. Covers clock skew and one in-flight request, so a code the
         * user approved at the last second is still collected rather than
         * reported expired by our own timer while the server would have served
         * it. Comfortably inside the server's 60s terminal TTL.
         */
        const val GRACE_SECONDS = 10

        /**
         * Consecutive unanswerable polls before [runDeviceLogin] gives up.
         * At the 5s baseline that is ~30s of silence — long enough to ride out
         * a handover, short enough that a user staring at a code on an offline
         * phone is told so instead of watching it silently expire.
         */
        const val MAX_UNREACHABLE_POLLS = 6
    }
}

fun SelfUser.toPublicUser(): PublicUser = PublicUser(
    id = id,
    username = username,
    displayName = displayName,
    avatarUrl = avatarUrl,
    avatarDecoration = avatarDecoration,
    bannerUrl = bannerUrl,
    bio = bio,
    status = status,
    tagLabel = tagLabel,
    tagColor = tagColor,
    subscriptionTier = subscriptionTier,
    isAdmin = isAdmin,
    isModerator = isModerator,
    staffColor = staffColor,
    staffGlow = staffGlow,
)
