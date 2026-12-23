import SwiftUI

/// A person's or a server's banner, the same everywhere (web: Banner.tsx). See
/// BannerShape for its size.
struct BannerView: View {
    /// nil when there is none: the accent colours then.
    let picture: PictureSource?
    /// Taken here because the caller is drawn again when the theme changes,
    /// and this view would not be, with nothing new to show.
    private let ground = Theme.bg3
    private let accents = [Theme.accent.opacity(0.55), Theme.accent2.opacity(0.45)]

    init(_ picture: PictureSource?) { self.picture = picture }
    init(url: URL?) { self.init(url.map { .address($0) }) }

    var body: some View {
        BannerShape {
            GeometryReader { place in
                let width = BannerShape.width(in: place.size.width)
                ZStack {
                    if let picture {
                        ground
                        // Half a pixel is no side.
                        if place.size.width - width > 0.5 { sides(picture, place.size) }
                        PictureView(source: picture)
                            .frame(width: width, height: place.size.height)
                            .clipped()
                    } else {
                        LinearGradient(colors: accents, startPoint: .leading, endPoint: .trailing)
                    }
                }
                .frame(width: place.size.width, height: place.size.height)
            }
        }
        .clipped()
        // Of a picture of another shape, only what is seen can be tapped.
        .contentShape(Rectangle())
    }

    /// The same banner, blurred and a little darker, behind it.
    private func sides(_ picture: PictureSource, _ size: CGSize) -> some View {
        PictureView(source: picture, plays: false)
            .frame(width: size.width, height: size.height)
            .blur(radius: 24, opaque: true)
            .overlay(Color.black.opacity(0.25))
            .clipped()
            // Drawn once, not again with each frame of a banner that moves.
            .drawingGroup()
    }
}
