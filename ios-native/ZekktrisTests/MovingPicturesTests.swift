import XCTest
import UIKit

// Host-less logic test: `Zekktris/MovingPictures.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// The players and their clock: who shares one, when time passes, what is kept
/// in memory, and that nothing is left when nobody looks any more.
@MainActor
final class MovingPicturesTests: XCTestCase {

    /// A view's part, without a screen.
    private final class Viewer: MovingPictureViewer {
        var player: MovingPicturePlayer?
        var sight: MovingPictureSight
        private(set) var shown: CGImage?
        private(set) var changes = 0

        init(_ player: MovingPicturePlayer, _ sight: MovingPictureSight = .seen) {
            self.player = player
            self.sight = sight
            player.add(self)
        }

        func show(_ frame: CGImage) {
            guard frame !== shown else { return }
            shown = frame
            changes += 1
        }
    }

    private let address = URL(string: "https://example.com/cdn/1/avatar.webp")!
    private let other = URL(string: "https://example.com/cdn/2/avatar.webp")!

    private func pictures(_ data: Data?) -> MovingPictures { MovingPictures(ticks: false) { _ in data } }

    /// Decoding happens elsewhere, so it takes a moment.
    private func until(_ done: () -> Bool, _ what: String = "in time", line: UInt = #line) async throws {
        for _ in 0..<2000 where !done() { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertTrue(done(), what, line: line)
    }

    /// Time passes, once what it needs has been decoded.
    private func pass(_ seconds: Double, _ pictures: MovingPictures, _ player: MovingPicturePlayer) async throws {
        try await until({ player.isOver || player.isReady })
        pictures.pass(seconds)
    }

    // MARK: Loading

    /// Pictures that take until they are told, or given up.
    private final class SlowPictures {
        private(set) var asked = 0
        private(set) var givenUp = 0
        var isOut = false

        func next() async -> Int? {
            asked += 1
            let number = asked
            while !isOut {
                if Task.isCancelled { givenUp += 1; return nil }
                try? await Task.sleep(nanoseconds: 1_000_000)
            }
            return number
        }
    }

    func testViewsThatWantTheSamePictureShareOneLoad() async throws {
        let loads = SharedLoads<Int>(), slow = SlowPictures()
        let views = (0..<3).map { _ in Task { await loads.load(address) { await slow.next() } } }
        let another = Task { await loads.load(other) { await slow.next() } }
        try await until({ slow.asked == 2 })
        slow.isOut = true
        var got: [Int?] = []
        for view in views { got.append(await view.value) }
        XCTAssertEqual(got, [1, 1, 1])
        let its = await another.value
        XCTAssertEqual(its, 2)
        // It isn't kept here: that is up to the cache.
        let later = await loads.load(address) { await slow.next() }
        XCTAssertEqual(later, 3)
    }

    /// Flung through a grid of photos: only those it stops at are wanted.
    func testALoadIsGivenUpWithTheLastViewThatWaitsForIt() async throws {
        let loads = SharedLoads<Int>(), slow = SlowPictures()
        func view() -> Task<Int?, Never> { Task { await loads.load(address) { await slow.next() } } }
        let first = view(), second = view()
        try await until({ slow.asked == 1 })
        try await Task.sleep(nanoseconds: 20_000_000)
        first.cancel()
        try await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertEqual(slow.givenUp, 0, "the other one still waits")
        second.cancel()
        try await until({ slow.givenUp == 1 })
        // Scrolled back to: it is asked for again.
        let back = view()
        try await until({ slow.asked == 2 })
        slow.isOut = true
        let number = await back.value
        XCTAssertEqual(number, 2)
        XCTAssertEqual(slow.givenUp, 1)
    }

    // MARK: Sharing

    func testOnePlayerForEachPictureAndSize() {
        let pictures = pictures(nil)
        let small = pictures.player(for: .address(address), side: 128)
        XCTAssertTrue(small === pictures.player(for: .address(address), side: 128))
        let large = pictures.player(for: .address(address), side: 288)
        let another = pictures.player(for: .address(other), side: 128)
        XCTAssertFalse(small === large)
        XCTAssertFalse(small === another)
        withExtendedLifetime([small, large, another]) { XCTAssertEqual(pictures.playerCount, 3) }
    }

    func testAllWhoShowAPictureShowTheSameFrame() async throws {
        let pictures = pictures(TestPictures.layeredWebP)
        let player = pictures.player(for: .address(address), side: 128)
        let first = Viewer(player), second = Viewer(player)
        pictures.look(first)
        try await until({ player.current != nil })
        try await pass(0.11, pictures, player)
        XCTAssertEqual(player.turn, 1)
        XCTAssertNotNil(first.shown)
        XCTAssertTrue(first.shown === second.shown)
        // And one that comes later joins in where the others are.
        let late = Viewer(player)
        pictures.pass(0)
        XCTAssertTrue(late.shown === first.shown)
    }

    /// A player belongs to the views that show it.
    func testAPlayerIsGoneWithTheLastViewThatShowsIt() async throws {
        let pictures = pictures(TestPictures.seeThroughWebP)
        weak var player: MovingPicturePlayer?
        var first: Viewer?, second: Viewer?
        do {
            let made = pictures.player(for: .address(address), side: 128)
            player = made
            first = Viewer(made)
            second = Viewer(made)
        }
        pictures.look(try XCTUnwrap(first))
        try await until({ player?.isReady == true })
        first = nil
        XCTAssertNotNil(player)
        // A view that shows something else now lets go of it, too.
        second?.player?.remove(second!)
        second?.player = nil
        XCTAssertNil(player)
        XCTAssertEqual(pictures.playerCount, 0)
        XCTAssertEqual(pictures.bytesKept, 0)
        pictures.pass(0.1)
        XCTAssertEqual(pictures.pace, .stands)
        second = nil
    }

    // MARK: The clock

    func testTheClockRunsOnlyWhileAPictureIsSeen() async throws {
        let pictures = pictures(TestPictures.seeThroughWebP)
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player, .away)
        pictures.look(viewer)
        XCTAssertEqual(pictures.pace, .stands)

        viewer.sight = .seen
        pictures.look(viewer)
        XCTAssertEqual(pictures.pace, .runs)
        try await pass(0.11, pictures, player)
        XCTAssertEqual(player.turn, 1)

        // Scrolled away: not one frame more.
        viewer.sight = .away
        let changes = viewer.changes
        pictures.pass(0.11)
        XCTAssertEqual(pictures.pace, .stands)
        XCTAssertEqual(player.turn, 1)
        XCTAssertEqual(viewer.changes, changes)

        // Back, it goes on from there.
        viewer.sight = .seen
        pictures.look(viewer)
        XCTAssertEqual(pictures.pace, .runs)
        try await pass(0.11, pictures, player)
        XCTAssertEqual(player.turn, 2)
    }

    /// Every page fades in, and a view hears nothing of that.
    func testAPictureInAPageThatFadesInStartsByItself() async throws {
        let pictures = pictures(TestPictures.seeThroughWebP)
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player, .veiled)
        pictures.look(viewer)
        XCTAssertEqual(pictures.pace, .looks)
        pictures.pass(0.1)
        XCTAssertEqual(pictures.pace, .looks)
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertNil(player.current, "nothing is read for it yet")
        viewer.sight = .seen
        pictures.pass(0.1)
        XCTAssertEqual(pictures.pace, .runs)
        try await until({ player.isReady })
        try await pass(0.11, pictures, player)
        XCTAssertEqual(player.turn, 1)
        // And out again: it stands, and goes on by itself.
        viewer.sight = .veiled
        pictures.pass(0.11)
        XCTAssertEqual(player.turn, 1)
        XCTAssertEqual(pictures.pace, .looks)
        // One that is seen meanwhile doesn't wait for the next look.
        let seen = Viewer(pictures.player(for: .address(other), side: 128))
        pictures.look(seen)
        XCTAssertEqual(pictures.pace, .runs)
    }

    /// A chat builds eighty rows at once, most of them off the screen.
    func testNothingIsReadBeforeItIsSeen() async throws {
        let asked = Counter()
        let pictures = MovingPictures(ticks: false) { _ in await asked.up(); return TestPictures.layeredWebP }
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player, .away)
        pictures.look(viewer)
        pictures.pass(1)
        try await Task.sleep(nanoseconds: 30_000_000)
        var count = await asked.count
        XCTAssertEqual(count, 0)
        XCTAssertEqual(player.framesInMemory, 0)

        viewer.sight = .seen
        pictures.look(viewer)
        try await until({ player.isReady })
        count = await asked.count
        XCTAssertEqual(count, 1)
    }

    private actor Counter {
        private(set) var count = 0
        func up() { count += 1 }
    }

    func testTheClockStopsWithTheApp() async throws {
        let pictures = pictures(TestPictures.seeThroughWebP)
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player)
        pictures.look(viewer)
        XCTAssertEqual(pictures.pace, .runs)
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil)
        XCTAssertEqual(pictures.pace, .stands)
        pictures.look(viewer)
        XCTAssertEqual(pictures.pace, .stands)
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        XCTAssertEqual(pictures.pace, .runs)
    }

    // MARK: Time

    func testFramesFollowTheirTimes() async throws {
        let pictures = pictures(TestPictures.seeThroughWebP)
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player)
        pictures.look(viewer)
        for (seconds, turn) in [(0.09, 0), (0.02, 1), (0.08, 1), (0.02, 2), (0.1, 3), (0.1, 4), (0.1, 0), (0.1, 1)] {
            try await pass(seconds, pictures, player)
            XCTAssertEqual(player.turn, turn)
        }
        XCTAssertFalse(player.isOver)
        XCTAssertEqual(pictures.pace, .runs)
    }

    /// The file says three times. Then it stays as it is, and costs nothing.
    func testAPictureStopsWhenItHasPlayedAsOftenAsItSays() async throws {
        let pictures = pictures(TestPictures.layeredWebP)
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player)
        pictures.look(viewer)
        var turns: [Int] = []
        for _ in 0..<9 {
            XCTAssertEqual(pictures.pace, .runs)
            turns.append(player.turn)
            try await pass(0.1001, pictures, player)
        }
        XCTAssertEqual(turns, [0, 1, 2, 0, 1, 2, 0, 1, 2])
        XCTAssertTrue(player.isOver)
        XCTAssertEqual(player.turn, 2)
        XCTAssertEqual(pictures.pace, .stands)
        XCTAssertEqual(player.framesInMemory, 0)
        pictures.look(viewer)
        XCTAssertEqual(pictures.pace, .stands)
        // Somebody who comes now sees where it stopped.
        let late = Viewer(player)
        pictures.look(late)
        XCTAssertNotNil(late.shown)
        XCTAssertTrue(late.shown === viewer.shown)
    }

    /// A phone that can't keep up shows the picture slower, but all of it.
    func testAPictureWaitsForAFrameThatIsNotThereYet() async throws {
        let pictures = pictures(try TestPictures.gif(40, 40, frames: 10))
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player)
        pictures.look(viewer)
        try await until({ player.isReady })
        // Two frames are ready, and time for ten has passed.
        pictures.pass(1)
        XCTAssertEqual(player.turn, 2)
        try await until({ player.isReady })
        pictures.pass(0)
        XCTAssertEqual(player.turn, 3)
        pictures.pass(0)
        XCTAssertEqual(player.turn, 3)
    }

    // MARK: Memory

    func testASmallPictureIsDecodedOnce() async throws {
        let pictures = pictures(TestPictures.seeThroughWebP)
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player)
        pictures.look(viewer)
        try await until({ player.isReady })
        XCTAssertTrue(player.hasFile)
        for _ in 0..<5 { try await pass(0.1001, pictures, player) }
        XCTAssertEqual(player.framesInMemory, 5)
        XCTAssertFalse(player.hasFile)
        XCTAssertEqual(player.bytesKept, 5 * 48 * 48 * 4)
        XCTAssertEqual(pictures.bytesKept, player.bytesKept)
        let first = player.current
        for _ in 0..<5 { try await pass(0.1001, pictures, player) }
        XCTAssertTrue(player.current === first)
    }

    /// A banner.
    func testALargePictureOnlyHasItsNextFramesInMemory() async throws {
        // 20 of 640×360 are 18 MB.
        let pictures = pictures(try TestPictures.gif(640, 360, frames: 20))
        let player = pictures.player(for: .address(address), side: 960)
        let viewer = Viewer(player)
        pictures.look(viewer)
        for turn in 0..<23 {
            try await pass(0, pictures, player)
            XCTAssertEqual(player.turn, turn % 20)
            XCTAssertLessThanOrEqual(player.framesInMemory, 3)
            pictures.pass(0.1001)
        }
        XCTAssertEqual(player.bytesKept, 0)
    }

    /// Many small ones share a limit; whoever comes too late decodes as it goes.
    func testAllTogetherKeepNoMoreThanTheirLimit() async throws {
        // 18 of 320×320 are 7 MB.
        let pictures = pictures(try TestPictures.gif(320, 320, frames: 18))
        var viewers: [Viewer] = []
        for number in 0..<11 {
            let player = pictures.player(for: .address(URL(string: "https://example.com/cdn/\(number)")!), side: 960)
            viewers.append(Viewer(player))
        }
        pictures.pass(0)
        try await until({ viewers.allSatisfy { $0.player?.isReady == true } })
        XCTAssertLessThanOrEqual(pictures.bytesKept, MovingPictures.mostKept)
        XCTAssertEqual(viewers.filter { $0.player?.bytesKept == 0 }.count, 2)
        // And there is room again when they go.
        viewers = []
        XCTAssertEqual(pictures.bytesKept, 0)
        let player = pictures.player(for: .address(address), side: 960)
        viewers = [Viewer(player)]
        pictures.pass(0)
        try await until({ player.isReady })
        XCTAssertEqual(player.bytesKept, 18 * 320 * 320 * 4)
    }

    // MARK: What can't be shown

    func testAFileThatCantBeReadIsLeftAlone() async throws {
        for data in [nil, Data("not a picture".utf8), try TestPictures.gif(20, 20, frames: 1)] as [Data?] {
            let pictures = pictures(data)
            let player = pictures.player(for: .address(address), side: 128)
            let viewer = Viewer(player)
            pictures.look(viewer)
            try await until({ player.isOver })
            pictures.pass(0.1)
            XCTAssertEqual(pictures.pace, .stands)
            XCTAssertNil(viewer.shown)
        }
    }

    func testWhatIsKnownOfAnAddress() async throws {
        let pictures = pictures(nil)
        XCTAssertNil(pictures.moves(address))
        pictures.learn(address, moves: true, data: TestPictures.layeredWebP)
        pictures.learn(other, moves: false, data: Data([1]))
        XCTAssertEqual(pictures.moves(address), true)
        XCTAssertEqual(pictures.moves(other), false)
        // What was just loaded isn't asked for again.
        let player = pictures.player(for: .address(address), side: 128)
        let viewer = Viewer(player)
        pictures.look(viewer)
        try await until({ player.isReady })
    }

    func testAPickedPictureComesFromMemoryAndIsNotKept() async throws {
        let pictures = pictures(nil)
        weak var still: UIImage?
        do {
            let picked = try PickedPicture(SpotPicture.prepare(TestPictures.layeredWebP))
            XCTAssertTrue(picked.moves)
            still = picked.still
            let player = pictures.player(for: .picked(picked), side: 128)
            XCTAssertTrue(player === pictures.player(for: .picked(picked), side: 128))
            let viewer = Viewer(player)
            pictures.look(viewer)
            try await until({ player.isReady })
        }
        XCTAssertEqual(pictures.playerCount, 0)
        XCTAssertNil(still)
    }

    // MARK: The view

    /// What a view can tell of itself: in a window, not hidden, not scrolled
    /// or cut away.
    func testAViewKnowsWhetherItIsSeen() {
        let pictures = pictures(nil)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        window.isHidden = false
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 100, width: 400, height: 500))
        window.addSubview(scroll)
        let row = UIView(frame: CGRect(x: 0, y: 450, width: 400, height: 60))
        scroll.addSubview(row)
        let view = MovingPictureSurface(pictures)
        XCTAssertEqual(view.sight, .away)
        view.frame = CGRect(x: 10, y: 10, width: 40, height: 40)
        row.addSubview(view)
        XCTAssertEqual(view.sight, .seen)

        // Its row begins right under the scroll view's edge.
        scroll.contentOffset.y = -40
        XCTAssertEqual(view.sight, .away)
        scroll.contentOffset.y = 499
        XCTAssertEqual(view.sight, .seen)
        scroll.contentOffset.y = 500
        XCTAssertEqual(view.sight, .away)
        scroll.contentOffset.y = 0

        row.isHidden = true
        XCTAssertEqual(view.sight, .veiled)
        row.isHidden = false
        scroll.alpha = 0
        XCTAssertEqual(view.sight, .veiled)
        scroll.alpha = 1
        XCTAssertEqual(view.sight, .seen)
        row.removeFromSuperview()
        XCTAssertEqual(view.sight, .away)
    }

    /// Settings, a profile: UIKit puts them beside what they cover, which stays
    /// in the window.
    func testAPictureUnderAPageIsNotSeen() {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        window.isHidden = false
        let root = UIView(frame: window.bounds), over = UIView(frame: window.bounds)
        window.addSubview(root)
        window.addSubview(over)
        let view = MovingPictureSurface(pictures(nil))
        view.frame = CGRect(x: 20, y: 60, width: 40, height: 40)
        root.addSubview(view)
        // It dims what lies under it, before the page is there.
        let dim = UIView(frame: window.bounds)
        dim.backgroundColor = UIColor.black.withAlphaComponent(0.4)
        over.addSubview(dim)
        XCTAssertEqual(view.sight, .seen)

        let sheet = UIView(frame: CGRect(x: 0, y: 50, width: 400, height: 750))
        sheet.backgroundColor = .systemBackground
        over.addSubview(sheet)
        XCTAssertEqual(view.sight, .veiled)
        let inTheSheet = MovingPictureSurface(pictures(nil))
        inTheSheet.frame = view.frame
        sheet.addSubview(inTheSheet)
        XCTAssertEqual(inTheSheet.sight, .seen)

        // Being pulled down.
        sheet.frame.origin.y = 70
        XCTAssertEqual(view.sight, .seen)
    }

    func testAViewStopsWhenItGoesAndStartsOverWithAnotherPicture() async throws {
        let pictures = pictures(TestPictures.seeThroughWebP)
        let still = try TestPictures.image(48, 48)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
        window.isHidden = false
        let view = MovingPictureSurface(pictures)
        view.frame = CGRect(x: 0, y: 0, width: 40, height: 40)
        view.set(.address(address), still: still)
        XCTAssertNil(view.player, "not in a window yet")
        XCTAssertTrue(view.layer.contents as AnyObject? === still)

        window.addSubview(view)
        XCTAssertEqual(pictures.pace, .runs)
        try await until({ view.player?.isReady == true })
        pictures.pass(0)
        XCTAssertTrue(view.layer.contents as AnyObject? === view.player?.current)

        // A row that is used again for somebody else.
        view.set(.address(other), still: still)
        XCTAssertTrue(view.layer.contents as AnyObject? === still)
        XCTAssertEqual(pictures.playerCount, 1)

        view.removeFromSuperview()
        XCTAssertNil(view.player)
        XCTAssertEqual(pictures.playerCount, 0)
        pictures.pass(0.1)
        XCTAssertEqual(pictures.pace, .stands)
    }

    func testFewSizes() {
        XCTAssertEqual([1, 64, 65, 120, 144, 228, 288, 450, 987, 1206, 5000].map { MovingPictureSurface.side($0) },
                       [64, 64, 96, 128, 160, 288, 288, 480, 1440, 1440, 1440])
    }
}
