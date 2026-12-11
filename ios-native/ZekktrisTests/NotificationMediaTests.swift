import XCTest
import Foundation
import CoreGraphics
import ImageIO

// Host-less logic test: `NotificationService/NotificationMedia.swift` is
// compiled into this bundle directly, with the E2EE.swift and
// AppGroupConfig.swift it uses (project.yml › targets › ZekktrisTests).

/// A message's photo, made ready for its notification by the Notification
/// Service Extension: decrypted when it's an encrypted DM's thumbnail, at
/// most 1024 px on its longest side, upright, JPEG — or nothing at all.
final class NotificationMediaTests: XCTestCase {

    /// A plain-coloured JPEG, `width`×`height` pixels as stored, tagged with
    /// an EXIF orientation when one is given.
    private func jpeg(width: Int, height: Int, orientation: Int? = nil) throws -> Data {
        let context = try XCTUnwrap(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(CGColor(red: 0.24, green: 0.84, blue: 0.93, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = try XCTUnwrap(context.makeImage())
        let out = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil))
        var properties: [CFString: Any] = [:]
        if let orientation { properties[kCGImagePropertyOrientation] = orientation }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return out as Data
    }

    /// An image's pixel size as stored, and whether it's a JPEG.
    private func inspect(_ data: Data) throws -> (width: Int, height: Int, isJPEG: Bool) {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let properties = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        let width = try XCTUnwrap(properties[kCGImagePropertyPixelWidth] as? Int)
        let height = try XCTUnwrap(properties[kCGImagePropertyPixelHeight] as? Int)
        let type = CGImageSourceGetType(source) as String?
        return (width, height, type == "public.jpeg")
    }

    private func randomKey() -> Data {
        Data((0..<32).map { _ in UInt8.random(in: 0...255) })
    }

    // MARK: Encrypted thumbnails

    func testAnEncryptedPhotoDecryptsAndShrinks() throws {
        let key = randomKey()
        let blob = try XCTUnwrap(E2EE.encryptData(try jpeg(width: 2000, height: 1500), key: key))
        let picture = try inspect(try XCTUnwrap(NotificationMedia.notificationJPEG(from: blob, key: key)))
        XCTAssertEqual(picture.width, 1024)
        XCTAssertEqual(picture.height, 768)
        XCTAssertTrue(picture.isJPEG)
    }

    func testTheWrongKeyGivesNoPicture() throws {
        let blob = try XCTUnwrap(E2EE.encryptData(try jpeg(width: 480, height: 360), key: randomKey()))
        XCTAssertNil(NotificationMedia.notificationJPEG(from: blob, key: randomKey()))
    }

    func testCiphertextReadAsAPlainImageIsNoPicture() throws {
        let blob = try XCTUnwrap(E2EE.encryptData(try jpeg(width: 480, height: 360), key: randomKey()))
        XCTAssertNil(NotificationMedia.notificationJPEG(from: blob, key: nil))
    }

    func testAnEncryptedFileWithinItsCapDecrypts() throws {
        let key = randomKey()
        let file = try temporaryFile(XCTUnwrap(E2EE.encryptData(try jpeg(width: 480, height: 360), key: key)))
        defer { try? FileManager.default.removeItem(at: file) }
        let jpeg = try XCTUnwrap(NotificationMedia.notificationJPEG(
            fromFile: file, key: key, maxBytes: NotificationMedia.maxEncryptedImageBytes))
        XCTAssertEqual(try inspect(jpeg).width, 480)
    }

    // MARK: Unencrypted photos

    func testAPlainPhotoShrinksToItsLongestSide() throws {
        let picture = try inspect(try XCTUnwrap(
            NotificationMedia.notificationJPEG(from: try jpeg(width: 1500, height: 3000), key: nil)))
        XCTAssertEqual(picture.width, 512)
        XCTAssertEqual(picture.height, 1024)
    }

    /// The server's 480 px thumbnails come out at their own size: nothing is
    /// enlarged.
    func testASmallPhotoKeepsItsSize() throws {
        let picture = try inspect(try XCTUnwrap(
            NotificationMedia.notificationJPEG(from: try jpeg(width: 480, height: 360), key: nil)))
        XCTAssertEqual(picture.width, 480)
        XCTAssertEqual(picture.height, 360)
    }

    /// EXIF orientation 6 (the phone held upright, the sensor sideways): a
    /// 400×200 image stored that way is a 200×400 picture.
    func testItComesOutUpright() throws {
        let picture = try inspect(try XCTUnwrap(
            NotificationMedia.notificationJPEG(from: try jpeg(width: 400, height: 200, orientation: 6), key: nil)))
        XCTAssertEqual(picture.width, 200)
        XCTAssertEqual(picture.height, 400)
    }

    func testSomethingThatIsntAnImageIsNoPicture() {
        XCTAssertNil(NotificationMedia.notificationJPEG(from: Data("not a picture".utf8), key: nil))
        XCTAssertNil(NotificationMedia.notificationJPEG(from: Data(), key: nil))
    }

    func testAFileOverTheCapIsNotRead() throws {
        let file = try temporaryFile(try jpeg(width: 300, height: 300))
        defer { try? FileManager.default.removeItem(at: file) }
        XCTAssertNotNil(NotificationMedia.notificationJPEG(
            fromFile: file, key: nil, maxBytes: NotificationMedia.maxImageBytes))
        XCTAssertNil(NotificationMedia.notificationJPEG(fromFile: file, key: nil, maxBytes: 100))
    }

    func testAnEmptyFileIsNotRead() throws {
        let file = try temporaryFile(Data())
        defer { try? FileManager.default.removeItem(at: file) }
        XCTAssertNil(NotificationMedia.notificationJPEG(
            fromFile: file, key: nil, maxBytes: NotificationMedia.maxImageBytes))
    }

    private func temporaryFile(_ data: Data) throws -> URL {
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("zk-notification-media-\(UUID().uuidString)")
        try data.write(to: file)
        return file
    }
}
