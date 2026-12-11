import CryptoKit
import ImageIO
import UIKit
import UserNotifications

/// Where `NotificationMedia.attachImage` puts the picture it made: the
/// notification being built (NotificationDraft), which other threads reach
/// too — hence Sendable, and a method rather than the content itself.
protocol NotificationAttachmentTarget: AnyObject, Sendable {
    func attach(_ attachment: UNNotificationAttachment)
}

/// Builds notification attachments on-device: a big centered emoji image for a
/// poke, and the downloaded photo for an image message. Used by the Notification
/// Service Extension so the lock-screen / watch notification shows the icon or
/// photo large instead of a tiny inline glyph or "<attachment>" text.
///
/// The extension lives under a hard ~24 MB memory ceiling and a ~30-second
/// budget, and a notification usually arrives on a locked phone, so the photo
/// path never decodes an image at full size (ImageIO thumbnails it straight
/// from the bytes), caps what it downloads, gives up on a slow server well
/// inside the budget, and writes with the default file protection.
enum NotificationMedia {
    /// Render an emoji as a large centered PNG (transparent background) for a
    /// poke notification.
    static func renderEmoji(_ emoji: String) -> URL? {
        let side: CGFloat = 256
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side))
        let image = renderer.image { _ in
            let font = UIFont.systemFont(ofSize: side * 0.62)
            let attrs: [NSAttributedString.Key: Any] = [.font: font]
            let str = emoji as NSString
            let textSize = str.size(withAttributes: attrs)
            str.draw(
                at: CGPoint(x: (side - textSize.width) / 2, y: (side - textSize.height) / 2),
                withAttributes: attrs
            )
        }
        guard let png = image.pngData() else { return nil }
        return write(png, name: "poke", ext: "png")
    }

    // MARK: Message photos

    /// Largest photo downloaded at all: an unencrypted message's image (the
    /// server's 480 px thumbnail when it made one, else the image itself, at
    /// most 1920 px) and an encrypted DM's encrypted thumbnail (480 px, a few
    /// dozen KB). Anything bigger isn't worth the extension's memory.
    static let maxImageBytes = 10 * 1024 * 1024
    static let maxEncryptedImageBytes = 3 * 1024 * 1024
    /// Longest side of the attached picture, in pixels.
    static let maxImagePixels = 1024

    /// The session photos and avatars download through. Ephemeral — no cookie
    /// jar, nothing cached on disk: which notifications carried which images
    /// shouldn't linger in a cache (the avatars keep their own small one) —
    /// and quick to give up, so a slow server costs the picture, not the
    /// whole notification: a request may wait 8 s for data, a download takes
    /// 10 s at most, against the extension's ~30 s.
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 10
        config.waitsForConnectivity = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config)
    }()

    /// Download a message's photo — with `key`, an encrypted DM's encrypted
    /// thumbnail, decrypted here with that DM's key — shrink it to a JPEG at
    /// most `maxImagePixels` on its longest side, and attach it to `target`
    /// as "image". WebP (what the server makes unencrypted thumbnails in, and
    /// what UNNotificationAttachment won't take) comes out as JPEG like the
    /// rest. Calls `completion` on URLSession's queue when done, whether it
    /// worked or not; returns the task so the timeout can cancel it.
    @discardableResult
    static func attachImage(
        from url: URL,
        key: Data?,
        to target: NotificationAttachmentTarget,
        completion: @escaping @Sendable () -> Void
    ) -> URLSessionDownloadTask {
        let maxBytes = key == nil ? maxImageBytes : maxEncryptedImageBytes
        let task = session.downloadTask(with: url) { file, response, _ in
            defer { completion() }
            guard let file, let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let jpeg = notificationJPEG(fromFile: file, key: key, maxBytes: maxBytes),
                  let picture = write(jpeg, name: "img", ext: "jpg"),
                  let attachment = try? UNNotificationAttachment(identifier: "image", url: picture, options: nil)
            else { return }
            target.attach(attachment)
        }
        task.resume()
        return task
    }

    /// A downloaded photo (`file`, deleted once URLSession's completion
    /// returns) as the attachment's JPEG, or nil when it's empty, over
    /// `maxBytes`, unreadable, or — with `key` — doesn't decrypt. An
    /// unencrypted one is read straight from the file; an encrypted one has to
    /// be in memory to decrypt, which its cap keeps small.
    static func notificationJPEG(fromFile file: URL, key: Data?, maxBytes: Int) -> Data? {
        guard let size = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
              size > 0, size <= maxBytes else { return nil }
        if let key {
            guard let blob = try? Data(contentsOf: file) else { return nil }
            return notificationJPEG(from: blob, key: key)
        }
        guard let source = CGImageSourceCreateWithURL(file as CFURL, noCache) else { return nil }
        return jpegThumbnail(source, maxPixels: maxImagePixels, quality: 0.85)
    }

    /// Image bytes — encrypted with `key` (AES-256-GCM, the attachment layout
    /// E2EE.encryptData writes) when one is given — as a JPEG at most
    /// `maxPixels` on its longest side, upright (EXIF orientation applied).
    /// nil when they don't decrypt or aren't an image.
    static func notificationJPEG(from data: Data, key: Data?, maxPixels: Int = maxImagePixels) -> Data? {
        let bytes: Data
        if let key {
            guard let plain = E2EE.decryptData(data, key: key) else { return nil }
            bytes = plain
        } else {
            bytes = data
        }
        guard let source = CGImageSourceCreateWithData(bytes as CFData, noCache) else { return nil }
        return jpegThumbnail(source, maxPixels: maxPixels, quality: 0.85)
    }

    /// Don't keep a decoded copy of the whole image around.
    private static var noCache: CFDictionary {
        [kCGImageSourceShouldCache: false] as CFDictionary
    }

    /// ImageIO's thumbnail of the first image, re-encoded as JPEG: decoded
    /// straight at the size wanted (a JPEG is subsampled while it's read), so
    /// a big photo never sits in memory at full size, and never drawn through
    /// UIKit, whose renderer works at the screen's 3x scale — a 1920 px photo
    /// came to ~28 MB that way, past the extension's limit, and iOS killed it
    /// and showed the plain notification. "Always" makes it from the image
    /// itself, not a tiny embedded EXIF thumbnail; "with transform" applies the
    /// EXIF orientation, so a portrait photo isn't shown on its side.
    private static func jpegThumbnail(_ source: CGImageSource, maxPixels: Int, quality: CGFloat) -> Data? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return nil
        }
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(destination, image,
                                   [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return out as Data
    }

    /// A file in the extension's temp folder for an attachment (iOS moves it
    /// into its own store when the notification is delivered). Written with
    /// the default file protection, never `.complete`: notifications mostly
    /// arrive on a locked phone, and a file it can't read then is a picture
    /// it can't show.
    private static func write(_ data: Data, name: String, ext: String) -> URL? {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(name)-\(UUID().uuidString).\(ext)")
        do { try data.write(to: url, options: .atomic); return url } catch { return nil }
    }
}

// MARK: - Sender avatars (communication notifications)

extension NotificationMedia {
    /// The sender's avatar, as JPEG bytes small enough to hand to `INImage` —
    /// this is the face that ends up on the lock screen (and in the Siri
    /// announcement) for a communication notification.
    ///
    /// Cached on disk in the shared app group, because the extension is a fresh
    /// short-lived process for every single notification: an in-memory cache
    /// would never hit, and messages arrive in bursts from the same handful of
    /// people. Avatar URLs are content-addressed `/cdn/` paths, so a changed
    /// avatar is a different key and a cache hit can never be stale pixels.
    ///
    /// Calls `completion` (on the calling thread for a cache hit, else on
    /// URLSession's queue) when done, `nil` if anything went wrong — which
    /// only costs a monogram instead of a face. Downloads through the photos'
    /// quick-to-give-up session, alongside the photo rather than after it.
    /// Returns the task (nil on a cache hit) so the caller can cancel it on
    /// timeout.
    static func avatarData(
        from url: URL,
        completion: @escaping @Sendable (Data?) -> Void
    ) -> URLSessionDataTask? {
        if let cached = cachedAvatar(for: url) {
            completion(cached)
            return nil
        }
        let task = session.dataTask(with: url) { data, _, _ in
            // A thumbnail via ImageIO rather than a full UIImage decode: the
            // extension has a hard ~24 MB ceiling, and the message's photo is
            // being decoded at the same time.
            guard let data,
                  let source = CGImageSourceCreateWithData(data as CFData, noCache),
                  let small = jpegThumbnail(source, maxPixels: 128, quality: 0.8) else {
                completion(nil)
                return
            }
            storeAvatar(small, for: url)
            completion(small)
        }
        task.resume()
        return task
    }

    /// `<app group>/Library/Caches/SenderAvatars`. In the group container so the
    /// cache survives the extension process and is shared with any future
    /// caller; under Caches so the system can reclaim it under disk pressure.
    private static func avatarCacheDirectory() -> URL? {
        guard let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: AppGroupConfig.identifier)
        else { return nil }
        let dir = container
            .appendingPathComponent("Library/Caches/SenderAvatars", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private static func avatarCacheFile(for url: URL) -> URL? {
        guard let dir = avatarCacheDirectory() else { return nil }
        let digest = SHA256.hash(data: Data(url.absoluteString.utf8))
        return dir.appendingPathComponent(digest.map { String(format: "%02x", $0) }.joined() + ".jpg")
    }

    private static func cachedAvatar(for url: URL) -> Data? {
        guard let file = avatarCacheFile(for: url) else { return nil }
        return try? Data(contentsOf: file)
    }

    private static func storeAvatar(_ data: Data, for url: URL) {
        guard let file = avatarCacheFile(for: url), let dir = avatarCacheDirectory() else { return }
        // Bounded the same blunt way the app's donation cache is: past the cap,
        // drop the lot rather than carry LRU bookkeeping into an extension that
        // has milliseconds to spare. These are a few KB each; the worst case is
        // one re-fetch per sender.
        let existing = (try? FileManager.default.contentsOfDirectory(
            at: dir, includingPropertiesForKeys: nil)) ?? []
        if existing.count >= 64 {
            for file in existing { try? FileManager.default.removeItem(at: file) }
        }
        try? data.write(to: file, options: .atomic)
    }
}
