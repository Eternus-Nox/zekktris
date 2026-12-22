import XCTest
import Foundation

// Host-less logic test: `Zekktris/PushRegistrationLatch.swift` is compiled into
// this bundle directly (project.yml › targets › ZekktrisTests).

/// When the phone sends its APNs (alert) token to the server again.
///
/// A password change signs out the account's other sessions and the server
/// drops push registrations with them, this phone's own when its row predates
/// registrations being tied to a session. The app used to believe it was still
/// registered and never sent the token again before the next launch, so the
/// phone got no notifications until then.
final class PushRegistrationLatchTests: XCTestCase {

    /// A lost answer may have been a yes, and then the registration is gone.
    func testOnlyTheServersNoIsARefusal() {
        for status in [400, 401, 403, 429] { XCTAssertTrue(PushRegistrationLatch.isRefusal(status: status)) }
        for status in [nil, 500, 502, 504] { XCTAssertFalse(PushRegistrationLatch.isRefusal(status: status)) }
    }

    func testAFreshLaunchSends() {
        XCTAssertTrue(PushRegistrationLatch().shouldSend(force: false))
    }

    func testAnAcceptedTokenIsNotSentAgain() {
        var latch = PushRegistrationLatch()
        latch.record(.accepted)
        XCTAssertTrue(latch.registered)
        XCTAssertFalse(latch.shouldSend(force: false))
        // A fresh token from APNs, or Retry in Settings, still goes.
        XCTAssertTrue(latch.shouldSend(force: true))
    }

    func testAFailedSendIsTriedAgain() {
        var latch = PushRegistrationLatch()
        latch.record(.failed)
        XCTAssertFalse(latch.registered)
        XCTAssertTrue(latch.shouldSend(force: false))
    }

    /// 503: the server has no APNs keys. Only a forced send goes.
    func testAServerThatCantPushIsNotAskedAgain() {
        var latch = PushRegistrationLatch()
        latch.record(.serverUnconfigured)
        XCTAssertTrue(latch.serverUnconfigured)
        XCTAssertFalse(latch.shouldSend(force: false))
        XCTAssertTrue(latch.shouldSend(force: true))
    }

    /// The bug: after a password change the token has to go again.
    func testADroppedRegistrationIsSentAgain() {
        var latch = PushRegistrationLatch()
        latch.record(.accepted)
        latch.serverDroppedRegistration()
        XCTAssertFalse(latch.registered)
        XCTAssertTrue(latch.shouldSend(force: false))
        // And once it's accepted again, the latch holds as before.
        latch.record(.accepted)
        XCTAssertFalse(latch.shouldSend(force: false))
    }

    /// A server that can't push has nothing to re-register.
    func testADroppedRegistrationOnAServerThatCantPushStaysQuiet() {
        var latch = PushRegistrationLatch()
        latch.record(.serverUnconfigured)
        latch.serverDroppedRegistration()
        XCTAssertFalse(latch.shouldSend(force: false))
    }

    func testAnAcceptedSendClearsAnEarlier503() {
        var latch = PushRegistrationLatch()
        latch.record(.serverUnconfigured)
        latch.record(.accepted)
        XCTAssertFalse(latch.serverUnconfigured)
        XCTAssertTrue(latch.registered)
    }
}
