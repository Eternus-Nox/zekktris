import XCTest
import Foundation

// Host-less logic test: `Zekktris/CallRingback.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests). Playback
// (RingbackPlayer, Voice.swift) needs LiveKit and isn't here.

/// The caller's ringback: the 4 s loop the phone plays while the other phone
/// rings, and the one predicate deciding when it plays.
final class CallRingbackTests: XCTestCase {

    // MARK: The shared spec

    /// The numbers web (sounds.ts startRingback) and Android (Ringback.kt)
    /// play too. A change here is a change on every platform.
    func testSpecMatchesTheOtherPlatforms() {
        XCTAssertEqual(CallRingback.frequencies, [440, 480])
        XCTAssertEqual(CallRingback.burstSeconds, 1.2)
        XCTAssertEqual(CallRingback.periodSeconds, 4.0)
        XCTAssertEqual(CallRingback.sampleRate, 16_000)
        XCTAssertGreaterThan(CallRingback.noAnswerSeconds, 45, "must outlast the iOS callee's 45 s ring")
    }

    // MARK: The loop

    private let samples = CallRingback.renderLoopSamples()
    private var rate: Double { Double(CallRingback.sampleRate) }

    private func index(_ seconds: Double) -> Int { Int((seconds * rate).rounded()) }

    private func peak(from: Double, to: Double) -> Int {
        samples[index(from)..<min(samples.count, index(to))].map { abs(Int($0)) }.max() ?? 0
    }

    /// Correlation with one frequency over a window: about half a partial's
    /// amplitude for a tone that's there, near 0 for one that isn't.
    private func magnitude(at hz: Double, from: Double, to: Double) -> Double {
        var re = 0.0, im = 0.0
        let range = index(from)..<index(to)
        for i in range {
            let phase = 2 * Double.pi * hz * Double(i) / rate
            re += Double(samples[i]) * cos(phase)
            im += Double(samples[i]) * sin(phase)
        }
        return (re * re + im * im).squareRoot() / Double(range.count)
    }

    func testLoopIsExactlyOnePeriod() {
        XCTAssertEqual(samples.count, 64_000)
    }

    func testWAVIsCanonicalMono16Bit() throws {
        let wav = CallRingback.renderLoopWAV()
        func u16(_ at: Int) -> UInt16 { UInt16(wav[at]) | UInt16(wav[at + 1]) << 8 }
        func u32(_ at: Int) -> UInt32 { UInt32(u16(at)) | UInt32(u16(at + 2)) << 16 }
        func tag(_ at: Int) -> String { String(decoding: wav[at..<at + 4], as: UTF8.self) }
        XCTAssertEqual(wav.count, 44 + 64_000 * 2)
        XCTAssertEqual(tag(0), "RIFF")
        XCTAssertEqual(u32(4), UInt32(36 + 128_000))
        XCTAssertEqual(tag(8), "WAVE")
        XCTAssertEqual(tag(12), "fmt ")
        XCTAssertEqual(u32(16), 16)       // PCM fmt chunk
        XCTAssertEqual(u16(20), 1)        // PCM
        XCTAssertEqual(u16(22), 1)        // mono
        XCTAssertEqual(u32(24), 16_000)   // sample rate
        XCTAssertEqual(u32(28), 32_000)   // byte rate
        XCTAssertEqual(u16(32), 2)        // block align
        XCTAssertEqual(u16(34), 16)       // bits per sample
        XCTAssertEqual(tag(36), "data")
        XCTAssertEqual(u32(40), 128_000)
        // The samples follow the header as they were rendered.
        XCTAssertEqual(Int16(bitPattern: u16(44 + 2 * 4_000)), samples[4_000])
    }

    /// A 1.2 s burst, then silence until the loop comes round: the sound is
    /// there in every 25 ms beat of the burst's body, and nothing at all after it.
    func testBurstThenSilence() {
        var t = 0.05
        while t < 1.1 {
            XCTAssertGreaterThan(peak(from: t, to: t + 0.025), 3_000, "quiet at \(t) s")
            t += 0.025
        }
        XCTAssertEqual(peak(from: 1.2, to: 4.0), 0)
    }

    /// Two partials at 0.08 each: the summed peak never passes 0.16 (the
    /// CONNECT/HANGUP cue's), and gets close to it.
    func testPeakWithinSpec() {
        let top = peak(from: 0, to: 4.0)
        XCTAssertLessThanOrEqual(top, Int((0.16 * 32_767).rounded()))
        XCTAssertGreaterThan(top, Int(0.15 * 32_767))
    }

    /// The seam is silent: the loop starts and ends on zero, and the ramps
    /// get there gradually rather than with a step.
    func testStartsAndEndsOnZero() {
        XCTAssertEqual(samples.first, 0)
        XCTAssertEqual(samples.last, 0)
        XCTAssertLessThan(peak(from: 0, to: 0.002), 400)
        XCTAssertLessThan(peak(from: 1.198, to: 1.2), 400)
    }

    func testItIs440And480Hz() {
        let partial = 0.08 * 32_767
        XCTAssertGreaterThan(magnitude(at: 440, from: 0.1, to: 1.1), partial * 0.4)
        XCTAssertGreaterThan(magnitude(at: 480, from: 0.1, to: 1.1), partial * 0.4)
        XCTAssertLessThan(magnitude(at: 460, from: 0.1, to: 1.1), partial * 0.05)
        XCTAssertLessThan(magnitude(at: 600, from: 0.1, to: 1.1), partial * 0.05)
    }

    // MARK: When to ring

    private func ring(
        oneToOne: Bool = true, connected: Bool = true, peerPresent: Bool = false,
        peerSeen: Bool = false, selfRemoved: Bool = false, deafened: Bool = false,
        capExpired: Bool = false
    ) -> Bool {
        CallRingback.shouldRing(
            isOneToOneDM: oneToOne, roomConnected: connected, peerPresent: peerPresent,
            peerEverPresent: peerSeen, selfRemoved: selfRemoved, deafened: deafened,
            capExpired: capExpired)
    }

    func testRingsWhileTheCalleeHasNotAnswered() {
        XCTAssertTrue(ring())
    }

    func testNotBeforeTheRoomIsUp() {
        XCTAssertFalse(ring(connected: false))
    }

    func testStopsWhenTheCalleeAnswers() {
        XCTAssertFalse(ring(peerPresent: true, peerSeen: true))
        // The voice state alone, before the latch is set from it.
        XCTAssertFalse(ring(peerPresent: true))
    }

    /// The callee hung up and our auto-end hasn't run yet: "nobody else here"
    /// again, but this call was answered — no ringback blip at the end of it.
    func testNeverAgainOnceTheCalleeWasHere() {
        XCTAssertFalse(ring(peerPresent: false, peerSeen: true))
    }

    /// The server never rings a group DM, so the caller mustn't hear it ring.
    func testGroupDMNeverRings() {
        XCTAssertFalse(ring(oneToOne: false))
    }

    func testDeclineOrKickStopsItAtOnce() {
        XCTAssertFalse(ring(selfRemoved: true))
    }

    func testDeafenSilencesIt() {
        XCTAssertFalse(ring(deafened: true))
    }

    func testStopsAtTheNoAnswerCap() {
        XCTAssertFalse(ring(capExpired: true))
    }

    /// Exhaustively: of all 128 combinations, exactly one rings.
    func testOnlyTheOneRingingStateRings() {
        var ringing = 0
        for bits in 0..<128 {
            let b = { (n: Int) in bits & (1 << n) != 0 }
            if ring(oneToOne: b(0), connected: b(1), peerPresent: b(2), peerSeen: b(3),
                    selfRemoved: b(4), deafened: b(5), capExpired: b(6)) {
                ringing += 1
                XCTAssertEqual(bits, 0b0000011)
            }
        }
        XCTAssertEqual(ringing, 1)
    }
}
