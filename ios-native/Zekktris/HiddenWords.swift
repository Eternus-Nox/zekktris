import SwiftUI

/// A piece of a message's text.
struct TextPiece {
    enum Kind {
        case words(AttributedString)
        /// An emoji of a server, and its name.
        case picture(UIImage, String)
    }
    let kind: Kind
    /// Which of the text's hidden places it belongs to.
    var hidden: Int?

    var said: String {
        switch kind {
        case .words(let words): return String(words.characters)
        case .picture(_, let name): return ":\(name):"
        }
    }
}

/// A text with ||hidden words|| in it, like Invisible Ink in Apple's Messages:
/// the words are blurred under a fine fog that drifts. Wiping over it clears
/// what is touched, a tap clears all of one place. Once there was time to read,
/// the fog closes again.
///
/// The text is there more than once, in layers that lie exactly on each other,
/// because all of them get the same width and break their lines in the same
/// places. So nothing in the chat moves when words come or go.
struct HiddenWords: View {
    let pieces: [TextPiece]
    let color: Color
    /// Whether a finger is at it: that is no swipe back.
    let isTouched: (Bool) -> Void

    @MotionSetting(.fog) private var drifts
    @Environment(ChatRowSeen.self) private var row: ChatRowSeen?
    @State private var clear: Set<Int> = []
    @State private var wipe: Wipe?
    @State private var step: Task<Void, Never>?
    @State private var closing: [Int: Task<Void, Never>] = [:]
    @State private var isPointedAt = false
    @State private var lines = Lines()

    /// Where the words of each hidden place are, line by line.
    private final class Lines { var boxes: [Int: [CGRect]] = [:] }

    private enum Layer {
        /// The text itself. Hidden words leave their room empty until they are clear.
        case text
        /// Only the hidden words, blurred.
        case blurred
        /// While somebody wipes: the words of that place, blurred, without the
        /// spots that are wiped, and sharp at those spots only.
        case around, sharp
    }

    /// How far the layers reach beyond the text, for the blur.
    fileprivate static let edge: CGFloat = 16

    private var places: Int { (pieces.compactMap(\.hidden).max() ?? -1) + 1 }
    private var covered: [Int] { (0..<places).filter { !clear.contains($0) } }

    var body: some View {
        let isCovered = wipe != nil || !covered.isEmpty
        ZStack(alignment: .topLeading) {
            text(.text)
                .accessibilityHidden(!covered.isEmpty)
            if isCovered {
                Group {
                    text(.blurred).modifier(Blurred())
                    if let wipe {
                        text(.around).modifier(Blurred()).mask { Holes(wipe: wipe, isAround: true).padding(-Self.edge) }
                        text(.sharp).mask { Holes(wipe: wipe, isAround: false).padding(-Self.edge) }
                    }
                }
                .transformPreference(Text.LayoutKey.self) { $0 = [] }
                .accessibilityHidden(true)
                .allowsHitTesting(false)
            }
        }
        .overlayPreferenceValue(Text.LayoutKey.self) { layouts in
            GeometryReader { area in
                let boxes = Self.boxes(of: layouts, in: area)
                let _ = lines.boxes = boxes
                if isCovered {
                    FogView(boxes: boxes.filter { !clear.contains($0.key) || $0.key == wipe?.place }, wipe: wipe, color: color,
                            drifts: drifts, isSeen: row?.onScreen ?? true)
                        .padding(-Self.edge)
                    WipeTouches(hasWords: { place(at: $0) != nil }, tell: touch)
                }
            }
            .accessibilityHidden(true)
            .allowsHitTesting(false)
        }
        .overlay {
            if !covered.isEmpty {
                // What VoiceOver gets instead, until nothing is hidden any more.
                Color.clear
                    .accessibilityElement()
                    .accessibilityLabel(Text(verbatim: said))
                    .accessibilityAddTraits(.isStaticText)
                    .accessibilityHint("Shows the hidden text")
                    .accessibilityAction { covered.forEach(show) }
                    .allowsHitTesting(false)
            }
        }
        .onHover { isPointedAt = $0 }
        .onDisappear {
            step?.cancel()
            closing.values.forEach { $0.cancel() }
            closing = [:]
            wipe = nil
            clear = []
            isTouched(false)
        }
    }

    // MARK: The layers

    private func isShown(_ place: Int?, in layer: Layer) -> Bool {
        guard let place else { return layer == .text }
        let isWiped = wipe?.place == place
        switch layer {
        case .text: return clear.contains(place) && !isWiped
        case .blurred: return !clear.contains(place) && !isWiped
        case .around, .sharp: return isWiped
        }
    }

    private func text(_ layer: Layer) -> Text {
        pieces.reduce(Text(verbatim: "")) { text, piece in
            let isShown = isShown(piece.hidden, in: layer)
            var one: Text
            switch piece.kind {
            case .words(var words):
                // No colour gives away that there is a link, or that it is about you.
                if !isShown || layer == .blurred || layer == .around {
                    words.link = nil
                    words.swiftUI.backgroundColor = nil
                    words.swiftUI.foregroundColor = isShown ? nil : .clear
                }
                one = Text(words)
            case .picture(let image, _):
                let image = Image(uiImage: image)
                one = (isShown ? Text(image) : Text(image.renderingMode(.template)).foregroundColor(.clear)).baselineOffset(-3)
            }
            if let place = piece.hidden { one = one.customAttribute(HiddenPlace(number: place)) }
            return text + one
        }
    }

    /// For VoiceOver: never what is still hidden.
    private var said: String {
        var said = "", last: Int?
        for piece in pieces {
            if let place = piece.hidden, !clear.contains(place) {
                if last != place { said += "hidden text" }
            } else {
                said += piece.said
            }
            last = piece.hidden
        }
        return said
    }

    private static func boxes(of texts: [Text.LayoutKey.AnchoredLayout], in area: GeometryProxy) -> [Int: [CGRect]] {
        guard let text = texts.first else { return [:] }
        let origin = area[text.origin]
        var boxes: [Int: [CGRect]] = [:]
        for line in text.layout {
            var here: [Int: CGRect] = [:]
            for run in line {
                guard let place = run[HiddenPlace.self]?.number else { continue }
                let box = run.typographicBounds.rect.offsetBy(dx: origin.x, dy: origin.y)
                here[place] = here[place]?.union(box) ?? box
            }
            for (place, box) in here where box.width > 0 { boxes[place, default: []].append(box) }
        }
        return boxes
    }

    // MARK: Wiping

    /// The place under a finger that is still hidden. A finger is never quite exact.
    private func place(at point: CGPoint) -> Int? {
        let near = lines.boxes.filter { !clear.contains($0.key) }.compactMapValues { boxes in
            boxes.map { hypot(max($0.minX - point.x, 0, point.x - $0.maxX), max($0.minY - point.y, 0, point.y - $0.maxY)) }.min()
        }
        return near.min { $0.value < $1.value }.flatMap { $0.value <= 8 ? $0.key : nil }
    }

    private func touch(_ what: WipeGesture.Step, at point: CGPoint) {
        switch what {
        case .began:
            guard let place = place(at: point) else { return }
            step?.cancel()
            isTouched(true)
            // One that was just opening is open if somebody goes on with the next.
            if let wipe, case .opens = wipe.move {
                show(wipe.place)
                if wipe.place == place { return }
            }
            let before = wipe.flatMap { $0.place == place && $0.move == .rests ? $0.spots : nil } ?? []
            wipe = Wipe(place: place, spots: before + [point])
        case .moved:
            guard var now = wipe, now.move == .rests, let last = now.spots.last,
                  hypot(point.x - last.x, point.y - last.y) >= Wipe.reach / 3 else { return }
            now.spots.append(point)
            wipe = now
            if now.spots.count >= Wipe.most || Wipe.share(of: lines.boxes[now.place] ?? [], now.spots) >= Wipe.enough { open(now) }
        case .tapped:
            if let wipe, wipe.move == .rests { open(wipe) }
            letGo()
        case .ended(let wasWiping):
            // What was wiped a little stays a moment. If it was the beginning
            // of scrolling, or of the menu, the fog closes at once.
            if wipe?.move == .rests { after(wasWiping ? 1.2 : 0) { fade() } }
            letGo()
        }
    }

    /// A turn later: the swipe back asks about the same touch as it ends.
    private func letGo() { DispatchQueue.main.async { isTouched(false) } }

    private func after(_ seconds: Double, _ next: @escaping () -> Void) {
        step?.cancel()
        step = Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            if !Task.isCancelled { next() }
        }
    }

    private func open(_ now: Wipe) {
        guard drifts, let last = now.spots.last else { return show(now.place) }
        wipe?.move = .opens(whole: Wipe.whole(lines.boxes[now.place] ?? [], from: last), since: Date())
        after(Wipe.opening) { show(now.place) }
    }

    private func show(_ place: Int) {
        clear.insert(place)
        if wipe?.place == place { wipe = nil }
        let letters = pieces.reduce(0) { $0 + ($1.hidden == place ? $1.said.count : 0) }
        closes(place, in: Wipe.stays(letters: letters))
    }

    private func fade() {
        guard drifts else { return wipe = nil }
        wipe?.move = .fades(since: Date())
        after(Wipe.fading) { wipe = nil }
    }

    private func closes(_ place: Int, in seconds: Double) {
        closing[place]?.cancel()
        closing[place] = Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            if !Task.isCancelled { close(place) }
        }
    }

    private func close(_ place: Int) {
        // Not while a mouse is over it, nor while somebody wipes elsewhere.
        if isPointedAt || wipe != nil { return closes(place, in: 1) }
        closing[place] = nil
        clear.remove(place)
        guard drifts, let boxes = lines.boxes[place], let first = boxes.first else { return }
        let middle = CGPoint(x: first.midX, y: first.midY)
        wipe = Wipe(place: place, spots: [middle], move: .closes(whole: Wipe.whole(boxes, from: middle), since: Date()))
        after(Wipe.closing) { wipe = nil }
    }
}

/// On the words of a hidden place, so that they are found again once the text
/// is laid out.
private struct HiddenPlace: TextAttribute {
    let number: Int
}

private struct Blurred: ViewModifier {
    func body(content: Content) -> some View { content.compositingGroup().grayscale(1).blur(radius: 7) }
}

/// What is left of a layer: only the spots that were wiped, or all but them.
private struct Holes: View {
    let wipe: Wipe
    let isAround: Bool

    var body: some View {
        TimelineView(.animation(paused: wipe.move == .rests)) { time in
            Canvas { context, size in
                if isAround {
                    context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(.black))
                    context.blendMode = .destinationOut
                }
                context.translateBy(x: HiddenWords.edge, y: HiddenWords.edge)
                context.fill(wipe.holes(at: time.date))
            }
        }
    }
}

/// The fog itself: a thin veil, and fine dots that drift.
private struct FogView: View {
    let boxes: [Int: [CGRect]]
    let wipe: Wipe?
    let color: Color
    let drifts: Bool
    let isSeen: Bool

    /// So many kinds of brightness, each drawn at once.
    private static let levels = 8

    var body: some View {
        let isWiped = (wipe?.move ?? .rests) != .rests
        TimelineView(.animation(minimumInterval: isWiped ? nil : 1 / 30, paused: !(isWiped || drifts && isSeen))) { time in
            Canvas { context, _ in
                context.translateBy(x: HiddenWords.edge, y: HiddenWords.edge)
                for (place, boxes) in boxes {
                    let holes = wipe?.place == place ? wipe?.holes(at: time.date) ?? [] : []
                    draw(Fog(boxes: boxes), at: drifts ? time.date.timeIntervalSinceReferenceDate : 0, holes, in: &context)
                }
            }
        }
    }

    private func draw(_ fog: Fog, at time: Double, _ holes: [(middle: CGPoint, radius: CGFloat)], in context: inout GraphicsContext) {
        context.drawLayer { veil in
            for box in fog.boxes {
                veil.fill(Path(roundedRect: box.insetBy(dx: -2, dy: 0), cornerRadius: 5), with: .color(color.opacity(0.07)))
            }
            veil.blendMode = .destinationOut
            veil.fill(holes)
        }
        var dots = [Path](repeating: Path(), count: Self.levels)
        for dot in fog.dots(at: time) {
            let bright = dot.bright * Wipe.left(at: dot.place, holes)
            guard bright > 0.02 else { continue }
            dots[min(Self.levels - 1, Int(bright * Double(Self.levels)))]
                .addRect(CGRect(x: dot.place.x - dot.size / 2, y: dot.place.y - dot.size / 2, width: dot.size, height: dot.size))
        }
        for (level, dots) in dots.enumerated() {
            context.fill(dots, with: .color(color.opacity((Double(level) + 0.5) / Double(Self.levels))))
        }
    }
}

private extension GraphicsContext {
    /// Round spots with a soft edge.
    func fill(_ holes: [(middle: CGPoint, radius: CGFloat)]) {
        for (middle, radius) in holes {
            let box = CGRect(x: middle.x - radius, y: middle.y - radius, width: 2 * radius, height: 2 * radius)
            fill(Path(ellipseIn: box), with: .radialGradient(Gradient(colors: [.black, .clear]), center: middle,
                                                             startRadius: radius * Wipe.clearPart, endRadius: radius))
        }
    }
}

/// Hears of a finger that taps or wipes at hidden words.
private struct WipeTouches: UIViewRepresentable {
    /// Hidden ones, near that point.
    let hasWords: (CGPoint) -> Bool
    let tell: (WipeGesture.Step, CGPoint) -> Void

    /// As large as the text. It takes no touches itself: the gesture is on the
    /// view that SwiftUI draws in, where those of everything else are, too.
    final class Area: UIView, UIGestureRecognizerDelegate {
        fileprivate let gesture = WipeGesture()
        fileprivate var hasWords: (CGPoint) -> Bool = { _ in false }

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            gesture.area = self
            gesture.delegate = self
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            gesture.view?.removeGestureRecognizer(gesture)
            guard window != nil else { return }
            // The message's own view: behind it comes something that is no view.
            // (Further up, a tap on what lies over the chat would count, too.)
            var view = superview
            while let above = view?.next as? UIView { view = above }
            view?.addGestureRecognizer(gesture)
        }

        func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            hasWords(touch.location(in: self))
        }
    }

    func makeUIView(context: Context) -> Area { Area() }

    func updateUIView(_ area: Area, context: Context) {
        area.hasWords = hasWords
        area.gesture.tell = tell
    }

    static func dismantleUIView(_ area: Area, coordinator: ()) {
        area.gesture.view?.removeGestureRecognizer(area.gesture)
    }
}

/// A tap, or a finger that goes sideways first. One that goes up or down
/// scrolls the chat, and one that rests opens the message's menu.
final class WipeGesture: UIGestureRecognizer {
    enum Step: Equatable {
        case began, moved, tapped
        case ended(wasWiping: Bool)
    }

    fileprivate(set) weak var area: UIView?
    fileprivate var tell: (Step, CGPoint) -> Void = { _, _ in }
    private var from: (point: CGPoint, at: TimeInterval)?

    private static let slip: CGFloat = 8, rests = 0.4

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard from == nil, touches.count == 1, let touch = touches.first else { return touches.forEach { ignore($0, for: event) } }
        from = (touch.location(in: nil), touch.timestamp)
        tell(.began, touch.location(in: area))
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let from, let touch = touches.first else { return }
        let now = touch.location(in: nil), across = abs(now.x - from.point.x), down = abs(now.y - from.point.y)
        if state == .possible {
            guard max(across, down) > Self.slip else { return }
            guard across > down else { return state = .failed }
            state = .began
        } else {
            state = .changed
        }
        tell(.moved, touch.location(in: area))
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let from, let touch = touches.first else { return }
        let isTap = state == .possible && touch.timestamp - from.at < Self.rests
        self.from = nil
        tell(isTap ? .tapped : .ended(wasWiping: state != .possible), touch.location(in: area))
        state = isTap || state != .possible ? .ended : .failed
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .cancelled }

    override func reset() {
        super.reset()
        // Scrolled, held for the menu, or taken away by the system.
        if from != nil { tell(.ended(wasWiping: false), .zero) }
        from = nil
    }
}
