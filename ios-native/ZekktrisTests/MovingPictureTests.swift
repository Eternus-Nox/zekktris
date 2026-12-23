import XCTest
import ImageIO
import UniformTypeIdentifiers

// Host-less logic test: `Zekktris/MovingPicture.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// Reading pictures that move: which do, when each frame is shown, and that it
/// looks the way it should.
final class MovingPictureTests: XCTestCase {

    // MARK: Which move

    func testOnlyPicturesWithSeveralFramesMove() throws {
        XCTAssertTrue(MovingPicture.moves(TestPictures.layeredWebP))
        XCTAssertTrue(MovingPicture.moves(try TestPictures.gif(20, 20, frames: 2)))
        XCTAssertTrue(MovingPicture.moves(try TestPictures.png(20, 20, frames: 2)))
        XCTAssertFalse(MovingPicture.moves(try TestPictures.gif(20, 20, frames: 1)))
        XCTAssertFalse(MovingPicture.moves(try TestPictures.still(.png, TestPictures.image(20, 20))))
        XCTAssertFalse(MovingPicture.moves(try TestPictures.still(.jpeg, TestPictures.image(20, 20))))
        XCTAssertFalse(MovingPicture.moves(Data("GIF89a".utf8)))
        XCTAssertFalse(MovingPicture.moves(Data()))
    }

    func testTheFormatIsToldByTheData() throws {
        XCTAssertEqual(PictureFormat(TestPictures.layeredWebP), .webp)
        XCTAssertEqual(PictureFormat(try TestPictures.gif(4, 4, frames: 1)), .gif)
        XCTAssertEqual(PictureFormat(try TestPictures.still(.png, TestPictures.image(4, 4))), .png)
        XCTAssertEqual(PictureFormat(try TestPictures.still(.jpeg, TestPictures.image(4, 4))), .jpeg)
        XCTAssertNil(PictureFormat(try TestPictures.still(.bmp, TestPictures.image(4, 4))))
        XCTAssertNil(PictureFormat(Data("RIFF....WAVE".utf8)))
        XCTAssertNil(PictureFormat(Data([0xFF, 0xD8])))
        XCTAssertEqual(PictureFormat.jpeg.mime, "image/jpeg")
        XCTAssertEqual(PictureFormat.jpeg.fileExtension, "jpg")
        XCTAssertEqual(PictureFormat.webp.fileExtension, "webp")
    }

    // MARK: When a frame is shown

    func testEveryFrameHasItsTime() {
        let picture = MovingPicture(lasts: [0.1, 0.04, 0.5], plays: 2)
        XCTAssertEqual(picture.turns.map(\.frame), [0, 1, 2])
        for (turn, lasts) in zip(picture.turns, [0.1, 0.04, 0.5]) { XCTAssertEqual(turn.lasts, lasts, accuracy: 0.0001) }
        XCTAssertEqual(picture.plays, 2)
    }

    /// Like browsers and the server do it.
    func testAFrameThatLastsNothingLastsATenth() {
        XCTAssertEqual(MovingPicture(lasts: [0, 0.01, 0.02], plays: 0).turns.map { ($0.lasts * 1000).rounded() }, [100, 100, 20])
    }

    /// Fifty frames a second are common in GIFs. The clock shows thirty, and
    /// the picture is to take as long as it should all the same.
    func testNoMoreFramesThanTheClockCanShow() {
        let picture = MovingPicture(lasts: Array(repeating: 0.02, count: 100), plays: 0)
        XCTAssertEqual(picture.turns.count, 60)
        XCTAssertEqual(picture.turns.map(\.lasts).reduce(0, +), 2, accuracy: 0.0001)
        XCTAssertEqual(Array(picture.turns.map(\.frame).prefix(6)), [0, 2, 4, 5, 7, 9])
        XCTAssertEqual(MovingPicture(lasts: Array(repeating: 0.04, count: 100), plays: 0).turns.count, 100)
    }

    // MARK: Files

    func testAGIFIsReadWithItsTimes() async throws {
        let reader = try XCTUnwrap(MovingPictureReader(try TestPictures.gif(30, 20, frames: 4, lasts: 0.25), side: 100))
        XCTAssertEqual(reader.picture.turns.map(\.frame), [0, 1, 2, 3])
        for turn in reader.picture.turns { XCTAssertEqual(turn.lasts, 0.25, accuracy: 0.0001) }
        XCTAssertEqual(reader.picture.plays, 0)
        try await assertFramesDiffer(reader)
    }

    /// A GIF says how often it starts AGAIN, which is once less than it plays.
    func testHowOftenAGIFPlays() throws {
        let data = try TestPictures.gif(8, 8, frames: 2)
        let name = try XCTUnwrap(data.range(of: Data("NETSCAPE2.0".utf8)))
        var three = data
        three[name.upperBound + 2] = 3
        XCTAssertEqual(MovingPictureReader(three, side: 100)?.picture.plays, 4)
        // Without a word about it, once.
        var none = data
        none.replaceSubrange(name, with: Data("SOMETHING..".utf8))
        XCTAssertEqual(MovingPictureReader(none, side: 100)?.picture.plays, 1)
    }

    func testAPNGThatMovesIsRead() async throws {
        let reader = try XCTUnwrap(MovingPictureReader(try TestPictures.png(16, 16, frames: 3, lasts: 0.2), side: 100))
        XCTAssertEqual(reader.picture.turns.count, 3)
        XCTAssertEqual(reader.picture.turns.first?.lasts ?? 0, 0.2, accuracy: 0.0001)
        XCTAssertEqual(reader.picture.plays, 2)
        try await assertFramesDiffer(reader)
    }

    func testAWebPIsReadWithItsTimes() throws {
        let layered = try XCTUnwrap(MovingPictureReader(TestPictures.layeredWebP, side: 100))
        XCTAssertEqual(layered.picture, MovingPicture(lasts: [0.1, 0.1, 0.1], plays: 3))
        let seeThrough = try XCTUnwrap(MovingPictureReader(TestPictures.seeThroughWebP, side: 100))
        XCTAssertEqual(seeThrough.picture, MovingPicture(lasts: Array(repeating: 0.1, count: 5), plays: 0))
    }

    /// The app puts a WebP's frames together itself (MovingPicture.swift says
    /// why). ImageIO, slow as it is with them, says what they should look like.
    func testAWebPsFramesAreWhatImageIOMakesOfThem() async throws {
        // The third has its see-through parts put in place of what is there,
        // not over it: the server doesn't write that, but others do.
        var replacing = TestPictures.layeredWebP
        var from = replacing.startIndex
        while let part = replacing.range(of: Data("ANMF".utf8), in: from..<replacing.endIndex) {
            replacing[part.upperBound + 4 + 15] |= 2
            from = part.upperBound
        }
        for data in [TestPictures.layeredWebP, TestPictures.seeThroughWebP, replacing] {
            let reader = try XCTUnwrap(MovingPictureReader(data, side: 1000))
            let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
            let frames = CGImageSourceGetCount(source)
            XCTAssertEqual(reader.picture.turns.count, frames)
            // Twice through, and once out of order.
            for index in Array(0..<frames) + Array(0..<frames) + [frames - 1, 1, 1] {
                let read = await reader.frame(index)
                let ours = try TestPictures.pixels(try XCTUnwrap(read))
                let theirs = try TestPictures.pixels(try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, index, nil)))
                XCTAssertEqual(ours.count, theirs.count)
                let off = zip(ours, theirs).map { abs(Int($0) - Int($1)) }.max() ?? 0
                XCTAssertLessThanOrEqual(off, 1, "frame \(index)")
            }
        }
    }

    func testWhatIsSeeThroughStaysSo() async throws {
        let reader = try XCTUnwrap(MovingPictureReader(TestPictures.seeThroughWebP, side: 100))
        for index in 0..<5 {
            let read = await reader.frame(index)
            let alpha = stride(from: 3, to: 48 * 48 * 4, by: 4).map { [pixels = try TestPictures.pixels(try XCTUnwrap(read))] in pixels[$0] }
            // The square is 15×12, wherever it is, and nothing is left behind.
            XCTAssertEqual(alpha.filter { $0 > 128 }.count, 15 * 12, "frame \(index)")
        }
    }

    func testFramesAreAsSmallAsTheirPlace() async throws {
        for (side, width, height) in [(24, 24, 16), (60, 60, 40), (1000, 60, 40)] {
            let reader = try XCTUnwrap(MovingPictureReader(try TestPictures.gif(60, 40, frames: 2), side: side))
            let read = await reader.frame(1)
            let frame = try XCTUnwrap(read)
            XCTAssertEqual([frame.width, frame.height], [width, height])
            XCTAssertEqual(reader.bytesPerFrame, frame.bytesPerRow * frame.height)
        }
    }

    /// An old server may still have one. It would keep a phone busy all the
    /// time.
    func testAHugePictureStandsStill() throws {
        let huge = try TestPictures.gif(2100, 2000, frames: 2)
        XCTAssertTrue(MovingPicture.moves(huge))
        XCTAssertNil(MovingPictureReader(huge, side: 100))
    }

    // MARK: Damaged files

    func testAWebPThatWasCutShortPlaysAsFarAsItGoes() async throws {
        let half = TestPictures.seeThroughWebP.prefix(TestPictures.seeThroughWebP.count * 3 / 5)
        let reader = try XCTUnwrap(MovingPictureReader(half, side: 100))
        XCTAssertTrue((2...4).contains(reader.picture.turns.count))
        try await assertFramesDiffer(reader)
    }

    /// Anybody can upload anything to some server.
    func testDamagedFilesDoNoHarm() async {
        var random = SystemRandomNumberGenerator()
        for data in [TestPictures.layeredWebP, TestPictures.seeThroughWebP] {
            for _ in 0..<200 {
                var broken = data
                for _ in 0..<Int.random(in: 1...6, using: &random) {
                    broken[Int.random(in: 12..<broken.count, using: &random)] = UInt8.random(in: 0...255, using: &random)
                }
                if Bool.random(using: &random) { broken = broken.prefix(Int.random(in: 0...broken.count, using: &random)) }
                guard let reader = MovingPictureReader(broken, side: 32) else { continue }
                for turn in reader.picture.turns { _ = await reader.frame(turn.frame) }
            }
        }
        XCTAssertNil(MovingPictureReader(Data(), side: 32))
        XCTAssertNil(MovingPictureReader(Data("RIFF\0\0\0\0WEBP".utf8), side: 32))
    }

    private func assertFramesDiffer(_ reader: MovingPictureReader) async throws {
        var last: [UInt8] = []
        for turn in reader.picture.turns {
            let read = await reader.frame(turn.frame)
            let pixels = try TestPictures.pixels(try XCTUnwrap(read))
            XCTAssertNotEqual(pixels, last, "frame \(turn.frame)")
            last = pixels
        }
    }
}
