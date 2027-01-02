import XCTest

final class ChatDraftsTests: XCTestCase {
    private let real = ChatDrafts.folder

    override func setUp() {
        ChatDrafts.folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        ChatDrafts.forgetAll()
    }

    override func tearDown() {
        ChatDrafts.forgetAll()
        try? FileManager.default.removeItem(at: ChatDrafts.folder)
        ChatDrafts.folder = real
    }

    /// As if the app had been closed and opened again.
    private func startAgain() { let same = ChatDrafts.folder; ChatDrafts.folder = same }

    func testTheyAreThereAfterAStart() {
        ChatDrafts.save("half a thought", for: "1")
        startAgain()
        XCTAssertEqual(ChatDrafts.of("1"), "half a thought")
    }

    func testNoBackupTakesThemAlong() throws {
        ChatDrafts.save("half a thought", for: "1")
        XCTAssertEqual(try ChatDrafts.folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        XCTAssertNil(UserDefaults.standard.object(forKey: "zk.drafts.v1"))
    }

    func testThoseFromBeforeComeAlong() {
        ChatDrafts.save("newer", for: "1")
        UserDefaults.standard.set(["1": "older", "2": "another"], forKey: "zk.drafts.v1")
        UserDefaults.standard.set(["3": "given back"], forKey: "zk.drafts.back.v1")
        startAgain()
        XCTAssertEqual(["1", "2"].map(ChatDrafts.of), ["newer", "another"])
        XCTAssertNil(UserDefaults.standard.object(forKey: "zk.drafts.v1"))
        XCTAssertNil(UserDefaults.standard.object(forKey: "zk.drafts.back.v1"))
        startAgain()
        XCTAssertEqual(ChatDrafts.takeBack("3"), "given back")
    }

    func testAFileThatCannotBeReadYetIsNotWrittenOver() throws {
        ChatDrafts.save("half a thought", for: "1")
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: ChatDrafts.file.path)
        startAgain()
        ChatDrafts.save("something else", for: "2")
        XCTAssertEqual(ChatDrafts.of("1"), "")
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: ChatDrafts.file.path)
        XCTAssertEqual(ChatDrafts.of("1"), "half a thought")
    }

    func testEachChatHasItsOwn() {
        ChatDrafts.save("half a ", for: "1")
        ChatDrafts.save("another", for: "2")
        XCTAssertEqual(["1", "2", "3"].map(ChatDrafts.of), ["half a ", "another", ""])
    }

    func testNothingStaysOfABlankOne() {
        ChatDrafts.save("hello", for: "1")
        ChatDrafts.save(" \n", for: "1")
        XCTAssertEqual(ChatDrafts.of("1"), "")
        XCTAssertEqual(try String(contentsOf: ChatDrafts.file, encoding: .utf8), #"{"zk.drafts.v1":{}}"#)
    }

    func testWhoeverSignsInNextFindsNone() {
        ChatDrafts.save("for nobody else", for: "1")
        ChatDrafts.giveBack("nor this", for: "1")
        ChatDrafts.forgetAll()
        XCTAssertEqual(ChatDrafts.of("1"), "")
        XCTAssertEqual(ChatDrafts.takeBack("1"), "")
    }

    func testWhatASendGaveBackWaitsBesideTheDraft() {
        ChatDrafts.save("typed since", for: "1")
        ChatDrafts.giveBack("first", for: "1")
        ChatDrafts.giveBack(" ", for: "1")
        ChatDrafts.giveBack("second", for: "1")
        XCTAssertEqual(ChatDrafts.of("1"), "typed since")
        XCTAssertEqual(ChatDrafts.takeBack("2"), "")
        XCTAssertEqual(ChatDrafts.takeBack("1"), "first\nsecond")
        XCTAssertEqual(ChatDrafts.takeBack("1"), "", "taken once")
    }

    func testATextThatMayHaveGotThereKeepsItsNonce() {
        let sent = ComposerResend(nonce: "n", channelId: "1", text: "on my way", attachmentIds: [], replyToId: "7")
        ChatDrafts.remember(sent, for: "1")
        XCTAssertEqual(ChatDrafts.resend(for: "1"), sent)
        XCTAssertNil(ChatDrafts.resend(for: "2"))
        // The photos would be missing the next time.
        ChatDrafts.remember(ComposerResend(nonce: "n", channelId: "1", text: "look", attachmentIds: [UUID()], replyToId: nil), for: "1")
        XCTAssertNil(ChatDrafts.resend(for: "1"))
        ChatDrafts.remember(sent, for: "1")
        ChatDrafts.remember(nil, for: "1")
        XCTAssertNil(ChatDrafts.resend(for: "1"))
        ChatDrafts.remember(sent, for: "1")
        ChatDrafts.forgetAll()
        XCTAssertNil(ChatDrafts.resend(for: "1"))
    }

    func testWhatCameBackStandsAboveWhatWasTypedSince() {
        XCTAssertEqual(ChatDrafts.above("one", "two"), "one\ntwo")
        XCTAssertEqual(ChatDrafts.above("one", " "), "one")
        XCTAssertEqual(ChatDrafts.above("", "two"), "two")
        XCTAssertEqual(ChatDrafts.above("one", "one"), "one", "the same words once")
    }
}
