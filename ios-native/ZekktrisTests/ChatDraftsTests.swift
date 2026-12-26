import XCTest

final class ChatDraftsTests: XCTestCase {
    override func setUp() { ChatDrafts.forgetAll() }
    override func tearDown() { ChatDrafts.forgetAll() }

    func testEachChatHasItsOwn() {
        ChatDrafts.save("half a ", for: "1")
        ChatDrafts.save("another", for: "2")
        XCTAssertEqual(["1", "2", "3"].map(ChatDrafts.of), ["half a ", "another", ""])
    }

    func testNothingStaysOfABlankOne() {
        ChatDrafts.save("hello", for: "1")
        ChatDrafts.save(" \n", for: "1")
        XCTAssertEqual(ChatDrafts.of("1"), "")
        XCTAssertEqual(UserDefaults.standard.dictionary(forKey: "zk.drafts.v1")?.count, 0)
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
