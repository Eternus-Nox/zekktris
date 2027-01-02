package com.zekktris.data.model

import kotlinx.serialization.Serializable

// ── Admin instance DTOs (mirror iOS AdminStats / InstanceMetrics / etc.) ──────

@Serializable data class AdminUserCounts(val total: Int = 0, val banned: Int = 0)
@Serializable data class AdminMessageCounts(val total: Int = 0, val last24h: Int = 0)

@Serializable
data class AdminStats(
    val users: AdminUserCounts = AdminUserCounts(),
    val guilds: Int = 0,
    val channels: Int = 0,
    val messages: AdminMessageCounts = AdminMessageCounts(),
    val activeSessions: Int = 0,
)
@Serializable data class AdminStatsWrap(val stats: AdminStats)

@Serializable data class MetricsProcess(val uptimeSeconds: Int = 0, val workerId: Int = 0, val nodeEnv: String = "")
@Serializable data class MetricsGateway(val connections: Int = 0, val onlineUsers: Int = 0)
@Serializable data class MetricsVoice(val rooms: Int = 0, val participants: Int = 0)
@Serializable data class MetricsScheduled(val pending: Int = 0, val due: Int = 0)
@Serializable data class MetricsDB(val ok: Boolean = false, val latencyMs: Int = 0)
@Serializable data class MetricsRedis(val configured: Boolean = false, val healthy: Boolean? = null)

@Serializable
data class InstanceMetrics(
    val process: MetricsProcess = MetricsProcess(),
    val gateway: MetricsGateway = MetricsGateway(),
    val voice: MetricsVoice = MetricsVoice(),
    val scheduledMessages: MetricsScheduled = MetricsScheduled(),
    val db: MetricsDB = MetricsDB(),
    val redis: MetricsRedis = MetricsRedis(),
)
@Serializable data class MetricsWrap(val metrics: InstanceMetrics)

@Serializable
data class AdminUser(
    val id: String,
    val username: String = "",
    val displayName: String? = null,
    val email: String? = null,
    val avatarUrl: String? = null,
    val isAdmin: Boolean = false,
    val isModerator: Boolean = false,
    val bannedAt: String? = null,
    val bannedUntil: String? = null,
    val subscriptionTier: String? = null,
    /** Instance mute (staff action). Set = muted; mutedUntil null = permanent. */
    val mutedAt: String? = null,
    val mutedUntil: String? = null,
) {
    val name: String get() = displayName ?: username
    val isBanned: Boolean get() = bannedAt != null
    val isStaff: Boolean get() = isAdmin || isModerator
    /** A timed mute that has run out is not a mute (the server agrees). */
    val isMuted: Boolean get() {
        if (mutedAt == null) return false
        val until = mutedUntil ?: return true
        val t = runCatching { java.time.Instant.parse(until) }.getOrNull() ?: return true
        return t.isAfter(java.time.Instant.now())
    }
}
@Serializable data class AdminUsersWrap(val users: List<AdminUser> = emptyList())

// ── Admin → Account Info ─────────────────────────────────────────────────────

/** GET /admin/users/:id — the admin-only account record. */
@Serializable
data class AdminAccount(
    val id: String,
    val username: String = "",
    val displayName: String? = null,
    val email: String = "",
    val emailVerified: Boolean = false,
    val avatarUrl: String? = null,
    val dateOfBirth: String? = null,
    val dobLocked: Boolean = true,
    val isMinor: Boolean = false,
    val isAdmin: Boolean = false,
    val isModerator: Boolean = false,
    val twoFactorEnabled: Boolean = false,
    val createdAt: String = "",
    val lastSeenAt: String? = null,
    val banned: Boolean = false,
    val bannedUntil: String? = null,
    val muted: Boolean = false,
    val mutedUntil: String? = null,
    val subscriptionTier: String? = null,
    val subscriptionExpiresAt: String? = null,
    val activeSessions: Int = 0,
    val guildCount: Int = 0,
    val friendCount: Int = 0,
)
@Serializable data class AdminAccountWrap(val account: AdminAccount)

@Serializable
data class AdminContactPerson(
    val id: String,
    val username: String = "",
    val displayName: String? = null,
    val avatarUrl: String? = null,
    val since: String = "",
) {
    val name: String get() = displayName?.takeIf { it.isNotBlank() } ?: username
}

@Serializable
data class AdminAccountContacts(
    val friends: List<AdminContactPerson> = emptyList(),
    val incomingRequests: List<AdminContactPerson> = emptyList(),
    val outgoingRequests: List<AdminContactPerson> = emptyList(),
    val blocked: List<AdminContactPerson> = emptyList(),
    val dmPartners: List<AdminContactPerson> = emptyList(),
)

@Serializable data class StaffNoteAuthor(val id: String, val username: String = "", val displayName: String? = null)
@Serializable
data class StaffNote(
    val id: String,
    val body: String = "",
    val createdAt: String = "",
    /** Null when the author's account is gone. */
    val author: StaffNoteAuthor? = null,
)
@Serializable data class StaffNotesWrap(val notes: List<StaffNote> = emptyList())

@Serializable
data class AdminGuild(
    val id: String,
    val name: String = "",
    val iconUrl: String? = null,
    val ownerId: String? = null,
    val memberCount: Int? = null,
    val discoverable: Boolean? = null,
)
@Serializable data class AdminGuildsWrap(val guilds: List<AdminGuild> = emptyList())

// Ghost-mode observe: read a guild's channel tree without joining.
// GET /admin/guilds/:id/peek → { guild, channels }
@Serializable data class PeekGuild(
    val id: String,
    val name: String = "",
    val iconUrl: String? = null,
    val ownerId: String? = null,
    val createdAt: String? = null,
    val memberCount: Int? = null,
)
@Serializable data class PeekGuildResult(val guild: PeekGuild, val channels: List<Channel> = emptyList())

@Serializable data class BanBody(val duration: String)
@Serializable data class RoleBody(val role: String)

// ── Admin security (spam throttle / banned words / event log) ────────────────

@Serializable
data class SecurityConfig(
    val spamEnabled: Boolean = false,
    val spamMaxMessages: Int = 5,
    val spamWindowSeconds: Int = 5,
    val spamCooldownSeconds: Int = 60,
    val wordFilterEnabled: Boolean = false,
)
@Serializable data class SecurityConfigWrap(val config: SecurityConfig)

@Serializable
data class SecurityWord(val word: String, val severity: String = "blocked") // blocked | watch
@Serializable data class SecurityWordsWrap(val words: List<SecurityWord> = emptyList())
@Serializable data class AddWordBody(val word: String, val severity: String)

/** GET /admin/security/words/preset returns BARE STRINGS, not {word,severity}
 *  objects — SecurityWordsWrap cannot decode it. (The POST on the same path
 *  DOES answer with SecurityWordsWrap; only the GET is bare.) */
@Serializable data class PresetWordsWrap(val words: List<String> = emptyList())

@Serializable
data class SecurityEvent(
    val id: String,
    val kind: String = "", // spam_limited | banned_word | staff_*
    val userId: String? = null,
    val username: String? = null,
    val displayName: String? = null,
    val actorId: String? = null,
    val actorUsername: String? = null,
    val actorDisplayName: String? = null,
    val guildId: String? = null,
    val channelId: String? = null,
    val detail: String = "",
    val contentSnapshot: String? = null,
    val createdAt: String = "",
) {
    val isStaffAction: Boolean get() = kind.startsWith("staff_")
    val actorName: String
        get() = if (isStaffAction) actorDisplayName ?: actorUsername ?: "Unknown staff"
        else displayName ?: username ?: "Unknown"
    val targetName: String? get() = if (isStaffAction) displayName ?: username else null
}
@Serializable data class SecurityEventsWrap(val events: List<SecurityEvent> = emptyList())

// ── Monetization config ──────────────────────────────────────────────────────

@Serializable
data class QualityTiers(
    val p1080: String = "none",
    val k2: String = "guardian",
    val k4: String = "legend",
    /** Screen share only: 60fps. Null on the camera matrix and older servers. */
    val fps60: String? = null,
)

@Serializable
data class UploadCapsMb(
    val free: Int? = null,
    val scout: Int? = null,
    val guardian: Int? = null,
    val legend: Int? = null,
)

// ── Admin Overview extras: recent-activity feed ──────────────────────────────

/** GET /admin/activity — recent signups + newly-created servers. */
@Serializable
data class AdminActivityUser(
    val id: String,
    val username: String = "",
    val displayName: String = "",
    val avatarUrl: String? = null,
    val createdAt: String = "",
)

@Serializable
data class AdminActivityGuild(
    val id: String,
    val name: String = "",
    val iconUrl: String? = null,
    val ownerId: String = "",
    val createdAt: String = "",
)

@Serializable
data class AdminActivity(
    val recentUsers: List<AdminActivityUser> = emptyList(),
    val recentGuilds: List<AdminActivityGuild> = emptyList(),
)
@Serializable data class AdminActivityWrap(val activity: AdminActivity)

@Serializable
data class MonetizationConfig(
    // Defaults match the server's: everyone 720p30; Scout 1080p + 60fps;
    // Guardian 2K; Legend 4K. The camera keeps 1080p open to everyone.
    val stream: QualityTiers = QualityTiers(p1080 = "scout", fps60 = "scout"),
    val camera: QualityTiers = QualityTiers(),
    /** Always "none" now — cosmetics are free. Kept for decoding. */
    val appearance: String = "none",
    val uploadCapsMb: UploadCapsMb = UploadCapsMb(),
)
@Serializable data class MonetizationConfigWrap(val config: MonetizationConfig)

/**
 * One person the subject exchanges 1:1 DMs with. ADMIN-ONLY: counts, identity and
 * friend status, never message content — most of these DMs are E2EE and the
 * server cannot read them either. The read is audit-logged (staff_dm_peers).
 */
@Serializable
data class AdminDmPeer(
    val channelId: String,
    val user: PublicUser,
    val isFriend: Boolean = false,
    val messageCount: Int = 0,
)

@Serializable
data class AdminDmPeersWrap(
    val peers: List<AdminDmPeer> = emptyList(),
    /** True when the subject has more DM channels than the server enumerates. */
    val capped: Boolean = false,
)
