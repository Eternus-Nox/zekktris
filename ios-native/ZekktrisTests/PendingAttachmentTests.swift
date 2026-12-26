import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import XCTest

@MainActor
final class PendingAttachmentTests: XCTestCase {
    private typealias File = PendingAttachment.File

    /// A library that hands out what it has when the test says so, or nothing
    /// once nobody wants it any more.
    @MainActor
    private final class Library {
        private(set) var asked: [Int] = []
        private var waiting: [Int: CheckedContinuation<PendingAttachment.State, Never>] = [:]
        var loadingNow: Int { waiting.count }

        func one(_ n: Int, _ kind: PendingAttachment.Kind = .photo) -> PendingAttachment {
            PendingAttachment(kind: kind, filename: "\(n).jpg", mime: "image/jpeg") { _ in
                self.asked.append(n)
                return await withTaskCancellationHandler {
                    await withCheckedContinuation { self.waiting[n] = $0 }
                } onCancel: {
                    Task { @MainActor in self.lose(n) }
                }
            }
        }

        func some(_ numbers: Range<Int>, _ kind: PendingAttachment.Kind = .photo) -> [PendingAttachment] {
            numbers.map { one($0, kind) }
        }

        func handOut(_ n: Int, bytes: Int? = nil) {
            let data = bytes.map { Data(count: $0) } ?? Data([UInt8(n)])
            waiting.removeValue(forKey: n)?.resume(returning: .here(File(data: data, filename: "\(n).jpg", mime: "image/jpeg", preview: nil)))
        }

        func lose(_ n: Int, _ loss: PendingAttachment.Loss = .notLoaded) {
            waiting.removeValue(forKey: n)?.resume(returning: .missing(loss))
        }
    }

    private let library = Library()
    private var said: [String] = []

    /// Lets everything that can go on do so.
    private func settle() async {
        for _ in 0..<200 { await Task.yield() }
    }

    private func strip(_ chosen: [PendingAttachment]) -> ComposerAttachments {
        let strip = ComposerAttachments()
        add(chosen, to: strip)
        return strip
    }

    private func add(_ chosen: [PendingAttachment], to strip: ComposerAttachments) {
        strip.add(chosen) { [weak self] in self?.said.append($0) }
    }

    private func giveBack(_ taken: [PendingAttachment], to strip: ComposerAttachments) -> String? {
        strip.giveBack(taken) { [weak self] in self?.said.append($0) }
    }

    // MARK: On the way here

    func testShowsAtOnceAndFillsInAsItComes() async {
        let photos = library.some(0..<3)
        let strip = strip(photos)
        XCTAssertEqual(strip.all.map(\.filename), ["0.jpg", "1.jpg", "2.jpg"])
        XCTAssertTrue(photos.allSatisfy(\.isArriving))
        XCTAssertEqual(library.asked, [])

        await settle()
        library.handOut(1)
        await settle()
        XCTAssertEqual(photos.map(\.isArriving), [true, false, true])
        XCTAssertEqual(photos[1].here?.data, Data([1]))
        XCTAssertEqual(photos.map(\.bytes), [0, 1, 0])
        for n in [0, 2] { library.handOut(n) }
        await settle()
        XCTAssertEqual(photos.map { $0.here?.data }, (0..<3).map { Data([UInt8($0)]) })
        XCTAssertEqual(said, [])
    }

    func testAFewPhotosAtATimeInTheOrderChosen() async {
        let photos = library.some(0..<10)
        let strip = strip(photos)
        await settle()
        XCTAssertEqual(library.asked, [0, 1, 2, 3])
        // Not wanted any more: never asked for.
        strip.remove(photos[4])
        library.handOut(2)
        await settle()
        XCTAssertEqual(library.asked, [0, 1, 2, 3, 5])
        for n in [0, 1, 3, 5, 6, 7, 8, 9] {
            library.handOut(n)
            await settle()
            XCTAssertLessThanOrEqual(library.loadingNow, 4)
        }
        XCTAssertEqual(library.asked, [0, 1, 2, 3, 5, 6, 7, 8, 9])
        XCTAssertEqual(strip.all.map(\.filename), [0, 1, 2, 3, 5, 6, 7, 8, 9].map { "\($0).jpg" })
        XCTAssertTrue(strip.all.allSatisfy { $0.here != nil })
        XCTAssertEqual(said, [])
    }

    /// Those that iCloud has to send first don't hold up those on the device.
    func testOneThatTakesLongLetsTheNextBegin() async {
        let turns = Turns(2, patience: .milliseconds(300))
        var began: [Int] = []
        func hang(_ numbers: Range<Int>) -> [Task<Void, Never>] {
            numbers.map { n in
                Task { await turns.take { began.append(n); try? await Task.sleep(for: .seconds(60)) } }
            }
        }
        var hanging = hang(0..<3)
        await settle()
        XCTAssertEqual(began, [0, 1])
        await turns.take { began.append(3) }
        XCTAssertEqual(began, [0, 1, 2, 3])
        // Nobody's turn has been given on twice.
        hanging.forEach { $0.cancel() }
        for one in hanging { await one.value }
        began = []
        hanging = hang(0..<3)
        await settle()
        XCTAssertEqual(began, [0, 1])
        hanging.forEach { $0.cancel() }
    }

    /// The next message with photos waits for the one before it, for as long as
    /// that takes. Until then it can be cancelled.
    func testATurnThatIsNotWantedAnyMore() async {
        let turns = Turns(1, patience: nil)
        var goOn: CheckedContinuation<Void, Never>!
        var done: [Int] = []
        let first = Task { await turns.take { await withCheckedContinuation { goOn = $0 } } }
        let others = (1...3).map { n in Task { await turns.take { done.append(n) } } }
        await settle()
        others[1].cancel()
        let hadItsTurn = await others[1].value
        XCTAssertFalse(hadItsTurn)
        XCTAssertEqual(done, [])
        goOn.resume()
        for one in [first, others[0], others[2]] {
            let hadItsTurn = await one.value
            XCTAssertTrue(hadItsTurn)
        }
        XCTAssertEqual(done, [1, 3])
        await turns.take { done.append(4) }
        XCTAssertEqual(done, [1, 3, 4])
    }

    func testVideosAndDocumentsOneByOneAndNothingElseWaitsForThem() async {
        let strip = strip(library.some(0..<3, .video) + library.some(3..<6) + library.some(6..<8, .document))
        await settle()
        XCTAssertEqual(library.asked, [0, 3, 4, 5, 6])
        for n in 0...7 {
            library.handOut(n)
            await settle()
        }
        XCTAssertEqual(library.asked, [0, 3, 4, 5, 6, 1, 2, 7])
        XCTAssertTrue(strip.all.allSatisfy { $0.here != nil })
    }

    func testOneThatIsTakenAwayWhileItLoads() async {
        let photo = library.one(7)
        photo.arrive()
        let send = Task { await photo.file() }
        await settle()
        photo.drop()
        let file = await send.value
        XCTAssertNil(file)
        XCTAssertTrue(photo.isMissing)
        await settle()
        XCTAssertEqual(library.loadingNow, 0)
        // And what is here can't be lost.
        let here = PendingAttachment(File(data: Data(), filename: "a.pdf", mime: "application/pdf", preview: nil))
        here.drop()
        XCTAssertNotNil(here.here)
    }

    /// The system's own loader answers twice now and then when it is told to
    /// stop.
    func testOneThatIsTakenAwayFromTheRealLibrary() async throws {
        let picture = try TestPictures.still(.jpeg, TestPictures.image(40, 40))
        for n in 0..<300 {
            let item = PhotosPickerItem(itemIdentifier: "\(n)")
            guard let provider = Self.provider(in: item) else { throw XCTSkip("this iOS keeps it elsewhere") }
            provider.registerDataRepresentation(forTypeIdentifier: UTType.jpeg.identifier, visibility: .all) { done in
                let coming = Progress(totalUnitCount: 1)
                coming.cancellationHandler = { done(nil, CocoaError(.userCancelled)) }
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.03) { done(picture, nil) }
                return coming
            }
            let photo = PendingAttachment(item)
            photo.arrive()
            if n % 50 == 0 {
                let file = await photo.file()
                XCTAssertEqual(file?.data, picture)
            } else {
                try await Task.sleep(for: .milliseconds(n % 5))
                photo.drop()
                XCTAssertTrue(photo.isMissing)
            }
        }
        try await Task.sleep(for: .milliseconds(100))
    }

    private static func provider(in value: Any, depth: Int = 0) -> NSItemProvider? {
        if let found = value as? NSItemProvider { return found }
        guard depth < 6 else { return nil }
        return Mirror(reflecting: value).children.lazy.compactMap { provider(in: $0.value, depth: depth + 1) }.first
    }

    /// A cancelled send gives the photos back; they go on loading.
    func testCancellingWhoeverWaitsLeavesItAsItIs() async {
        let photo = library.one(1)
        photo.arrive()
        let send = Task { await photo.file() }
        await settle()
        send.cancel()
        let file = await send.value
        XCTAssertNil(file)
        XCTAssertTrue(photo.isArriving)
        let again = Task { await photo.file() }
        await settle()
        library.handOut(1)
        let later = await again.value
        XCTAssertEqual(later?.data, Data([1]))
    }

    func testIsLoadedOnlyOnce() async {
        let photo = library.one(1)
        photo.arrive()
        photo.arrive()
        await settle()
        XCTAssertEqual(library.asked, [1])
        library.handOut(1)
        _ = await photo.file()
        photo.arrive()
        await settle()
        XCTAssertEqual(library.asked, [1])
    }

    /// However closely the photo's arrival follows on the question for it.
    func testNoArrivalIsMissed() async {
        for n in 0..<300 {
            let library = Library()
            let photo = library.one(1)
            photo.arrive()
            let asked = (0..<3).map { _ in Task { await photo.file() } }
            for _ in 0..<(n % 30) { await Task.yield() }
            while library.asked.isEmpty { await Task.yield() }
            library.handOut(1)
            for one in asked {
                let file = await one.value
                XCTAssertNotNil(file)
            }
        }
    }

    func testProgressOnlyWhileItSaysSomething() async {
        var tell: (@MainActor (Double) -> Void)!
        var end: ((PendingAttachment.State) -> Void)!
        let photo = PendingAttachment(kind: .photo, filename: "a.jpg", mime: "image/jpeg") { progress in
            tell = progress
            return await withCheckedContinuation { done in end = { done.resume(returning: $0) } }
        }
        photo.arrive()
        await settle()
        for (fraction, shown) in [(0, nil), (0.25, 0.25), (0.9, 0.9), (1, nil)] as [(Double, Double?)] {
            tell(fraction)
            XCTAssertEqual(photo.progress, shown)
        }
        end(.missing(.notLoaded))
        _ = await photo.file()
        XCTAssertTrue(photo.isMissing)
    }

    // MARK: All that the composer holds

    private static let twoLeftOut = "A message holds at most 10 attachments, so 2 were left out."

    func testWhatHasNoRoomIsSaidAtOnce() async {
        let strip = strip(library.some(0..<7, .document))
        XCTAssertEqual(strip.room, 3)
        XCTAssertEqual(said, [])
        add(library.some(7..<12, .document), to: strip)
        XCTAssertEqual(strip.room, 0)
        XCTAssertEqual(strip.all.last?.filename, "9.jpg")
        XCTAssertEqual(said, [Self.twoLeftOut])
        for n in 0..<10 {
            await settle()
            n == 8 ? library.lose(8, .unreadable) : library.handOut(n)
        }
        await settle()
        XCTAssertEqual(library.asked, Array(0..<10))
        // Once more along with what is missing, which would hide it.
        XCTAssertEqual(said, [Self.twoLeftOut, "Couldn't read 8.jpg. " + Self.twoLeftOut])
    }

    func testOfTheMissingIsToldOnceAndTogether() async {
        let photos = library.some(0..<4)
        let strip = strip(photos)
        await settle()
        for n in [1, 3] { library.lose(n) }
        await settle()
        // Still there, with a sign on them.
        XCTAssertEqual([strip.all.count, said.count], [4, 0])
        library.handOut(0)
        // The last one on its way is taken away: nothing is said of that one.
        strip.remove(photos[2])
        await settle()
        XCTAssertEqual(strip.all.map(\.filename), ["0.jpg"])
        XCTAssertEqual(said, ["Couldn't load 2 photos. If they're in iCloud, check your connection and choose them again."])
    }

    /// Some have begun, and end; the others never begin.
    func testLeavingTheChat() async {
        var strip: ComposerAttachments? = strip(library.some(0..<8) + library.some(8..<10, .document))
        await settle()
        XCTAssertEqual(library.asked.sorted(), [0, 1, 2, 3, 8])
        weak let left = strip
        strip = nil
        await settle()
        XCTAssertNil(left)
        XCTAssertEqual(library.asked.count, 5)
        XCTAssertEqual(library.loadingNow, 0)
        XCTAssertEqual(said, [])
        // And nobody else has to wait for them.
        let next = library.one(20)
        next.arrive()
        await settle()
        XCTAssertEqual(library.asked.last, 20)
        library.handOut(20)
    }

    func testWhatASendHasTakenOutlivesTheChat() async {
        var strip: ComposerAttachments? = strip(library.some(0..<6))
        let sent = strip!.take()
        XCTAssertEqual(strip!.all.count, 0)
        strip = nil
        for n in 0..<6 {
            await settle()
            n == 4 ? library.lose(n) : library.handOut(n)
        }
        await settle()
        XCTAssertEqual(sent.map { $0.here != nil }, [true, true, true, true, false, true])
        // The send speaks for itself.
        XCTAssertEqual(said, [])
    }

    func testWhatAFailedSendGivesBack() async {
        let strip = strip(library.some(0..<8))
        let sent = strip.take()
        await settle()
        library.lose(3)
        library.handOut(0)
        await settle()
        add(library.some(10..<15), to: strip)
        let lost = "Couldn't load 1 photo. If it's in iCloud, check your connection and choose it again. "
        XCTAssertEqual(giveBack(sent, to: strip), lost + Self.twoLeftOut)
        XCTAssertEqual(strip.all.map(\.filename), [0, 1, 2, 4, 5, 6, 7, 10, 11, 12].map { "\($0).jpg" })
        for n in [1, 2, 4, 5, 6, 7, 10, 11, 12] {
            await settle()
            XCTAssertEqual(said, [])
            // What can't be had now is told of as if it had never been away.
            n == 6 ? library.lose(6) : library.handOut(n)
            if n == 7 {
                await settle()
                XCTAssertEqual(said, [lost + Self.twoLeftOut])
                said = []
            }
        }
        await settle()
        XCTAssertEqual(strip.all.map(\.filename), [0, 1, 2, 4, 5, 7, 10, 11, 12].map { "\($0).jpg" })
        // What finds no room isn't loaded for nothing.
        XCTAssertEqual(library.asked.sorted(), Array(0..<8) + [10, 11, 12])
        XCTAssertEqual(library.loadingNow, 0)
        XCTAssertNil(giveBack([], to: strip))
        XCTAssertEqual(said, [])
    }

    // MARK: What is said of the missing

    func testNotes() async {
        func lost(_ loss: PendingAttachment.Loss, _ kind: PendingAttachment.Kind = .photo, _ name: String = "a") async -> PendingAttachment {
            let one = PendingAttachment(kind: kind, filename: name, mime: "") { _ in .missing(loss) }
            one.arrive()
            _ = await one.file()
            return one
        }
        let here = PendingAttachment(File(data: Data(), filename: "a", mime: "", preview: nil))
        XCTAssertNil(PendingAttachment.note([]))
        XCTAssertNil(PendingAttachment.note([here]))
        let photo = await lost(.notLoaded), film = await lost(.notLoaded, .video)
        XCTAssertEqual(PendingAttachment.note([here, photo]),
                       "Couldn't load 1 photo. If it's in iCloud, check your connection and choose it again.")
        XCTAssertEqual(PendingAttachment.note([film, film]),
                       "Couldn't load 2 videos. If they're in iCloud, check your connection and choose them again.")
        XCTAssertEqual(PendingAttachment.note([film, photo]),
                       "Couldn't load 2 files. If they're in iCloud, check your connection and choose them again.")
        let big = await lost(.tooBig, .document, "a.zip"), over = await lost(.overTotal, .document, "b.zip")
        let bad = await lost(.unreadable, .document, "c.zip")
        XCTAssertEqual(PendingAttachment.note([big, over, bad]),
                       "a.zip is over 100 MB, so it wasn't added. b.zip wasn't added: a message's attachments can total at most 100 MB. Couldn't read c.zip.")
        XCTAssertEqual(PendingAttachment.note([bad, big, big, over, over, bad]),
                       "2 files are over 100 MB, so they weren't added. 2 files weren't added: a message's attachments can total at most 100 MB. Couldn't read 2 files.")
        let pasted = await lost(.unreadable)
        XCTAssertEqual(PendingAttachment.note([pasted]), "Couldn't read 1 photo.")
        XCTAssertNil(PendingAttachment.leftOut(0))
        XCTAssertEqual(PendingAttachment.leftOut(1), "A message holds at most 10 attachments, so 1 was left out.")
        XCTAssertEqual(PendingAttachment.leftOut(3), "A message holds at most 10 attachments, so 3 were left out.")
    }

    // MARK: Pictures

    func testAPhotoIsCalledWhatItIs() async throws {
        let picture = try TestPictures.image(2000, 1000)
        let kinds: [(UTType, String, String)] = [(.jpeg, "image.jpeg", "image/jpeg"), (.png, "image.png", "image/png")]
        for (type, name, mime) in kinds {
            let data = try TestPictures.still(type, picture)
            // What the library HAS is a HEIC.
            guard case .here(let file) = await PendingAttachment.photo(data, filename: "image.heic", mime: "image/heic") else {
                return XCTFail("not here")
            }
            XCTAssertEqual([file.filename, file.mime], [name, mime])
            XCTAssertEqual(file.data, data)
            XCTAssertEqual(file.preview?.size, CGSize(width: 720, height: 360))
        }
        guard case .missing(.unreadable) = await PendingAttachment.photo(Data("no".utf8), filename: "a", mime: "") else {
            return XCTFail("that is no picture")
        }
    }

    func testAPhotoJustTaken() async throws {
        let taken = PendingAttachment(UIImage(cgImage: try TestPictures.image(2000, 1000)), filename: "photo.jpg")
        XCTAssertTrue(taken.isArriving)
        taken.arrive()
        let arrived = await taken.file()
        let file = try XCTUnwrap(arrived)
        XCTAssertEqual([file.filename, file.mime], ["photo.jpg", "image/jpeg"])
        XCTAssertEqual(file.preview?.size, CGSize(width: 720, height: 360))
        XCTAssertEqual(UIImage(data: file.data)?.size, CGSize(width: 2000, height: 1000))
    }

    // MARK: Documents

    private func withFiles(_ sizes: [Int], _ body: ([URL]) async throws -> Void) async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        try await body(try sizes.enumerated().map { n, size in
            let url = folder.appendingPathComponent("\(n).zip")
            try Data(count: size).write(to: url)
            return url
        })
    }

    func testDocumentsOneAfterTheOther() async throws {
        try await withFiles([60, 50, 40]) { urls in
            let strip = ComposerAttachments()
            let gone = urls[0].deletingLastPathComponent().appendingPathComponent("gone.pdf")
            let chosen = strip.documents([urls[0], urls[1], gone, urls[2]], most: 100)
            XCTAssertEqual(chosen.map(\.filename), ["0.zip", "1.zip", "gone.pdf", "2.zip"])
            XCTAssertEqual(chosen[2].mime, "application/pdf")
            add(chosen, to: strip)
            for one in chosen { _ = await one.file() }
            XCTAssertEqual(chosen.map(\.bytes), [60, 0, 0, 40])
            XCTAssertEqual(strip.all.map(\.filename), ["0.zip", "2.zip"])
            XCTAssertEqual(said, ["1.zip wasn't added: a message's attachments can total at most 100 MB. Couldn't read gone.pdf."])
        }
    }

    /// Whatever happens while the first one is still on its way.
    func testDocumentsNeverAddUpToTooMuch() async throws {
        try await withFiles([60, 50, 40]) { urls in
            for way in ["sent", "chosen later", "one taken away"] {
                let library = Library()
                let first = library.one(0, .document)
                let strip = strip([first])
                if way == "chosen later" { add(strip.documents([urls[0]], most: 100), to: strip) }
                add(strip.documents(way == "chosen later" ? [urls[2]] : urls, most: 100), to: strip)
                var all = strip.all
                if way == "sent" { all = strip.take() }
                if way == "one taken away" { strip.remove(all.remove(at: 1)) }
                await settle()
                XCTAssertTrue(all.allSatisfy(\.isArriving), way)
                library.handOut(0, bytes: 55)
                for one in all { _ = await one.file() }
                XCTAssertEqual(all.map(\.bytes), way == "sent" ? [55, 0, 0, 40] : way == "chosen later" ? [55, 0, 40] : [55, 0, 40], way)
            }
        }
    }

    /// Has a file and hears of everybody who wants to read it, before they can.
    private final class Keeper: NSObject, NSFilePresenter, @unchecked Sendable {
        let presentedItemURL: URL?
        let presentedItemOperationQueue = OperationQueue()
        private let lock = NSLock()
        private var count = 0
        private var waiting: [@Sendable () -> Void] = []
        private var letsGo: Bool
        var reads: Int { lock.withLock { count } }

        init(_ url: URL, letsGo: Bool = true) {
            self.letsGo = letsGo
            presentedItemURL = url
            presentedItemOperationQueue.qualityOfService = .userInitiated
        }

        func relinquishPresentedItem(toReader reader: @escaping @Sendable ((@Sendable () -> Void)?) -> Void) {
            let goesOn = lock.withLock {
                count += 1
                if !letsGo { waiting.append { reader(nil) } }
                return letsGo
            }
            if goesOn { reader(nil) }
        }

        func letGo() {
            let readers = lock.withLock {
                letsGo = true
                defer { waiting = [] }
                return waiting
            }
            readers.forEach { $0() }
        }
    }

    /// A cloud can take minutes: whoever waits for it holds one of the few
    /// threads there are.
    func testAFileThatIsNotWantedAnyMoreIsNotWaitedFor() async throws {
        try await withFiles([60]) { urls in
            let cloud = Keeper(urls[0], letsGo: false)
            NSFileCoordinator.addFilePresenter(cloud)
            defer { cloud.letGo(); NSFileCoordinator.removeFilePresenter(cloud) }
            let ended = expectation(description: "the read has ended")
            let read = Task {
                let outcome = await PickedFileReader.fetch(urls[0], budget: 100)
                ended.fulfill()
                return outcome
            }
            while cloud.reads == 0 { try await Task.sleep(for: .milliseconds(5)) }
            read.cancel()
            await fulfillment(of: [ended], timeout: 5)
            if case .here = await read.value { XCTFail("it was read") }
        }
    }

    /// Nothing waits for a cloud: not the app's other work, and not for long
    /// what was chosen along with it.
    func testFilesThatTakeLong() async throws {
        try await withFiles([60, 50]) { urls in
            let cloud = Keeper(urls[0], letsGo: false)
            NSFileCoordinator.addFilePresenter(cloud)
            defer { cloud.letGo(); NSFileCoordinator.removeFilePresenter(cloud) }
            let reads = (0..<64).map { _ in Task { await PickedFileReader.fetch(urls[0], budget: 100) } }
            while cloud.reads == 0 { try await Task.sleep(for: .milliseconds(5)) }
            let goesOn = expectation(description: "the app goes on")
            Task.detached { goesOn.fulfill() }
            await fulfillment(of: [goesOn], timeout: 5)

            let strip = ComposerAttachments()
            add(strip.documents(urls), to: strip)
            let last = await strip.all[1].file()
            XCTAssertEqual(last?.data.count, 50)
            XCTAssertTrue(strip.all[0].isArriving)
            cloud.letGo()
            let first = await strip.all[0].file()
            XCTAssertEqual(first?.data.count, 60)
            for read in reads {
                guard case .here = await read.value else { return XCTFail("it wasn't read") }
            }
        }
    }

    /// One that isn't wanted any more leaves its room to others, and isn't read.
    func testADocumentThatIsTakenAway() async throws {
        try await withFiles([60, 50]) { urls in
            let readers = urls.map { Keeper($0) }
            readers.forEach(NSFileCoordinator.addFilePresenter)
            defer { readers.forEach(NSFileCoordinator.removeFilePresenter) }
            let first = library.one(0, .document)
            let strip = strip([first])
            add(strip.documents(urls, most: 100), to: strip)
            let documents = Array(strip.all.dropFirst())
            await settle()
            strip.remove(documents[0])
            library.handOut(0, bytes: 1)
            let last = await documents[1].file()
            XCTAssertEqual(last?.data.count, 50)
            XCTAssertEqual(readers.map(\.reads), [0, 1])
        }
    }

    func testASendCountsTheDocumentsAgain() {
        func here(_ bytes: Int, _ mime: String) -> PendingAttachment {
            PendingAttachment(File(data: Data(count: bytes), filename: "a", mime: mime, preview: nil))
        }
        XCTAssertNil(PendingAttachment.tooMuch([here(60, "text/plain"), here(40, "text/plain")], most: 100))
        XCTAssertNil(PendingAttachment.tooMuch([here(60, "text/plain"), here(90, "video/mp4")], most: 100))
        XCTAssertEqual(PendingAttachment.tooMuch([here(60, "text/plain"), here(41, "text/plain")], most: 100),
                       "A message's attachments can total at most 100 MB. Take a file out and send again.")
    }
}
