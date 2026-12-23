package com.zekktris.share

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.BitmapDrawable
import androidx.compose.ui.graphics.toArgb
import androidx.core.app.Person
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import coil.imageLoader
import coil.request.CachePolicy
import com.zekktris.MainActivity
import com.zekktris.data.Config
import com.zekktris.ui.components.avatarInitials
import com.zekktris.ui.components.avatarTone
import com.zekktris.ui.components.stillOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

/**
 * Publishes the user's most recent 1:1 DMs as Android **Sharing Shortcuts** —
 * the modern (API 25+) replacement for ChooserTargetService — so hitting Share
 * in any other app offers those people as direct targets in the system sheet.
 *
 * The contract the OS enforces, all of which is satisfied here:
 *  • the shortcut is DYNAMIC, `setLongLived(true)` (the system may keep showing
 *    a cached copy after it leaves the dynamic set),
 *  • it carries a [Person] with a stable key (the peer's user id) so the sheet
 *    can rank and de-duplicate them across apps,
 *  • its category matches the `<share-target>` in `res/xml/shortcuts.xml`, which
 *    is itself referenced by MainActivity's `android.app.shortcuts` meta-data,
 *  • it has an icon — an adaptive bitmap, because the sheet masks it to a circle.
 *
 * PRIVACY: every one of these entries is a contact name + face sitting in the
 * SYSTEM share sheet, outside the app and outside the app lock. They must not
 * survive the session that created them, so [removeAll] runs on both sign-out
 * paths and [remove] runs when a conversation is closed. Publishing is gated on
 * [enable] so a publish that was already in flight when the user signed out can
 * never land afterwards.
 */
object ShareShortcuts {

    /** Must match `<category>` in res/xml/shortcuts.xml. */
    const val CATEGORY = "com.zekktris.category.SHARE_TARGET"

    private const val PREFS = "zk_share_shortcuts"
    private const val KEY_IDS = "ids"

    /** Adaptive-icon canvas (108dp @2x) and its guaranteed-visible centre (72dp). */
    private const val ICON_PX = 216
    private const val CONTENT_PX = 144

    /** Hard ceiling on top of whatever the launcher reports — the share sheet
     *  only ever surfaces a handful, and each one costs an avatar fetch. */
    private const val ABSOLUTE_MAX = 8

    /** One publishable contact: the DM channel to open + the peer it belongs to. */
    data class Contact(
        val channelId: String,
        val userId: String,
        val name: String,
        val avatarUrl: String?,
    )

    /**
     * False from [removeAll] until the next [enable]. Read immediately before
     * the system call in [publish], which closes the sign-out race: a publish
     * suspended on an avatar fetch when logout fired resumes, sees `false`, and
     * drops its result instead of re-publishing contacts onto a signed-out phone.
     */
    @Volatile
    private var enabled = true

    /** Last published (id, name, avatar) fingerprint — skips no-op republishes. */
    @Volatile
    private var lastSignature: String? = null

    /** url|name|id → rendered icon. Bounded; avatars rarely change. */
    private val iconCache = LinkedHashMap<String, IconCompat>()

    fun enable() {
        enabled = true
    }

    /** The number of shortcuts this launcher will accept, clamped to something sane. */
    fun maxCount(context: Context): Int =
        runCatching { ShortcutManagerCompat.getMaxShortcutCountPerActivity(context) }
            .getOrDefault(ABSOLUTE_MAX)
            .coerceIn(1, ABSOLUTE_MAX)

    /**
     * Replace the published set with [contacts] (already in recency order, already
     * capped by the caller). Best-effort throughout: a share-sheet nicety must
     * never be able to throw into the app.
     *
     * CANCELLATION is the one deliberate exception to "never throws". This runs
     * inside a debounced job that sign-out, a block, and every re-trigger cancel,
     * and cancelling has to actually STOP the publish — not merely fail the
     * remaining avatar fetches and write the set anyway. So the checks below are
     * real (`ensureActive`), the avatar fetch rethrows [CancellationException]
     * instead of swallowing it into a null bitmap, and a cancelled publish
     * finishes by throwing rather than by calling setDynamicShortcuts.
     */
    suspend fun publish(context: Context, contacts: List<Contact>) {
        if (!enabled) return
        if (contacts.isEmpty()) {
            // No DMs left to offer — clear rather than leave the last set
            // stranded. `revoke`, NOT `removeAll`: having no conversations is a
            // transient state, not a sign-out, and must not latch publishing off.
            withContext(Dispatchers.IO) { revoke(context) }
            return
        }
        val signature = contacts.joinToString("|") { "${it.channelId}\u0000${it.name}\u0000${it.avatarUrl.orEmpty()}" }
        if (signature == lastSignature) return

        withContext(Dispatchers.IO) {
            val infos = contacts.mapIndexed { index, c ->
                // Cancellation can land between two avatar fetches (or while one
                // is served straight from [iconCache], which never suspends at
                // all). Check every round so the loop stops instead of grinding
                // out the rest of the set for a publish nobody wants any more.
                ensureActive()
                val icon = iconFor(context, c)
                val person = Person.Builder()
                    .setKey(c.userId)   // stable across renames — the sheet ranks on it
                    .setName(c.name)
                    .setIcon(icon)
                    .build()
                // Tapping the entry in the launcher's long-press menu opens the
                // conversation. "channelId" is the same extra the notification
                // deep-link uses, so MainActivity already routes it.
                val open = Intent(context, MainActivity::class.java).apply {
                    action = Intent.ACTION_VIEW
                    putExtra("channelId", c.channelId)
                }
                ShortcutInfoCompat.Builder(context, c.channelId)
                    .setShortLabel(c.name.take(24).ifBlank { "Zekktris" })
                    .setLongLabel(c.name.take(48).ifBlank { "Zekktris" })
                    .setIcon(icon)
                    .setLongLived(true)
                    .setRank(index)
                    .setCategories(setOf(CATEGORY))
                    .setPerson(person)
                    .setIntent(open)
                    .build()
            }
            if (!enabled) return@withContext
            // Last gate before the system write. `cancel()` on this job is a
            // caller saying "this set is stale" (sign-out, a fresh block, a
            // re-trigger with newer data) — writing it now is exactly the leak
            // the cancel was meant to prevent.
            ensureActive()
            val ok = runCatching { ShortcutManagerCompat.setDynamicShortcuts(context, infos) }.getOrDefault(false)
            if (!ok) return@withContext
            lastSignature = signature
            savePublishedIds(context, contacts.map { it.channelId }.toSet())
            // Backstop for the last sliver of the sign-out race: if removeAll
            // landed *between* the check above and the write, undo the write.
            // Losing shortcuts on a live session is a cosmetic miss; keeping
            // them on a signed-out one is a contact leak.
            if (!enabled) {
                lastSignature = null
                revoke(context)
            }
        }
    }

    /** Drop one conversation (closed DM, deleted channel) from the share sheet. */
    fun remove(context: Context, channelId: String) {
        runCatching { ShortcutManagerCompat.removeLongLivedShortcuts(context, listOf(channelId)) }
        savePublishedIds(context, publishedIds(context) - channelId)
        lastSignature = null
    }

    /**
     * Drop whichever of [channelIds] we actually published, and report whether
     * anything was withdrawn.
     *
     * The intersection with the persisted id set is what makes this cheap enough
     * to run on EVERY relationship refresh: once a blocked peer's shortcut has
     * been revoked it is no longer in the set, so the repeat calls are pure
     * no-ops instead of a ShortcutManager write (and a forced republish) per
     * refresh. Use [remove] instead when the id may have been published by an
     * earlier process whose bookkeeping write was lost.
     */
    fun removePublished(context: Context, channelIds: Collection<String>): Boolean {
        if (channelIds.isEmpty()) return false
        val ids = publishedIds(context)
        val hit = channelIds.filter { it in ids }
        if (hit.isEmpty()) return false
        // removeLongLived, not just removeDynamic: it is the only call that also
        // evicts the system's CACHED copy of a long-lived shortcut.
        runCatching { ShortcutManagerCompat.removeLongLivedShortcuts(context, hit) }
        savePublishedIds(context, ids - hit.toSet())
        lastSignature = null
        return true
    }

    /**
     * Wipe every published shortcut. MUST run on sign-out: otherwise a
     * logged-out device keeps offering the previous account's contacts — names
     * and faces — from the system share sheet.
     *
     * `removeLongLivedShortcuts` (not just `removeAllDynamicShortcuts`) is the
     * one that also evicts the system's CACHED copy of a long-lived shortcut;
     * the ids come from disk so this still works after a process restart.
     */
    fun removeAll(context: Context) {
        // Latch publishing OFF first: a publish already suspended on an avatar
        // fetch checks this again before (and after) it writes.
        enabled = false
        revoke(context)
        synchronized(iconCache) { iconCache.clear() }
    }

    /** Unpublish everything without touching the [enabled] latch. */
    private fun revoke(context: Context) {
        lastSignature = null
        val ids = publishedIds(context)
        if (ids.isNotEmpty()) {
            runCatching { ShortcutManagerCompat.removeLongLivedShortcuts(context, ids.toList()) }
        }
        runCatching { ShortcutManagerCompat.removeAllDynamicShortcuts(context) }
        savePublishedIds(context, emptySet())
    }

    /**
     * The circular avatar for one person, for a MessagingStyle notification.
     *
     * A thin wrapper over the shortcut icon path so both surfaces share one
     * cache and one monogram fallback — a notification and a share-sheet entry
     * showing the same contact differently would look like a bug. Returns null
     * rather than throwing: a missing face costs a notification its avatar,
     * nothing more.
     *
     * `channelId` is empty because the icon cache keys on the person, not the
     * conversation; nothing here reads it.
     */
    suspend fun personIcon(
        context: Context,
        userId: String,
        name: String,
        avatarUrl: String?,
    ): IconCompat? = runCatching {
        iconFor(context, Contact(channelId = "", userId = userId, name = name, avatarUrl = avatarUrl))
    }.getOrNull()

    // ---- icons ---------------------------------------------------------------

    private suspend fun iconFor(context: Context, c: Contact): IconCompat {
        val key = "${c.userId}\u0000${c.name}\u0000${c.avatarUrl.orEmpty()}"
        synchronized(iconCache) { iconCache[key] }?.let { return it }
        val bitmap = c.avatarUrl?.let { loadAvatar(context, it) }
        val icon = IconCompat.createWithAdaptiveBitmap(render(bitmap, c))
        synchronized(iconCache) {
            iconCache[key] = icon
            while (iconCache.size > 24) {
                val oldest = iconCache.keys.firstOrNull() ?: break
                iconCache.remove(oldest)
            }
        }
        return icon
    }

    /** Fetch the avatar through the app's Coil loader (shares its disk cache).
     *  `allowHardware(false)` is required — a hardware bitmap cannot be drawn
     *  into the software canvas below, nor serialized into an IconCompat.
     *
     *  NOT `runCatching`: this is the only suspension point in the whole publish
     *  path, so catching Throwable here would catch [CancellationException] too
     *  and defeat cancellation outright — every remaining avatar would "fail" to
     *  a null bitmap, [render] would fall back to initials, and the publish would
     *  still reach setDynamicShortcuts. A genuine fetch failure still degrades to
     *  the initials placeholder; a cancellation propagates. */
    private suspend fun loadAvatar(context: Context, url: String): Bitmap? {
        val abs = Config.absoluteUrl(url) ?: return null
        return try {
            val request = stillOf(context, abs)
                .allowHardware(false)
                .size(CONTENT_PX, CONTENT_PX)
                .memoryCachePolicy(CachePolicy.READ_ONLY)
                .build()
            (context.imageLoader.execute(request).drawable as? BitmapDrawable)?.bitmap
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Draw the avatar (or the deterministic initials placeholder — same FNV-1a
     * tone the in-app [com.zekktris.ui.components.Avatar] uses) onto an
     * adaptive-icon canvas: the face occupies only the centre 72/108 of the
     * bitmap, which is the region every launcher mask is guaranteed to keep.
     */
    private fun render(src: Bitmap?, c: Contact): Bitmap {
        val tone = avatarTone(c.userId)
        val out = Bitmap.createBitmap(ICON_PX, ICON_PX, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        canvas.drawColor(tone.bg.toArgb())
        val inset = (ICON_PX - CONTENT_PX) / 2f
        val dst = RectF(inset, inset, inset + CONTENT_PX, inset + CONTENT_PX)
        if (src != null && src.width > 0 && src.height > 0) {
            val side = minOf(src.width, src.height)
            val left = (src.width - side) / 2
            val top = (src.height - side) / 2
            val saved = canvas.save()
            canvas.clipPath(Path().apply { addOval(dst, Path.Direction.CW) })
            canvas.drawBitmap(
                src,
                Rect(left, top, left + side, top + side),
                dst,
                Paint(Paint.ANTI_ALIAS_FLAG).apply { isFilterBitmap = true },
            )
            canvas.restoreToCount(saved)
        } else {
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = tone.fg.toArgb()
                textAlign = Paint.Align.CENTER
                textSize = CONTENT_PX * 0.42f
                typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            }
            val baseline = ICON_PX / 2f - (paint.descent() + paint.ascent()) / 2f
            canvas.drawText(avatarInitials(c.name), ICON_PX / 2f, baseline, paint)
        }
        return out
    }

    // ---- published-id bookkeeping -------------------------------------------
    // Persisted so a sign-out AFTER a process restart still knows what to revoke.

    private fun publishedIds(context: Context): Set<String> =
        runCatching {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getStringSet(KEY_IDS, emptySet())
                ?.toSet()
                ?: emptySet()
        }.getOrDefault(emptySet())

    private fun savePublishedIds(context: Context, ids: Set<String>) {
        runCatching {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putStringSet(KEY_IDS, ids)
                .apply()
        }
    }
}
