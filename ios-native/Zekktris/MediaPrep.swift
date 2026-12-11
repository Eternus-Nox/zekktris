import UIKit
import ImageIO
import AVFoundation
import UniformTypeIdentifiers

// Picked media, made smaller before it is uploaded (and, in an encrypted
// conversation, before it is encrypted). Moved out of MessageViews.swift so
// the share extension sends exactly what the app would (project.yml compiles
// this file into both). UIKit, ImageIO and AVFoundation only.

/// Decodes image bytes downsampled to a target pixel size via ImageIO, so the
/// full-resolution bitmap is never realized in memory. Pure + off-main-safe —
/// call it inside a detached task. Inline message images display at ≤240pt yet
/// the raw bytes are often ~1920px, so downsampling cuts decode time + memory
/// dramatically (the worst offender being multi-MB E2EE photos decoded on the
/// main thread). Falls back to a plain decode if thumbnailing fails.
enum ImageDownsampler {
    static func decode(_ data: Data, maxPixels: CGFloat) -> UIImage? {
        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let src = CGImageSourceCreateWithData(data as CFData, srcOpts) else {
            return UIImage(data: data)
        }
        return thumbnail(of: src, maxPixels: maxPixels) ?? UIImage(data: data)
    }

    /// The same, read from a file — and deliberately WITHOUT the plain-decode
    /// fallback. This is the share extension's path, and a full decode there
    /// is exactly what must never happen: a 48 MP photo is ~190 MB as a
    /// bitmap, past the extension's whole memory limit. A picture ImageIO
    /// can't thumbnail is simply one without a smaller version.
    static func decode(contentsOf url: URL, maxPixels: CGFloat) -> UIImage? {
        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let src = CGImageSourceCreateWithURL(url as CFURL, srcOpts) else { return nil }
        return thumbnail(of: src, maxPixels: maxPixels)
    }

    /// ImageIO's thumbnailer at `maxPixels` on the longest edge, EXIF
    /// orientation applied; nil when it can't make one.
    static func thumbnail(of src: CGImageSource, maxPixels: CGFloat) -> UIImage? {
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true, // honor EXIF orientation
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else {
            return nil
        }
        return UIImage(cgImage: cg)
    }
}

/// Shrinks picked media BEFORE it is uploaded — and, critically, BEFORE it is
/// encrypted.
///
/// WHY THIS HAS TO LIVE ON THE CLIENT. The server has two compression
/// backstops, and an E2EE attachment is invisible to both by construction: the
/// WebP re-encode (`services/uploads.ts`, `encodeWebp(maxDim: 1920, quality:
/// 80)`) and the nightly sweep (`services/imageCompression.ts`) each gate on
/// `contentType` starting with `image/`, and every `.zke` blob is uploaded as
/// `application/octet-stream`. The server holds no channel key, so it could not
/// re-encode the bytes even if it wanted to. Measured on the live server before
/// this existed: a plain image averaged **84 KB** on disk while an E2EE image
/// averaged **~3,100 KB** — the same photos from the same people, 37x the
/// bytes, purely because of which path they took. 96% of all stored bytes were
/// `.zke`.
///
/// The contract deliberately matches the web client
/// (`apps/web/src/lib/compressImage.ts`: 1920px longest edge, quality ~0.8) so
/// every client puts the same thing on disk.
///
/// ORIENTATION. This is the one way a downscale can be actively worse than no
/// downscale, so it is handled twice over:
///  1. `ImageDownsampler.decode` passes `kCGImageSourceCreateThumbnailWith
///     Transform: true`, so ImageIO applies the EXIF orientation while
///     producing the reduced bitmap — the pixels come out upright and the
///     resulting `UIImage` is `.up`.
///  2. `encode` still calls `normalizedUp` before touching `.cgImage` (the
///     WebP path writes the CGImage directly and would otherwise drop a
///     rotation), and the reported pixel dimensions come from
///     `UIImage.size` / EXIF-aware `sourceDimensions`, which are transposed for
///     the 90-degree orientations (EXIF 5-8).
/// Nothing downstream re-applies an orientation tag, so an upright bitmap with
/// no tag is exactly right.
///
/// Everything here is pure and off-main-safe: call it from a detached task.
enum MediaPrep {
    /// Longest-edge bound for a MAIN image upload (web parity).
    static let imageMaxPixels: CGFloat = 1920
    /// Lossy quality for a main image upload (web parity: 0.82).
    static let imageQuality: CGFloat = 0.8
    /// Longest-edge bound for the inline preview. Unchanged from the previous
    /// behaviour, and equal to the server's own 480px thumbnails.
    static let thumbMaxPixels: CGFloat = 480
    /// Lossy quality for the inline preview. Unchanged.
    static let thumbQuality: CGFloat = 0.6
    /// Videos smaller than this skip the export: a transcode round-trip costs
    /// the user seconds and battery for a trivial saving.
    static let videoExportMinBytes = 5 * 1024 * 1024
    /// 720p. The two `video.mov.zke` blobs on the server averaged 44 MB each.
    static let videoExportPreset = AVAssetExportPreset1280x720

    /// One picked attachment on the way in.
    struct Input: Sendable {
        let data: Data
        let filename: String
        let contentType: String
    }

    /// One attachment on the way out. `data`/`filename`/`contentType` are what
    /// should actually be uploaded — they differ from the input whenever the
    /// re-encode was a win.
    struct Prepared: Sendable {
        var data: Data
        var filename: String
        var contentType: String
        /// Pixel dimensions OF THE BYTES IN `data` (EXIF-corrected). Sent as
        /// plaintext metadata so a recipient can reserve the layout slot for an
        /// E2EE image the server cannot measure.
        var width: Int?
        var height: Int?
        /// PLAINTEXT inline-preview bytes. The caller encrypts these in an E2EE
        /// conversation. nil means we could not decode the image at all — see
        /// the hard-fail in `AppStore.sendAttachments`.
        var thumbnail: Data?
        /// Declared-image input (drives the "a thumbnail is mandatory" rule).
        var isImage: Bool
        /// Original byte count, for the savings log.
        var originalBytes: Int
        /// A video whose 720p export was attempted and failed, so the ORIGINAL
        /// bytes are going up. Deliberately non-fatal: never block a send on a
        /// transcode.
        var videoExportFailed: Bool
    }

    /// Prepare a batch. Images are downscaled + re-encoded; videos are exported
    /// to 720p; anything else (a document from the composer's File picker)
    /// passes through completely untouched.
    ///
    /// `onProgress` gets how far through the batch's video EXPORTS it is,
    /// 0…1 — the only step here that takes long enough to show a number
    /// (images take a moment, documents nothing). Never called for a batch
    /// without an export. Cancelling the calling task stops an export in
    /// progress; the caller checks for cancellation and discards the result.
    static func prepareAll(_ inputs: [Input], onProgress: (@Sendable (Double) -> Void)? = nil) async -> [Prepared] {
        var out: [Prepared] = []
        out.reserveCapacity(inputs.count)
        let exports = inputs.filter { needsExport($0) }.count
        var exportsDone = 0
        for input in inputs {
            if input.contentType.hasPrefix("video/") {
                var report: (@Sendable (Double) -> Void)?
                if let onProgress, exports > 0, needsExport(input) {
                    let before = Double(exportsDone)
                    report = { @Sendable f in onProgress((before + f) / Double(exports)) }
                    exportsDone += 1
                }
                out.append(await prepareVideo(input, onProgress: report))
            } else if input.contentType.hasPrefix("image/") {
                out.append(prepareImage(input))
            } else {
                out.append(Prepared(
                    data: input.data, filename: input.filename,
                    contentType: input.contentType, width: nil, height: nil,
                    thumbnail: nil, isImage: false,
                    originalBytes: input.data.count, videoExportFailed: false))
            }
        }
        return out
    }

    // MARK: Images

    private static func prepareImage(_ input: Input) -> Prepared {
        var out = Prepared(
            data: input.data, filename: input.filename,
            contentType: input.contentType, width: nil, height: nil,
            thumbnail: nil, isImage: true,
            originalBytes: input.data.count, videoExportFailed: false)

        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let src = CGImageSourceCreateWithData(input.data as CFData, srcOpts) else {
            // Undecodable as an image. Leave the bytes alone and leave
            // `thumbnail` nil — the E2EE path treats that as fatal.
            return out
        }
        if let dims = sourceDimensions(src) {
            out.width = dims.width
            out.height = dims.height
        }

        // Every image gets a preview, including the ones we do not re-encode.
        if let small = ImageDownsampler.decode(input.data, maxPixels: thumbMaxPixels),
           let encoded = encode(small, quality: thumbQuality) {
            out.thumbnail = encoded.data
        }

        // Multi-frame sources (animated GIF / APNG / HEICS) must not be
        // re-encoded — ImageIO would hand back a single still and we would
        // silently destroy the animation. The still thumbnail above is fine.
        guard CGImageSourceGetCount(src) <= 1 else { return out }

        guard let full = ImageDownsampler.decode(input.data, maxPixels: imageMaxPixels),
              let encoded = encode(full, quality: imageQuality) else {
            return out
        }
        // Only take the re-encode when it is actually smaller. A modest,
        // already-compressed image can grow under a second lossy pass, and
        // paying quality for extra bytes is strictly worse than doing nothing.
        guard encoded.data.count < input.data.count else { return out }

        out.data = encoded.data
        out.contentType = encoded.mime
        let base = (input.filename as NSString).deletingPathExtension
        out.filename = (base.isEmpty ? "image" : base) + "." + encoded.ext
        // Dimensions must describe the bytes we are actually uploading.
        out.width = Int(full.size.width.rounded())
        out.height = Int(full.size.height.rounded())
        return out
    }

    /// EXIF-aware pixel dimensions read from the header, without decoding.
    /// Orientations 5-8 are the 90-degree rotations, where the displayed size
    /// is the transpose of the stored size.
    private static func sourceDimensions(_ src: CGImageSource) -> (width: Int, height: Int)? {
        guard let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int,
              let h = props[kCGImagePropertyPixelHeight] as? Int else { return nil }
        let orientation = (props[kCGImagePropertyOrientation] as? Int) ?? 1
        return (orientation >= 5 && orientation <= 8) ? (h, w) : (w, h)
    }

    /// Encode a (already downscaled) bitmap. Prefers WebP for web/Android/iOS
    /// parity and alpha support, but ImageIO only gained a WebP *encoder* on
    /// some OS versions, so availability is probed at runtime and JPEG (opaque)
    /// / PNG (has alpha) are the fallbacks. All three decode everywhere the app
    /// runs — unlike HEIC, which is why HEIC is deliberately not a target here.
    private static func encode(_ image: UIImage, quality: CGFloat) -> (data: Data, ext: String, mime: String)? {
        let upright = normalizedUp(image)
        if webpEncodingAvailable, let webp = webpData(upright, quality: quality) {
            return (webp, "webp", "image/webp")
        }
        if hasAlpha(upright), let png = upright.pngData() {
            return (png, "png", "image/png")
        }
        if let jpeg = upright.jpegData(compressionQuality: quality) {
            return (jpeg, "jpg", "image/jpeg")
        }
        return upright.pngData().map { ($0, "png", "image/png") }
    }

    /// Bake any residual EXIF rotation into the pixels. `ImageDownsampler`
    /// already does this on its fast path, but it falls back to a plain
    /// `UIImage(data:)` (orientation still pending) when thumbnailing fails —
    /// and the WebP encoder writes `.cgImage` straight out, which would ignore
    /// it and hand the recipient a sideways photo.
    private static func normalizedUp(_ image: UIImage) -> UIImage {
        guard image.imageOrientation != .up else { return image }
        let format = UIGraphicsImageRendererFormat.preferred()
        format.scale = 1
        format.opaque = !hasAlpha(image)
        // `image.size` is already the DISPLAY size (transposed for a 90-degree
        // orientation) and `draw(in:)` applies the transform, so this both
        // rotates the pixels and lands on the right canvas.
        return UIGraphicsImageRenderer(size: image.size, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: image.size))
        }
    }

    private static func hasAlpha(_ image: UIImage) -> Bool {
        guard let info = image.cgImage?.alphaInfo else { return false }
        switch info {
        case .none, .noneSkipFirst, .noneSkipLast: return false
        default: return true
        }
    }

    private static let webpEncodingAvailable: Bool = {
        let types = (CGImageDestinationCopyTypeIdentifiers() as NSArray) as? [String] ?? []
        return types.contains(UTType.webP.identifier)
    }()

    private static func webpData(_ image: UIImage, quality: CGFloat) -> Data? {
        guard let cg = image.cgImage else { return nil }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            out, UTType.webP.identifier as CFString, 1, nil) else { return nil }
        let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        CGImageDestinationAddImage(dest, cg, props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }

    // MARK: Video

    /// Export to 720p H.264/MP4 before upload. Any failure falls back to the
    /// ORIGINAL bytes and flags `videoExportFailed` — a send is never blocked on
    /// a transcode, because a video that will not export is still a video the
    /// user wants to send.
    ///
    /// `AVAssetExportSession` preserves the source's `preferredTransform`, so a
    /// portrait clip stays portrait; there is no rotation hazard on this path.
    private static func needsExport(_ input: Input) -> Bool {
        input.contentType.hasPrefix("video/") && input.data.count > videoExportMinBytes
    }

    private static func prepareVideo(_ input: Input, onProgress: (@Sendable (Double) -> Void)? = nil) async -> Prepared {
        var out = Prepared(
            data: input.data, filename: input.filename,
            contentType: input.contentType, width: nil, height: nil,
            thumbnail: nil, isImage: false,
            originalBytes: input.data.count, videoExportFailed: false)
        guard needsExport(input), !Task.isCancelled else { return out }

        let tmp = FileManager.default.temporaryDirectory
        let ext = (input.filename as NSString).pathExtension
        let inURL = tmp.appendingPathComponent("zk-src-\(UUID().uuidString).\(ext.isEmpty ? "mov" : ext)")
        let outURL = tmp.appendingPathComponent("zk-720-\(UUID().uuidString).mp4")
        defer {
            try? FileManager.default.removeItem(at: inURL)
            try? FileManager.default.removeItem(at: outURL)
        }
        // AVAsset needs a file URL; the picker only ever hands us bytes.
        do {
            try input.data.write(to: inURL, options: .atomic)
        } catch {
            out.videoExportFailed = true
            return out
        }
        let asset = AVURLAsset(url: inURL)
        guard let session = AVAssetExportSession(asset: asset, presetName: videoExportPreset) else {
            out.videoExportFailed = true
            return out
        }
        session.shouldOptimizeForNetworkUse = true
        guard await runExport(session, to: outURL, onProgress: onProgress),
              let exported = try? Data(contentsOf: outURL) else {
            out.videoExportFailed = true
            return out
        }
        // A short clip that is already small can come back bigger; keep whichever
        // is smaller. Not a failure — nothing went wrong, the export just did not
        // pay off.
        guard exported.count < input.data.count else { return out }

        let base = (input.filename as NSString).deletingPathExtension
        out.data = exported
        out.filename = (base.isEmpty ? "video" : base) + ".mp4"
        out.contentType = "video/mp4"
        return out
    }

    // MARK: Files (the share extension)

    /// One attachment on disk — the share extension's input. It never loads
    /// an original into memory: photos are read through ImageIO's thumbnailer
    /// (ImageDownsampler.decode(contentsOf:)), videos are exported straight
    /// from their file, and everything else is streamed into the upload body
    /// as it is (MultipartFileWriter).
    struct FileInput: Sendable {
        let url: URL
        let filename: String
        let contentType: String
    }

    /// `Prepared`, for a file: the bytes to upload are the file at `url` —
    /// the original, or a smaller copy written into the caller's work
    /// directory (which the caller cleans up). Same rules as the in-memory
    /// path: 1920px WebP/JPEG/PNG only when it is smaller, a 480px preview
    /// for every image, 720p for a video over 5 MB when that is smaller,
    /// anything else untouched.
    struct PreparedFile: Sendable {
        var url: URL
        var filename: String
        var contentType: String
        /// Pixel dimensions OF THE BYTES AT `url` (EXIF-corrected).
        var width: Int?
        var height: Int?
        /// PLAINTEXT inline-preview bytes (images only); nil when the image
        /// couldn't be decoded — fatal for an E2EE send, as in the app.
        var thumbnail: Data?
        var isImage: Bool
        var originalBytes: Int
        /// Size of the file at `url`.
        var bytes: Int
        var videoExportFailed: Bool
    }

    /// Prepare one file. `onProgress` gets a video export's fraction, 0…1.
    static func prepareFile(
        _ input: FileInput, in workDir: URL, onProgress: (@Sendable (Double) -> Void)? = nil
    ) async -> PreparedFile {
        if input.contentType.hasPrefix("video/") {
            return await prepareVideoFile(input, in: workDir, onProgress: onProgress)
        }
        let size = fileSize(input.url)
        let untouched = PreparedFile(
            url: input.url, filename: input.filename, contentType: input.contentType,
            width: nil, height: nil, thumbnail: nil,
            isImage: input.contentType.hasPrefix("image/"),
            originalBytes: size, bytes: size, videoExportFailed: false)
        guard untouched.isImage else { return untouched }
        return prepareImageFile(input, in: workDir, untouched: untouched)
    }

    /// prepareImage, from a file: every bitmap here is ImageIO's reduced
    /// decode, never the original's.
    private static func prepareImageFile(_ input: FileInput, in workDir: URL, untouched: PreparedFile) -> PreparedFile {
        var out = untouched
        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let src = CGImageSourceCreateWithURL(input.url as CFURL, srcOpts) else { return out }
        if let dims = sourceDimensions(src) {
            out.width = dims.width
            out.height = dims.height
        }
        if let small = ImageDownsampler.thumbnail(of: src, maxPixels: thumbMaxPixels),
           let encoded = encode(small, quality: thumbQuality) {
            out.thumbnail = encoded.data
        }
        // Animations stay as they are (see prepareImage).
        guard CGImageSourceGetCount(src) <= 1 else { return out }
        guard let full = ImageDownsampler.thumbnail(of: src, maxPixels: imageMaxPixels),
              let encoded = encode(full, quality: imageQuality),
              encoded.data.count < out.originalBytes else {
            return out
        }
        let base = (input.filename as NSString).deletingPathExtension
        let name = (base.isEmpty ? "image" : base) + "." + encoded.ext
        let dest = workDir.appendingPathComponent("zk-img-\(UUID().uuidString).\(encoded.ext)")
        guard (try? encoded.data.write(to: dest)) != nil else { return out }
        out.url = dest
        out.filename = name
        out.contentType = encoded.mime
        out.bytes = encoded.data.count
        out.width = Int(full.size.width.rounded())
        out.height = Int(full.size.height.rounded())
        return out
    }

    /// prepareVideo, from a file: AVFoundation reads the original where it
    /// is, so there is no copy of it to write first.
    private static func prepareVideoFile(
        _ input: FileInput, in workDir: URL, onProgress: (@Sendable (Double) -> Void)?
    ) async -> PreparedFile {
        let size = fileSize(input.url)
        var out = PreparedFile(
            url: input.url, filename: input.filename, contentType: input.contentType,
            width: nil, height: nil, thumbnail: nil, isImage: false,
            originalBytes: size, bytes: size, videoExportFailed: false)
        guard size > videoExportMinBytes, !Task.isCancelled else { return out }
        let outURL = workDir.appendingPathComponent("zk-720-\(UUID().uuidString).mp4")
        let asset = AVURLAsset(url: input.url)
        guard let session = AVAssetExportSession(asset: asset, presetName: videoExportPreset) else {
            out.videoExportFailed = true
            return out
        }
        session.shouldOptimizeForNetworkUse = true
        guard await runExport(session, to: outURL, onProgress: onProgress) else {
            try? FileManager.default.removeItem(at: outURL)
            out.videoExportFailed = true
            return out
        }
        let exported = fileSize(outURL)
        // Not smaller (or nothing came out): the original goes, as in prepareVideo.
        guard exported > 0, exported < size else {
            try? FileManager.default.removeItem(at: outURL)
            return out
        }
        let base = (input.filename as NSString).deletingPathExtension
        out.url = outURL
        out.filename = (base.isEmpty ? "video" : base) + ".mp4"
        out.contentType = "video/mp4"
        out.bytes = exported
        return out
    }

    private static func fileSize(_ url: URL) -> Int {
        (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
    }

    /// The iOS 17 floor still needs `exportAsynchronously` + `status`, both of
    /// which are deprecated as of iOS 18; marking this helper deprecated keeps
    /// the call sites quiet without pretending the API is gone.
    ///
    /// `AVAssetExportSession` is `NS_SWIFT_NONSENDABLE`, so no closure may
    /// capture it: the completion handler is `NS_SWIFT_SENDABLE`, and a
    /// progress poller in another task would be a capture too (a warning in a
    /// local build, an error in a strict one). So this one task both waits
    /// and reads `progress`: it polls `status` every 150 ms, reporting the
    /// export's progress on the way (the "Preparing 35%" of an uploading
    /// video), and the completion handler is left empty. A cancelled task
    /// cancels the export and returns at once.
    @available(iOS, deprecated: 18.0, message: "Kept for the iOS 17 deployment floor.")
    private static func runExport(
        _ session: AVAssetExportSession, to url: URL, onProgress: (@Sendable (Double) -> Void)?
    ) async -> Bool {
        session.outputURL = url
        session.outputFileType = .mp4
        session.exportAsynchronously {}
        while true {
            switch session.status {
            case .completed: return true
            case .failed, .cancelled: return false
            default: break
            }
            if Task.isCancelled {
                session.cancelExport()
                return false
            }
            onProgress?(Double(session.progress))
            try? await Task.sleep(nanoseconds: 150_000_000)
        }
    }
}
