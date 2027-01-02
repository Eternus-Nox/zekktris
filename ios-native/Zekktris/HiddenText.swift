import Foundation

/// Hidden words in a message: ||like these||, or a whole text with /spoiler. In
/// a chat they lie under a fog (HiddenWords.swift); where only a line of the
/// message is shown, they are left out.
///
/// Which words those are is decided as in packages/shared/src/hiddenText.ts,
/// whose cases are in the tests here, too.
enum HiddenText {
    /// Stands for a hidden place while the marks around it are read. What a
    /// message itself has of this sign goes: it means nothing to anybody.
    static let sign: Unicode.Scalar = "\u{F8FC}"

    /// What /spoiler writes. Bars in the words themselves would end the fog in
    /// the middle of them.
    static func hiding(_ words: String) -> String {
        let bars = words.replacingOccurrences(of: "\\|(?=\\||$)", with: "|\u{200B}", options: .regularExpression)
        return "||\(bars)||"
    }

    /// The text where only a line of it is shown.
    static func without(_ text: String) -> String {
        let places = places(in: text)
        guard !places.isEmpty else { return text }
        var shown = "", at = text.startIndex
        for place in places {
            shown += text[at..<place.lowerBound]
            shown += "[hidden]"
            at = place.upperBound
        }
        return shown + text[at...]
    }

    /// What stands around the hidden words, with a sign for each place, and the
    /// words of each.
    static func apart(_ text: String) -> (around: String, words: [String]) {
        let places = places(in: text)
        guard !places.isEmpty else { return (text, []) }
        func plain(_ part: Substring.SubSequence) -> String { String(String.UnicodeScalarView(part.unicodeScalars.filter { $0 != sign })) }
        var around = String.UnicodeScalarView(), words: [String] = [], at = text.startIndex
        for place in places {
            around.append(contentsOf: plain(text[at..<place.lowerBound]).unicodeScalars)
            around.append(sign)
            let bars = text.utf8.index(place.lowerBound, offsetBy: 2)..<text.utf8.index(place.upperBound, offsetBy: -2)
            words.append(plain(text[bars]))
            at = place.upperBound
        }
        around.append(contentsOf: plain(text[at...]).unicodeScalars)
        return (String(around), words)
    }

    /// From the first bar to behind the last one.
    static func places(in text: String) -> [Range<String.Index>] {
        guard text.utf8.contains(bar) else { return [] }
        let bytes = Array(text.utf8)
        var places: [Range<String.Index>] = [], at = 0

        /// Where that many of them stand in a row, from `start` on.
        func first(_ byte: UInt8, times count: Int, from start: Int) -> Int? {
            var row = 0, i = start
            while i < bytes.count {
                row = bytes[i] == byte ? row + 1 : 0
                i += 1
                if row == count { return i - count }
            }
            return nil
        }
        /// Bars in code are bars: where the code ends that begins there.
        func codeEnd(_ start: Int) -> Int? {
            if bytes[start...].starts(with: [tick, tick, tick]), let end = first(tick, times: 3, from: start + 3) { return end + 3 }
            guard start + 1 < bytes.count, bytes[start + 1] != tick else { return nil }
            return first(tick, times: 1, from: start + 2).map { $0 + 1 }
        }

        while at < bytes.count {
            if bytes[at] == tick, let end = codeEnd(at) {
                at = end
            } else if !bytes[at...].starts(with: [bar, bar]) {
                at += 1
            } else {
                // Something besides spaces, line ends and bars has to stand
                // between them. Without an end, nothing further on has one.
                guard let words = bytes[(at + 2)...].firstIndex(where: { !nothing.contains($0) }),
                      let end = first(bar, times: 2, from: words + 1) else { break }
                places.append(text.utf8.index(text.startIndex, offsetBy: at)..<text.utf8.index(text.startIndex, offsetBy: end + 2))
                at = end + 2
            }
        }
        return places
    }

    private static let bar = UInt8(ascii: "|"), tick = UInt8(ascii: "`")
    private static let nothing = Array(" \t\n\r|".utf8)

    enum Part {
        case words(AttributedString)
        /// A hidden place, and how the words around it look.
        case hidden(AttributeContainer)
    }

    /// What was made of a text with signs in it, apart at them.
    static func parts(of text: AttributedString) -> [Part] {
        var parts: [Part] = []
        for run in text.runs {
            var style = run.attributes, from = run.range.lowerBound
            // A link runs into the hidden words behind it: it ends before them.
            let whole = style.link?.absoluteString
            let end = whole?.range(of: linkedSign)
            if let whole, let end { style.link = URL(string: String(whole[..<end.lowerBound])) }
            func words(to: AttributedString.Index) {
                guard from < to else { return }
                var words = AttributedString(text[from..<to])
                words.link = style.link
                parts.append(.words(words))
            }
            let scalars = text.unicodeScalars
            for i in scalars.indices[run.range] where scalars[i] == sign {
                words(to: i)
                if end != nil { style.link = nil }
                parts.append(.hidden(style))
                from = scalars.index(after: i)
            }
            words(to: run.range.upperBound)
        }
        return parts
    }

    private static let linkedSign = "%EF%A3%BC"
}

extension AttributedString {
    /// Inside of something: bold in a bold text, and with its own looks.
    func within(_ style: AttributeContainer) -> AttributedString {
        var all = self
        all.mergeAttributes(style, mergePolicy: .keepCurrent)
        guard let around = style.inlinePresentationIntent else { return all }
        for run in runs {
            all[run.range].inlinePresentationIntent = around.union(run.inlinePresentationIntent ?? [])
        }
        return all
    }
}
