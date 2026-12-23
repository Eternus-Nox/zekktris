import UIKit

// Profile pictures, server pictures and banners that move. RetryingImage
// tells them by their data, and those that stand still never get here.

/// Where a picture comes from: the server, or the person's photos just now.
enum PictureSource: Equatable, Sendable {
    case address(URL)
    case picked(PickedPicture)
}

/// One load for all the views that want the same picture at the same moment: a
/// chat opens with many rows by one person, and a picture that moves can weigh
/// a megabyte. Given up once none of them waits any more, or whoever flings
/// through a grid of photos waits for all of them before those on the screen.
@MainActor
final class SharedLoads<Picture: Sendable> {
    private var underWay: [URL: (task: Task<Picture?, Never>, waiting: Int)] = [:]

    func load(_ url: URL, _ work: @escaping @MainActor () async -> Picture?) async -> Picture? {
        let task = underWay[url]?.task ?? Task(operation: work)
        underWay[url] = (task, (underWay[url]?.waiting ?? 0) + 1)
        return await withTaskCancellationHandler {
            let picture = await task.value
            if underWay[url]?.task == task { underWay[url] = nil }
            return picture
        } onCancel: {
            Task { @MainActor in self.leave(url, task) }
        }
    }

    private func leave(_ url: URL, _ task: Task<Picture?, Never>) {
        guard let load = underWay[url], load.task == task else { return }
        if load.waiting > 1 {
            underWay[url] = (task, load.waiting - 1)
        } else {
            underWay[url] = nil
            task.cancel()
        }
    }
}

/// Whatever shows a moving picture. A protocol so that the tests need no
/// screen.
@MainActor
protocol MovingPictureViewer: AnyObject {
    var player: MovingPicturePlayer? { get }
    var sight: MovingPictureSight { get }
    func show(_ frame: CGImage)
}

/// Whether a view that shows a moving picture can be seen right now.
enum MovingPictureSight {
    /// In no window, scrolled away or cut off. It calls `look` when it is back.
    case away
    /// In its place, but hidden, faded out or under a page. No view is told
    /// when that is over (every page fades in), so somebody has to look again.
    case veiled
    case seen
}

/// The players, one for each picture and size however many views show it, and
/// the one clock they all go by. It runs only while a picture that has more to
/// show is on the screen and the app is active; for one that is merely veiled
/// it only looks now and then. A player belongs to the views that show it and
/// is gone with the last of them.
@MainActor
final class MovingPictures: NSObject {
    /// Decoded frames that may be kept, which spares decoding them again each
    /// time round. A picture that would need more than its share, like most
    /// banners, only ever has the next two.
    static let mostKept = 64 * 1024 * 1024
    static let mostKeptOfOne = 16 * 1024 * 1024

    /// Slowest first.
    enum Pace: Comparable { case stands, looks, runs }

    private struct Key: Hashable {
        /// Its address, or the picked picture's id: not all of its data.
        let picture: AnyHashable
        let side: Int
    }
    private struct Entry {
        weak var player: MovingPicturePlayer?
    }
    private var players: [Key: Entry] = [:]
    /// Whether the picture at an address moves. A new one gets a new address,
    /// so this can't go out of date.
    private var known: [URL: Bool] = [:]
    /// The files of those that do, so that a player needn't ask for them again.
    private let files: NSCache<NSURL, NSData> = {
        let cache = NSCache<NSURL, NSData>()
        cache.totalCostLimit = 32 * 1024 * 1024
        return cache
    }()
    private let download: @Sendable (URL) async -> Data?

    /// Off in the tests, which let the time `pass` themselves.
    private let ticks: Bool
    /// Made for the first picture that moves.
    private lazy var link: CADisplayLink = {
        let link = CADisplayLink(target: self, selector: #selector(tick))
        // .common: also while a list is being scrolled.
        link.add(to: .main, forMode: .common)
        return link
    }()
    private var lastTick: CFTimeInterval?
    private var appIsActive = true
    private(set) var pace = Pace.stands {
        didSet {
            guard pace != oldValue, ticks else { return }
            let perSecond = pace == .runs ? Float(MovingPicture.mostPerSecond) : 5
            link.preferredFrameRateRange = CAFrameRateRange(minimum: perSecond / 2, maximum: perSecond, preferred: perSecond)
            link.isPaused = pace == .stands
            lastTick = nil
        }
    }

    init(ticks: Bool = true, download: @escaping @Sendable (URL) async -> Data?) {
        self.ticks = ticks
        self.download = download
        super.init()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(appStopped), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(appStarted), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    // MARK: Files

    /// nil when nobody has looked yet.
    func moves(_ url: URL) -> Bool? { known[url] }

    func learn(_ url: URL, moves: Bool, data: Data) {
        known[url] = moves
        if moves { files.setObject(data as NSData, forKey: url as NSURL, cost: data.count) }
    }

    private func file(_ source: PictureSource) async -> Data? {
        switch source {
        case .picked(let picked):
            return picked.picture.data
        case .address(let url):
            if let data = files.object(forKey: url as NSURL) { return data as Data }
            return await download(url)
        }
    }

    // MARK: Players

    /// The player for a picture at a size, in pixels on its longer side.
    func player(for source: PictureSource, side: Int) -> MovingPicturePlayer {
        let picture: AnyHashable = switch source {
        case .address(let url): url
        case .picked(let picked): picked.id
        }
        let key = Key(picture: picture, side: side)
        if let player = players[key]?.player { return player }
        players = players.filter { $0.value.player != nil }
        let player = MovingPicturePlayer(side: side, file: { [weak self] in
            await self?.file(source)
        }, mayKeep: { [weak self] bytes in
            guard let self else { return false }
            return bytes <= Self.mostKeptOfOne && self.bytesKept + bytes <= Self.mostKept
        })
        players[key] = Entry(player: player)
        return player
    }

    var playerCount: Int { players.values.filter { $0.player != nil }.count }
    var bytesKept: Int { players.values.reduce(0) { $0 + ($1.player?.bytesKept ?? 0) } }

    // MARK: The clock

    /// To be called when `viewer` may have come onto the screen. When one has
    /// left it, the clock finds that out by itself.
    func look(_ viewer: some MovingPictureViewer) {
        guard appIsActive, pace != .runs, viewer.sight != .away, let player = viewer.player else { return }
        pace = max(pace, player.pass(0))
    }

    func pass(_ seconds: Double) {
        guard appIsActive else { return }
        pace = players.values.compactMap { $0.player?.pass(seconds) }.max() ?? .stands
    }

    @objc private func tick(_ link: CADisplayLink) {
        // When the phone was busy, nothing jumps ahead.
        let passed = min(link.timestamp - (lastTick ?? link.timestamp), 0.1)
        lastTick = link.timestamp
        pass(passed)
    }

    @objc private func appStopped() {
        appIsActive = false
        pace = .stands
    }

    @objc private func appStarted() {
        appIsActive = true
        pass(0)
    }
}

/// Plays one picture, at one size, for every view that shows it.
@MainActor
final class MovingPicturePlayer {
    private let side: Int
    private let file: @MainActor () async -> Data?
    private let mayKeep: @MainActor (Int) -> Bool
    private let viewers = NSHashTable<AnyObject>.weakObjects()

    private var reader: MovingPictureReader?
    private var picture = MovingPicture(lasts: [], plays: 0)
    /// Decoded frames by their turn: all of them after the first time round if
    /// they may be kept, else the one shown and the next two.
    private var frames: [Int: CGImage] = [:]
    /// What all of them take, or 0 if they aren't kept.
    private(set) var bytesKept = 0
    /// Opening the file, or decoding one frame.
    private var work: Task<Void, Never>?

    private(set) var turn = 0
    /// For how long, and how often the picture has played before.
    private var lasted = 0.0
    private var played = 0
    private(set) var current: CGImage?
    /// Played as often as the file says, or it can't be read. It stays as it is.
    private(set) var isOver = false

    init(side: Int, file: @escaping @MainActor () async -> Data?, mayKeep: @escaping @MainActor (Int) -> Bool) {
        self.side = side
        self.file = file
        self.mayKeep = mayKeep
    }

    deinit { work?.cancel() }

    func add(_ viewer: some MovingPictureViewer) { viewers.add(viewer) }
    func remove(_ viewer: some MovingPictureViewer) { viewers.remove(viewer) }
    /// For the tests.
    var framesInMemory: Int { frames.count }
    var hasFile: Bool { reader != nil }
    var isReady: Bool { current != nil && work == nil }

    /// Time passes only while somebody sees the picture, and nothing is read
    /// before that. Returns what it needs of the clock.
    func pass(_ seconds: Double) -> MovingPictures.Pace {
        var seen: [any MovingPictureViewer] = []
        var isVeiled = false
        for case let viewer as any MovingPictureViewer in viewers.allObjects {
            switch viewer.sight {
            case .seen: seen.append(viewer)
            case .veiled: isVeiled = true
            case .away: break
            }
        }
        if !seen.isEmpty {
            if picture.turns.isEmpty { open() } else { advance(seconds) }
            if let current { seen.forEach { $0.show(current) } }
        }
        if isOver { return .stands }
        return !seen.isEmpty ? .runs : isVeiled ? .looks : .stands
    }

    private func open() {
        guard work == nil, !isOver else { return }
        work = Task { [weak self, file, side] in
            let data = await file()
            let reader = await Task.detached(priority: .userInitiated) {
                data.flatMap { MovingPictureReader($0, side: side) }
            }.value
            self?.opened(reader)
        }
    }

    private func opened(_ reader: MovingPictureReader?) {
        work = nil
        guard let reader else { return stop() }
        self.reader = reader
        picture = reader.picture
        let all = picture.turns.count * reader.bytesPerFrame
        bytesKept = mayKeep(all) ? all : 0
        readAhead()
    }

    private func advance(_ seconds: Double) {
        guard current != nil, !isOver else { return }
        lasted += seconds
        while lasted >= picture.turns[turn].lasts {
            let isLast = turn == picture.turns.count - 1
            if isLast, played + 1 == picture.plays { return stop() }
            let next = isLast ? 0 : turn + 1
            // Not decoded yet: the picture waits rather than skip a frame.
            guard let frame = frames[next] else {
                lasted = picture.turns[turn].lasts
                break
            }
            lasted -= picture.turns[turn].lasts
            if bytesKept == 0 { frames[turn] = nil }
            if isLast { played += 1 }
            turn = next
            current = frame
        }
        readAhead()
    }

    /// Decodes the next frame that isn't there yet: one at a time and in
    /// order, which is the only cheap way.
    private func readAhead() {
        guard work == nil, let reader else { return }
        let ahead = (turn...turn + 2).map { $0 % picture.turns.count }
        guard let next = ahead.first(where: { frames[$0] == nil }) else { return }
        let index = picture.turns[next].frame
        work = Task { [weak self] in
            let frame = await reader.frame(index)
            self?.read(next, frame)
        }
    }

    private func read(_ next: Int, _ frame: CGImage?) {
        work = nil
        // Or it was over before this one was ready.
        guard let frame, !isOver else { return stop() }
        frames[next] = frame
        if current == nil { current = frame }
        // All there: the file isn't needed any more.
        if bytesKept > 0, frames.count == picture.turns.count { reader = nil }
        readAhead()
    }

    private func stop() {
        isOver = true
        reader = nil
        frames = [:]
        bytesKept = 0
    }
}

/// Draws one moving picture. Until there are frames that is its still, so that
/// the view under it, which gives the size, can be hidden: a see-through
/// picture would let it show.
final class MovingPictureSurface: UIView, MovingPictureViewer {
    private(set) var player: MovingPicturePlayer?
    private let pictures: MovingPictures
    private var source: PictureSource?
    private var still: CGImage?
    private var side = 0
    private var shown: CGImage?

    init(_ pictures: MovingPictures) {
        self.pictures = pictures
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        layer.contentsGravity = .resize
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func set(_ source: PictureSource, still: CGImage?) {
        guard source != self.source else { return }
        self.source = source
        self.still = still
        leave()
        look()
    }

    func show(_ frame: CGImage) {
        guard frame !== shown else { return }
        shown = frame
        layer.contents = frame
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil { leave() } else { look() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        look()
    }

    /// To be called when something about its place may have changed.
    func look() {
        guard let source, window != nil, !bounds.isEmpty else { return }
        let side = Self.side(max(bounds.width, bounds.height) * traitCollection.displayScale)
        if player == nil || side != self.side {
            player?.remove(self)
            self.side = side
            let player = pictures.player(for: source, side: side)
            player.add(self)
            self.player = player
        }
        pictures.look(self)
    }

    /// Few sizes, so that a chat, a list of people and the server bar share a
    /// player, and dragging a window's edge doesn't make one for every width.
    static func side(_ pixels: CGFloat) -> Int {
        [64, 96, 128, 160, 192, 288, 480, 960].first { CGFloat($0) >= pixels } ?? 1440
    }

    private func leave() {
        player?.remove(self)
        player = nil
        shown = nil
        layer.contents = still
    }

    var sight: MovingPictureSight {
        guard let window else { return .away }
        var view: UIView = self
        var part = bounds
        var isVeiled = window.isHidden
        while view !== window, let parent = view.superview {
            if view.isHidden || view.alpha < 0.01 { isVeiled = true }
            part = view.convert(part, to: parent)
            if parent.clipsToBounds || parent === window { part = part.intersection(parent.bounds) }
            if part.isEmpty { return .away }
            if parent === window, isCovered(part, in: window, after: view) { isVeiled = true }
            view = parent
        }
        return isVeiled ? .veiled : .seen
    }

    /// Pages and sheets come into the window side by side, each over the ones
    /// before it, and what they cover stays where it is.
    private func isCovered(_ part: CGRect, in window: UIWindow, after mine: UIView) -> Bool {
        window.subviews.drop { $0 !== mine }.dropFirst().contains { page in
            page.subviews.contains {
                $0.backgroundColor?.cgColor.alpha == 1 && $0.convert($0.bounds, to: window).contains(part)
            }
        }
    }
}
