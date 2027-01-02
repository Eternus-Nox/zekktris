import XCTest
import Foundation

// Host-less logic test: `Zekktris/DevicePresence.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// Multi-device presence on the phone: what this device says of itself, when
/// it says it, and what the user's own dot and status picker show.
///
/// The owner's rule: people aren't seen online when they aren't there. The
/// app on the screen of an unlocked phone is online; closed, in the
/// background or locked it is offline, except during a call.
final class DevicePresenceTests: XCTestCase {

    // MARK: The use of this device

    private func use(_ seconds: TimeInterval, foreground: Bool = true, inCall: Bool = false) -> DeviceUse {
        DevicePresence.use(foreground: foreground, secondsSinceTouch: seconds, inCall: inCall)
    }

    func testOnTheScreenAndTouchedIsInUse() {
        XCTAssertEqual(use(0), .inUse)
        XCTAssertEqual(use(299), .inUse)
    }

    func testOnTheScreenButUntouchedIsAwayAndThenForgotten() {
        XCTAssertEqual(use(300), .away)
        XCTAssertEqual(use(1_799), .away)
        XCTAssertEqual(use(1_800), .notThere)
    }

    /// Closed, another app in front, or locked: at once, even a second after
    /// a touch.
    func testNotInFrontIsNotThereAtOnce() {
        XCTAssertEqual(use(0, foreground: false), .notThere)
        XCTAssertEqual(use(1_000, foreground: false), .notThere)
    }

    func testACallIsUseAlsoWithThePhoneLocked() {
        XCTAssertEqual(use(3_600, inCall: true), .inUse)
        XCTAssertEqual(use(3_600, foreground: false, inCall: true), .inUse)
    }

    func testACallThatCouldNotConnectIsNone() {
        XCTAssertTrue(DevicePresence.isInCall(voice: "1", stage: nil, hasFailed: false))
        XCTAssertTrue(DevicePresence.isInCall(voice: nil, stage: "1", hasFailed: false))
        XCTAssertFalse(DevicePresence.isInCall(voice: "1", stage: nil, hasFailed: true))
        XCTAssertFalse(DevicePresence.isInCall(voice: nil, stage: "1", hasFailed: true))
        XCTAssertFalse(DevicePresence.isInCall(voice: nil, stage: nil, hasFailed: false))
    }

    func testTheClockIsAskedAgainWhenTheAnswerChanges() {
        func next(_ seconds: TimeInterval, foreground: Bool = true, inCall: Bool = false) -> TimeInterval? {
            DevicePresence.nextChange(foreground: foreground, secondsSinceTouch: seconds, inCall: inCall)
        }
        XCTAssertEqual(next(0), 300)
        XCTAssertEqual(next(299), 1)
        XCTAssertEqual(next(300), 1_500)
        XCTAssertNil(next(1_800))
        XCTAssertNil(next(0, foreground: false))
        XCTAssertNil(next(0, inCall: true))
    }

    /// The words all apps and the server share.
    func testWhatTheServerIsTold() {
        XCTAssertEqual(DeviceUse.inUse.wire, ["active": true])
        XCTAssertEqual(DeviceUse.away.wire, ["active": false, "away": true])
        XCTAssertEqual(DeviceUse.notThere.wire, ["active": false])
    }

    // MARK: Gateway reporting

    func testNothingReportedOmitsPresenceFromTheHandshake() {
        var r = PresenceReport()
        XCTAssertNil(r.handshakeValue())
        XCTAssertNil(r.takeUpdate(live: true, supported: true))
    }

    func testHandshakeCarriesWhatWasReportedAndNoUpdateFollows() {
        var r = PresenceReport()
        r.report(.notThere)
        XCTAssertEqual(r.handshakeValue(), .notThere)
        // The server already holds it: READY must not repeat it as op 3.
        XCTAssertNil(r.takeUpdate(live: true, supported: true))
    }

    func testAChangeIsSentOnceAndNeverRepeated() {
        var r = PresenceReport()
        r.report(.inUse)
        _ = r.handshakeValue()
        r.report(.notThere)
        XCTAssertEqual(r.takeUpdate(live: true, supported: true), .notThere)
        r.report(.notThere)
        XCTAssertNil(r.takeUpdate(live: true, supported: true))
        r.report(.inUse)
        XCTAssertEqual(r.takeUpdate(live: true, supported: true), .inUse)
    }

    func testAwayAndNotThereAreTwoThings() {
        var r = PresenceReport()
        r.report(.away)
        XCTAssertEqual(r.handshakeValue(), .away)
        r.report(.notThere)
        XCTAssertEqual(r.takeUpdate(live: true, supported: true), .notThere)
        r.report(.away)
        XCTAssertEqual(r.takeUpdate(live: true, supported: true), .away)
    }

    /// An older server gets no op 3 at all (its READY had no flag).
    func testNoUpdateToAServerWithoutTheFeature() {
        var r = PresenceReport()
        r.report(.inUse)
        _ = r.handshakeValue()
        r.report(.notThere)
        XCTAssertNil(r.takeUpdate(live: true, supported: false))
    }

    /// Backgrounded while reconnecting: the change waits for READY/RESUMED
    /// (or rides in the handshake) instead of going into a dead socket.
    func testAChangeWhileNotLiveIsSentOnceLive() {
        var r = PresenceReport()
        r.report(.inUse)
        _ = r.handshakeValue()
        r.report(.notThere)
        XCTAssertNil(r.takeUpdate(live: false, supported: true))
        XCTAssertEqual(r.takeUpdate(live: true, supported: true), .notThere)
    }

    func testAReconnectHandshakeCarriesTheCurrentValue() {
        var r = PresenceReport()
        r.report(.inUse)
        _ = r.handshakeValue()
        r.report(.notThere)
        XCTAssertEqual(r.takeUpdate(live: true, supported: true), .notThere)
        r.sessionEnded()
        r.report(.inUse)
        XCTAssertEqual(r.handshakeValue(), .inUse)
        XCTAssertNil(r.takeUpdate(live: true, supported: true))
    }

    // MARK: Status picker

    func testPickerShowsTheChosenStatusNotTheEffectiveOne() {
        // Chosen Online, but no device in use → effective idle. Still Online.
        XCTAssertEqual(DevicePresence.pickerStatus(chosen: "online", status: "idle"), "online")
        XCTAssertEqual(DevicePresence.pickerStatus(chosen: "dnd", status: "dnd"), "dnd")
    }

    func testPickerFallsBackToStatusOnAnOlderServer() {
        XCTAssertEqual(DevicePresence.pickerStatus(chosen: nil, status: "idle"), "idle")
        XCTAssertEqual(DevicePresence.pickerStatus(chosen: nil, status: "offline"), "online")
        XCTAssertEqual(DevicePresence.pickerStatus(chosen: nil, status: nil), "online")
    }

    // MARK: Own dot

    /// Phone in use while the Mac sits idle: the server says online.
    func testOwnDotFollowsTheLiveEffectiveStatus() {
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "online", live: "online", effective: "idle", serverDerives: true), "online")
        // No device in use anywhere → Away, though the choice is Online.
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "online", live: "idle", effective: "online", serverDerives: true), "idle")
    }

    func testOwnDotShowsInvisibleAlthoughFramesSayOffline() {
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "invisible", live: "offline", effective: "invisible", serverDerives: true), "invisible")
        // Picked Invisible: an effective value from before the pick doesn't leak.
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "invisible", live: nil, effective: "online", serverDerives: true), "invisible")
    }

    /// Before the first own frame the self user's effectiveStatus is the dot:
    /// its `status` is the pick (Online) while the idle Mac makes it Away.
    func testOwnDotUsesTheRestEffectiveStatusBeforeAnyLiveFrame() {
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "online", live: nil, effective: "idle", serverDerives: true), "idle")
        // A stale "offline" live entry (a REST seed from before we
        // connected) defers to it too.
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "online", live: "offline", effective: "idle", serverDerives: true), "idle")
    }

    func testOwnDotFallsBackToTheChoiceWithNothingUsable() {
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "online", live: nil, effective: nil, serverDerives: true), "online")
        // "offline" for ourselves while connected is stale (getMe before IDENTIFY).
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "dnd", live: "offline", effective: "offline", serverDerives: true), "dnd")
    }

    /// Older server: the chosen status is the presence (legacy auto-away).
    func testOwnDotOnAnOlderServerIsTheChoice() {
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "online", live: "idle", effective: "idle", serverDerives: false), "online")
        XCTAssertEqual(DevicePresence.selfStatus(chosen: "idle", live: nil, effective: nil, serverDerives: false), "idle")
    }

    // MARK: Status PATCH

    /// A picked status carries the manual marker, so the server keeps a
    /// chosen Away past the last device disconnecting.
    func testPickedStatusIsMarkedManual() {
        let body = DevicePresence.statusPatch("idle", manual: true)
        XCTAssertEqual(body["status"] as? String, "idle")
        XCTAssertEqual(body["statusSource"] as? String, "manual")
        XCTAssertEqual(body.count, 2)
    }

    /// The legacy auto-away push stays unmarked: the server treats its idle
    /// as automatic (older apps' devices not in use), not as a pick.
    func testAutomaticStatusIsUnmarked() {
        let body = DevicePresence.statusPatch("idle", manual: false)
        XCTAssertEqual(body["status"] as? String, "idle")
        XCTAssertNil(body["statusSource"])
        XCTAssertEqual(body.count, 1)
    }

    // MARK: Own PRESENCE_UPDATE

    func testOwnFrameCarriesChosenAndUnmaskedEffective() {
        let d: [String: Any] = ["user_id": "1", "status": "offline", "guild_id": NSNull(), "chosen_status": "invisible"]
        let own = DevicePresence.selfFields(fromPresenceUpdate: d, selfId: "1")
        XCTAssertEqual(own?.chosen, "invisible")
        XCTAssertEqual(own?.effective, "invisible")

        let idle: [String: Any] = ["user_id": "1", "status": "idle", "guild_id": NSNull(), "chosen_status": "online"]
        XCTAssertEqual(DevicePresence.selfFields(fromPresenceUpdate: idle, selfId: "1")?.effective, "idle")
    }

    func testOtherFramesCarryNoOwnFields() {
        // Someone else's frame, or our per-guild frame without chosen_status.
        let other: [String: Any] = ["user_id": "2", "status": "online", "guild_id": NSNull(), "chosen_status": "online"]
        XCTAssertNil(DevicePresence.selfFields(fromPresenceUpdate: other, selfId: "1"))
        let guild: [String: Any] = ["user_id": "1", "status": "online", "guild_id": "9"]
        XCTAssertNil(DevicePresence.selfFields(fromPresenceUpdate: guild, selfId: "1"))
    }
}
