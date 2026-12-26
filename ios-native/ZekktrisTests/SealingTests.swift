import XCTest

@MainActor
final class SealingTests: XCTestCase {
    private let mine = Data(repeating: 7, count: 32)

    /// What goes to a chat of which the app knows `isEncrypted`, and which the
    /// server says is `isReally` encrypted; nil: it can't be asked.
    private func key(_ isEncrypted: Bool, _ isReally: Bool?, unlocked: Bool = true) async -> (Result<Data?, NotSent>, asked: Int) {
        var isEncrypted = isEncrypted, asked = 0
        do {
            let key = try await Sealing.key(isEncrypted: { isEncrypted }, key: { unlocked ? mine : nil }, isUpToDate: {
                asked += 1
                await Task.yield()
                isEncrypted = isReally ?? isEncrypted
                return isReally != nil
            })
            return (.success(key), asked)
        } catch {
            return (.failure(error as! NotSent), asked)
        }
    }

    func testNothingGoesReadableBecauseOfWhatTheAppKnewEarlier() async {
        for (knows, isReally, unlocked, expected, asks) in [
            (false, false, true, .success(nil), 1),
            (false, true, true, .success(mine), 1),
            (false, true, false, .failure(.locked), 1),
            (false, nil, true, .failure(.unknown), 1),
            // Encrypted, it can go without asking.
            (true, nil, true, .success(mine), 0),
            (true, nil, false, .failure(.locked), 0),
        ] as [(Bool, Bool?, Bool, Result<Data?, NotSent>, Int)] {
            let (got, asked) = await key(knows, isReally, unlocked: unlocked)
            XCTAssertEqual(got, expected, "\(knows) \(String(describing: isReally)) \(unlocked)")
            XCTAssertEqual(asked, asks)
        }
    }

    func testSeal() throws {
        XCTAssertEqual(try Sealing.seal("hello", with: nil), "hello")
        // A message of photos alone has no text, encrypted or not.
        XCTAssertEqual(try Sealing.seal("", with: mine), "")
        let sealed = try Sealing.seal("hello", with: mine)
        XCTAssertTrue(E2EE.isEncrypted(sealed))
        XCTAssertEqual(E2EE.decrypt(sealed, key: mine), "hello")
        // The longest the server takes.
        XCTAssertEqual(try Sealing.seal(String(repeating: "a", count: 2963), with: mine).count, 3997)
        XCTAssertThrowsError(try Sealing.seal(String(repeating: "a", count: 2964), with: mine)) {
            XCTAssertEqual($0 as? NotSent, .tooLong)
        }
        XCTAssertEqual(try Sealing.seal(String(repeating: "a", count: 4000), with: nil).count, 4000)
    }

    func testAListIsBelievedForAsLongAsTheAppIsConnected() {
        var age = ListAge()
        XCTAssertFalse(age.isUpToDate(isConnected: true, connection: 1))
        let first = age.ask(connection: 1)
        XCTAssertFalse(age.isUpToDate(isConnected: true, connection: 1), "no answer yet")
        age.answer(first)
        XCTAssertTrue(age.isUpToDate(isConnected: true, connection: 1))
        XCTAssertFalse(age.isUpToDate(isConnected: false, connection: 2))
        XCTAssertFalse(age.isUpToDate(isConnected: true, connection: 3), "it was away")

        let before = age.requests
        XCTAssertFalse(age.isNewer(than: before))
        age.answer(age.ask(connection: 2))
        XCTAssertTrue(age.isNewer(than: before))
        XCTAssertFalse(age.isUpToDate(isConnected: true, connection: 3), "from before it was connected again")
        age.answer(age.ask(connection: 3))
        XCTAssertTrue(age.isUpToDate(isConnected: true, connection: 3))
        age.forget()
        XCTAssertFalse(age.isUpToDate(isConnected: true, connection: 3))
        XCTAssertFalse(age.isNewer(than: 0))
    }

    /// Several things are sent while the list is being loaded, for which
    /// none of them had asked: each gets a list asked for after it.
    func testALoadIsSharedButNotHandedOutTwice() async {
        let shared = SharedLoad()
        var age = ListAge()
        func load() async {
            await shared.join {
                let request = age.ask(connection: 1)
                await Task.yield()
                age.answer(request)
            }
        }
        let early = Task { await load() }
        while age.requests == 0 { await Task.yield() }
        let sends = (1...20).map { _ in
            Task { () -> Bool in
                let before = age.requests
                await load()
                if !age.isNewer(than: before) { await load() }
                return age.isNewer(than: before)
            }
        }
        for send in sends {
            let isNewer = await send.value
            XCTAssertTrue(isNewer)
        }
        await early.value
        XCTAssertEqual(age.requests, 2, "one for all of them")
    }

    func testAnAbandonedLoadIsNotJoined() async {
        let shared = SharedLoad()
        var log: [String] = []
        var goOn: CheckedContinuation<Void, Never>?
        let old = Task { await shared.join { await withCheckedContinuation { goOn = $0 }; log.append("old") } }
        while goOn == nil { await Task.yield() }
        shared.abandon()
        let new = Task { await shared.join { await Task.yield(); log.append("new") } }
        let joins = Task { await shared.join { log.append("a second one") } }
        await new.value
        await joins.value
        goOn?.resume()
        await old.value
        XCTAssertEqual(log, ["new", "old"])
        await shared.join { log.append("next") }
        XCTAssertEqual(log.last, "next")
    }

    func testWhatWaitsGoesOnInTheOrderItCame() async {
        let line = Line()
        var out: [String] = []
        func send(_ text: String, to chat: String, whenKnown: Task<Void, Never>, fails: Bool = false) -> Task<Void, Never> {
            let place = line.place(in: chat)
            return Task {
                defer { line.leave(place) }
                await whenKnown.value
                if fails { return }
                await line.turn(of: place)
                await Task.yield()
                out.append(text)
            }
        }
        let known = Task { for _ in 0..<5 { await Task.yield() } }
        let later = Task { for _ in 0..<50 { await Task.yield() } }
        let sends = [
            send("1", to: "a", whenKnown: later), send("2", to: "a", whenKnown: known),
            send("3", to: "a", whenKnown: known, fails: true), send("4", to: "a", whenKnown: known),
            send("x", to: "b", whenKnown: known), send("5", to: "a", whenKnown: known),
        ]
        XCTAssertTrue(line.isAnyone(in: "a"))
        for send in sends { await send.value }
        XCTAssertEqual(out.filter { $0 != "x" }, ["1", "2", "4", "5"])
        XCTAssertEqual(out.first, "x", "another chat has a line of its own")
        XCTAssertFalse(line.isAnyone(in: "a"))
    }
}
