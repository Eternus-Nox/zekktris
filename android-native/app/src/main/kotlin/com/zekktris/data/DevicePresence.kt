package com.zekktris.data

/** Whether the person is there, on this device. */
enum class DeviceUse {
    /** On the screen and touched lately, or in a call. */
    InUse,

    /** On the screen, but nobody has touched it for a while. */
    Away,

    /** Closed, in the background, locked, or lying there forgotten. */
    NotThere;

    /** `presence` in IDENTIFY and RESUME, and the body of PRESENCE_UPDATE
     *  (op 3). A server that doesn't know `away` ignores it. */
    val wire: Map<String, Boolean>
        get() = when (this) {
            InUse -> mapOf("active" to true)
            Away -> mapOf("active" to false, "away" to true)
            NotThere -> mapOf("active" to false)
        }
}

/**
 * Multi-device presence: the user's status follows the device in use.
 *
 * A server whose READY carries `features.presence_activity` derives the
 * EFFECTIVE status everyone sees from the status the user picked
 * (`SelfUser.chosenStatus`) and what each connected device says of itself
 * ([DeviceUse]): with one in use it is as picked, with one on the screen but
 * untouched Online reads Away, and with none there everybody reads offline.
 * This device says it in IDENTIFY/RESUME and with PRESENCE_UPDATE (op 3) on
 * each change ([Gateway.setDeviceUse]), and never PATCHes /users/@me {status}
 * on its own. Older servers ignore the reports; Android never had an automatic
 * away, so nothing else changes there. Every status it PATCHes is a pick in
 * the status picker, sent with `statusSource: "manual"`
 * ([com.zekktris.data.model.ProfilePatch.statusPick]).
 *
 * Pure logic, no Android types. Mirrors ios-native DevicePresence.swift.
 */
object DevicePresence {
    /** Time without a touch before a device on the screen is away: the same
     *  5 minutes as on the website and iOS. */
    const val AWAY_AFTER_MS = 5 * 60_000L

    /** Time without a touch before it counts as forgotten. */
    const val GONE_AFTER_MS = 30 * 60_000L

    /**
     * [inCall]: this device is in a call, a voice channel or a stage. That is
     * using it, with the phone locked and in a pocket as well. Otherwise an
     * app that isn't in front isn't there, at once: the server waits a moment
     * before others see it, so this never does.
     */
    fun use(foreground: Boolean, msSinceTouch: Long, inCall: Boolean): DeviceUse = when {
        inCall -> DeviceUse.InUse
        !foreground -> DeviceUse.NotThere
        msSinceTouch < AWAY_AFTER_MS -> DeviceUse.InUse
        msSinceTouch < GONE_AFTER_MS -> DeviceUse.Away
        else -> DeviceUse.NotThere
    }

    /** Time until [use] changes by the clock alone; null while it doesn't. */
    fun nextChange(foreground: Boolean, msSinceTouch: Long, inCall: Boolean): Long? {
        if (!foreground || inCall) return null
        return listOf(AWAY_AFTER_MS, GONE_AFTER_MS).firstOrNull { it > msSinceTouch }?.minus(msSinceTouch)
    }

    /**
     * The status the picker shows as selected: what the user CHOSE. An older
     * server sends no `chosenStatus`, and there `status` is the choice.
     * "offline" or nothing (a stale pre-connect snapshot, a fresh account) is
     * never a choice, so Online is selected then.
     */
    fun pickerStatus(chosen: String?, status: String?): String {
        val s = chosen ?: status
        return if (s.isNullOrEmpty() || s == "offline") "online" else s
    }

    /**
     * The user's own avatar dot.
     *
     *  - [chosen]: what the picker shows ([pickerStatus]).
     *  - [live]: the presence map's entry for our own id — the latest
     *    PRESENCE_UPDATE about us (or a REST seed), masked like everyone
     *    else's ("invisible" arrives as "offline"). null before any.
     *  - [effective]: the self user's `effectiveStatus ?: status` — the
     *    effective status from REST (unmasked), also kept current by our own
     *    PRESENCE_UPDATEs ([selfFields]); shown until the first live value.
     *    (`status` is the pick on current servers; it only stands in for a
     *    server that sends no `effectiveStatus`.)
     *  - [serverDerives]: the server derives presence from device activity
     *    (the self user carries `chosenStatus`).
     *
     * Older server: the chosen status IS the presence. New server: chosen
     * Invisible shows Invisible; otherwise the live effective status, else the
     * REST one, so a phone in use shows Online even while the idle Mac would
     * say Away, and the phone shows Away once nobody is using any device.
     * "offline" for ourselves is only ever a stale value while we're in the
     * app, so it falls back to the choice.
     */
    fun selfStatus(chosen: String, live: String?, effective: String?, serverDerives: Boolean): String {
        if (!serverDerives) return chosen
        if (chosen == "invisible") return "invisible"
        return listOf(live, effective).firstOrNull { it != null && it != "offline" && it != "invisible" } ?: chosen
    }

    /** What a PRESENCE_UPDATE about ourselves says about our own status. */
    data class SelfFields(val chosen: String, val effective: String)

    /**
     * Our own status from a PRESENCE_UPDATE about us. [status] is the frame's
     * (masked: Invisible arrives as "offline"); [frameChosen] is its
     * `chosen_status`, carried only by the guild_id=null frame to our own
     * connections; [knownChosen] is the self user's current `chosenStatus`.
     * Returns null when neither is known — an older server, whose frames must
     * not overwrite the self user (there `status` is the choice). The
     * effective value is unmasked: chosen Invisible reads "invisible".
     */
    fun selfFields(status: String, frameChosen: String?, knownChosen: String?): SelfFields? {
        val chosen = frameChosen ?: knownChosen ?: return null
        return SelfFields(chosen, if (chosen == "invisible") "invisible" else status)
    }
}

/**
 * What this device has told the gateway about its use, so a change is sent
 * once and never repeated. Owned by [Gateway] (which serializes access);
 * mirrors iOS's PresenceReport.
 */
class PresenceReport {
    /** What the app last reported. null until it reports: IDENTIFY then
     *  omits `presence`, which the server reads as in use. */
    var reported: DeviceUse? = null
        private set

    /** The value the server's session holds for this connection (sent in
     *  IDENTIFY/RESUME or as op 3). null = nothing sent on this session. */
    var sent: DeviceUse? = null
        private set

    fun report(use: DeviceUse) { reported = use }

    /** `presence` for an IDENTIFY. Records it as what the server holds. */
    fun identifyValue(): DeviceUse? {
        sent = reported
        return reported
    }

    /** `presence` for a RESUME. Omitted (null) keeps the resumed session's
     *  value, which is the one we last sent. */
    fun resumeValue(): DeviceUse? {
        reported?.let { sent = it }
        return reported
    }

    /**
     * The value to send as PRESENCE_UPDATE (op 3), or null when nothing is
     * due: not live yet, an older server, nothing reported, or no change
     * since the server last heard from us. Records a returned value as sent.
     */
    fun takeUpdate(live: Boolean, supported: Boolean): DeviceUse? {
        val r = reported
        if (!live || !supported || r == null || r == sent) return null
        sent = r
        return r
    }
}
