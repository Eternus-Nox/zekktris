import XCTest
import Foundation

// Host-less logic test: `Zekktris/ComposerResend.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// When the composer sends with the nonce of a send that may already be on
/// the server — and when it must not.
final class ComposerResendTests: XCTestCase {
    private let a = UUID()
    private let b = UUID()

    private func candidate(replyToId: String? = nil) -> ComposerResend {
        ComposerResend(nonce: "N", channelId: "10", text: "look", attachmentIds: [a, b], replyToId: replyToId)
    }

    func testUnchangedRepeatsTheNonce() {
        XCTAssertEqual(candidate().nonce(channelId: "10", text: "look", attachmentIds: [a, b], replyToId: nil), "N")
        XCTAssertEqual(
            candidate(replyToId: "77").nonce(channelId: "10", text: "look", attachmentIds: [a, b], replyToId: "77"),
            "N")
    }

    /// Anything changed is a different message: a new nonce, or the server
    /// would answer with the first one.
    func testAnyChangeIsANewSend() {
        let c = candidate()
        XCTAssertNil(c.nonce(channelId: "11", text: "look", attachmentIds: [a, b], replyToId: nil), "other conversation")
        XCTAssertNil(c.nonce(channelId: "10", text: "look!", attachmentIds: [a, b], replyToId: nil), "text edited")
        XCTAssertNil(c.nonce(channelId: "10", text: "look ", attachmentIds: [a, b], replyToId: nil), "even by a space")
        XCTAssertNil(c.nonce(channelId: "10", text: "look", attachmentIds: [a], replyToId: nil), "a photo removed")
        XCTAssertNil(c.nonce(channelId: "10", text: "look", attachmentIds: [a, b, UUID()], replyToId: nil), "one added")
        XCTAssertNil(c.nonce(channelId: "10", text: "look", attachmentIds: [b, a], replyToId: nil), "reordered")
        XCTAssertNil(c.nonce(channelId: "10", text: "look", attachmentIds: [a, b], replyToId: "77"), "now a reply")
        XCTAssertNil(candidate(replyToId: "77").nonce(channelId: "10", text: "look", attachmentIds: [a, b], replyToId: nil),
                     "reply dropped")
    }

    /// A text-only share: no attachments on either side.
    func testTextOnly() {
        let c = ComposerResend(nonce: "T", channelId: "10", text: "hello", attachmentIds: [], replyToId: nil)
        XCTAssertEqual(c.nonce(channelId: "10", text: "hello", attachmentIds: [], replyToId: nil), "T")
        XCTAssertNil(c.nonce(channelId: "10", text: "hello", attachmentIds: [UUID()], replyToId: nil))
    }

    // ── Where a resend's answer lands (ConfirmedLanding) ────────────────────

    private let page: [(id: String, createdAt: String)] = [
        (id: "100", createdAt: "2026-12-12T10:00:00.000Z"),
        (id: "200", createdAt: "2026-12-12T10:05:00.000Z"),
        (id: "300", createdAt: "2026-12-12T11:00:00.000Z"),
    ]

    private func withPlaceholder(at index: Int? = nil) -> [(id: String, createdAt: String)] {
        var rows = page
        rows.insert((id: "nonce-1", createdAt: "2026-12-12T11:30:00Z"), at: index ?? rows.count)
        return rows
    }

    func testAFreshAnswerTakesThePlaceholdersSlot() {
        let rows = withPlaceholder()
        XCTAssertEqual(
            ConfirmedLanding.of(id: "400", createdAt: "2026-12-12T11:30:00.120Z", placeholderAt: 3,
                                in: rows, hasMoreOlder: true),
            .placeholder(removingTwin: nil))
    }

    func testAnOlderAnswerAlreadyLoadedKeepsItsOwnSlot() {
        // The user's share from 10:05, answered again an hour later: it stays
        // above the reply that came after it.
        let rows = withPlaceholder()
        XCTAssertEqual(
            ConfirmedLanding.of(id: "200", createdAt: "2026-12-12T10:05:00.000Z", placeholderAt: 3,
                                in: rows, hasMoreOlder: true),
            .twin(1))
    }

    func testAnOlderAnswerNotLoadedIsPlacedByTime() {
        // Within the loaded page, but not among its rows (a gap, a row
        // dropped): placed by time — after 10:00, before 10:05 — not at the
        // bottom.
        let rows = withPlaceholder()
        XCTAssertEqual(
            ConfirmedLanding.of(id: "150", createdAt: "2026-12-12T10:02:00.000Z", placeholderAt: 3,
                                in: rows, hasMoreOlder: true),
            .move(to: 1))
    }

    func testAnAnswerOlderThanEverythingLoadedIsLeftToPaging() {
        let rows = withPlaceholder()
        XCTAssertEqual(
            ConfirmedLanding.of(id: "50", createdAt: "2026-12-12T09:00:00.000Z", placeholderAt: 3,
                                in: rows, hasMoreOlder: true),
            .drop)
        // With the whole history loaded there is no hole: it goes in by
        // time, at the top.
        XCTAssertEqual(
            ConfirmedLanding.of(id: "50", createdAt: "2026-12-12T09:00:00.000Z", placeholderAt: 3,
                                in: rows, hasMoreOlder: false),
            .move(to: 0))
    }

    func testTheOldestLoadedRowIsTheOldestConfirmedOne() {
        // A placeholder at the top (its time is the device's) doesn't count.
        var rows = withPlaceholder()
        rows.insert((id: "nonce-0", createdAt: "2026-12-12T08:00:00Z"), at: 0)
        XCTAssertEqual(
            ConfirmedLanding.of(id: "50", createdAt: "2026-12-12T09:00:00.000Z", placeholderAt: 4,
                                in: rows, hasMoreOlder: true),
            .drop)
    }

    // Other sends still on their way carry the device's clock, which can be
    // behind the server's: they never decide where a confirmed message goes.

    func testAnotherPendingSendBelowDoesNotMoveIt() {
        // Two sends, the first answered: its server time is later than the
        // second's placeholder (the device clock is behind), and that is no
        // reason to put it below the send that came after it.
        var rows = page
        rows.append((id: "nonce-1", createdAt: "2026-12-12T11:29:58Z"))
        rows.append((id: "nonce-2", createdAt: "2026-12-12T11:29:59Z"))
        XCTAssertEqual(
            ConfirmedLanding.of(id: "400", createdAt: "2026-12-12T11:30:00.120Z", placeholderAt: 3,
                                in: rows, hasMoreOlder: true),
            .placeholder(removingTwin: nil))
    }

    func testATwinBelowAnotherPendingSendGivesWayToThePlaceholder() {
        // A refetch put the answered message below the second send's
        // placeholder (by the device's clock); nothing confirmed lies between
        // it and its own placeholder, so it takes the placeholder's slot,
        // above the send that came after it, and the twin goes.
        var rows = page
        rows.append((id: "nonce-1", createdAt: "2026-12-12T11:29:58Z"))
        rows.append((id: "nonce-2", createdAt: "2026-12-12T11:29:59Z"))
        rows.append((id: "400", createdAt: "2026-12-12T11:30:00.120Z"))
        XCTAssertEqual(
            ConfirmedLanding.of(id: "400", createdAt: "2026-12-12T11:30:00.120Z", placeholderAt: 3,
                                in: rows, hasMoreOlder: true),
            .placeholder(removingTwin: 5))
    }

    func testAConfirmedNeighbourMovesItButNotPastAPendingSend() {
        // A reply from 11:00 arrived while the send was uploading and was
        // sorted below its placeholder; the answer is from 11:01. It goes
        // after the reply, and stays above the send still on its way.
        let rows: [(id: String, createdAt: String)] = [
            (id: "100", createdAt: "2026-12-12T10:00:00.000Z"),
            (id: "nonce-1", createdAt: "2026-12-12T10:58:00Z"),
            (id: "300", createdAt: "2026-12-12T11:00:00.000Z"),
            (id: "nonce-2", createdAt: "2026-12-12T11:00:30Z"),
        ]
        XCTAssertEqual(
            ConfirmedLanding.of(id: "350", createdAt: "2026-12-12T11:01:00.000Z", placeholderAt: 1,
                                in: rows, hasMoreOlder: true),
            .move(to: 2))
        // Rows left: 100, 300, nonce-2 → 100, 300, 350, nonce-2.
    }
}
