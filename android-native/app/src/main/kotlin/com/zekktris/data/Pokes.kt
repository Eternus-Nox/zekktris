package com.zekktris.data

import com.zekktris.data.model.Channel
import com.zekktris.data.model.Message
import com.zekktris.data.model.PendingPoke
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

/**
 * Pokes: the nudge a 1:1 DM can send — a notification, never a message — and
 * the PENDING poke it leaves behind.
 *
 * A poke stays pending for its recipient until they answer it: poke back,
 * send a message in that DM, or dismiss it (the ×). Opening the DM only marks
 * it seen. On a server with READY features.poke_state that state is the
 * server's: the DM list carries each DM's pending poke, a new one arrives as
 * POKE (with its id), and POKE_STATE keeps every device of ours in step when
 * one is seen, answered or dismissed anywhere. An older server keeps no such
 * state, so there a poke lives for the session only, as it always did: set by
 * the live POKE, gone once its DM is opened, dismissed or answered here.
 *
 * Pure logic, no Android types: the variants (worded like the server's
 * POKE_VARIANTS, iOS and web), the gateway payloads, the merge rules AppStore
 * runs them through, and what the strip, the row pill, the pending bar and the
 * rail badge show.
 */
object Pokes {
    class Variant(val type: String, val emoji: String, val verb: String, val sentVerb: String)

    /** In the picker's order (server POKE_VARIANTS, iOS PokeVariant, web). */
    val VARIANTS: List<Variant> = listOf(
        Variant("poke", "👉", "poked you", "poked them"),
        Variant("heart", "❤️", "sent you a heart", "sent a heart"),
        Variant("wave", "👋", "waved at you", "waved"),
        Variant("like", "👍", "liked you", "liked them"),
        Variant("fire", "🔥", "sent you fire", "sent fire"),
    )

    /** A type this app doesn't know (a newer server's) reads as a plain poke. */
    fun variant(type: String?): Variant = VARIANTS.firstOrNull { it.type == type } ?: VARIANTS[0]

    /** How long the in-app banner stays up — the same on every platform. */
    const val BANNER_MS = 8_000L

    /** The most pokes one pending poke stands for: the server keeps each
     *  DM's newest 6. */
    const val MAX_COUNT = 6

    /** Rows the DM list's strip shows before the rest fold into "+N more". */
    const val STRIP_ROWS = 2

    // ── Gateway payloads ────────────────────────────────────────────────────

    /** A POKE event. [id] / [createdAt] are the stored poke's — absent from
     *  servers without features.poke_state. [channelId] may be empty from a
     *  malformed frame: the banner still shows, nothing goes pending. */
    data class Event(
        val channelId: String,
        val pokeType: String,
        val emoji: String,
        val initiatorId: String?,
        val initiatorName: String,
        val id: String?,
        val createdAt: String?,
    )

    /** POKE (snake_case): { channel_id, poke_type, emoji, initiator_id,
     *  initiator_name, id?, created_at? }. */
    fun parseEvent(d: JsonElement?): Event? {
        val o = d as? JsonObject ?: return null
        val type = o.str("poke_type") ?: "poke"
        return Event(
            channelId = o.str("channel_id").orEmpty(),
            pokeType = type,
            emoji = o.str("emoji") ?: variant(type).emoji,
            initiatorId = o.str("initiator_id"),
            initiatorName = o.str("initiator_name") ?: "Someone",
            id = o.str("id"),
            createdAt = o.str("created_at"),
        )
    }

    /** A POKE_STATE frame: what is pending on [channelId] now, or null. */
    data class State(val channelId: String, val pending: PendingPoke?)

    /** POKE_STATE (snake_case like POKE): { channel_id, pending: { id,
     *  poke_type, emoji, initiator_id, created_at, count, seen } | null }.
     *  Null for a frame this app can't place (no channel, or a pending poke
     *  with no id). */
    fun parseState(d: JsonElement?): State? {
        val o = d as? JsonObject ?: return null
        val channelId = o.str("channel_id") ?: return null
        val p = o["pending"]
        if (p == null || p is JsonNull) return State(channelId, null)
        val po = p as? JsonObject ?: return null
        val id = po.str("id") ?: return null
        val type = po.str("poke_type") ?: "poke"
        return State(
            channelId,
            PendingPoke(
                id = id,
                pokeType = type,
                emoji = po.str("emoji") ?: variant(type).emoji,
                initiatorId = po.str("initiator_id").orEmpty(),
                createdAt = po.str("created_at").orEmpty(),
                count = ((po["count"] as? JsonPrimitive)?.intOrNull ?: 1).coerceIn(1, MAX_COUNT),
                seen = (po["seen"] as? JsonPrimitive)?.booleanOrNull ?: false,
            ),
        )
    }

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull?.takeIf { it.isNotEmpty() }

    // ── Merge rules ─────────────────────────────────────────────────────────

    /**
     * The other person's POKE: the DM's pending poke after it — unseen, one
     * more in the count. A poke already known by its id (the DM list got there
     * first, or a resume replayed the event) leaves what we hold alone, and so
     * does one older than it. [nowIso] / [fallbackId]: for a server that sends
     * neither (no poke_state), where the poke lives for the session only.
     */
    fun afterPoke(current: PendingPoke?, e: Event, nowIso: String, fallbackId: String): PendingPoke {
        if (current != null && e.id != null) {
            if (current.id == e.id) return current
            if (isSnowflake(current.id) && isSnowflake(e.id) && Disappearing.compareIds(e.id, current.id) < 0) {
                return current
            }
        }
        return PendingPoke(
            id = e.id ?: fallbackId,
            pokeType = e.pokeType,
            emoji = e.emoji,
            initiatorId = e.initiatorId.orEmpty(),
            createdAt = e.createdAt ?: nowIso,
            count = ((current?.count ?: 0) + 1).coerceAtMost(MAX_COUNT),
            seen = false,
            initiatorName = e.initiatorName,
        )
    }

    /**
     * POKE_STATE: what the server says is pending on the DM now. Null clears
     * it. A frame about an older poke than one a POKE already brought here
     * (the two can cross on the way) leaves the newer one; the name a live
     * POKE gave a DM we haven't loaded is kept.
     */
    fun afterState(current: PendingPoke?, incoming: PendingPoke?): PendingPoke? {
        if (incoming == null) return null
        if (current != null && isSnowflake(current.id) && isSnowflake(incoming.id) &&
            Disappearing.compareIds(current.id, incoming.id) > 0
        ) {
            return current
        }
        return if (incoming.initiatorName == null && current?.initiatorId == incoming.initiatorId) {
            incoming.copy(initiatorName = current?.initiatorName)
        } else {
            incoming
        }
    }

    /** The DM list's pending pokes, by DM (1:1 DMs only). */
    fun listed(dms: List<Channel>): Map<String, PendingPoke> =
        dms.asSequence()
            .filter { it.type == "dm" }
            .mapNotNull { ch -> ch.pendingPoke?.let { ch.id to it } }
            .toMap()

    /** Whether a DM list speaks for the server's poke state: the server said
     *  so in READY, or the list itself carries one (it can come back before
     *  the first READY of a cold start). A list with none from a server that
     *  never said so is an older server's, which keeps no such state. */
    fun authoritative(pokeStateEnabled: Boolean, dms: List<Channel>): Boolean =
        pokeStateEnabled || dms.any { it.pendingPoke != null }

    /**
     * The DM list came back. When it is [authoritative], its pending pokes
     * replace ours — except on a DM whose entry changed while the request was
     * out ([before]: the map when it left): a POKE or POKE_STATE that landed
     * meanwhile is newer than the list (AppStore's diff-across-await rule, as
     * for presence). Otherwise the list knows nothing of pokes and ours stand.
     */
    fun hydrate(
        current: Map<String, PendingPoke>,
        before: Map<String, PendingPoke>,
        dms: List<Channel>,
        authoritative: Boolean,
    ): Map<String, PendingPoke> {
        if (!authoritative) return current
        val listed = listed(dms)
        val out = HashMap<String, PendingPoke>()
        for (cid in current.keys + listed.keys + before.keys) {
            val mine = current[cid]
            val v = if (mine != before[cid]) {
                mine
            } else {
                // The list never carries a name: keep the one a live POKE gave.
                listed[cid]?.let { l ->
                    if (l.initiatorName == null && mine?.initiatorId == l.initiatorId) {
                        l.copy(initiatorName = mine.initiatorName)
                    } else {
                        l
                    }
                }
            }
            if (v != null) out[cid] = v
        }
        return out
    }

    /** Looking at it (the DM opened, its pokes listed): seen, still pending. */
    fun seen(p: PendingPoke): PendingPoke = if (p.seen) p else p.copy(seen = true)

    /**
     * Whether [m] — a MESSAGE_CREATE — is our own live message in a 1:1 DM,
     * which answers the poke waiting there. A live send carries the sender's
     * nonce on its echo; a scheduled message firing carries none and doesn't
     * answer it (the server leaves it pending), and neither do the pet and
     * disappearing-timer notices. A send from one of our devices that sends
     * no nonce (Siri, the watch) still clears it, through POKE_STATE.
     */
    fun answeredBy(m: Message, meId: String?, isOneToOneDm: Boolean): Boolean {
        if (!isOneToOneDm || meId == null) return false
        val author = m.authorId ?: m.author?.id
        return author == meId && !m.nonce.isNullOrEmpty()
    }

    // ── What the UI shows ───────────────────────────────────────────────────

    data class Row(val channelId: String, val poke: PendingPoke)

    /** The DM list's strip and the Mentions pane's Pokes section: one row per
     *  DM, newest first. A muted DM's poke stays out of these loud surfaces;
     *  its row keeps the quiet pill. */
    fun rows(pending: Map<String, PendingPoke>, muted: (String) -> Boolean): List<Row> =
        pending.asSequence()
            .filter { (cid, _) -> !muted(cid) }
            .map { (cid, p) -> Row(cid, p) }
            .sortedWith(NEWEST_FIRST)
            .toList()

    private val NEWEST_FIRST = Comparator<Row> { a, b ->
        val byTime = epochMs(b.poke.createdAt).compareTo(epochMs(a.poke.createdAt))
        if (byTime != 0) byTime else Disappearing.compareIds(b.poke.id, a.poke.id)
    }

    /** The rail's DM tile badge: the newest UNSEEN pending poke's emoji, or
     *  null when every one has been looked at (muted DMs stay out). */
    fun railBadge(pending: Map<String, PendingPoke>, muted: (String) -> Boolean): String? =
        rows(pending.filterValues { !it.seen }, muted).firstOrNull()?.poke?.emoji

    /** Whether a poke in a DM gets the in-app banner: not while that DM is on
     *  screen (its pending bar says it there) and not in a muted DM. */
    fun showsBanner(openOnScreen: Boolean, muted: Boolean): Boolean = !openOnScreen && !muted

    /** "now", "5m", "2h", "3d" — the strip's and the pending bar's age. */
    fun age(createdAt: String, nowMs: Long): String {
        val then = epochMs(createdAt).takeIf { it > 0 } ?: return ""
        val s = ((nowMs - then) / 1000).coerceAtLeast(0)
        return when {
            s < 60 -> "now"
            s < 3_600 -> "${s / 60}m"
            s < 86_400 -> "${s / 3_600}h"
            else -> "${s / 86_400}d"
        }
    }

    private fun epochMs(iso: String): Long =
        runCatching { java.time.Instant.parse(iso).toEpochMilli() }.getOrDefault(0L)

    private fun isSnowflake(id: String) = id.isNotEmpty() && id.all(Char::isDigit)
}
