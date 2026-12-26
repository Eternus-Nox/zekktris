import XCTest
import ImageIO
import UniformTypeIdentifiers

/// Pictures for the tests: MovingPictureTests, MovingPicturesTests,
/// SpotPictureTests, PendingAttachmentTests.
enum TestPictures {
    /// What the server makes of a GIF (zk-media fit): 40×40, three frames of
    /// 0.1 s, each only what changed since the one before, played three times.
    static let layeredWebP = Data(base64Encoded: """
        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
        """, options: .ignoreUnknownCharacters)!

    /// The same, 48×48, of a square that moves over nothing: five frames of
    /// 0.1 s, each cleared away before the next, for ever.
    static let seeThroughWebP = Data(base64Encoded: """
        UklGRvQCAABXRUJQVlA4WAoAAAASAAAALwAALwAAQU5JTQYAAAD/////AABBTk1GiAAAAAAAAAEAABUAABIAAGQAAANWUDhMbwAA
        AC8VgAQQVzCwAz5ACtq2Ydr9xx/a8ARw4kA8DoShQBAMIttW8n6D+38CDeCQCBJAFwjgMd0KRPRfbds2TNy2tDPoGvwIdpMI8QBB
        kE1Vb2gt4Kb1gBJwQ9dvmDPgxmXPpfitLhtdn3Z58OUbHr6MAABBTk1GiAAAAAMAAAQAABUAABEAAGQAAANWUDhMcAAAAC8VQAQQ
        VzCwAz5ACtq2Ydr9xx/a8ARw4kA8DoShQBAMItlu8uLgJQoKCOigCBSAFxDQZaZQDUT0X23bNkzctrQzABlC4BosygAK1EPXO4wp
        mW1ngJbMlml22GsyWw+fR/NbXTa6Pu3y4Ms3XOLqZQBBTk1GiAAAAAYAAAYAABUAABIAAGQAAANWUDhMbwAAAC8VgAQQVzCwAz5A
        Ctq2Ydr9xx/a8ARw4kA8DoShQBAMIttW8n6D+38CDeCQCBJAFwjgMd0KRPRfbds2TNy2tDPoGvwIdpMI8QBBkE1Vb2gt4Kb1gBJw
        Q9dvmDPgxmXPpfitLhtdn3Z58OUbHr6MAABBTk1GiAAAAAkAAAkAABUAABEAAGQAAANWUDhMcAAAAC8VQAQQVzCwAz5ACtq2Ydr9
        xx/a8ARw4kA8DoShQBAMItlu8uLgJQoKCOigCBSAFxDQZaZQDUT0X23bNkzctrQzABlC4BosygAK1EPXO4wpmW1ngJbMlml22Gsy
        Ww+fR/NbXTa6Pu3y4Ms3XOLqZQBBTk1GiAAAAAwAAAsAABUAABIAAGQAAAJWUDhMbwAAAC8VgAQQVzCwAz5ACtq2Ydr9xx/a8ARw
        4kA8DoShQBAMIttW8n6D+38CDeCQCBJAFwjgMd0KRPRfbds2TNy2tDPoGvwIdpMI8QBBkE1Vb2gt4Kb1gBJwQ9dvmDPgxmXPpfit
        Lhtdn3Z58OUbHr6MAAA=
        """, options: .ignoreUnknownCharacters)!

    /// One colour, or see-through on its left half.
    static func image(_ width: Int, _ height: Int, blue: CGFloat = 0.9, seeThrough: Bool = false, alpha: Bool = false) throws -> CGImage {
        let info: CGImageAlphaInfo = seeThrough || alpha ? .premultipliedLast : .noneSkipLast
        let context = try XCTUnwrap(CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: info.rawValue))
        context.setFillColor(CGColor(red: 0.24, green: 0.6, blue: blue, alpha: 1))
        let half = seeThrough ? width / 2 : 0
        context.fill(CGRect(x: half, y: 0, width: width - half, height: height))
        return try XCTUnwrap(context.makeImage())
    }

    static func still(_ type: UTType, _ image: CGImage, orientation: Int? = nil) throws -> Data {
        let out = NSMutableData()
        // Not every simulator can write a HEIC.
        guard let destination = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else {
            throw XCTSkip("no \(type.identifier) can be written here")
        }
        var properties: [CFString: Any] = [:]
        if let orientation { properties[kCGImagePropertyOrientation] = orientation }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw XCTSkip("no \(type.identifier) can be written here") }
        return out as Data
    }

    /// A GIF that starts again for ever. Every frame has a colour of its own.
    static func gif(_ width: Int, _ height: Int, frames: Int, lasts: Double = 0.1) throws -> Data {
        try moving(.gif, width, height, frames: frames,
                   whole: [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]],
                   each: [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: lasts, kCGImagePropertyGIFUnclampedDelayTime: lasts]])
    }

    /// A PNG that moves, played twice.
    static func png(_ width: Int, _ height: Int, frames: Int, lasts: Double = 0.1) throws -> Data {
        try moving(.png, width, height, frames: frames,
                   whole: [kCGImagePropertyPNGDictionary: [kCGImagePropertyAPNGLoopCount: 2]],
                   each: [kCGImagePropertyPNGDictionary: [kCGImagePropertyAPNGDelayTime: lasts]])
    }

    private static func moving(_ type: UTType, _ width: Int, _ height: Int, frames: Int,
                               whole: [CFString: Any], each: [CFString: Any]) throws -> Data {
        let out = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(out, type.identifier as CFString, frames, nil))
        CGImageDestinationSetProperties(destination, whole as CFDictionary)
        for frame in 0..<frames {
            CGImageDestinationAddImage(destination, try image(width, height, blue: CGFloat(frame) / CGFloat(frames)), each as CFDictionary)
        }
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return out as Data
    }

    /// All of an image's pixels, blue first.
    static func pixels(_ image: CGImage) throws -> [UInt8] {
        let context = try XCTUnwrap(CGContext.forScreen(width: image.width, height: image.height))
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let bytes = try XCTUnwrap(context.data)
        return Array(UnsafeRawBufferPointer(start: bytes, count: context.bytesPerRow * context.height))
    }
}
