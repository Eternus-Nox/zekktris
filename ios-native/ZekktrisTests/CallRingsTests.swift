import XCTest

final class CallRingsTests: XCTestCase {
    private let chat = "12"
    private var rings = CallRings()

    private func isNew(here: String? = nil, ringing: String? = nil, mine: String? = nil) -> Bool {
        rings.isNew(chat, here: here, ringing: ringing, mine: mine)
    }

    func testRingsWhateverElseGoesOn() {
        XCTAssertTrue(isNew())
        XCTAssertTrue(isNew(here: "7", ringing: "8", mine: "7"))
        rings.declining = ["8"]
        rings.answering = "9"
        XCTAssertTrue(isNew())
    }

    func testRingsOnce() {
        XCTAssertFalse(isNew(here: chat))
        XCTAssertFalse(isNew(ringing: chat))
    }

    /// Answered on the computer, or begun there: what the other one does next
    /// (they answer, they mute themselves) is no call to this phone.
    func testDoesNotRingForACallOnAnotherDevice() {
        XCTAssertFalse(isNew(mine: chat))
    }

    func testDoesNotRingWhileTheServerHearsThatItWasDeclined() {
        rings.declining = [chat]
        XCTAssertFalse(isNew())
        rings.declining = []
        XCTAssertTrue(isNew())
    }

    func testDoesNotRingOnceMoreWhileItIsAnswered() {
        rings.answering = chat
        XCTAssertFalse(isNew())
    }
}
