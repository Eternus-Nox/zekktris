import Observation
import SwiftUI
import UIKit

// The list of messages in a chat.
//
// It keeps two promises SwiftUI's own lists can't:
//
//  • No message on the screen moves unless the reader moves the list, or asked
//    to be taken somewhere (their own message, a quote, the down arrow), or is
//    at the end and something new arrives.
//  • No guessed height ever decides where a message stands. A lazy stack
//    guesses the rows it hasn't built, and everything below a guess moves
//    when the guess changes: an older page went in as 20,000 pt that were
//    really 8,000, and the chat slid under the reader's finger.
//
// So every row is measured before it gets its place, and the reader can scroll
// over exactly the rows that have one (ChatColumn). Older rows get places above
// and newer ones below, and neither moves what is already there.

// MARK: What the list is told

/// A row as the list draws it. Its view is only touched when this changes.
protocol ChatListRow: View, Equatable {
    associatedtype Above: Equatable
    /// What the row shows above the message itself: a date, "New messages",
    /// the author's name. When that comes or goes, the message stays where it
    /// is and the rows above it give way.
    var above: Above { get }
}

/// A loaded message, as far as the list has to know it.
struct ChatListItem: Equatable {
    let id: String
    /// The placeholder this row was, until the server confirmed the message.
    var placeholder: String?
    /// Somebody else's: counted on the down arrow if it arrives out of sight.
    var incoming = false
    /// The reader's own, sent from this device: it takes them to the end.
    var sentHere = false
}

/// A row the reader asked to be taken to.
struct ChatListJump: Equatable {
    let id: String
    /// In the middle of the screen; otherwise at its top.
    var centered = false
}

/// Where a reader was when their list was taken away (the app locked, a page
/// took its place on an iPad), so that the next one begins there.
enum ChatListSpot: Equatable {
    case end
    /// This row, this far below the screen's upper edge.
    case row(String, CGFloat)
}

/// The chat as of one pass.
struct ChatListState: Equatable {
    /// Oldest first.
    var items: [ChatListItem] = []
    /// The row an open begins at ("New messages"). None: at the end.
    var opensAt: String?
    /// The reader was here before.
    var spot: ChatListSpot?
    /// Rows this device remembered. The server's are on their way, and where
    /// the open begins is chosen again when they come.
    var remembered = false
    /// The rows stop short of the newest message (a window around an old one).
    var gapped = false
    /// The rows were replaced by the newest ones each time this changes.
    var present = 0
    var jump: ChatListJump?
    var hasOlder = false
    /// A page or a window is on its way.
    var loading = false
    /// The room under the newest row.
    var roomBelow: CGFloat = 15
}

/// Where the reader is.
struct ChatListPlace: Equatable {
    var atEnd = true
    /// How many messages arrived below the screen.
    var below = 0
}

/// What the list asks of the page around it.
struct ChatListCalls {
    var place: (ChatListPlace) -> Void = { _ in }
    /// The jump was made (or its row isn't there).
    var jumped: (ChatListJump) -> Void = { _ in }
    /// Where the list stands now, for one that takes its place.
    var stands: (ChatListSpot) -> Void = { _ in }
    /// Whether rows went in; nil if it couldn't be asked for now.
    var older: () async -> Bool? = { nil }
    var newer: () async -> Bool? = { nil }
}

/// The page's hand on its list.
@MainActor
final class ChatListHandle {
    fileprivate(set) var goToEnd: () -> Void = {}
    fileprivate(set) var state: () -> String = { "no list" }
    /// Notes for the diagnostics overlay, while it is on.
    var log: ((String) -> Void)?
}

struct ChatList<Row: ChatListRow>: UIViewControllerRepresentable {
    /// nil: the rows aren't this chat's any more. The list keeps what it shows.
    let state: ChatListState?
    let calls: ChatListCalls
    let handle: ChatListHandle
    /// The spinner above the oldest row.
    let tint: Color
    /// The `n`th row, for this state.
    let row: (Int) -> Row

    func makeUIViewController(context: Context) -> ChatListController<Row> {
        ChatListController(handle: handle)
    }

    func updateUIViewController(_ list: ChatListController<Row>, context: Context) {
        list.tint = UIColor(tint)
        if let state { list.show(state, calls: calls, row: row) }
    }

    static func dismantleUIViewController(_ list: ChatListController<Row>, coordinator: ()) {
        list.close()
    }
}

// MARK: The list

final class ChatListController<Row: ChatListRow>: UIViewController, UIScrollViewDelegate, UIScrollViewAccessibilityDelegate {
    /// Whatever decides where the list stands. Only the reader's own hand
    /// leaves the offset alone; everything else is worked out anew on every
    /// pass, so rows, keyboard and composer can change under it.
    private enum Hold: Equatable {
        /// The end of the chat stays this far below the screen's lower edge.
        case end(CGFloat)
        /// The start stays this far above its upper edge.
        case start(CGFloat)
        /// This row stays this far below its upper edge.
        case row(String, CGFloat)
        case reader
    }

    /// Where to go in the next pass, once the rows there are measured.
    private enum Wish {
        case end(animated: Bool)
        case start
        case row(ChatListJump)
    }

    /// A move of our own, towards the edge the hold is measured from (or the
    /// row that stood at that edge, once older ones have come in above it).
    private struct Trip {
        let from: CGFloat
        let lasts: CFTimeInterval = 0.2
        private var gone: CFTimeInterval = 0
        private var frameAt: CFTimeInterval?

        init(from: CGFloat) { self.from = from }

        /// One frame further; how much of the way is done. A frame that came
        /// late (the rows there had to be made first) counts as two and no
        /// more: the reader sees the way, not only its end.
        mutating func step(at now: CFTimeInterval) -> Double {
            gone += min(now - (frameAt ?? now - 1 / 60), 1 / 30)
            frameAt = now
            return min(1, gone / lasts)
        }
    }

    /// Up to here from the end the reader counts as being there: the down
    /// arrow is away, and what arrives is followed.
    static var nearEnd: CGFloat { 18 }
    /// Rows are made and measured this many screens before they can be seen…
    private let reach: CGFloat = 1.5
    /// …and go once they are this many screens away.
    private let farAway: CGFloat = 3
    /// Where on the canvas the first row to get a place stands. Rows go up from
    /// there, and none must come above the zero line: VoiceOver's scrolling
    /// breaks there.
    private let origin: CGFloat = 1_000_000
    /// The room above the oldest row, without and with a spinner in it.
    private let roomAbove: CGFloat = 8
    private let roomForSpinner: CGFloat = 46

    let scroll = ChatScrollView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    /// Shows how far up the reader is, while the list moves.
    private let bar = UIView()
    var tint: UIColor? { didSet { if tint != oldValue { spinner.color = tint } } }
    private let handle: ChatListHandle
    private var state = ChatListState()
    private var calls = ChatListCalls()
    private var makeRow: ((Int) -> Row)?

    private(set) var column = ChatColumn()
    private(set) var hosts: [String: ChatRowHost<Row>] = [:]
    private var width: CGFloat = 0
    private var height: CGFloat = 0

    private var hold = Hold.end(0)
    private var wish: Wish?
    private var trip: Trip?
    /// The offset as the last pass, or the reader, left it.
    private var standing: CGFloat = 0
    /// The rows of this open have been shown.
    private var landed = false
    private var landedAt: CFTimeInterval = 0
    /// The row it began at, if not at the end.
    private var openedAt: String?
    /// Still as it opened: the reader neither moved the list nor was taken
    /// anywhere since.
    private var untouched = false
    /// The reader scrolled since they were last taken somewhere.
    private var readerMoved = false
    private var movedAt: CFTimeInterval = 0
    private var movingUp = true
    /// See `mark`: the row of the last change of the width, and the offset
    /// then.
    private var marked: (id: String, offset: CGFloat)?
    /// The offset and the rows' edges after the last pass, and how far the
    /// list was moved until this one.
    private var passedAt: CGFloat = 0
    private var passed: (top: CGFloat, end: CGFloat) = (0, 0)
    private var pace: CGFloat = 0
    /// Where the push of the finger will end.
    private var headingFor: CGFloat?
    /// The row under the finger, or where one was last. The list has moved
    /// without it if there is none.
    private var touched: String?
    /// The reader moved the list, and it hasn't come to rest yet.
    private var restless = false
    /// Something arrived while the reader, at the end, had a finger on the
    /// list (or the finger stopped the way there): where the end was then, how
    /// far down they had pulled the list, and what came. Once they let go they
    /// are taken along, unless they went on by themselves.
    private var arrivedInHand: (end: CGFloat, pulledTo: CGFloat, news: [String])?
    /// What arrived below the screen since the reader was at the end.
    private var news: Set<String> = []
    private var reported: ChatListPlace?
    private var jumpDone: ChatListJump?

    /// The oldest (newest) row a page was asked for in front of (behind).
    private var askedOlder: String?
    private var askedNewer: String?
    private var asking = false
    private var askAgainAfter: CFTimeInterval = 0
    private var spot: ChatListSpot?
    private var wishedAt: CFTimeInterval = 0
    /// Since when the row they were taken to is held, and whether it was put
    /// in the middle of the screen.
    private var heldSince: CFTimeInterval = 0
    private var heldInTheMiddle = false
    /// For the diagnostics: where the rows stood on the screen after the last
    /// pass, and how far the reader has moved them since.
    private var stood: [String: (top: CGFloat, end: CGFloat)] = [:]
    private var stoodAtEdge = false
    private var movedByReader: CGFloat = 0
    private var movedByItself = 0

    private var writing = false
    private var arranging = false
    private var clock: ChatListClock?

    init(handle: ChatListHandle) {
        self.handle = handle
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("made in code only") }

    override func loadView() {
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.alwaysBounceVertical = true
        // The scroll view's own bar would show how far the rows with places
        // go, and run the wrong way whenever more of them get one.
        scroll.showsVerticalScrollIndicator = false
        bar.backgroundColor = UIColor.white.withAlphaComponent(0.35)
        bar.layer.cornerRadius = 1.5
        bar.layer.zPosition = 1
        bar.isUserInteractionEnabled = false
        bar.alpha = 0
        // As ever: the keyboard stays until the message is sent.
        scroll.keyboardDismissMode = .none
        scroll.backgroundColor = .clear
        scroll.delegate = self
        scroll.onLayout = { [weak self] in self?.arrange() }
        scroll.onTouch = { [weak self] y in
            guard let self else { return }
            touched = column.number(at: y).flatMap(column.place(at:))?.id
        }
        spinner.hidesWhenStopped = true
        scroll.addSubview(spinner)
        scroll.addSubview(bar)
        view = scroll
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        clock = ChatListClock { [weak self] in self?.tick() }
        handle.goToEnd = { [weak self] in self?.go(.end(animated: true)) }
        handle.state = { [weak self] in self?.description() ?? "no list" }
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (list: Self, _) in
            // Another text size: no height holds any more.
            list.width = 0
            list.scroll.setNeedsLayout()
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        // A move that was under way when the page went ends now.
        scroll.setNeedsLayout()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        clock?.stop()
    }

    // MARK: What changed

    func show(_ new: ChatListState, calls: ChatListCalls, row: @escaping (Int) -> Row) {
        let old = state
        state = new
        self.calls = calls
        makeRow = row
        loadViewIfNeeded()

        let shown = landed
        if old.items != new.items { takeRows(from: old) }
        if shown, landed, new.present != old.present {
            // The rows are others: what the reader saw is gone.
            note("the newest rows")
            go(.end(animated: false))
        }
        if let jump = new.jump, jump != jumpDone {
            jumpDone = jump
            if column.number(of: jump.id) != nil { go(.row(jump)) }
            DispatchQueue.main.async { calls.jumped(jump) }
        } else if new.jump == nil {
            jumpDone = nil
        }
        if untouched, !inHand, new.opensAt != old.opensAt || new.items != old.items, new.jump == nil, old.remembered || settling {
            // The server's rows took the place of the remembered ones, or more
            // came right behind them: the reader still is where "New messages"
            // begins. (Where they opened, if there was something new already:
            // the page counts that row back from the newest message, so it
            // would move on with each one that comes.)
            if openedAt.flatMap(column.number(of:)) == nil { openedAt = new.opensAt }
            if let id = openedAt, column.number(of: id) != nil { ask(for: .row(ChatListJump(id: id))) }
        }
        for (id, host) in hosts {
            guard let number = column.number(of: id) else { continue }
            host.show(row(number))
        }
        scroll.setNeedsLayout()
    }

    /// Soon after an open: what comes now is no news.
    private var settling: Bool { untouched && CACurrentMediaTime() - landedAt < 1.5 }

    private func takeRows(from old: ChatListState) {
        let items = state.items
        guard landed, !items.isEmpty else {
            _ = column.setRows(items.map(\.id), keeping: [])
            removeHosts { _ in true }
            landed = !items.isEmpty
            if landed { land() }
            return
        }
        var renamed: [String: String] = [:]
        for item in items {
            if let was = item.placeholder, was != item.id,
               column.number(of: was) != nil, column.number(of: item.id) == nil {
                renamed[was] = item.id
            }
        }
        // The rows on the screen, the one that stays still first. (One that has
        // just been sent comes last: it may move to the end of the chat, and
        // nobody goes along.)
        let offset = scroll.contentOffset.y
        let shown = column.numbers(from: offset, to: offset + height)
        let middle = column.still(from: offset, to: offset + height) ?? shown.lowerBound
        let keeping = ([stillRow ?? middle] + Array(middle..<max(middle, shown.upperBound))
            + Array(shown.lowerBound..<max(middle, shown.lowerBound)).reversed())
            .compactMap { column.place(at: $0)?.id }
        let steady = keeping.filter { renamed[$0] == nil } + keeping.filter { renamed[$0] != nil }
        let top = column.place(at: shown.lowerBound)
        let before = column.ids.map { renamed[$0] ?? $0 }
        let wasAtEnd = isAtEnd
        let endBefore = end

        let kept = column.setRows(items.map(\.id), renamed: renamed, keeping: steady)
        news = news.filter { column.number(of: $0) != nil }
        for (was, id) in renamed {
            guard let host = hosts.removeValue(forKey: was) else { continue }
            hosts[id] = host
            if case .row(was, let lead) = hold { hold = .row(id, lead) }
        }
        removeHosts { column.number(of: $0) == nil }
        if case .row(let id, _) = hold, column.number(of: id) == nil { hold = .reader }
        if case .start = hold, let first = old.items.first?.id, let place = column.place(of: first),
           column.number(of: first) != 0 {
            // Older rows came on the way to the beginning. It ends where they
            // set out for.
            let left = trip == nil ? 0 : offset - (place.y - roomAbove)
            hold = .row(first, roomAbove - left)
            trip = trip == nil ? nil : Trip(from: left)
        }
        if !kept, case .reader = hold {
            // Nothing the reader saw is left. The next newer message takes
            // the place of the first one (or of what showed of it); if there
            // is none, the end does.
            if let top, let next = before[shown.lowerBound...].first(where: { column.number(of: $0) != nil }) {
                column.start(with: next, at: max(top.y, offset), height: measured(next))
            } else {
                hold = .end(0)
            }
            note("nothing on the screen is left")
        }

        // What came in after rows that were there before. (Not after a text
        // that failed: it stood where it was written, or stands where its
        // message does if that has turned up. What the reader has yet to load
        // of the time after that goes in below it.)
        let known = Set(before)
        let sent = Set(old.items.lazy.filter { $0.id != $0.placeholder }.map(\.id))
        let first = items.firstIndex { sent.contains($0.id) }
            ?? items.firstIndex { known.contains($0.id) } ?? items.count
        let arrived = items[first...].filter { !known.contains($0.id) }
        note("rows \(old.items.count)→\(items.count): \(first) above, \(arrived.count) arrived, \(before.count + first + arrived.count - items.count) gone")
        guard !arrived.isEmpty else { return }
        // (In a window around an old message only the placeholder of a send is
        // news: everything else is its next page.)
        if arrived.contains(where: { $0.sentHere && (!old.gapped || $0.id == $0.placeholder) }) {
            go(.end(animated: true))
        } else if old.gapped {
            // The next page of a window around an old message: nobody is
            // taken along to its end.
            if case .end = hold { hold = .reader }
        } else if !wasAtEnd {
            // (What the server's rows add to the remembered ones was there
            // before this chat was opened.)
            if !settling, !(old.remembered && untouched) { news.formUnion(arrived.lazy.filter(\.incoming).map(\.id)) }
        } else if inHand {
            let new = arrived.filter(\.incoming).map(\.id)
            let before = arrivedInHand ?? (endBefore, max(endBefore, offset), [])
            arrivedInHand = (before.end, before.pulledTo, before.news + new)
            hold = .reader
        } else {
            ask(for: .end(animated: !settling && !old.remembered))
        }
    }

    /// The first rows of this open: where the reader was, at "New messages",
    /// or at the end.
    private func land() {
        landedAt = CACurrentMediaTime()
        untouched = state.spot == nil       // (else it is only shown anew)
        readerMoved = false
        news = []
        askedOlder = nil
        askedNewer = nil
        openedAt = nil
        letGo()
        wish = nil
        hold = .end(0)
        if case .row(let id, let lead) = state.spot, column.number(of: id) != nil {
            hold = .row(id, lead)
        } else if untouched, let id = state.opensAt, column.number(of: id) != nil {
            openedAt = id
            ask(for: .row(ChatListJump(id: id)))
        }
        note("opened with \(state.items.count) rows")
    }

    /// The list goes. Whatever plays or loads in its rows ends here.
    func close() {
        clock?.stop()
        removeHosts { _ in true }
        landed = false
    }

    private func ask(for wish: Wish) {
        self.wish = wish
        wishedAt = CACurrentMediaTime()
    }

    /// Take the reader somewhere, whatever the list is doing.
    private func go(_ wish: Wish) {
        letGo()
        ask(for: wish)
        untouched = false
        readerMoved = false
        if case .end = wish { news = [] }
        scroll.setNeedsLayout()
    }

    /// End the finger's or the momentum's hold on the list.
    private func letGo() {
        write {
            if inHand {
                scroll.panGestureRecognizer.isEnabled = false
                scroll.panGestureRecognizer.isEnabled = true
            }
            scroll.setContentOffset(scroll.contentOffset, animated: false)
        }
        trip = nil
        arrivedInHand = nil
        restless = false
        headingFor = nil
    }

    /// A finger is on the list, or its push still moves it.
    private var inHand: Bool { scroll.isTracking || scroll.isDragging || scroll.isDecelerating }

    // MARK: Where the edges are

    /// The offset at the end of the chat, and at its start, as far as rows
    /// have places. A chat shorter than the screen sits at the bottom.
    private var end: CGFloat {
        column.end + (column.reachesNewest ? state.roomBelow : ChatColumn.gap) - height
    }
    private var start: CGFloat {
        min(end, column.top - (column.reachesOldest ? (state.hasOlder ? roomForSpinner : roomAbove) : ChatColumn.gap))
    }

    private var isAtEnd: Bool {
        switch wish {
        case .end?: return true
        case .start?, .row?: return false
        case nil: break
        }
        if case .end = hold { return true }
        if let arrivedInHand { return scroll.contentOffset.y >= arrivedInHand.end - Self.nearEnd }
        return column.reachesNewest && end - scroll.contentOffset.y <= Self.nearEnd
    }

    /// The offset the hold asks for.
    private var wanted: CGFloat {
        var y: CGFloat
        switch hold {
        case .end(let away): y = end - away
        case .start(let away): y = start + away
        case .row(let id, let lead): y = (column.place(of: id)?.y ?? 0) - lead
        case .reader: return scroll.contentOffset.y
        }
        if trip != nil { return y }
        if column.reachesNewest { y = min(y, end) }
        if column.reachesOldest { y = max(y, start) }
        return y
    }

    // MARK: One pass

    private func arrange() {
        let size = scroll.bounds.size
        guard landed, !arranging, size.width > 0, size.height > 0 else { return }
        arranging = true
        defer { arranging = false }

        let resized = height != 0 && height != size.height
        if resized { note("height \(Int(height))→\(Int(size.height))") }
        if case .row = hold, trip == nil, column.reachesNewest, end - standing <= Self.nearEnd,
           resized || CACurrentMediaTime() - heldSince > 1.5 {
            // They were taken to a message near the end and have the end in
            // view as well. Whoever opens the keyboard now, or reacts to the
            // last message after a while, wants to see what is down there.
            hold = .end(max(0, end - standing))
        }
        // Whoever opens the keyboard at the end stays there, also while the
        // list glides its last points or springs back: UIKit would take it to
        // where the end was.
        if resized, size.height < height, case .reader = hold, scroll.isDecelerating, !scroll.isTracking, isAtEnd {
            letGo()
            hold = .end(0)
        }
        if resized, size.height < height, case .end = hold { untouched = false }
        if case .reader = hold, resized, !inHand {
            // UIKit's own idea of what another height calls for.
            if scroll.contentOffset.y != standing { write { scroll.contentOffset.y = standing } }
            // (They let go at the end only a moment ago.)
            if arrivedInHand == nil, column.reachesNewest, abs(end - standing) <= Self.nearEnd { hold = .end(end - standing) }
        }
        let pulled = resized ? max(0, scroll.contentOffset.y - end) : 0
        height = size.height
        if width != size.width { UIView.performWithoutAnimation { takeWidth(size.width) } }

        // How far the list went since the last pass.
        pace = abs(scroll.contentOffset.y - passedAt)
        // A row takes some milliseconds to make, and a frame has eight.
        let time = inHand || trip != nil ? 0.0015 : 0.006
        var done = true
        // (Rows made or resized inside the keyboard's animation would fly in.)
        UIView.performWithoutAnimation {
            takeNewHeights()
            closeUp()
            let known = !column.places.isEmpty
            if !known { root() }
            if let wish {
                self.wish = nil
                grant(wish, known: known)
            }
            fillScreen()
            // (Is there an end only now, and is it too high up?)
            if closeUp() { fillScreen() }
            done = fillReach(until: CACurrentMediaTime() + time)
        }

        // Everything is worked out: now the scroll view hears of it.
        if column.top < height {
            // (After some ten thousand messages.)
            column.shift(by: origin)
            write { scroll.contentOffset.y += origin }
        }
        setRange()
        if case .reader = hold {
            if resized, scroll.contentOffset.y > end + pulled {
                // The keyboard or the composer went down, and there is no row
                // left to fill the room: the end comes down with them (this
                // pass runs inside their animation), finger or not.
                moveTo(end + pulled)
                stood = [:]
            }
            if !inHand, !restless { settle() }
        } else {
            moveTo(wanted)
            if trip == nil { leaveBe() }
        }
        placeHosts()
        placeBar()
        standing = scroll.contentOffset.y
        passedAt = standing
        passed = (column.top, column.end)

        if !done || trip != nil || restless || arrivedInHand != nil { clock?.run() }
        askForPages()
        report()
        remember()
        watch()
    }

    /// The reader is where they were taken. What holds them there mustn't pull
    /// at the list again when older rows come in above.
    private func leaveBe() {
        let y = scroll.contentOffset.y
        switch hold {
        case .start:
            // From here on it is theirs, and what is older than this may load.
            hold = .reader
            readerMoved = true
            stood = [:]
        case .row(let id, let lead):
            // The beginning of what is loaded was in the way, or the end of a
            // window around an old message: then this is where the row stands.
            if let place = column.place(of: id),
               y > place.y - lead + 0.5 || state.gapped && y < place.y - lead - 0.5 { hold = .row(id, place.y - y) }
        default: break
        }
    }

    /// The first row to get a place; the others line up with it.
    private func root() {
        guard let newest = column.ids.last else { return }
        var id = newest
        switch hold {
        case .row(let held, _) where column.number(of: held) != nil: id = held
        case .start: id = column.ids.first ?? newest
        case .reader: hold = .end(0)
        default: break
        }
        column.start(with: id, at: origin, height: measured(id))
    }

    /// Set out for where the reader asked to go. From more than a screen away
    /// the list goes to within a screen of it at once: the rows in between
    /// aren't worth measuring for a trip of a fifth of a second. (`known`: is
    /// there anything on the screen to set out from?)
    private func grant(_ wish: Wish, known: Bool) {
        defer {
            note("off to \(whereabouts)")
            stood = [:]
        }
        let still = UIAccessibility.isReduceMotionEnabled || !known
        switch wish {
        case .end(let animated):
            let from = scroll.contentOffset.y
            var new: CGFloat = 0
            while new < height, let id = column.nextBelow {
                let height = measured(id)
                new += height
                column.addBelow(height: height)
            }
            var away = end - from
            if !column.reachesNewest, let newest = column.ids.last {
                column.start(with: newest, at: origin, height: measured(newest))
                away = height
            }
            // (Covered by a page or behind the lock, it waited: no trip then.)
            guard animated, !still, CACurrentMediaTime() - wishedAt < 0.3 else {
                hold = .end(0)
                return
            }
            // (From far beyond the end there is no way to show.)
            begin(.end(away < -height ? 0 : min(away, height)))
        case .start:
            var away = height
            if column.reachesOldest {
                away = scroll.contentOffset.y - start
            } else if let oldest = column.ids.first {
                column.start(with: oldest, at: origin, height: measured(oldest))
            }
            begin(.start(still ? 0 : min(away, height)))
        case .row(let jump):
            // (Rows can go between the wish and this pass.)
            guard column.number(of: jump.id) != nil else { return }
            if column.place(of: jump.id) == nil {
                column.start(with: jump.id, at: origin, height: measured(jump.id))
            }
            let tall = column.height(of: jump.id) ?? 0
            trip = nil
            hold = .row(jump.id, jump.centered && tall < height ? (height - tall) / 2 : 0)
            heldSince = CACurrentMediaTime()
            heldInTheMiddle = jump.centered
        }
    }

    private func begin(_ hold: Hold) {
        self.hold = hold
        switch hold {
        case .end(let away), .start(let away):
            trip = abs(away) < 0.5 ? nil : Trip(from: away)
        default:
            trip = nil
        }
    }

    /// The row that doesn't move when others change their height. None at the
    /// end: there everything gives way upwards.
    private var stillRow: Int? {
        switch hold {
        case .end: return nil
        case .start: return 0
        case .row(let id, _): return column.number(of: id)
        case .reader:
            if scroll.isTracking, let number = touched.flatMap(column.number(of:)), column.place(at: number) != nil { return number }
            let offset = scroll.contentOffset.y
            // Where the chat begins, the beginning stays, as the end does.
            if column.reachesOldest, !state.hasOlder, offset - start <= Self.nearEnd { return 0 }
            return column.still(from: offset, to: offset + height)
        }
    }

    /// Rows went or shrank since the last pass, and that left room beyond the
    /// first or the last one where there was none: then the rows on that side
    /// stay where they are, and the others close up.
    @discardableResult
    private func closeUp() -> Bool {
        guard case .reader = hold else { return false }
        let y = scroll.contentOffset.y
        // Where the edges would be if nothing had gone. Whoever has pulled the
        // list beyond one of them stays that much beyond it.
        let lower = end + passed.end - column.end
        let upper = start + passed.top - column.top
        let gap: CGFloat
        if column.reachesNewest, y > end + 0.5, lower > end + 0.5 {
            gap = min(y, lower) - end
        } else if column.reachesOldest, y < start - 0.5, upper < start - 0.5 {
            gap = max(y, upper) - start
        } else {
            return false
        }
        column.shift(by: gap)
        note("closed up \(Int(gap))")
        return true
    }

    /// Rows whose content changed since the last pass.
    private func takeNewHeights() {
        guard hosts.values.contains(where: \.changed) else { return }
        let before = (hold: hold, end: end, atEnd: isAtEnd)
        let held = inHand && trip == nil
        if held { hold = .reader }
        defer {
            // What grows at the end under a finger is like a message that
            // comes: nothing moves until they let go, and then they go along.
            if held, before.atEnd {
                if end > before.end + 0.5 {
                    arrivedInHand = arrivedInHand ?? (before.end, max(before.end, scroll.contentOffset.y), [])
                } else if case .end = before.hold {
                    hold = before.hold
                }
            }
        }
        let usual = stillRow
        var told: [String] = []
        for (id, host) in hosts where host.changed {
            let onlyAbove = host.aboveChanged
            let new = host.height(for: width)
            guard let number = column.number(of: id), let old = column.height(of: id), old != new else { continue }
            // The reader's own tap did this, most likely (a reaction): what
            // they touched doesn't run from their finger.
            var still = hold == .reader && id == touched ? number : usual
            let y = column.place(at: number)?.y
            let top = scroll.contentOffset.y
            if number == still, let y {
                // The still row itself. If it is its date or name that came or
                // went, the message keeps its place, not the row's upper edge.
                // And a long one that begins above the screen and shrinks
                // keeps its lower edge, if that leaves more of the screen as
                // it was.
                if onlyAbove ? number > 0 : y < top && new < old && y + new - top < top + height - y - old {
                    still = number + 1
                }
            }
            column.resize(id, to: new, still: still)
            if handle.log != nil, let y, y + old > top, y < top + height {
                told.append("…\(id.suffix(4)) \(Int(old))→\(Int(new))")
            }
            if case .row(id, var lead) = hold, let y, let now = column.place(at: number)?.y {
                lead += now - y
                // (The photo they were taken to has only now got its size: it
                // grows around its middle.)
                if heldInTheMiddle, !onlyAbove, CACurrentMediaTime() - heldSince < 5 {
                    lead = max(0, lead - (new - old) / 2)
                    stood = [:]
                }
                hold = .row(id, lead)
                if trip != nil { trip = Trip(from: roomAbove - lead) }
            }
        }
        if !told.isEmpty { note("heights: " + told.joined(separator: ", ")) }
    }

    /// Another width: every height is another. The row that shows where the
    /// reader is goes on standing where it stands.
    private func takeWidth(_ new: CGFloat) {
        width = new
        let still: ChatColumn.Place?
        switch hold {
        case .end: still = nil
        case .start: still = column.place(at: 0)
        case .row, .reader: still = mark
        }
        marked = still.map { ($0.id, scroll.contentOffset.y) }
        stood = [:]
        column.forgetHeights()
        for host in hosts.values { host.forgetHeight() }
        guard let still else { return }
        column.start(with: still.id, at: still.y, height: measured(still.id))
    }

    /// The row that says where the reader is: the one they were taken to, or
    /// the topmost that begins on the screen (after a turn it may be only half
    /// as high). As long as they don't move the list it stays the same one:
    /// at another width another row may be the topmost, and turned back the
    /// chat would stand elsewhere than before.
    private var mark: ChatColumn.Place? {
        let y = scroll.contentOffset.y
        if case .row(let id, _) = hold { return column.place(of: id) }
        if let marked, marked.offset == y, let place = column.place(of: marked.id),
           place.end > y, place.y < y + height { return place }
        return column.topmost(from: y, to: y + height).flatMap(column.place(at:))
    }

    /// Measure and make every row the screen shows. Under the reader's hand
    /// also those the next few frames will show: where the rows with places
    /// end, a scroll view brakes.
    private func fillScreen() {
        let ahead = inHand ? max(height / 4, min(2 * pace, height)) : 0
        let above = movingUp ? ahead : 0
        let under = movingUp ? 0 : ahead
        var again = true
        while again {
            again = false
            while column.end < wanted + height + under, let id = column.nextBelow {
                column.addBelow(height: measured(id))
                again = true
            }
            while column.top > wanted - above, let id = column.nextAbove {
                column.addAbove(height: measured(id))
                again = true
            }
            let top = wanted
            for number in column.numbers(from: top - above, to: top + height + under) {
                if make(number) { again = true }
            }
        }
    }

    /// The rows the reader may see next, as many as this frame has time for.
    private func fillReach(until deadline: CFTimeInterval) -> Bool {
        let top = wanted
        let from = top - reach * height
        let to = top + (1 + reach) * height
        func above() -> Bool {
            var number = column.numbers(from: top, to: top + height).lowerBound - 1
            while let place = column.place(at: number), place.end > from {
                if hosts[place.id] == nil { make(number); return true }
                number -= 1
            }
            guard column.top > from, let id = column.nextAbove else { return false }
            column.addAbove(height: measured(id))
            return true
        }
        func under() -> Bool {
            var number = column.numbers(from: top, to: top + height).upperBound
            while let place = column.place(at: number), place.y < to {
                if hosts[place.id] == nil { make(number); return true }
                number += 1
            }
            guard column.end < to, let id = column.nextBelow else { return false }
            column.addBelow(height: measured(id))
            return true
        }
        while CACurrentMediaTime() < deadline {
            guard movingUp ? above() || under() : under() || above() else { return true }
        }
        return false
    }

    /// Tell the scroll view how far it goes.
    ///
    /// Not while the reader pulls it past an end, or it springs back from
    /// there, or would find itself beyond an end that has come nearer: it
    /// would forget the pull, and the rows would jump by it. What is new shows
    /// in the gap all the same, and the range follows once they let go.
    private func setRange(letGo: Bool = false) {
        let size = CGSize(width: width, height: end + height)
        let start = start
        guard scroll.contentSize != size || scroll.contentInset.top != -start else { return }
        let stands = scroll.contentOffset.y
        var reading = false
        if case .reader = hold { reading = true }
        if reading, inHand, !letGo {
            let upper = max(start, -scroll.contentInset.top)
            let lower = min(end, scroll.contentSize.height - height)
            if stands < upper - 0.4 || stands > lower + 0.4 { return }
        }
        write {
            if scroll.contentSize != size { scroll.contentSize = size }
            if scroll.contentInset.top != -start { scroll.contentInset.top = -start }
            // It brings itself back into its range at once; how and when that
            // happens is for this list to say.
            if reading, scroll.contentOffset.y != stands { scroll.contentOffset.y = stands }
        }
    }

    private func moveTo(_ y: CGFloat) {
        guard abs(scroll.contentOffset.y - y) > 0.01 else { return }
        write { scroll.contentOffset.y = y }
    }

    private func placeHosts() {
        let top = scroll.contentOffset.y
        let keepAll = presentedViewController != nil
        removeHosts { id in
            guard !keepAll, let kept = hosts[id]?.kept, kept < .infinity else { return false }
            guard let place = column.place(of: id) else { return true }
            let far = max(farAway, kept) * height
            return place.end < top - far || place.y > top + height + far
        }
        UIView.performWithoutAnimation {
            for (id, host) in hosts {
                // Without a place only for as long as it is kept for what it
                // plays or loads.
                let place = column.place(of: id)
                host.view.isHidden = place == nil
                guard let place else { continue }
                let frame = CGRect(x: 0, y: place.y, width: width, height: place.height)
                if host.view.frame != frame { host.view.frame = frame }
                host.isSeen(place.end > top && place.y < top + height)
            }
            let waits = state.hasOlder && column.reachesOldest
            spinner.center = CGPoint(x: width / 2, y: column.top - roomForSpinner + roomAbove + 18)
            if waits != spinner.isAnimating { waits ? spinner.startAnimating() : spinner.stopAnimating() }
        }
    }

    /// The bar at the right edge, while the reader's hand or its push moves
    /// the list.
    private func placeBar() {
        let (top, bottom) = whole
        let all = bottom - top
        let shows = restless && all > height + 1
        if all > height + 1 {
            let room = height - 6
            let length = max(36, room * height / all)
            let y = scroll.contentOffset.y
            let part = min(1, max(0, (y - top) / (all - height)))
            UIView.performWithoutAnimation {
                bar.frame = CGRect(x: width - 6, y: y + 3 + part * (room - length), width: 3, height: length)
            }
        }
        guard shows != (bar.alpha > 0) else { return }
        if shows {
            bar.layer.removeAllAnimations()
            bar.alpha = 1
        } else {
            UIView.animate(withDuration: 0.3, delay: 0.4, options: .allowUserInteraction) { self.bar.alpha = 0 }
        }
    }

    // MARK: Rows

    /// The height of a row at this width, from its own view.
    private func measured(_ id: String) -> CGFloat {
        if let host = hosts[id] { return host.height(for: width) }
        guard let number = column.number(of: id), let row = makeRow?(number) else { return 0 }
        let host = ChatRowHost(row: row) { [weak self] in self?.scroll.setNeedsLayout() }
        hosts[id] = host
        addChild(host.controller)
        scroll.addSubview(host.view)
        host.controller.didMove(toParent: self)
        return host.height(for: width)
    }

    /// See to it that a placed row has its view. True if that showed it to
    /// have another height than it had when it was last here.
    @discardableResult
    private func make(_ number: Int) -> Bool {
        guard let place = column.place(at: number), hosts[place.id] == nil else { return false }
        let still = stillRow
        let height = measured(place.id)
        guard height != place.height else { return false }
        column.resize(place.id, to: height, still: still)
        return true
    }

    private func removeHosts(where gone: (String) -> Bool) {
        for id in hosts.keys.filter(gone) {
            guard let host = hosts.removeValue(forKey: id) else { continue }
            host.controller.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.controller.removeFromParent()
        }
    }

    // MARK: The reader

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        // Every move that isn't ours is the reader's: a finger, its push, a
        // pointer, the keyboard, VoiceOver.
        guard !writing, !arranging, landed else { return }
        if scroll.bounds.height != height, !inHand { return }
        let y = scroll.contentOffset.y
        guard y != standing else { return }
        movingUp = y < standing
        movedByReader += y - standing
        standing = y
        trip = nil
        hold = .reader
        if !scroll.isTracking { touched = nil }
        untouched = false
        readerMoved = true
        restless = true
        movedAt = CACurrentMediaTime()
        if let arrived = arrivedInHand, y > arrived.pulledTo,
           y > arrived.pulledTo + Self.nearEnd || column.reachesNewest && end - y <= Self.nearEnd {
            // They go down to it by themselves: from here on the list stays
            // where they leave it.
            arrivedInHand = nil
            news.formUnion(arrived.news.filter { column.number(of: $0) != nil })
        }
        if !asking, movedAt > askAgainAfter {
            askedOlder = nil
            askedNewer = nil
        }
        clock?.run()
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        guard landed else { return }
        trip = nil
        hold = .reader
        untouched = false
        restless = true
        headingFor = nil
        clock?.run()
    }

    func scrollViewWillEndDragging(_ scrollView: UIScrollView, withVelocity velocity: CGPoint,
                                   targetContentOffset: UnsafeMutablePointer<CGPoint>) {
        // UIKit's own target ends where the placed rows do. Without an end in
        // its way, a push of v points per millisecond goes v / (1 - rate) far.
        headingFor = scroll.contentOffset.y + velocity.y / (1 - scroll.decelerationRate.rawValue)
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        // Here, and not a pass later: the push starts out from this range.
        setRange(letGo: true)
        // They pulled the list by that row, they didn't tap it: if it changes
        // now, that isn't their doing.
        touched = nil
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        // (A finger that catches the list while it springs back ends that, too.)
        if !scroll.isTracking { setRange(letGo: true) }
    }

    /// For VoiceOver. By itself it would count screens of a canvas that says
    /// nothing to anybody: "page 106 of 118".
    func accessibilityScrollStatus(for scrollView: UIScrollView) -> String? {
        let y = scroll.contentOffset.y
        let shown = column.numbers(from: y, to: y + height)
        guard !shown.isEmpty else { return nil }
        return "Messages \(shown.lowerBound + 1) to \(shown.upperBound) of \(column.ids.count)"
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        // UIKit would stop at the rows that have places so far.
        guard landed else { return false }
        go(.start)
        return false
    }

    /// The list stands still and nobody holds it.
    private func cameToRest() {
        restless = false
        headingFor = nil
        let arrived = arrivedInHand
        arrivedInHand = nil
        guard case .reader = hold else { return }
        let y = scroll.contentOffset.y
        if let arrived {
            if y >= arrived.end - Self.nearEnd {
                ask(for: .end(animated: true))
                scroll.setNeedsLayout()
                return
            }
            news.formUnion(arrived.news.filter { column.number(of: $0) != nil })
        }
        scroll.setNeedsLayout()
    }

    /// Nobody moves the list. From beyond an edge it goes back there, and at
    /// the end it stays at the end, whatever comes or changes its height.
    private func settle() {
        let y = scroll.contentOffset.y
        if y > end + 0.5 {
            begin(.end(end - y))
        } else if column.reachesNewest, end - y <= Self.nearEnd {
            hold = .end(end - y)
        } else if y < start - 0.5 {
            begin(.start(y - start))
        }
        if trip != nil {
            note("back to \(whereabouts)")
            clock?.run()
        }
    }

    // MARK: Time

    private func tick() {
        let now = CACurrentMediaTime()
        if trip != nil, scroll.isTracking {
            // A finger stops it, as it stops any scrolling. After a mere tap
            // the way to the end goes on.
            trip = nil
            let y = scroll.contentOffset.y
            if case .end = hold { arrivedInHand = (y, y, []) }
            hold = .reader
            restless = true
            movedAt = now
        }
        if let part = trip?.step(at: now), let trip {
            let left = trip.from * pow(1 - part, 3)
            switch hold {
            case .end: hold = .end(part < 1 ? left : 0)
            case .start: hold = .start(part < 1 ? left : 0)
            case .row(let id, _): hold = .row(id, roomAbove - (part < 1 ? left : 0))
            case .reader: self.trip = nil
            }
            if part >= 1 { self.trip = nil }
        }
        if restless || arrivedInHand != nil, !inHand, now - movedAt > 0.05 { cameToRest() }
        scroll.setNeedsLayout()
        // Runs on only if that pass finds something left to do.
        clock?.rest()
    }

    // MARK: Pages

    /// Where the loaded rows would begin and end if those without a place had
    /// the average height of the others. Good enough to say when to ask for a
    /// page, and for the bar; no message stands anywhere because of it.
    private var whole: (top: CGFloat, end: CGFloat) {
        let usual = (column.end - column.top) / CGFloat(max(1, column.places.count))
        return (column.top - CGFloat(column.first) * usual,
                column.end + CGFloat(column.ids.count - column.first - column.places.count) * usual)
    }

    /// Ask for the next page once the reader could run out of rows: two
    /// screens ahead of them, or of where the push of their finger will end.
    private func askForPages() {
        guard !asking, !state.loading, !state.remembered, !column.places.isEmpty,
              let oldest = column.ids.first, let newest = column.ids.last else { return }
        // Not before the reader has moved: a chat that was only opened, or a
        // message somebody was taken to, needs no more history. (Unless the
        // rows don't fill the screen. And with VoiceOver there is no way to
        // move at the very top.)
        let y = scroll.contentOffset.y
        let byVoice = UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning
        guard readerMoved || column.reachesOldest && (column.top > end || byVoice && y <= start + Self.nearEnd) else { return }
        let (top, bottom) = whole
        if state.hasOlder, askedOlder != oldest, top > min(y, headingFor ?? y) - 2 * height {
            askedOlder = oldest
            ask("older", calls.older) { [weak self] in self?.askedOlder = nil }
        } else if state.gapped, askedNewer != newest, bottom < max(y, headingFor ?? y) + 3 * height {
            askedNewer = newest
            ask("newer", calls.newer) { [weak self] in self?.askedNewer = nil }
        }
    }

    private func ask(_ which: String, _ page: @escaping () async -> Bool?, refused: @escaping () -> Void) {
        asking = true
        note("load \(which)")
        let asked = CACurrentMediaTime()
        Task { [weak self] in
            let answer = await page()
            guard let self else { return }
            asking = false
            note("\(which): \(answer.map { $0 ? "came" : "nothing came" } ?? "not now"), \(Int(1000 * (CACurrentMediaTime() - asked))) ms")
            switch answer {
            case true?: scroll.setNeedsLayout()
            // Nothing came (no network, say). The reader's next move asks
            // again, but not at once.
            case false?: askAgainAfter = CACurrentMediaTime() + 3
            // The page has something else to do; the next update asks again.
            case nil: refused()
            }
        }
    }

    // MARK: Telling the page

    private func report() {
        let atEnd = isAtEnd
        if atEnd { news = [] }
        let now = ChatListPlace(atEnd: atEnd, below: news.count)
        guard now != reported else { return }
        reported = now
        DispatchQueue.main.async { [weak self] in self?.calls.place(now) }
    }

    /// Remember where the reader is, for a list that takes this one's place.
    private func remember() {
        // (Not where it opened among remembered rows: that is chosen again
        // when the server's come.)
        if state.remembered, untouched { return }
        let y = scroll.contentOffset.y
        let now: ChatListSpot
        if isAtEnd {
            now = .end
        } else if let mark {
            now = .row(mark.id, mark.y - y)
        } else {
            return
        }
        guard now != spot else { return }
        spot = now
        calls.stands(now)
    }

    /// For the diagnostics: did the rows on the screen move further than the
    /// reader moved them? (Some may, when one of them changes its height. But
    /// never all, unless the reader is at an edge of the chat, or was taken to
    /// a photo that grows around its middle.)
    private func watch() {
        guard handle.log != nil else { return }
        let y = scroll.contentOffset.y
        var now: [String: (top: CGFloat, end: CGFloat)] = [:]
        var least: CGFloat?
        for number in column.numbers(from: y, to: y + height) {
            guard let place = column.place(at: number) else { continue }
            now[place.id] = (place.y - y, place.end - y)
            guard let was = stood[place.id] else { continue }
            for moved in [place.y - y - was.top + movedByReader, place.end - y - was.end + movedByReader]
            where abs(moved) < abs(least ?? .infinity) { least = moved }
        }
        var atEdge = y <= start + 0.5 || y >= end - 0.5
        if case .end = hold { atEdge = true }
        if trip == nil, let least, abs(least) > 1 {
            let byItself = !atEdge && !stoodAtEdge
            if byItself { movedByItself += 1 }
            note("\(byItself ? "MOVED BY ITSELF" : "moved") \(Int(least)), \(whereabouts)")
        }
        stood = now
        stoodAtEdge = atEdge
        movedByReader = 0
    }

    private func note(_ text: @autoclosure () -> String) { handle.log?(text()) }

    private var whereabouts: String {
        switch hold {
        case .end(let away): "end \(Int(away))"
        case .start(let away): "start \(Int(away))"
        case .row(let id, let lead): "row …\(id.suffix(4)) at \(Int(lead))"
        case .reader: "reader"
        }
    }

    private func description() -> String {
        let top = scroll.contentOffset.y
        let shown = column.numbers(from: top, to: top + height)
        return """
        rows:\(column.ids.count) placed:\(column.first)–\(column.first + column.places.count - 1) made:\(hosts.count) shown:\(shown.lowerBound)–\(shown.upperBound - 1)
        hold:\(whereabouts) trip:\(trip != nil) hand:\(inHand) moved:\(readerMoved) by itself:\(movedByItself)
        y:\(Int(top)) of \(Int(start))…\(Int(end)) h:\(Int(height)) w:\(Int(width))
        older:\(state.hasOlder) remembered:\(state.remembered) loading:\(state.loading) asked:\(askedOlder?.suffix(4) ?? "–") gap:\(state.gapped) below:\(news.count)
        """
    }

    private func write(_ change: () -> Void) {
        let was = writing
        writing = true
        change()
        writing = was
    }
}

// MARK: Pieces

final class ChatScrollView: UIScrollView {
    fileprivate var onLayout: () -> Void = {}
    fileprivate var onTouch: (CGFloat) -> Void = { _ in }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        if event?.type == .touches { onTouch(point.y) }
        return super.hitTest(point, with: event)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout()
    }

    // A new size comes inside the keyboard's animation, the next layout pass
    // after it. So the list answers at once: the last message rides on the
    // composer instead of being there before it.
    override var frame: CGRect { didSet { if frame.size != oldValue.size { onLayout() } } }
    override var bounds: CGRect { didSet { if bounds.size != oldValue.size { onLayout() } } }
}

/// Calls once per frame while there is something to do.
private final class ChatListClock: NSObject {
    private let tick: () -> Void
    private var link: CADisplayLink?

    init(_ tick: @escaping () -> Void) {
        self.tick = tick
    }

    func run() {
        if link == nil {
            link = CADisplayLink(target: self, selector: #selector(frame))
            link?.add(to: .main, forMode: .common)
        }
        link?.isPaused = false
    }

    func rest() {
        link?.isPaused = true
    }

    /// The display link holds on to the clock until this.
    func stop() {
        link?.invalidate()
        link = nil
    }

    @objc private func frame() { tick() }
}

/// One row's view: made shortly before the row can be seen, gone when it is
/// far away.
@MainActor
final class ChatRowHost<Row: ChatListRow> {
    let controller: UIHostingController<ChatRowFrame<Row>>
    var view: UIView { controller.view }
    private var row: Row
    private let state = ChatRowState()
    private let seen = ChatRowSeen()
    private var known: (width: CGFloat, height: CGFloat)?
    /// Its content changed since its height was last asked for.
    private(set) var changed = false
    /// …above the message itself, too.
    private(set) var aboveChanged = false
    /// Up to how many screens away it stays, because something in it would
    /// stop if the view went.
    var kept: CGFloat { state.kept }

    init(row: Row, onChange: @escaping () -> Void) {
        self.row = row
        controller = UIHostingController(rootView: ChatRowFrame(row: row, state: state, seen: seen))
        controller.view.backgroundColor = .clear
        controller.safeAreaRegions = []
        state.onSize = { [weak self] size in
            // (A width that isn't the list's: the view is still being put in.)
            guard let self, let known, size.height > 0, abs(size.width - known.width) < 0.5 else { return }
            let height = Self.wholePixels(size.height, in: controller.view)
            // (One pixel is the other way of rounding: what is laid out goes
            // to the nearest one, sizeThatFits to the next.)
            guard abs(known.height - height) > 1.01 / max(1, controller.view.traitCollection.displayScale) else { return }
            self.known = (known.width, height)
            changed = true
            onChange()
        }
    }

    func show(_ new: Row) {
        guard new != row else { return }
        if new.above != row.above { aboveChanged = true }
        row = new
        controller.rootView = ChatRowFrame(row: new, state: state, seen: seen)
        known = nil
        changed = true
    }

    func isSeen(_ now: Bool) {
        if seen.onScreen != now { seen.onScreen = now }
    }

    func forgetHeight() {
        known = nil
        changed = true
    }

    func height(for width: CGFloat) -> CGFloat {
        changed = false
        aboveChanged = false
        if let known, known.width == width { return known.height }
        let size = controller.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude))
        let height = Self.wholePixels(size.height, in: controller.view)
        known = (width, height)
        return height
    }

    private static func wholePixels(_ height: CGFloat, in view: UIView) -> CGFloat {
        let scale = max(1, view.traitCollection.displayScale)
        return (height * scale - 0.01).rounded(.up) / scale
    }
}

/// What a row's view tells its list.
@MainActor
final class ChatRowState {
    var onSize: (CGSize) -> Void = { _ in }
    /// Up to how many screens away the row is kept (see `keepsRow`).
    var kept: CGFloat = 0
}

/// Whether a row can be seen just now, for whatever would move in it for ever
/// (a shimmering name): that costs every frame, seen or not.
@MainActor
@Observable
final class ChatRowSeen {
    fileprivate(set) var onScreen = true
}

/// The root of a row's view.
struct ChatRowFrame<Row: ChatListRow>: View {
    let row: Row
    let state: ChatRowState
    let seen: ChatRowSeen

    var body: some View {
        ChatRowLayout {
            // As wide as the list, however wide what is in it (a line of
            // emojis): the gauge tells the height of that width only.
            row
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                .background(ChatRowGauge(state: state))
                .onPreferenceChange(ChatRowKept.self) { [state] screens in
                    MainActor.assumeIsolated { state.kept = screens }
                }
        }
        .environment(seen)
    }
}

/// Stands behind a row and tells its size as it is laid out. An animation in
/// the row passes through here frame by frame (onGeometryChange would only
/// tell where it ends, and the rows around it would go there at once).
private struct ChatRowGauge: UIViewRepresentable {
    let state: ChatRowState

    final class Gauge: UIView {
        var state: ChatRowState?

        override func layoutSubviews() {
            super.layoutSubviews()
            state?.onSize(bounds.size)
        }
    }

    func makeUIView(context: Context) -> Gauge {
        let gauge = Gauge()
        gauge.isUserInteractionEnabled = false
        gauge.state = state
        return gauge
    }

    func updateUIView(_ gauge: Gauge, context: Context) {}
}

private struct ChatRowKept: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

extension View {
    /// In a message: something here would stop, or be lost, if its view went
    /// (a voice note that plays, a file that loads). While `busy`, the row
    /// stays, however far out of sight, or up to so many screens away.
    func keepsRow(_ busy: Bool, within screens: CGFloat = .infinity) -> some View {
        transformPreference(ChatRowKept.self) { if busy { $0 = max($0, screens) } }
    }
}

/// Gives a row its own height and stands it at the top of whatever frame it
/// is in. For a moment the two differ, when a photo has just got its size.
private struct ChatRowLayout: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let own = subviews.first?.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil)) ?? .zero
        let width = proposal.width ?? own.width
        guard let given = proposal.height, given < 100_000 else { return CGSize(width: width, height: own.height) }
        return CGSize(width: width, height: given)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, anchor: .topLeading,
                              proposal: ProposedViewSize(width: bounds.width, height: nil))
    }
}
