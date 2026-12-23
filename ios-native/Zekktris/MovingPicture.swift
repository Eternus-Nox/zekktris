import Foundation
import ImageIO

/// A picture that moves: which of its frames are shown, when, and how often.
/// GIF, WebP and PNG, going by the data and never by a name.
struct MovingPicture: Equatable, Sendable {
    /// One frame on the screen, and how long it stays there, in seconds.
    struct Turn: Equatable, Sendable {
        let frame: Int
        let lasts: Double
    }

    let turns: [Turn]
    /// How often it plays; 0 is for ever.
    let plays: Int

    /// Pictures change this often at most (MovingPictures' clock).
    static let mostPerSecond = 30.0

    init(lasts: [Double], plays: Int) {
        // Of the frames that fall into the same tick of the clock only the
        // first is shown, so none is drawn for nothing.
        var shown: [(frame: Int, at: Double)] = []
        var now = 0.0, tick = -1
        for (frame, time) in lasts.enumerated() {
            let its = Int(now * Self.mostPerSecond + 0.001)
            if its > tick {
                shown.append((frame, now))
                tick = its
            }
            now += Self.lasts(time)
        }
        let ends = shown.dropFirst().map(\.at) + [now]
        turns = zip(shown, ends).map { Turn(frame: $0.frame, lasts: $1 - $0.at) }
        self.plays = plays
    }

    /// Browsers, and the server, take a frame that lasts next to nothing for
    /// one that doesn't say how long.
    static func lasts(_ time: Double) -> Double {
        time > 0.0105 ? time : 0.1
    }

    /// Whether this is a picture that moves. (A HEIC or a TIFF can hold
    /// several pictures too, but those are not frames.)
    static func moves(_ data: Data) -> Bool {
        guard PictureFormat(data).map({ $0 != .jpeg }) == true,
              let source = CGImageSourceCreateWithData(data as CFData, nil) else { return false }
        return CGImageSourceGetCount(source) > 1
    }
}

/// The four kinds of picture the server takes, by their first bytes.
enum PictureFormat: String, Sendable {
    case jpeg, png, gif, webp

    init?(_ data: Data) {
        let start = [UInt8](data.prefix(12))
        func has(_ bytes: [UInt8], at: Int = 0) -> Bool { start.dropFirst(at).starts(with: bytes) }
        if has([0xFF, 0xD8, 0xFF]) {
            self = .jpeg
        } else if has([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
            self = .png
        } else if has(Array("GIF8".utf8)) {
            self = .gif
        } else if has(Array("RIFF".utf8)), has(Array("WEBP".utf8), at: 8) {
            self = .webp
        } else {
            return nil
        }
    }

    var mime: String { "image/\(rawValue)" }
    var fileExtension: String { self == .jpeg ? "jpg" : rawValue }
}

/// Decodes the frames of one moving picture, one after the other, no longer
/// than `side` pixels. An actor, so that the main thread never does it.
actor MovingPictureReader {
    /// Larger ones stand still: 2048×2048 takes a phone all it has. (The
    /// server makes them no larger than 960×540, but an old one may not.)
    static let mostPixels = 1 << 22

    nonisolated let picture: MovingPicture
    /// What one of its frames takes in memory.
    nonisolated let bytesPerFrame: Int
    private let frames: any FrameSource
    private let small: CGContext

    /// nil for a picture that doesn't move, or that can't be read.
    init?(_ data: Data, side: Int) {
        let frames: (any FrameSource)? = PictureFormat(data) == .webp ? WebPFrames(data) : ImageIOFrames(data)
        guard let frames, frames.picture.turns.count > 1, frames.width * frames.height <= Self.mostPixels else { return nil }
        let scale = min(1, Double(side) / Double(max(frames.width, frames.height)))
        func scaled(_ length: Int) -> Int { max(1, Int((Double(length) * scale).rounded())) }
        guard let small = CGContext.forScreen(width: scaled(frames.width), height: scaled(frames.height)) else { return nil }
        small.interpolationQuality = .high
        // A see-through frame replaces the one before it.
        small.setBlendMode(.copy)
        self.frames = frames
        self.small = small
        picture = frames.picture
        bytesPerFrame = small.bytesPerRow * small.height
    }

    /// Frame `index`, nil if it can't be read. Cheap only in order: a frame is
    /// often just what changed since the one before.
    func frame(_ index: Int) -> CGImage? {
        autoreleasepool {
            guard let whole = frames.frame(index) else { return nil }
            small.draw(whole, in: CGRect(x: 0, y: 0, width: small.width, height: small.height))
            return small.makeImage()
        }
    }
}

private protocol FrameSource: AnyObject {
    var picture: MovingPicture { get }
    var width: Int { get }
    var height: Int { get }
    func frame(_ index: Int) -> CGImage?
}

/// GIF and PNG. ImageIO remembers what it has drawn so far of these.
private final class ImageIOFrames: FrameSource {
    let picture: MovingPicture
    let width: Int
    let height: Int
    private let source: CGImageSource

    init?(_ data: Data) {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let first = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = first[kCGImagePropertyPixelWidth] as? Int, width > 0,
              let height = first[kCGImagePropertyPixelHeight] as? Int, height > 0 else { return nil }
        let isGIF = PictureFormat(data) == .gif
        let kind = isGIF ? kCGImagePropertyGIFDictionary : kCGImagePropertyPNGDictionary
        let exact = isGIF ? kCGImagePropertyGIFUnclampedDelayTime : kCGImagePropertyAPNGUnclampedDelayTime
        let rough = isGIF ? kCGImagePropertyGIFDelayTime : kCGImagePropertyAPNGDelayTime
        let lasts = (0..<CGImageSourceGetCount(source)).map { index in
            let frame = (CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any])?[kind] as? [CFString: Any]
            return (frame?[exact] ?? frame?[rough]) as? Double ?? 0
        }
        let whole = (CGImageSourceCopyProperties(source, nil) as? [CFString: Any])?[kind] as? [CFString: Any]
        let plays = whole?[isGIF ? kCGImagePropertyGIFLoopCount : kCGImagePropertyAPNGLoopCount] as? Int
        picture = MovingPicture(lasts: lasts, plays: plays ?? 1)
        self.width = width
        self.height = height
        self.source = source
    }

    func frame(_ index: Int) -> CGImage? {
        CGImageSourceCreateImageAtIndex(source, index, nil)
    }
}

/// WebP, which is what the server makes of everything that moves. Taken apart
/// here, because ImageIO begins at the first frame again for each one it is
/// asked for: the 36th of a banner took it 230 ms on a Mac, and its own player
/// showed less than half of them. This takes 7 for any. ImageIO still does the
/// decoding, of one frame at a time, as a picture that doesn't move.
private final class WebPFrames: FrameSource {
    /// A part of the canvas that is drawn.
    private struct Part {
        let area: CGRect
        /// Drawn over what is there, or instead of it.
        let replaces: Bool
        /// Its area is emptied before the next one is drawn.
        let clears: Bool
        let isSeeThrough: Bool
        let bytes: Range<Int>
    }

    let picture: MovingPicture
    private(set) var width = 0
    private(set) var height = 0
    private let data: Data
    private var parts: [Part] = []
    private let canvas: CGContext
    /// How many parts are on the canvas.
    private var drawn = 0

    init?(_ whole: Data) {
        // From index 0, whatever it was cut out of.
        let data = whole.startIndex == 0 ? whole : Data(whole)
        func number(_ at: Int, _ bytes: Int) -> Int {
            (0..<bytes).reduce(0) { $0 | Int(data[at + $1]) << (8 * $1) }
        }
        func name(_ at: Int) -> String { String(decoding: data[at..<at + 4], as: UTF8.self) }

        var lasts: [Double] = []
        var plays = 1
        // Chunks: a name, a length, that many bytes, and one more if it is odd.
        var at = 12
        while at + 8 <= data.count {
            let length = number(at + 4, 4)
            let from = at + 8, to = from + length
            // One that was cut short plays as far as it goes.
            guard to <= data.count else { break }
            switch name(at) {
            case "VP8X" where length >= 10:
                width = number(from + 4, 3) + 1
                height = number(from + 7, 3) + 1
            case "ANIM" where length >= 6:
                plays = number(from + 4, 2)
            case "ANMF" where length >= 24:
                let (x, y) = (number(from, 3) * 2, number(from + 3, 3) * 2)
                let (wide, high) = (number(from + 6, 3) + 1, number(from + 9, 3) + 1)
                let how = data[from + 15]
                parts.append(Part(
                    // CoreGraphics counts from the bottom.
                    area: CGRect(x: x, y: height - y - high, width: wide, height: high),
                    replaces: how & 2 != 0, clears: how & 1 != 0,
                    isSeeThrough: name(from + 16) == "ALPH", bytes: from + 16..<to))
                lasts.append(Double(number(from + 12, 3)) / 1000)
            default:
                break
            }
            at = to + length % 2
        }
        guard !parts.isEmpty, width * height <= MovingPictureReader.mostPixels,
              let canvas = CGContext.forScreen(width: width, height: height) else { return nil }
        self.data = data
        self.canvas = canvas
        picture = MovingPicture(lasts: lasts, plays: plays)
    }

    func frame(_ index: Int) -> CGImage? {
        guard parts.indices.contains(index) else { return nil }
        if index + 1 < drawn {
            canvas.clear(CGRect(x: 0, y: 0, width: width, height: height))
            drawn = 0
        }
        while drawn <= index {
            if drawn > 0, parts[drawn - 1].clears { canvas.clear(parts[drawn - 1].area) }
            let part = parts[drawn]
            guard let image = still(part) else { return nil }
            canvas.setBlendMode(part.replaces ? .copy : .normal)
            canvas.draw(image, in: part.area)
            drawn += 1
        }
        return canvas.makeImage()
    }

    /// One part as a WebP of its own, which is only another beginning. A
    /// lossy one that is see-through has to say so in a header.
    private func still(_ part: Part) -> CGImage? {
        func bytes(_ number: Int, _ count: Int) -> Data { Data((0..<count).map { UInt8(number >> (8 * $0) & 0xFF) }) }
        var file = Data("WEBP".utf8)
        if part.isSeeThrough {
            file += Data("VP8X".utf8) + bytes(10, 4) + bytes(0x10, 4)
            file += bytes(Int(part.area.width) - 1, 3) + bytes(Int(part.area.height) - 1, 3)
        }
        file += data[part.bytes]
        file = Data("RIFF".utf8) + bytes(file.count, 4) + file
        guard let source = CGImageSourceCreateWithData(file as CFData, nil) else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }
}

extension CGContext {
    /// Pixels the way the screen wants them, so that showing them costs the
    /// main thread nothing more.
    static func forScreen(width: Int, height: Int) -> CGContext? {
        guard width > 0, height > 0, let colours = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        return CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: colours,
                         bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    }
}
