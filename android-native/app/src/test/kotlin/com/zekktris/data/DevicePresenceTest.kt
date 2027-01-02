package com.zekktris.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Multi-device presence logic (DevicePresence.kt). Mirrors iOS DevicePresenceTests. */
class DevicePresenceTest {
    private fun use(seconds: Long, foreground: Boolean = true, inCall: Boolean = false) =
        DevicePresence.use(foreground, seconds * 1_000, inCall)

    @Test fun onTheScreenItIsInUseThenAwayThenForgotten() {
        assertEquals(DeviceUse.InUse, use(0))
        assertEquals(DeviceUse.InUse, use(299))
        assertEquals(DeviceUse.Away, use(300))
        assertEquals(DeviceUse.Away, use(1_799))
        assertEquals(DeviceUse.NotThere, use(1_800))
    }

    /** Closed, another app in front, or locked: at once, even a second after
     *  a touch. Also in a process that a push has started. */
    @Test fun notInFrontIsNotThereAtOnce() {
        assertEquals(DeviceUse.NotThere, use(0, foreground = false))
        assertEquals(DeviceUse.NotThere, use(1_000, foreground = false))
    }

    @Test fun aCallIsUseAlsoWithThePhoneLocked() {
        assertEquals(DeviceUse.InUse, use(3_600, inCall = true))
        assertEquals(DeviceUse.InUse, use(3_600, foreground = false, inCall = true))
    }

    @Test fun theClockIsAskedAgainWhenTheAnswerChanges() {
        fun next(seconds: Long, foreground: Boolean = true, inCall: Boolean = false) =
            DevicePresence.nextChange(foreground, seconds * 1_000, inCall)?.div(1_000)
        assertEquals(300L, next(0))
        assertEquals(1L, next(299))
        assertEquals(1_500L, next(300))
        assertNull(next(1_800))
        assertNull(next(0, foreground = false))
        assertNull(next(0, inCall = true))
    }

    /** The words all apps and the server share. */
    @Test fun whatTheServerIsTold() {
        assertEquals(mapOf("active" to true), DeviceUse.InUse.wire)
        assertEquals(mapOf("active" to false, "away" to true), DeviceUse.Away.wire)
        assertEquals(mapOf("active" to false), DeviceUse.NotThere.wire)
    }

    @Test fun pickerShowsTheChosenStatus() {
        assertEquals("dnd", DevicePresence.pickerStatus(chosen = "dnd", status = "online"))
        // Mac idle → effective Away, but the user picked Online.
        assertEquals("online", DevicePresence.pickerStatus("online", "idle"))
        // Older server: no chosenStatus, `status` is the choice.
        assertEquals("idle", DevicePresence.pickerStatus(null, "idle"))
        // A stale pre-connect "offline" or nothing is never a choice.
        assertEquals("online", DevicePresence.pickerStatus(null, "offline"))
        assertEquals("online", DevicePresence.pickerStatus(null, null))
    }

    @Test fun ownDotFollowsTheLiveEffectiveStatus() {
        // Phone put away, Mac open but idle → Away although Online was picked.
        assertEquals("idle", DevicePresence.selfStatus(chosen = "online", live = "idle", effective = "online", serverDerives = true))
        // Phone in use while the Mac sits idle: the live frame wins.
        assertEquals("online", DevicePresence.selfStatus("online", "online", "idle", true))
        assertEquals("dnd", DevicePresence.selfStatus("dnd", "dnd", "dnd", true))
        assertEquals("invisible", DevicePresence.selfStatus("invisible", "offline", "invisible", true))
        // Picked Invisible: an effective value from before the pick doesn't leak.
        assertEquals("invisible", DevicePresence.selfStatus("invisible", "online", "online", true))
        // Older server: the choice is the presence, as before.
        assertEquals("online", DevicePresence.selfStatus("online", "idle", "idle", false))
        assertEquals("idle", DevicePresence.selfStatus("idle", "offline", null, false))
    }

    @Test fun ownDotUsesTheRestEffectiveStatusBeforeAnyLiveFrame() {
        // `status` is the pick (Online); effectiveStatus says the idle Mac
        // makes us Away until our own first frame.
        assertEquals("idle", DevicePresence.selfStatus(chosen = "online", live = null, effective = "idle", serverDerives = true))
        // A stale "offline" live entry (a REST seed from before we connected)
        // defers to it too.
        assertEquals("idle", DevicePresence.selfStatus("online", "offline", "idle", true))
        // Nothing usable (a stale "offline", or nothing yet) while we're in
        // the app → the choice.
        assertEquals("dnd", DevicePresence.selfStatus("dnd", "offline", "offline", true))
        assertEquals("online", DevicePresence.selfStatus("online", null, null, true))
    }

    @Test fun ownPresenceUpdateFields() {
        // The guild_id=null frame to our own connections carries chosen_status.
        assertEquals(
            DevicePresence.SelfFields(chosen = "online", effective = "idle"),
            DevicePresence.selfFields(status = "idle", frameChosen = "online", knownChosen = "dnd"),
        )
        // Guild frames don't: keep the known choice.
        assertEquals(DevicePresence.SelfFields("dnd", "dnd"), DevicePresence.selfFields("dnd", null, "dnd"))
        // Invisible arrives masked as offline; ours is unmasked.
        assertEquals(DevicePresence.SelfFields("invisible", "invisible"), DevicePresence.selfFields("offline", "invisible", "online"))
        // Older server (no chosen status anywhere): leave the self user alone.
        assertNull(DevicePresence.selfFields("online", null, null))
    }

    @Test fun reportSendsEachChangeOnceAndOnlyWhereSupported() {
        val r = PresenceReport()
        // Nothing reported yet: IDENTIFY omits `presence` (server reads in use).
        assertNull(r.identifyValue())
        r.report(DeviceUse.NotThere)
        assertNull(r.takeUpdate(live = false, supported = true)) // before READY
        assertNull(r.takeUpdate(live = true, supported = false)) // older server
        assertEquals(DeviceUse.NotThere, r.takeUpdate(live = true, supported = true))
        assertNull(r.takeUpdate(live = true, supported = true)) // never repeated
        r.report(DeviceUse.NotThere)
        assertNull(r.takeUpdate(live = true, supported = true))
        r.report(DeviceUse.InUse)
        // A handshake carries it, so no op 3 follows for the same value.
        assertEquals(DeviceUse.InUse, r.identifyValue())
        assertNull(r.takeUpdate(live = true, supported = true))
        r.report(DeviceUse.NotThere)
        assertEquals(DeviceUse.NotThere, r.resumeValue())
        assertNull(r.takeUpdate(live = true, supported = true))
        // A change after the handshake goes out once.
        r.report(DeviceUse.InUse)
        assertEquals(DeviceUse.InUse, r.takeUpdate(live = true, supported = true))
        // "Away" and "not there" are two things.
        r.report(DeviceUse.Away)
        assertEquals(DeviceUse.Away, r.takeUpdate(live = true, supported = true))
        r.report(DeviceUse.NotThere)
        assertEquals(DeviceUse.NotThere, r.takeUpdate(live = true, supported = true))
    }

    @Test fun resumeWithoutAReportKeepsWhatTheServerHolds() {
        val r = PresenceReport()
        assertNull(r.resumeValue())
        assertNull(r.sent)
    }
}
