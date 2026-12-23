import XCTest
import SwiftUI

// Host-less logic test: `Zekktris/BannerShape.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// The place of a banner: all of a 16:9 picture, whatever the width.
@MainActor
final class BannerShapeTests: XCTestCase {

    /// The iPad's list of channels, the Mac's, the iPhone's beside the server
    /// bar, and from the narrowest iPhone to the widest.
    private let widths: [CGFloat] = [225, 264, 302, 329, 375, 402, 440]

    func testOnAPhoneItIsAsWideAsItsPlace() {
        for width in widths {
            XCTAssertEqual(BannerShape.height(width: width), width * 9 / 16, accuracy: 0.001)
            XCTAssertEqual(BannerShape.width(in: width), width, accuracy: 0.001)
        }
    }

    /// Settings on an iPad. The banner keeps its shape and leaves room at the
    /// sides, not above or below.
    func testInAWidePlaceItsHeightStops() {
        for place: CGFloat in [704, 1032, 1376] {
            let height = BannerShape.height(width: place), width = BannerShape.width(in: place)
            XCTAssertEqual(height, 280)
            XCTAssertLessThan(width, place)
            XCTAssertEqual(width / height, 16 / 9, accuracy: 0.001)
        }
    }

    /// As SwiftUI lays it out, on its own and in a scrolling page.
    func testItTakesThatMuchRoom() {
        for width in widths + [1032] {
            let page = UIHostingController(rootView: VStack(spacing: 0) {
                BannerShape { Color.red }
                Color.blue.frame(height: 10)
            })
            let size = page.sizeThatFits(in: CGSize(width: width, height: 3000))
            XCTAssertEqual(size.width, width, accuracy: 0.5)
            XCTAssertEqual(size.height, BannerShape.height(width: width) + 10, accuracy: 0.5)
        }
    }
}
