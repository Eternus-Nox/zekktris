import XCTest
import ImageIO
import UniformTypeIdentifiers

// Host-less logic test: `Zekktris/SpotPicture.swift` is compiled into this
// bundle directly, with the MediaPrep.swift and MovingPicture.swift it uses
// (project.yml › targets › ZekktrisTests).

/// What goes to the server when somebody picks a picture for their profile or
/// their server: the file itself whenever the server takes it, and one made
/// from it when not.
final class SpotPictureTests: XCTestCase {

    private func size(_ data: Data) throws -> [Int] {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        XCTAssertEqual((CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])?[kCGImagePropertyOrientation] as? Int ?? 1, 1)
        return [image.width, image.height]
    }

    /// The same picture, but a file of more than 8 MB: decoders stop at its end.
    private func heavy(_ data: Data) -> Data { data + Data(count: SpotPicture.mostBytes) }

    // MARK: Sent as it is

    /// A GIF made again would stand still. (It used to be sent as whatever the
    /// photo library called it.)
    func testAPictureThatMovesIsSentAsItIs() throws {
        for data in [try TestPictures.gif(500, 300, frames: 3), TestPictures.layeredWebP, try TestPictures.png(60, 60, frames: 3)] {
            XCTAssertEqual(try SpotPicture.prepare(data).data, data)
            XCTAssertEqual(try SpotPicture.prepare(heavy(data)).data, heavy(data), "however large it is")
        }
        // Wider than any still one may be.
        let wide = try TestPictures.gif(5000, 4, frames: 2)
        XCTAssertEqual(try SpotPicture.prepare(wide).data, wide)
        let still = heavy(try TestPictures.gif(40, 40, frames: 1))
        XCTAssertEqual(try SpotPicture.prepare(still).data, still, "every GIF")
    }

    func testAnOrdinaryPictureIsSentAsItIs() throws {
        let image = try TestPictures.image(1200, 900)
        for (type, name) in [(UTType.jpeg, "avatar.jpg"), (.png, "avatar.png")] {
            let data = try TestPictures.still(type, image)
            let made = try SpotPicture.prepare(data)
            XCTAssertEqual(made.data, data)
            XCTAssertEqual(made.filename("avatar"), name)
        }
        // Turned by its EXIF: the server does that.
        let turned = try TestPictures.still(.jpeg, image, orientation: 6)
        XCTAssertEqual(try SpotPicture.prepare(turned).data, turned)
        // The most that is left alone.
        let wide = try TestPictures.still(.jpeg, TestPictures.image(4096, 40))
        XCTAssertEqual(try SpotPicture.prepare(wide).data, wide)
    }

    // MARK: Made again

    /// What an iPhone's camera makes, and the server doesn't take.
    func testAHEICBecomesAJPEG() throws {
        let made = try SpotPicture.prepare(try TestPictures.still(.heic, TestPictures.image(1200, 900)))
        XCTAssertEqual(made.format, .jpeg)
        XCTAssertEqual(PictureFormat(made.data), .jpeg)
        XCTAssertEqual(try size(made.data), [1200, 900], "not made larger")
    }

    func testWhatTheServerDoesNotKnowBecomesAJPEG() throws {
        for type in [UTType.tiff, .bmp] {
            let made = try SpotPicture.prepare(try TestPictures.still(type, TestPictures.image(300, 200)))
            XCTAssertEqual(PictureFormat(made.data), .jpeg)
            XCTAssertEqual(made.filename("banner"), "banner.jpg")
            XCTAssertEqual(made.format.mime, "image/jpeg")
        }
    }

    func testAPictureWithTooManyPixelsIsMadeSmaller() throws {
        let made = try SpotPicture.prepare(try TestPictures.still(.jpeg, TestPictures.image(4320, 2160)))
        XCTAssertEqual(made.format, .jpeg)
        XCTAssertEqual(try size(made.data), [2880, 1440])
    }

    func testAPictureWithTooManyBytesIsMadeAgain() throws {
        let made = try SpotPicture.prepare(heavy(try TestPictures.still(.jpeg, TestPictures.image(600, 400))))
        XCTAssertLessThan(made.data.count, SpotPicture.mostBytes)
        XCTAssertEqual(try size(made.data), [600, 400])
    }

    func testItComesOutUpright() throws {
        let made = try SpotPicture.prepare(try TestPictures.still(.jpeg, TestPictures.image(4320, 2160), orientation: 6))
        XCTAssertEqual(try size(made.data), [1440, 2880])
    }

    func testWhatIsSeeThroughStaysSo() throws {
        let made = try SpotPicture.prepare(try TestPictures.still(.png, TestPictures.image(4320, 40, seeThrough: true)))
        XCTAssertNotEqual(made.format, .jpeg)
        XCTAssertEqual(PictureFormat(made.data), made.format)
        XCTAssertEqual(try size(made.data)[0], 2880)
        let source = try XCTUnwrap(CGImageSourceCreateWithData(made.data as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        let pixels = try TestPictures.pixels(image)
        XCTAssertEqual(pixels[3], 0, "the left half")
        XCTAssertEqual(pixels[(image.width - 1) * 4 + 3], 255)
    }

    /// Many PNGs could be see-through and aren't. As a JPEG they weigh less.
    func testAPictureThatCouldBeSeeThroughButIsNotBecomesAJPEG() throws {
        let made = try SpotPicture.prepare(try TestPictures.still(.png, TestPictures.image(4320, 40, alpha: true)))
        XCTAssertEqual(made.format, .jpeg)
    }

    // MARK: What isn't a picture

    func testSomethingElseIsRefusedInWords() {
        XCTAssertThrowsError(try SpotPicture.prepare(Data("not a picture".utf8))) { error in
            XCTAssertEqual(error.localizedDescription, "That picture can't be opened.")
        }
    }

    /// It says it is a PNG. What is wrong with it is for the server to say.
    func testADamagedPictureIsLeftToTheServer() throws {
        let png = try TestPictures.still(.png, TestPictures.image(300, 300))
        let damaged = png.prefix(20) + Data(repeating: 7, count: 50)
        XCTAssertEqual(try SpotPicture.prepare(damaged).data, damaged)
    }

    // MARK: A new server

    func testWhatIsSaidWhenAPictureOfANewServerWasRefused() {
        XCTAssertNil(SpotPicture.leftOut(picture: nil, banner: nil))
        XCTAssertEqual(SpotPicture.leftOut(picture: "Too large.", banner: nil),
                       "Your server was created, but its picture wasn't saved. Too large.")
        XCTAssertEqual(SpotPicture.leftOut(picture: nil, banner: "Too long."),
                       "Your server was created, but its banner wasn't saved. Too long.")
        XCTAssertEqual(SpotPicture.leftOut(picture: "Too large.", banner: "Too long."),
                       "Your server was created, but its picture and its banner weren't saved. Too large. Too long.")
        XCTAssertEqual(SpotPicture.leftOut(picture: "You are offline.", banner: "You are offline."),
                       "Your server was created, but its picture and its banner weren't saved. You are offline.")
    }
}
