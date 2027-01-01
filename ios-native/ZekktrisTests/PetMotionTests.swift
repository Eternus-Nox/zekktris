import XCTest

// Host-less logic test: Motion.swift, PetMotion.swift and PokeBalloons.swift
// are compiled into this bundle (project.yml › targets › ZekktrisTests).

final class PetMotionTests: XCTestCase {
    /// An afternoon, looked at ten times a second.
    private let moments = (0..<100_000).map { 820_000_000 + Double($0) / 10 }

    private func starts(_ on: (Double) -> Bool) -> [Double] {
        var found: [Double] = [], was = true
        for t in moments {
            let now = on(t)
            if now, !was { found.append(t) }
            was = now
        }
        return found
    }

    func testItBlinksEveryThreeToSixSeconds() {
        let blinks = starts { PetMotion.lids(at: $0) > 0 }
        let waits = zip(blinks.dropFirst(), blinks).map { $0 - $1 }
        XCTAssertGreaterThan(waits.count, 1_500)
        XCTAssertGreaterThan(waits.min()!, 2.8)
        XCTAssertLessThan(waits.max()!, 6.2)
    }

    func testItDoesSomethingEverySixToTwelveSecondsAllFourInTurn() {
        func acting(_ t: Double) -> Bool {
            let now = PetMotion.idleAct(at: t)
            return now.elapsed > 0 && now.elapsed < now.act.seconds
        }
        let acts = starts(acting)
        let waits = zip(acts.dropFirst(), acts).map { $0 - $1 }
        XCTAssertGreaterThan(waits.min()!, 5.8)
        XCTAssertLessThan(waits.max()!, 12.2)
        let first = (moments[0] / 36).rounded(.up) * 36
        for round in 0..<50 {
            let four = (0..<4).map { PetMotion.idleAct(at: first + Double(round * 36 + $0 * 9)).act }
            XCTAssertEqual(Set(four).count, 4)
        }
    }

    func testEveryActBeginsAndEndsAtRest() {
        for act in PetAct.allCases {
            XCTAssertEqual(act.pose(after: 0), PetPose())
            XCTAssertEqual(act.pose(after: act.seconds), PetPose())
            XCTAssertNotEqual(act.pose(after: act.seconds * 0.3), PetPose(), "\(act)")
        }
    }

    func testAHopLeavesTheGroundAndASpinGoesAllTheWayRound() {
        XCTAssertLessThan(PetAct.hop.pose(after: 0.3).y, -10)
        XCTAssertEqual(PetAct.spin.pose(after: 0.6).turn, 180, accuracy: 0.001)
    }

    func testAnEggOnlyWobblesAndASleeperOnlyBreathes() {
        for t in moments.prefix(1_000) {
            let egg = PetMotion.pose(.egg, at: t)
            XCTAssertEqual(egg, PetPose(tilt: egg.tilt))
            XCTAssertLessThanOrEqual(abs(egg.tilt), 4)
            let asleep = PetMotion.pose(.asleep, at: t)
            XCTAssertEqual(asleep, PetPose(wide: asleep.wide, tall: asleep.wide, sleep: t))
        }
        XCTAssertFalse(PetMotion.reacts(.asleep, .hop))
        XCTAssertTrue(PetMotion.reacts(.asleep, .shake))
        XCTAssertTrue(PetMotion.reacts(.egg, .hop))
    }

    // MARK: Its place over the messages

    private let area = CGSize(width: 393, height: 600)

    func testItBeginsAtTheRightInTheUpperPart() {
        let at = PetSpot().centre(in: area)
        XCTAssertEqual(at.x, area.width - 8 - PetSpot.size / 2)
        XCTAssertEqual(1 - at.y / area.height, 0.85, accuracy: 0.01)
    }

    func testItsLowestPlaceIsAboveTheDownArrow() {
        var low = PetSpot(), high = PetSpot()
        (low.up, high.up) = (0, 1)
        XCTAssertEqual(low.centre(in: area).y + PetSpot.size / 2, area.height - 46)
        XCTAssertEqual(high.centre(in: area).y - PetSpot.size / 2, 8)
    }

    func testLetGoItGoesToTheNearerSideAtThatHeight() {
        let left = PetSpot(letGoAt: CGPoint(x: 190, y: 300), in: area)
        XCTAssertFalse(left.onRight)
        XCTAssertEqual(left.centre(in: area), CGPoint(x: 46, y: 300))
        XCTAssertTrue(PetSpot(letGoAt: CGPoint(x: 200, y: 300), in: area).onRight)
    }

    func testItStaysInsideWhateverTheKeyboardLeaves() {
        let high = PetSpot(letGoAt: CGPoint(x: 390, y: -50), in: area)
        XCTAssertEqual(high.up, 1)
        let small = CGSize(width: 393, height: 200)
        XCTAssertEqual(high.centre(in: small).y, 46)
        XCTAssertEqual(PetSpot(letGoAt: CGPoint(x: 390, y: 9_000), in: area).up, 0)
        XCTAssertEqual(PetSpot.held(at: CGPoint(x: -20, y: 9_000), in: small), CGPoint(x: 46, y: 116))
        XCTAssertTrue(PetSpot.fits(small))
        XCTAssertFalse(PetSpot.fits(CGSize(width: 800, height: 100)))
    }

    func testItsPlaceIsKept() throws {
        let kept = try XCTUnwrap(UserDefaults(suiteName: "zk.test.pet"))
        defer { kept.removePersistentDomain(forName: "zk.test.pet") }
        XCTAssertEqual(PetSpot(from: kept), PetSpot())
        let spot = PetSpot(letGoAt: CGPoint(x: 20, y: 200), in: area)
        spot.keep(in: kept)
        XCTAssertEqual(PetSpot(from: kept), spot)
        let low = PetSpot(letGoAt: CGPoint(x: 20, y: 9_000), in: area)
        low.keep(in: kept)
        XCTAssertEqual(PetSpot(from: kept).up, 0)
    }
}

final class PokeBalloonsTests: XCTestCase {
    private let id = "198273645561823233"
    private let area = CGSize(width: 393, height: 852)

    func testMorePokesMoreBalloonsButNeverMoreThanThirty() {
        XCTAssertEqual([1, 2, 5, 6].map { PokeBalloon.all(id: id, count: $0).count }, [14, 18, 30, 30])
    }

    func testTheSamePokeDrawsTheSameBalloons() {
        XCTAssertEqual(PokeBalloon.all(id: id, count: 3), PokeBalloon.all(id: id, count: 3))
        XCTAssertNotEqual(PokeBalloon.all(id: id, count: 3), PokeBalloon.all(id: "198273645561823234", count: 3))
    }

    func testTheNumbersAllAppsShare() {
        for n in 0..<200 {
            let all = PokeBalloon.all(id: "\(n)", count: 2)
            for b in all {
                XCTAssertTrue((26...54).contains(b.size))
                XCTAssertTrue((0...1.4).contains(b.delay))
                XCTAssertTrue((2.6...4.2).contains(b.duration))
                XCTAssertTrue((10...28).contains(b.sway))
                XCTAssertTrue((1.6...2.6).contains(b.period))
            }
            // One in each strip of the width.
            XCTAssertEqual(Set(all.map { Int($0.across * Double(all.count)) }).count, all.count)
        }
    }

    func testItRisesFromBelowTheEdgeToAboveTheTopAndFades() throws {
        let b = PokeBalloon(across: 0.5, size: 40, delay: 1, duration: 3, sway: 28, period: 2, phase: 0)
        XCTAssertNil(b.place(at: 1, in: area))
        XCTAssertNil(b.place(at: 4, in: area))
        XCTAssertNil(b.place(at: PokeBalloon.longest, in: area))
        let first = try XCTUnwrap(b.place(at: 1.001, in: area)), last = try XCTUnwrap(b.place(at: 3.999, in: area))
        XCTAssertGreaterThan(first.y - 20, area.height)
        XCTAssertLessThan(last.y + 20, 0)
        XCTAssertEqual(first.opacity, 1)
        XCTAssertLessThan(last.opacity, 0.01)
        let middle = try XCTUnwrap(b.place(at: 2.5, in: area))
        XCTAssertEqual(middle.y, area.height / 2, accuracy: 0.01)
        XCTAssertEqual(middle.x, area.width / 2 - 28, accuracy: 0.01)
        XCTAssertEqual(middle.tilt, -12, accuracy: 0.01)
    }
}

final class MotionTests: XCTestCase {
    func testAnAnimationPlaysUnlessSwitchedOffOrTheSystemAsksForLess() {
        XCTAssertTrue(Motion.plays(kept: nil, lessMotion: false))
        XCTAssertFalse(Motion.plays(kept: nil, lessMotion: true))
        XCTAssertTrue(Motion.plays(kept: "on", lessMotion: true))
        XCTAssertFalse(Motion.plays(kept: "off", lessMotion: false))
    }

    /// The website and Android throw the same dice.
    func testTheDiceOfAllApps() {
        var dice = Dice(seed: UInt32(1))
        let throwsOfOne = (0..<3).map { _ in dice.next() }
        for (a, b) in zip(throwsOfOne, [0.6270739405881613, 0.002735721180215478, 0.5274470399599522]) {
            XCTAssertEqual(a, b, accuracy: 1e-12)
        }
    }
}
