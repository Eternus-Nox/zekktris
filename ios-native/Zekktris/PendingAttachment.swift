import Combine
import ImageIO
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Something in the composer that goes out with the next message. It shows
/// the moment it is chosen. Its bytes can take a while longer: a photo that
/// only iCloud has, a long video, a document in the cloud. The strip above
/// the text box used to stay empty until the last of them was read, as if
/// nothing had been chosen.
///
/// Send doesn't wait for them either: the send does (AppStore.sendAttachments).
@MainActor
final class PendingAttachment: ObservableObject, Identifiable {
    /// What goes up.
    struct File: Sendable {
        let data: Data
        let filename: String
        let mime: String
        /// Of a picture this device can draw.
        let preview: UIImage?
    }

    enum Kind: Sendable { case photo, video, document }

    enum State: Sendable {
        case arriving
        case here(File)
        case missing(Loss)
    }

    enum Loss: Sendable {
        /// Over the cap for one file, or for all of a message together
        /// (PickedFileReader).
        case tooBig, overTotal
        case unreadable
        /// The library didn't hand it out, or it isn't wanted any more.
        case notLoaded
    }

    /// Ends with the file, or without it; says how far it is, 0…1, where it
    /// knows.
    typealias Load = @MainActor (_ progress: @escaping @MainActor (Double) -> Void) async -> State

    /// The server's MAX_FILES_PER_MESSAGE.
    nonisolated static let most = 10
    /// The longest side of a preview. A message on its way draws it 240pt wide.
    nonisolated static let previewPixels: CGFloat = 720

    nonisolated let id = UUID()
    nonisolated let kind: Kind
    /// Its name and type as far as they are known before it is here.
    private let expected: (filename: String, mime: String)
    @Published private(set) var state: State
    /// nil: not known, or all but done.
    @Published private(set) var progress: Double?
    private var load: Load?
    private var loading: Task<Void, Never>?
    /// Those who wait for it. (Not `$state.values`: that loses what changes
    /// while nobody happens to be asking.)
    private var waiting: [AsyncStream<Never>.Continuation] = []
    /// A send has had it, and came to nothing: it isn't given up with the chat.
    var wasSent = false
    /// Told once, when it is here or won't be.
    fileprivate var whenSettled: (() -> Void)?

    init(kind: Kind, filename: String, mime: String, load: @escaping Load) {
        self.kind = kind
        expected = (filename, mime)
        self.load = load
        state = .arriving
    }

    init(_ file: File) {
        kind = file.mime.hasPrefix("video/") ? .video : file.preview == nil ? .document : .photo
        expected = (file.filename, file.mime)
        state = .here(file)
    }

    // MARK: What there is of it

    var isArriving: Bool { if case .arriving = state { true } else { false } }
    var isMissing: Bool { if case .missing = state { true } else { false } }
    var here: File? { if case .here(let file) = state { file } else { nil } }
    var bytes: Int { here?.data.count ?? 0 }
    var filename: String { here?.filename ?? expected.filename }
    var mime: String { here?.mime ?? expected.mime }

    /// The file, as soon as it is here. nil: it won't be, or whoever asks has
    /// been cancelled, which leaves it as it is.
    func file() async -> File? {
        if isArriving {
            let (arrival, wait) = AsyncStream.makeStream(of: Never.self)
            waiting.append(wait)
            for await _ in arrival {}
        }
        return here
    }

    // MARK: Its way here

    /// A few photos at a time, as each is in memory more than once while it is
    /// read; videos, which can be huge, one by one, and nothing waits for them.
    /// Documents too, so that one that won't fit any more is turned away by its
    /// size alone, before it is read (`init(document:after:)`).
    private static let turns: [Kind: Turns] = [.photo: Turns(4), .video: Turns(1), .document: Turns(1)]

    /// Has it loaded, the first time this is asked. That ends when nobody holds
    /// it any more: the chat it was meant for has been left.
    func arrive() {
        guard isArriving, let load else { return }
        self.load = nil
        let turns = Self.turns[kind]
        loading = Task { [weak self] in
            await turns?.take { [weak self] in
                guard self?.isArriving == true else { return }
                let outcome = await load { [weak self] in self?.progress = $0 > 0 && $0 < 1 ? $0 : nil }
                self?.settle(outcome)
            }
        }
    }

    deinit { loading?.cancel() }

    /// Nobody wants it any more. Stops a download.
    func drop() {
        guard isArriving else { return }
        settle(.missing(.notLoaded))
        load = nil
        loading?.cancel()
    }

    private func settle(_ outcome: State) {
        guard isArriving else { return }
        state = outcome
        waiting.forEach { $0.finish() }
        waiting = []
        whenSettled?()
        whenSettled = nil
    }

    /// What to say of those that couldn't be had. nil: they are all here.
    static func note(_ chosen: [PendingAttachment]) -> String? {
        let notes = [Loss.tooBig, .overTotal, .unreadable, .notLoaded].compactMap { loss -> String? in
            let lost = chosen.filter { if case .missing(loss) = $0.state { true } else { false } }
            guard !lost.isEmpty else { return nil }
            let what = inWords(lost), one = lost.count == 1
            switch loss {
            case .tooBig:
                return "\(what) \(one ? "is" : "are") over 100 MB, so \(one ? "it wasn't" : "they weren't") added."
            case .overTotal:
                return "\(what) \(one ? "wasn't" : "weren't") added: a message's attachments can total at most 100 MB."
            case .unreadable:
                return "Couldn't read \(what)."
            case .notLoaded:
                return "Couldn't load \(what). If \(one ? "it's" : "they're") in iCloud, check your connection and choose \(one ? "it" : "them") again."
            }
        }
        return notes.isEmpty ? nil : notes.joined(separator: " ")
    }

    /// "2 photos", "1 video"; a document by its name.
    private static func inWords(_ lost: [PendingAttachment]) -> String {
        let kinds = Set(lost.map(\.kind))
        if lost.count == 1, kinds == [.document] { return lost[0].filename }
        let kind = kinds == [.photo] ? "photo" : kinds == [.video] ? "video" : "file"
        return "\(lost.count) \(kind)\(lost.count == 1 ? "" : "s")"
    }

    /// … and of so many more than a message has room for.
    static func leftOut(_ count: Int) -> String? {
        count > 0 ? "A message holds at most \(most) attachments, so \(count) \(count == 1 ? "was" : "were") left out." : nil
    }

    /// Each document fitted in with what was there when it was chosen. What a
    /// failed send gives back and what was chosen since can be too much
    /// together. nil: it isn't.
    static func tooMuch(_ all: [PendingAttachment], most: Int = PickedFileReader.maxTotalBytes) -> String? {
        let documents = all.filter { $0.kind == .document }.reduce(0) { $0 + $1.bytes }
        return documents > most ? "A message's attachments can total at most 100 MB. Take a file out and send again." : nil
    }
}

/// So many at a time, in the order they asked. But one that takes long lets the
/// next begin all the same: iCloud may have to send it first, which can take
/// minutes, and those after it may be on the device.
@MainActor
final class Turns {
    private var free: Int
    private let patience: Duration?
    private var waiting: [(id: UUID, turn: AsyncStream<Never>.Continuation)] = []

    /// `patience` nil: however long one takes, the next waits for it.
    init(_ atOnce: Int, patience: Duration? = .seconds(3)) {
        free = atOnce
        self.patience = patience
    }

    /// Does `work` when its turn comes. false: cancelled before that.
    @discardableResult
    func take(_ work: () async -> Void) async -> Bool {
        guard await turn() else { return false }
        let late = patience.map { patience in
            Task {
                try await Task.sleep(for: patience)
                next()
            }
        }
        await work()
        late?.cancel()
        if case .success? = await late?.result { return true }
        next()
        return true
    }

    private func turn() async -> Bool {
        if free > 0 {
            free -= 1
            return true
        }
        let (comes, turn) = AsyncStream.makeStream(of: Never.self), me = UUID()
        waiting.append((me, turn))
        for await _ in comes {}
        guard let cancelled = waiting.firstIndex(where: { $0.id == me }) else { return true }
        waiting.remove(at: cancelled)
        return false
    }

    private func next() {
        if waiting.isEmpty { free += 1 } else { waiting.removeFirst().turn.finish() }
    }
}

// MARK: - All that the composer holds

/// What goes out with the next message, in this order. It lives as long as the
/// composer's page: what a send has taken outlives it, and what is left when the
/// chat stays open goes to the next page (AppStore.keep).
@MainActor
final class ComposerAttachments: ObservableObject {
    @Published private(set) var all: [PendingAttachment] = []

    /// How many more fit in.
    var room: Int { max(0, PendingAttachment.most - all.count) }

    /// They show at once, and are loaded behind that. `tell` hears why some of
    /// them aren't there, or not any more.
    func add(_ chosen: [PendingAttachment], tell: @escaping (String) -> Void) {
        let added = chosen.prefix(room)
        let leftOut = PendingAttachment.leftOut(chosen.count - added.count)
        if let leftOut { tell(leftOut) }
        all += added
        follow(added, leftOut, tell)
    }

    /// What was here before (a send came to nothing, the page is a new one):
    /// ahead of what has been chosen since. The answer is what there is to say
    /// of those that aren't here again; `tell` hears of those lost later.
    func giveBack(_ taken: [PendingAttachment], tell: @escaping (String) -> Void) -> String? {
        let back = taken.filter { !$0.isMissing }
        let over = (back + all).dropFirst(PendingAttachment.most)
        all = Array((back + all).prefix(PendingAttachment.most))
        over.forEach { $0.drop() }
        let leftOut = PendingAttachment.leftOut(over.count)
        follow(back, leftOut, tell)
        let notes = [PendingAttachment.note(taken.filter(\.isMissing)), leftOut].compactMap { $0 }
        return notes.isEmpty ? nil : notes.joined(separator: " ")
    }

    private func follow(_ some: some Collection<PendingAttachment>, _ leftOut: String?, _ tell: @escaping (String) -> Void) {
        let ids = Set(some.map(\.id))
        for one in some where one.isArriving {
            one.whenSettled = { [weak self] in
                guard let self, let missing = takeMissing(of: ids) else { return }
                tell([PendingAttachment.note(missing), leftOut].compactMap { $0 }.joined(separator: " "))
            }
            one.arrive()
        }
    }

    /// What couldn't be had, once nothing chosen along with it is on its way
    /// any more. Not what has left with a send, which speaks for itself.
    private func takeMissing(of ids: Set<UUID>) -> [PendingAttachment]? {
        let theirs = all.filter { ids.contains($0.id) }, missing = theirs.filter(\.isMissing)
        if missing.isEmpty || theirs.contains(where: \.isArriving) { return nil }
        all.removeAll { ids.contains($0.id) && $0.isMissing }
        return missing
    }

    /// Files somebody chose, to be added to what is here now.
    func documents(_ urls: [URL], most: Int = PickedFileReader.maxTotalBytes) -> [PendingAttachment] {
        var ahead = all
        for url in urls { ahead.append(PendingAttachment(document: url, after: ahead, most: most)) }
        return Array(ahead.dropFirst(all.count))
    }

    func remove(_ attachment: PendingAttachment) {
        all.removeAll { $0 === attachment }
        attachment.drop()
    }

    func take() -> [PendingAttachment] {
        defer { all = [] }
        return all
    }
}

/// What the store keeps for a chat's composer: a send that came to nothing gave
/// it back, or the page it was on is gone.
struct UnsentMessage: Identifiable {
    let id = UUID()
    let attachments: [PendingAttachment]
    /// Send again, unchanged, is a retry: the first one may have landed.
    let resend: ComposerResend?
}

// MARK: - From the photo library, the camera and the clipboard

extension PendingAttachment {
    convenience init(_ item: PhotosPickerItem) {
        let type = item.supportedContentTypes.first
        let isVideo = type?.conforms(to: .movie) ?? false
        let filename = isVideo ? "video.\(type?.preferredFilenameExtension ?? "mov")" : "image.\(type?.preferredFilenameExtension ?? "jpg")"
        let mime = type?.preferredMIMEType ?? (isVideo ? "video/quicktime" : "image/jpeg")
        self.init(kind: isVideo ? .video : .photo, filename: filename, mime: mime) { progress in
            guard let data = await item.data(progress) else { return .missing(.notLoaded) }
            if isVideo { return .here(File(data: data, filename: filename, mime: mime, preview: nil)) }
            return await Self.photo(data, filename: filename, mime: mime)
        }
    }

    /// A photo just taken, or a copied picture.
    convenience init(_ image: UIImage, filename: String) {
        self.init(kind: .photo, filename: filename, mime: "image/jpeg") { _ in
            await Task.detached(priority: .userInitiated) {
                guard let data = image.jpegData(compressionQuality: 0.85) else { return .missing(.unreadable) }
                return .here(File(data: data, filename: filename, mime: "image/jpeg",
                                  preview: ImageDownsampler.decode(data, maxPixels: PendingAttachment.previewPixels)))
            }.value
        }
    }

    /// The library names what it HAS (HEIC), and may hand out something else
    /// (JPEG): the name follows the bytes.
    nonisolated static func photo(_ data: Data, filename: String, mime: String) async -> State {
        await Task.detached(priority: .userInitiated) {
            guard let preview = ImageDownsampler.decode(data, maxPixels: previewPixels) else { return .missing(.unreadable) }
            let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary)
            let type = source.flatMap(CGImageSourceGetType).flatMap { UTType($0 as String) }
            guard let type, let ext = type.preferredFilenameExtension, let real = type.preferredMIMEType else {
                return .here(File(data: data, filename: filename, mime: mime, preview: preview))
            }
            let name = (filename as NSString).deletingPathExtension
            return .here(File(data: data, filename: "\(name).\(ext)", mime: real, preview: preview))
        }.value
    }
}

private extension PhotosPickerItem {
    /// `loadTransferable(type:)`, and how far it is.
    func data(_ progress: @escaping @MainActor (Double) -> Void) async -> Data? {
        let download = Download(progress)
        return await withTaskCancellationHandler {
            await withCheckedContinuation { done in
                download.begin(done)
                download.follow(loadTransferable(type: Data.self) { download.end((try? $0.get()) ?? nil) })
            }
        } onCancel: {
            download.cancel()
        }
    }

    /// The first answer counts. A loader that is told to stop can give two:
    /// one for that, and its own. (That used to end the app.)
    final class Download: @unchecked Sendable {
        private let lock = NSLock()
        private let tell: @MainActor (Double) -> Void
        private var coming: Progress?
        private var watching: NSKeyValueObservation?
        private var done: CheckedContinuation<Data?, Never>?
        private var isOver = false

        init(_ tell: @escaping @MainActor (Double) -> Void) { self.tell = tell }

        func begin(_ done: CheckedContinuation<Data?, Never>) {
            let isLate = lock.withLock {
                if !isOver { self.done = done }
                return isOver
            }
            if isLate { done.resume(returning: nil) }
        }

        func end(_ data: Data?) {
            let done = lock.withLock {
                isOver = true
                defer { self.done = nil }
                return self.done
            }
            done?.resume(returning: data)
        }

        func follow(_ coming: Progress) {
            let tell = tell
            let watching = coming.observe(\.fractionCompleted) { coming, _ in
                let fraction = coming.fractionCompleted
                Task { @MainActor in tell(fraction) }
            }
            let isLate = lock.withLock {
                (self.coming, self.watching) = (coming, watching)
                return isOver
            }
            if isLate { coming.cancel() }
        }

        func cancel() {
            end(nil)
            lock.withLock { coming }?.cancel()
        }
    }
}

// MARK: - From Files

extension PendingAttachment {
    private struct Weakly { weak var it: PendingAttachment? }

    /// `ahead`: what was chosen for the message before it. It has what they
    /// leave of the `most` bytes, as far as they are here and still wanted.
    convenience init(document url: URL, after ahead: [PendingAttachment], most: Int = PickedFileReader.maxTotalBytes) {
        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        let ahead = ahead.map(Weakly.init)
        self.init(kind: .document, filename: PickedFileReader.name(of: url), mime: mime) { _ in
            let budget = most - ahead.reduce(0) { $0 + ($1.it?.bytes ?? 0) }
            return await PickedFileReader.fetch(url, budget: budget)
        }
    }
}

/// Turns what the composer's "File" picker (`.fileImporter`) hands back into
/// a PendingAttachment, which then takes the normal MediaPrep → (encrypt) →
/// upload path.
enum PickedFileReader {
    /// Per-file cap: the server's default MAX_UPLOAD_SIZE_MB. Checked from the
    /// file's metadata BEFORE reading where possible, so picking a multi-GB
    /// video never pulls it into memory only for the server to refuse it.
    static let maxBytes = 100 * 1024 * 1024

    /// Cap on ALL of one message's attachments together, counting what is
    /// already in the composer. Two reasons, one number. zekktris.com is
    /// reached through a Cloudflare Tunnel, which turns away any request body
    /// over 100 MB with its own 413 before the server sees it. And every
    /// pending file sits in memory, is copied again into the request body
    /// (and once more, encrypted, in an E2EE DM): ten files at the per-file
    /// cap would be 2-3 GB at peak, past what iOS lets a foreground app use —
    /// the app would be killed mid-send.
    static let maxTotalBytes = 100 * 1024 * 1024

    /// The everyday photo formats: what the photo picker sends, and what
    /// MediaPrep is there to shrink. Only these go up as images (see read).
    private static let photoTypes: [UTType] = [.jpeg, .png, .gif, .webP, .heic, .heif]

    /// Threads of its own: a cloud can take minutes to send a file, and a few
    /// such would hold all that Swift's own tasks have between them.
    private static let reading = OperationQueue()

    /// The file, for as long as it is wanted. `budget` is how many bytes this
    /// message can still take (maxTotalBytes minus everything already pending
    /// or added).
    static func fetch(_ url: URL, budget: Int) async -> PendingAttachment.State {
        // The picker's URLs point outside the sandbox (iCloud Drive, another
        // app's File Provider) and are only readable inside a security-scoped
        // access window.
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        nonisolated(unsafe) let coordinator = NSFileCoordinator()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { done in
                reading.addOperation {
                    let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
                    if let size = values?.fileSize, let loss = loss(size, budget: budget) {
                        return done.resume(returning: .missing(loss))
                    }
                    // A coordinated read, so a cloud document that is only a
                    // placeholder on this device is fetched by its File
                    // Provider first instead of reading as missing.
                    let file = NSFileAccessIntent.readingIntent(with: url)
                    coordinator.coordinate(with: [file], queue: reading) { problem in
                        let bytes = problem == nil ? try? Data(contentsOf: file.url) : nil
                        let type = values?.contentType ?? UTType(filenameExtension: url.pathExtension)
                        done.resume(returning: check(bytes, type, name(of: url), budget: budget))
                    }
                }
            }
        } onCancel: {
            coordinator.cancel()
        }
    }

    private static func loss(_ size: Int, budget: Int) -> PendingAttachment.Loss? {
        size > maxBytes ? .tooBig : size > budget ? .overTotal : nil
    }

    private static func check(_ bytes: Data?, _ type: UTType?, _ name: String, budget: Int) -> PendingAttachment.State {
        guard let bytes else { return .missing(.unreadable) }
        // The metadata size can be missing or stale (a placeholder reports its
        // stub), so the caps are checked again on the real bytes.
        if let loss = loss(bytes.count, budget: budget) { return .missing(loss) }

        var mime = type?.preferredMIMEType ?? "application/octet-stream"
        var preview: UIImage?
        if mime.hasPrefix("image/") {
            // Only an everyday PHOTO format goes up as an image. MediaPrep
            // re-encodes any single-frame `image/*` it can decode to a 1920 px
            // WebP/JPEG and renames it: right for a photo, data loss for a
            // file someone chose to send AS a file. ImageIO decodes PSD, TIFF,
            // camera RAW, BMP and more, so design.psd would have arrived as a
            // lossy design.webp. (Web leaves those alone too: compressImage.ts
            // only touches jpeg/png/webp.)
            //
            // And only one this device can DECODE: in an encrypted DM the send
            // refuses an image it can't build the mandatory thumbnail for (see
            // AppStore.sendAttachments), and a truncated JPEG is still a
            // perfectly good FILE. Decoded the same way MediaPrep builds its
            // preview, so "decodes here" means "gets a thumbnail there".
            //
            // Everything else goes as `application/octet-stream`, which
            // MediaPrep passes through untouched and which needs no thumbnail,
            // encrypted or not. The server keys the stored type off the
            // extension anyway.
            if let type, photoTypes.contains(where: { type.conforms(to: $0) }) {
                preview = ImageDownsampler.decode(bytes, maxPixels: PendingAttachment.previewPixels)
            }
            if preview == nil { mime = "application/octet-stream" }
        }
        return .here(PendingAttachment.File(data: bytes, filename: name, mime: mime, preview: preview))
    }

    static func name(of url: URL) -> String {
        url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
    }
}
