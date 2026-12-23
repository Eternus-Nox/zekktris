import SwiftUI

/// The place a banner takes: 16:9, the shape the server cuts every banner to,
/// and as wide as it can be, so that all of it is seen. Some places are so
/// wide that everything else would be pushed off the screen (Settings on an
/// iPad). The height stops there, and BannerView fills the sides.
struct BannerShape: Layout {
    static let ratio: CGFloat = 16 / 9
    /// More than the widest phone gives it. The web app stops there too.
    static let mostHigh: CGFloat = 280

    static func height(width: CGFloat) -> CGFloat { min(width / ratio, mostHigh) }

    /// How much of a place that wide the banner itself takes, in the middle.
    static func width(in place: CGFloat) -> CGFloat { min(place, height(width: place) * ratio) }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions(by: CGSize(width: 320, height: 180)).width
        return CGSize(width: width, height: Self.height(width: width))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for view in subviews { view.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size)) }
    }
}
