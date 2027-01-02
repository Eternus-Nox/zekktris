import SwiftUI
import XCTest

/// Which words of a message are hidden, and the fog over them.
final class HiddenTextTests: XCTestCase {
    /// The cases of the website and both servers: what a message says, and
    /// what of it is shown where hidden words are left out.
    func testLeavesOutWhatTheOthersHide() throws {
        let file = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "hidden-text", withExtension: "json"))
        let cases = try JSONDecoder().decode([[String]].self, from: Data(contentsOf: file))
        XCTAssertGreaterThan(cases.count, 25)
        for one in cases { XCTAssertEqual(HiddenText.without(one[0]), one[1], one[0].debugDescription) }
    }

    func testIsQuickWithATextMadeToTakeLong() {
        for (piece, times) in [("|| ", 40_000), ("||a ", 40_001), ("`", 100_001), ("``` ", 30_001), ("||`a", 30_000)] {
            let text = String(repeating: piece, count: times), began = Date()
            _ = HiddenText.places(in: text)
            XCTAssertLessThan(Date().timeIntervalSince(began), 2, piece)
        }
    }

    func testSignsThatBelongToTheLetterBeforeThem() {
        XCTAssertEqual(HiddenText.without("a ||\u{301}b||\u{301} c"), "a [hidden]\u{301} c")
        XCTAssertEqual(HiddenText.without("||👩‍👩‍👧 é\r\n||\r\n"), "[hidden]\r\n")
    }

    func testTheCommandHidesAllOfIt() {
        for words in ["the cook", "a||b", "a|||b||||c", "|", "||", "|a|", "`a`||b", "a ||b|| c", "a|"] {
            let text = HiddenText.hiding(words)
            XCTAssertEqual(HiddenText.without(text), "[hidden]", text)
            XCTAssertEqual(HiddenText.apart(text).words.first?.replacingOccurrences(of: "\u{200B}", with: ""), words)
        }
        XCTAssertEqual(SlashCommands.transform("/spoiler it was the cook", speaker: "Ann"), "||it was the cook||")
    }

    func testTakesTheWordsOut() {
        let (around, words) = HiddenText.apart("a ||b|| c ||d e||\u{F8FC}")
        XCTAssertEqual(around, "a \u{F8FC} c \u{F8FC}")
        XCTAssertEqual(words, ["b", "d e"])
    }

    private func read(_ markdown: String) throws -> [HiddenText.Part] {
        HiddenText.parts(of: try AttributedString(markdown: markdown, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
    }

    private func words(_ part: HiddenText.Part) -> String? {
        if case .words(let words) = part { String(words.characters) } else { nil }
    }

    func testAStyleGoesAcrossThem() throws {
        let parts = try read("so **very \u{F8FC}\u{F8FC} bold** \u{F8FC}")
        XCTAssertEqual(parts.map(words), ["so ", "very ", nil, nil, " bold", " ", nil])
        guard case .hidden(let bold) = parts[2], case .hidden(let plain) = parts[6] else { return XCTFail("no hidden place") }
        XCTAssertEqual(bold.inlinePresentationIntent, .stronglyEmphasized)
        XCTAssertNil(plain.inlinePresentationIntent)
        let inside = try AttributedString(markdown: "and *slanted*").within(bold)
        XCTAssertEqual(inside.runs.map(\.inlinePresentationIntent), [.stronglyEmphasized, [.stronglyEmphasized, .emphasized]])
    }

    func testALinkEndsBeforeThem() throws {
        let parts = try read("https://example.com/\u{F8FC}more, [\u{F8FC}](https://example.com/b)")
        guard case .words(let link) = parts[0], case .hidden(let first) = parts[1], case .words(let more) = parts[2],
              case .hidden(let masked) = try XCTUnwrap(parts.last) else { return XCTFail("other parts") }
        XCTAssertEqual(link.link, URL(string: "https://example.com/"))
        XCTAssertNil(first.link)
        XCTAssertNil(more.link)
        XCTAssertEqual(masked.link, URL(string: "https://example.com/b"))
    }

    // MARK: The fog

    private let lines = [CGRect(x: 40, y: 0, width: 200, height: 18), CGRect(x: 0, y: 18, width: 31, height: 18)]

    func testItsDotsStayOnTheirLinesAndComeAndGoSoftly() {
        let fog = Fog(boxes: lines)
        var before = fog.dots(at: 800_000_000)
        XCTAssertEqual(before.count, (200 * 18 + 31 * 18) / 9)
        for frame in 1...200 {
            let now = fog.dots(at: 800_000_000 + Double(frame) / 30)
            for (dot, was) in zip(now, before) {
                XCTAssertTrue(lines.contains { $0.insetBy(dx: -0.01, dy: -0.01).contains(dot.place) })
                XCTAssertTrue((0...0.9).contains(dot.bright))
                // One that is elsewhere at once is too faint to be seen doing it.
                if hypot(dot.place.x - was.place.x, dot.place.y - was.place.y) > 1 { XCTAssertLessThan(min(dot.bright, was.bright), 0.15) }
            }
            before = now
        }
        XCTAssertEqual(fog.dots(at: 5), fog.dots(at: 5))
    }

    func testALongTextHasNoMoreDotsThanItCanBear() {
        let dots = Fog(boxes: (0..<80).map { CGRect(x: 0, y: 18 * CGFloat($0), width: 330, height: 18) }).dots(at: 1)
        XCTAssertEqual(Double(dots.count), Fog.most, accuracy: 80)
    }

    func testNothingIsLeftWhereItIsWipedAndAllElsewhere() {
        let holes = [(middle: CGPoint(x: 50, y: 9), radius: CGFloat(20)), (CGPoint(x: 70, y: 9), 20)]
        XCTAssertEqual(Wipe.left(at: CGPoint(x: 57, y: 9), holes), 0)
        XCTAssertEqual(Wipe.left(at: CGPoint(x: 91, y: 9), holes), 1)
        XCTAssertTrue((0.3...0.7).contains(Wipe.left(at: CGPoint(x: 84, y: 9), holes)))
    }

    func testOpensAllOfItAndClosesAgain() throws {
        let began = Date(timeIntervalSinceReferenceDate: 100), from = CGPoint(x: 60, y: 9), whole = Wipe.whole(lines, from: from)
        var wipe = Wipe(place: 0, spots: [CGPoint(x: 10, y: 20), from])
        XCTAssertEqual(wipe.holes(at: began).map(\.radius), [Wipe.reach, Wipe.reach])
        wipe.move = .opens(whole: whole, since: began)
        XCTAssertEqual(wipe.holes(at: began).map(\.radius), [Wipe.reach, Wipe.reach])
        XCTAssertEqual(Wipe.left(at: CGPoint(x: 240, y: 0), wipe.holes(at: began)), 1)
        for corner in [CGPoint(x: 240, y: 0), CGPoint(x: 0, y: 36)] {
            XCTAssertEqual(Wipe.left(at: corner, wipe.holes(at: began + Wipe.opening + 0.01)), 0)
        }
        wipe = Wipe(place: 0, spots: [from], move: .closes(whole: whole, since: began))
        XCTAssertEqual(Wipe.left(at: CGPoint(x: 240, y: 0), wipe.holes(at: began)), 0)
        XCTAssertEqual(wipe.holes(at: began + Wipe.closing + 0.01).count, 0)
        wipe.move = .fades(since: began)
        XCTAssertEqual(try XCTUnwrap(wipe.holes(at: began + Wipe.fading / 2).first).radius, Wipe.reach / 2, accuracy: 0.01)
    }

    func testHowMuchIsWiped() {
        XCTAssertEqual(Wipe.share(of: lines, []), 0)
        let across = stride(from: 0, through: 240, by: 9).flatMap { [CGPoint(x: $0, y: 9), CGPoint(x: $0, y: 27)] }
        XCTAssertEqual(Wipe.share(of: lines, across), 1)
        XCTAssertEqual(Wipe.share(of: lines, [CGPoint(x: 140, y: 9)]), 0.18, accuracy: 0.05)
    }

    func testThereIsTimeToRead() {
        XCTAssertEqual(Wipe.stays(letters: 0), 5)
        XCTAssertEqual(Wipe.stays(letters: 50), 10)
        XCTAssertEqual(Wipe.stays(letters: 4_000), 60)
    }
}
