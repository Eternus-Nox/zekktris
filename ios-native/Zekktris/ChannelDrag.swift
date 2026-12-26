import SwiftUI

/// Holding and dragging in the channel list, for people who may move channels.
/// A finger that moves at once scrolls, and one that soon lifts taps. One that
/// rests holds its row from then on: it takes the row along when it moves, and
/// gets the row's menu when it goes on resting or lifts. It can still drag when
/// the menu is there. The web app and the Android app do the same.
@MainActor @Observable
final class ChannelDrag {
    /// The row a finger rests on, or whose menu is open.
    fileprivate(set) var held: String?
    /// What is dragged, a category with all that is in it.
    fileprivate(set) var dragged: String?
    /// Where it would go.
    fileprivate(set) var mark: ChannelMoves.Mark?

    /// Whether a finger holds a row, or just has. The row's own button is still
    /// at that touch, and must not act when it ends.
    @ObservationIgnored fileprivate(set) var isHolding = false

    /// From here on a heading has its buttons, which keep their presses.
    @ObservationIgnored var buttonsBegin = CGFloat.infinity
}

/// Where the rows are, collected from those the list shows now. (A row that
/// reports a change of its place itself, or a view behind it that is asked,
/// goes on speaking when the row is folded away or in another category.)
struct ChannelPlaces: PreferenceKey {
    static let defaultValue: [String: Anchor<CGRect>] = [:]
    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue()) { $1 }
    }
}

/// Follows the fingers in the list. It lies behind the rows and is as large as
/// all of them, so that their places are its own too. It must not take part in
/// SwiftUI's hit test: a tap goes to what covers most of the finger, and that
/// would be this and not a small button.
struct ChannelFingers: UIViewRepresentable {
    let drag: ChannelDrag
    let store: AppStore
    let menu: (Channel) -> [[HoldMenuItem]]
    /// Of the rows in sight.
    let places: [String: ChannelMoves.Span]

    init(drag: ChannelDrag, store: AppStore, places: [String: Anchor<CGRect>], in list: GeometryProxy,
         menu: @escaping (Channel) -> [[HoldMenuItem]]) {
        self.drag = drag
        self.store = store
        self.menu = menu
        self.places = places.mapValues { list[$0].minY...list[$0].maxY }
    }

    func makeUIView(context: Context) -> ChannelFingersView { ChannelFingersView(self) }
    func updateUIView(_ view: ChannelFingersView, context: Context) { view.show(self) }
    static func dismantleUIView(_ view: ChannelFingersView, coordinator: ()) { view.giveUp() }
}

final class ChannelFingersView: UIView, UIGestureRecognizerDelegate, UIContextMenuInteractionDelegate {
    private enum Step {
        /// On a row, since it was here in the window.
        case rests(Channel, from: CGPoint)
        case drags(Channel)
        /// Another finger closed the menu it opened, or chose something.
        case idle
    }

    /// How long a finger rests until it holds a row, and from then on until the menu opens.
    private static let holds = 0.4, opens = 0.2
    private static let slip: CGFloat = 10
    /// How near the edge a drag scrolls the list, and how far in a second at the very edge.
    private static let edge: CGFloat = 48, speed: CGFloat = 720

    private var list: ChannelFingers
    /// The finger that has a row, or the button of a mouse. One at a time.
    private var finger: UIGestureRecognizer?
    private weak var touch: UITouch?
    private var step = Step.idle
    private var rest: Task<Void, Never>?
    private var menu: HoldMenu?
    private var label: UIView?
    private var frames: CADisplayLink?

    private let hold = Hold()
    private let pull = Pull()
    private lazy var click = UIContextMenuInteraction(delegate: self)
    private var scroll: UIScrollView? { hold.view as? UIScrollView }

    init(_ list: ChannelFingers) {
        self.list = list
        super.init(frame: .zero)
        hold.minimumPressDuration = Self.holds
        hold.allowedTouchTypes = [UITouch.TouchType.direct, .pencil].map { $0.rawValue as NSNumber }
        // The button of a mouse does nothing else here, so it needs no rest.
        pull.allowedTouchTypes = [UITouch.TouchType.indirectPointer.rawValue as NSNumber]
        pull.maximumNumberOfTouches = 1
        for gesture in [hold, pull] {
            gesture.delegate = self
            gesture.addTarget(self, action: #selector(changed))
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func show(_ list: ChannelFingers) {
        self.list = list
        guard let menu, let held = list.drag.held, !list.store.channels.contains(where: { $0.id == held }) else { return }
        Task { menu.close() }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        for gesture in [hold, pull] { gesture.view?.removeGestureRecognizer(gesture) }
        click.view?.removeInteraction(click)
        guard window != nil else { return giveUp() }
        var view = superview
        while let v = view, !(v is UIScrollView) { view = v.superview }
        for gesture in [hold, pull] { view?.addGestureRecognizer(gesture) }
        view?.addInteraction(click)
    }

    // MARK: What a finger does

    func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldReceive event: UIEvent) -> Bool {
        // Those open the menu.
        event.buttonMask != .secondary && !event.modifierFlags.contains(.control)
    }

    func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        // A touch that stops the list is no press, nor is one next to a finger that scrolls it.
        guard let scroll, !scroll.isDragging, !scroll.isDecelerating, row(at: touch.location(in: self)) != nil else { return false }
        if finger == nil { self.touch = touch }
        return true
    }

    @objc private func changed(_ gesture: UIGestureRecognizer) {
        if gesture.state == .began, finger == nil { return begin(gesture) }
        guard gesture === finger else { return }
        switch gesture.state {
        case .changed:
            guard case .rests(let row, let from) = step else { return }
            let now = gesture.location(in: window)
            if hypot(now.x - from.x, now.y - from.y) > Self.slip { take(row) }
        case .ended: letGo()
        default: finish()
        }
    }

    private func begin(_ gesture: UIGestureRecognizer) {
        let at = gesture.location(in: self), way = (gesture as? UIPanGestureRecognizer)?.translation(in: self) ?? .zero
        guard let row = row(at: CGPoint(x: at.x - way.x, y: at.y - way.y)) else { return }
        finger = gesture
        list.drag.isHolding = true
        if gesture === pull { return take(row) }

        step = .rests(row, from: gesture.location(in: window))
        list.drag.held = row.id
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        rest = Task {
            try? await Task.sleep(for: .seconds(Self.opens))
            if !Task.isCancelled { open(row) }
        }
    }

    /// The row under a finger, or the nearest, unless it is on a button of a heading.
    private func row(at finger: CGPoint) -> Channel? {
        let y = finger.y
        guard bounds.contains(finger),
              let id = list.places.min(by: { ChannelMoves.away(y, from: $0.value) < ChannelMoves.away(y, from: $1.value) })?.key,
              let row = list.store.channels.first(where: { $0.id == id }) else { return nil }
        return row.isCategory && finger.x >= list.drag.buttonsBegin ? nil : row
    }

    private func letGo() {
        switch step {
        case .rests(let row, _):
            open(row)
        case .drags(let row):
            guard let target = aim(row) else { break }
            let changes = list.store.channelMoves.changes(moving: row.id, to: target)
            if changes.isEmpty { break }
            Task { [store = list.store] in
                if let reason = await store.applyChannelOrder(changes) { store.errorText = reason }
            }
        case .idle: break
        }
        finish()
    }

    private func finish() {
        finger = nil
        step = .idle
        rest?.cancel()
        frames?.invalidate()
        frames = nil
        label?.removeFromSuperview()
        label = nil
        let drag = list.drag
        if menu == nil, drag.held != nil { drag.held = nil }
        if drag.dragged != nil { drag.dragged = nil }
        if drag.mark != nil { drag.mark = nil }
        // The row's button hears of the end about now, or later if the finger is still down.
        Task { [touch] in
            while let touch, touch.phase != .ended, touch.phase != .cancelled { try? await Task.sleep(for: .seconds(0.05)) }
            try? await Task.sleep(for: .seconds(0.1))
            drag.isHolding = false
        }
    }

    /// The list is going away.
    func giveUp() {
        menu?.close()
        finish()
    }

    // MARK: The menu

    private func open(_ row: Channel) {
        guard menu == nil, let window, let finger else { return }
        menu = HoldMenu(list.menu(row), at: finger.location(in: window), in: window) { [weak self] in
            guard let self else { return }
            menu = nil
            list.drag.held = nil
            if case .rests = step { step = .idle }
        }
    }

    /// The system's menu is for a right click only, and not for a finger or a button that rests.
    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
        guard hold.numberOfTouches == 0, pull.numberOfTouches == 0, let row = row(at: interaction.location(in: self)) else { return nil }
        let groups = list.menu(row)
        list.drag.held = row.id
        return UIContextMenuConfiguration(actionProvider: { _ in UIMenu(children: groups.map(\.menu)) })
    }

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, willEndFor configuration: UIContextMenuConfiguration,
                                animator: UIContextMenuInteractionAnimating?) {
        list.drag.held = nil
    }

    // MARK: Dragging

    private func take(_ row: Channel) {
        rest?.cancel()
        step = .drags(row)
        menu?.close()
        list.drag.held = nil
        list.drag.dragged = row.id
        let label = UIHostingConfiguration { DraggedChannel(channel: row) }.margins(.all, 0).makeContentView()
        label.isUserInteractionEnabled = false
        label.frame.size = label.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        window?.addSubview(label)
        self.label = label
        frames = CADisplayLink(target: self, selector: #selector(follow))
        frames?.add(to: .main, forMode: .common)
        follow()
    }

    /// Each frame: the list can move on, or change, under a finger that rests.
    @objc private func follow() {
        guard case .drags(let row) = step, let finger, let window, let label, let frames else { return }
        let place = finger.location(in: window), size = label.frame.size
        label.frame.origin = CGPoint(x: max(0, min(place.x - 24, window.bounds.maxX - size.width)), y: place.y - 56)
        scrollOn(finger, for: frames.targetTimestamp - frames.timestamp)
        aim(row)
    }

    private func scrollOn(_ finger: UIGestureRecognizer, for time: CFTimeInterval) {
        guard let scroll else { return }
        let inset = scroll.adjustedContentInset, seen = scroll.bounds.inset(by: inset), place = finger.location(in: scroll)
        guard seen.minX...seen.maxX ~= place.x else { return }
        let past = max(0, place.y - seen.maxY + Self.edge) - max(0, seen.minY + Self.edge - place.y)
        guard past != 0 else { return }
        let way = min(max(past / Self.edge, -1), 1) * Self.speed * time
        let last = max(scroll.contentSize.height + inset.bottom - scroll.bounds.height, -inset.top)
        scroll.contentOffset.y = min(max(scroll.contentOffset.y + way, -inset.top), last)
    }

    /// What letting go would do, and shows it.
    @discardableResult
    private func aim(_ row: Channel) -> ChannelMoves.Target? {
        guard let scroll, let finger else { return nil }
        let moves = list.store.channelMoves, places = list.places, y = finger.location(in: self).y
        let isInList = scroll.bounds.inset(by: scroll.adjustedContentInset).contains(finger.location(in: scroll))
        let target = isInList ? moves.spot(at: y, spans: places).flatMap { moves.target(moving: row.id, over: $0) } : nil
        let mark = target.flatMap { moves.mark(for: $0, spans: places) }
        if mark != list.drag.mark { list.drag.mark = mark }
        return target
    }
}

/// SwiftUI's buttons are at a touch from its first moment on, and would keep
/// ours from ever beginning. Only the list itself may, when it scrolls.
private final class Hold: UILongPressGestureRecognizer {
    override func canBePrevented(by other: UIGestureRecognizer) -> Bool {
        state == .possible && other === (view as? UIScrollView)?.panGestureRecognizer
    }
    override func canPrevent(_ other: UIGestureRecognizer) -> Bool { true }

    /// Later fingers don't count: its place would be the middle of them all.
    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        if state == .possible { super.touchesBegan(touches, with: event) } else { touches.forEach { ignore($0, for: event) } }
    }
}

private final class Pull: UIPanGestureRecognizer {
    override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }
    override func canPrevent(_ other: UIGestureRecognizer) -> Bool { true }
}

/// What is dragged, above the finger that hides the list under it.
private struct DraggedChannel: View {
    let channel: Channel

    var body: some View {
        Text(channel.name ?? "")
            .font(.zkSans(14, weight: .medium))
            .foregroundStyle(Theme.ink1)
            .lineLimit(1)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Theme.bg3, in: .rect(cornerRadius: Theme.rSM))
            .overlay { RoundedRectangle(cornerRadius: Theme.rSM).strokeBorder(Theme.accent.opacity(0.6)) }
            .frame(maxWidth: 220)
            .fixedSize()
    }
}

extension AppStore {
    var channelMoves: ChannelMoves {
        ChannelMoves(channels.filter { !$0.isThread }.map(ChannelMoves.Item.init), collapsed: collapsedCategories)
    }
}

extension ChannelMoves.Item {
    init(_ channel: Channel) {
        self.init(id: channel.id, isCategory: channel.isCategory, parentId: channel.parentId, position: channel.position ?? 0)
    }
}

/// A server's channel list.
extension [Channel] {
    func with(_ changes: [ChannelMoves.Change]) -> [Channel] {
        let changes = Dictionary(changes.map { ($0.id, $0) }) { $1 }
        return map { channel in
            guard let change = changes[channel.id] else { return channel }
            var channel = channel
            channel.position = change.position
            if change.moved {
                channel.restricted = lock(of: channel, in: change.parentId)
                channel.parentId = change.parentId
            }
            return channel
        }
    }

    /// Whether a channel shows a lock once it is in this category. Only the
    /// list as it is loaded says so: events go to everyone alike. One that
    /// comes from elsewhere has its new category's until then.
    func lock(of channel: Channel, in parentId: String?) -> Bool? {
        channel.parentId == parentId ? channel.restricted : first { $0.id == parentId }?.restricted
    }
}

/// A row or heading of the channel list, for people who may move it.
struct ChannelDragRow: ViewModifier {
    static let rows = "channelRows"

    let channel: Channel
    let drag: ChannelDrag

    func body(content: Content) -> some View {
        let dragged = drag.dragged != nil && (drag.dragged == channel.id || drag.dragged == channel.parentId)
        content
            .background {
                if let light {
                    RoundedRectangle(cornerRadius: Theme.rSM, style: .continuous)
                        .fill(light)
                        .padding(.top, channel.isCategory ? ChannelMoves.gap - 4 : 0)
                }
            }
            .opacity(dragged ? 0.35 : 1)
            .anchorPreference(key: ChannelPlaces.self, value: .bounds) { [channel.id: $0] }
    }

    /// Of a heading a channel would go under, and of a row that is held.
    private var light: Color? {
        if drag.mark == .heading(channel.id) { return Theme.accent.opacity(0.3) }
        return drag.held == channel.id ? Theme.bg3 : nil
    }
}

/// Where the dragged channel would go.
struct ChannelDropLine: View {
    let drag: ChannelDrag

    var body: some View {
        if case .line(let y) = drag.mark {
            Capsule()
                .fill(Theme.accent)
                .frame(height: 4)
                .padding(.horizontal, 8)
                .offset(y: y - 2)
                .allowsHitTesting(false)
        }
    }
}
