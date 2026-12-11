import ImageIO
import SwiftUI
import UserNotifications
import WatchKit

/// The long look of a Zekktris notification on the watch, in the phone's
/// theme: the sash in the theme's colours, then who it's from in the accent,
/// and the message — its text and first photo — or, for a poke, the emoji
/// itself, big, with the accent glowing behind it.
///
/// These are the iPhone's notifications, mirrored after the Notification
/// Service Extension has run there (so an encrypted message's text arrives
/// already decrypted, and a poke has its 'poke' category). Categories
/// 'message' and 'poke' get this (ZekktrisWatchApp's WKNotificationScenes);
/// anything else keeps watchOS's default look. The short look and the app
/// icon can't follow the theme — watchOS has no alternate icons.
///
/// No network here: didReceive only reads what the notification carries,
/// because the system falls back to its default interface if this is slow.
/// Not interactive: the category's actions (Reply, Poke back) are the
/// system's buttons, as before. Reply works only because the controller
/// answers suggestionsForResponseToAction — see there.
struct ZKNotificationView: View {
    struct Content {
        /// The sender (the push's title), and where, for a server message.
        var title = ""
        var subtitle = ""
        var body = ""
        var image: UIImage?
        var pokeEmoji: String?
    }

    let content: Content
    let palette: ThemePalette

    var body: some View {
        if let emoji = content.pokeEmoji, !emoji.isEmpty {
            poke(emoji)
        } else {
            message
        }
    }

    /// Who it's from, in the theme's accent (the iPhone's themed banners).
    @ViewBuilder
    private var sender: some View {
        if !content.title.isEmpty {
            VStack(alignment: .leading, spacing: 1) {
                Text(content.title)
                    .font(.headline)
                    .foregroundStyle(palette.accent)
                    .lineLimit(2)
                if !content.subtitle.isEmpty {
                    Text(content.subtitle)
                        .font(.footnote)
                        .foregroundStyle(palette.accent2)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func poke(_ emoji: String) -> some View {
        VStack(spacing: 6) {
            sender
            // The iPhone's themed poke banner: the theme's darkest surfaces,
            // the accent glowing behind the emoji.
            VStack(spacing: 4) {
                ZStack {
                    Circle()
                        .fill(palette.accent.opacity(0.45))
                        .frame(width: 90, height: 90)
                        .blur(radius: 24)
                    // The native glyph, not the rendered picture the phone
                    // attaches: sharp at any size.
                    Text(emoji)
                        .font(.system(size: 64))
                        .minimumScaleFactor(0.5)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity)
                .frame(height: 100)
                if !content.body.isEmpty {
                    Text(content.body)
                        .font(.footnote)
                        .foregroundStyle(.white.opacity(0.9))
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 8)
                }
            }
            .padding(.vertical, 6)
            .background(
                LinearGradient(colors: [palette.bg0, palette.bg1], startPoint: .top, endPoint: .bottom),
                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
            )
        }
    }

    private var message: some View {
        VStack(alignment: .leading, spacing: 8) {
            sender
            if !content.body.isEmpty {
                Text(content.body)
                    .font(.body)
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let image = content.image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(palette.accent.opacity(0.35), lineWidth: 1)
                    )
            }
        }
    }
}

/// Shared by the 'message' and 'poke' scenes. The class properties are read
/// by watchOS for each notification it shows, from the theme the phone last
/// relayed into the App Group (this can run without the app's memory).
class ZKNotificationController: WKUserNotificationHostingController<ZKNotificationView> {
    private var content = ZKNotificationView.Content()

    private static var palette: ThemePalette { ThemePalette.palette(for: WatchWidgetBridge.themeId()) }

    override class var sashColor: Color? { palette.accent }
    override class var titleColor: Color? { palette.accent }
    override class var subtitleColor: Color? { palette.accent2 }
    override class var isInteractive: Bool { false }

    override var body: ZKNotificationView {
        ZKNotificationView(content: content, palette: Self.palette)
    }

    override func didReceive(_ notification: UNNotification) {
        let c = notification.request.content
        content = ZKNotificationView.Content(
            title: c.title,
            subtitle: c.subtitle,
            body: c.body,
            image: c.attachments.lazy.compactMap(Self.image(from:)).first,
            pokeEmoji: c.userInfo["pokeEmoji"] as? String)
    }

    /// One-tap answers on Reply's screen, under dictation, Scribble and emoji.
    static let quickReplies = ["OK", "On my way", "Can't talk now", "Thanks!", "👍"]

    /// REQUIRED for Reply to do anything. Tapping a text-input action makes
    /// watchOS ask the controller drawing the long look for suggestions
    /// before it opens the reply screen; the base class answers nil, and then
    /// watchOS opens nothing — the tap is simply ignored, with only "got nil
    /// text suggestions" in the watch's log. Build 7 shipped exactly that: the
    /// themed long look replaced the system's own (which opens the reply
    /// screen by itself), and Reply went dead. Any list, even an empty one,
    /// opens the screen. Reproduced and verified on a watch simulator.
    ///
    /// The reply itself goes where it always has: Reply is the iPhone's
    /// background action (Push.swift registers the category), and watchOS
    /// runs a background action on the device the notification was sent to —
    /// so the typed text goes back to the phone, which sends it (QuickReply).
    override func suggestionsForResponseToAction(
        withIdentifier identifier: String, for notification: UNNotification, inputLanguage: String
    ) -> [String] {
        identifier == "reply" ? Self.quickReplies : []
    }

    /// The first attachment that is a picture, shrunk through ImageIO to the
    /// watch's size (never decoded whole). Attachment files are security
    /// scoped, hence the access bracket.
    private static func image(from attachment: UNNotificationAttachment) -> UIImage? {
        let url = attachment.url
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let srcOpts = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let src = CGImageSourceCreateWithURL(url as CFURL, srcOpts) else { return nil }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 400,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }
}

/// Category "message" (the server's, kept by the phone's NSE).
final class MessageNotificationController: ZKNotificationController {}

/// Category "poke" (the server's, or set by the phone's NSE for an older
/// server's poke).
final class PokeNotificationController: ZKNotificationController {}
