import PhotosUI
import SwiftUI

/// A picture for a profile or a server, as it goes up. The server cuts it to
/// the shape of its spot and makes it small, so it gets what was picked as it
/// is, a GIF above all: made again here it would stand still. Only one that it
/// can't take, or a very large one, is made again first.
struct SpotPicture: Sendable {
    let data: Data
    let format: PictureFormat

    /// "banner.gif": told by the data. What the photo library says of a file
    /// is a guess, and a wrong name gets it refused.
    func filename(_ spot: String) -> String { "\(spot).\(format.fileExtension)" }

    struct Problem: LocalizedError {
        let errorDescription: String?
    }

    /// More than this only the newest servers take.
    static let mostBytes = 8 * 1024 * 1024
    static let mostSide = 4096
    /// The longest side of one made again: twice the largest banner. The
    /// others are for one that is still over `mostBytes` then.
    private static let sides: [CGFloat] = [2880, 2048, 1440]

    /// What to send for `data`. Takes a moment: never on the main thread.
    static func prepare(_ data: Data) throws -> SpotPicture {
        let format = PictureFormat(data)
        if let format, format == .gif || MovingPicture.moves(data) || isSmall(data) {
            return SpotPicture(data: data, format: format)
        }
        for side in sides {
            guard let made = redraw(data, side: side) else { break }
            if made.data.count <= mostBytes || side == sides.last { return made }
        }
        // It can't be read here. If it is one of theirs, the server says why.
        if let format { return SpotPicture(data: data, format: format) }
        throw Problem(errorDescription: "That picture can't be opened.")
    }

    /// What was picked, ready to send.
    static func load(_ item: PhotosPickerItem) async throws -> SpotPicture {
        guard let data = try? await item.loadTransferable(type: Data.self) else {
            throw Problem(errorDescription: "Photos didn't hand that picture over. If it is still in iCloud, check your connection and try again.")
        }
        return try await Task.detached(priority: .userInitiated) { try prepare(data) }.value
    }

    /// What to say when a server was created, but not all that was picked for
    /// it could be saved. Each is what was wrong with it, nil if nothing was.
    static func leftOut(picture: String?, banner: String?) -> String? {
        switch (picture, banner) {
        case (nil, nil): return nil
        case (let why?, nil): return "Your server was created, but its picture wasn't saved. \(why)"
        case (nil, let why?): return "Your server was created, but its banner wasn't saved. \(why)"
        case (let one?, let other?):
            return "Your server was created, but its picture and its banner weren't saved. " + (one == other ? one : "\(one) \(other)")
        }
    }

    private static func isSmall(_ data: Data) -> Bool {
        guard data.count <= mostBytes,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let size = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = size[kCGImagePropertyPixelWidth] as? Int,
              let height = size[kCGImagePropertyPixelHeight] as? Int else { return false }
        return max(width, height) <= mostSide
    }

    /// Upright, no longer than `side`, and close to what it was: JPEG, or
    /// something that keeps what is see-through.
    private static func redraw(_ data: Data, side: CGFloat) -> SpotPicture? {
        guard let image = ImageDownsampler.decode(data, maxPixels: side).map(MediaPrep.normalizedUp) else { return nil }
        if !isSeeThrough(image) {
            return image.jpegData(compressionQuality: 0.95).map { SpotPicture(data: $0, format: .jpeg) }
        }
        if MediaPrep.webpEncodingAvailable, let webp = MediaPrep.webpData(image, quality: 0.95) {
            return SpotPicture(data: webp, format: .webp)
        }
        return image.pngData().map { SpotPicture(data: $0, format: .png) }
    }

    /// Whether anything shows through. Many pictures could, but don't.
    private static func isSeeThrough(_ image: UIImage) -> Bool {
        guard MediaPrep.hasAlpha(image), let whole = image.cgImage,
              let alpha = CGContext(data: nil, width: whole.width, height: whole.height, bitsPerComponent: 8,
                                    bytesPerRow: whole.width, space: CGColorSpaceCreateDeviceGray(),
                                    bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue) else { return false }
        alpha.draw(whole, in: CGRect(x: 0, y: 0, width: whole.width, height: whole.height))
        guard let bytes = alpha.data else { return true }
        // A little less than solid is only a trace of the format.
        return UnsafeRawBufferPointer(start: bytes, count: whole.width * whole.height).contains { $0 < 250 }
    }
}

/// One that was picked but isn't sent yet, with what its preview needs
/// (Create a Server).
struct PickedPicture: Equatable, Sendable {
    let id = UUID()
    let picture: SpotPicture
    let still: UIImage
    let moves: Bool

    static func load(_ item: PhotosPickerItem) async throws -> PickedPicture {
        let picture = try await SpotPicture.load(item)
        return try await Task.detached(priority: .userInitiated) { try PickedPicture(picture) }.value
    }

    init(_ picture: SpotPicture) throws {
        guard let still = ImageDownsampler.decode(picture.data, maxPixels: 1440) else {
            throw SpotPicture.Problem(errorDescription: "That picture can't be opened.")
        }
        self.picture = picture
        self.still = still
        moves = MovingPicture.moves(picture.data)
    }

    static func == (one: PickedPicture, other: PickedPicture) -> Bool { one.id == other.id }
}
