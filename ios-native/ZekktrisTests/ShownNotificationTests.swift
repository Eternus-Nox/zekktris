import XCTest

final class ShownNotificationTests: XCTestCase {
    private func shown(_ title: String, _ body: String = "hello", group: Any? = nil) -> ShownNotification {
        ShownNotification(title: title, body: body, userInfo: group.map { [ShownNotification.groupKey: $0] } ?? [:])
    }

    func testItNamesTheChatItIsFromOrItDoesNot() {
        let family = Data("Family".utf8)
        for (shown, chat, isNamed) in [
            (shown("Bob"), .with("Bob"), true),
            (shown("Anna"), .with("Bob"), false),
            (shown("New message", "Open app to see message."), .with("Bob"), false),
            (shown("Bob", group: family), .group("Family"), true),
            (shown("Bob", "one  ·  #two", group: family), .group("Family"), true),
            (shown("Bob"), .group("Family"), false),
            (shown("Bob", group: Data("Friends".utf8)), .group("Family"), false),
            (shown("Bob", "hello  ·  #general"), .channel, true),
            (shown("Bob", "a  ·  #b  ·  #general"), .channel, true),
            (shown("Bob"), .channel, false),
            (shown("Bob", "#general"), .channel, false),
            (shown("Bob", "#general  ·  yes"), .channel, false),
            (shown("Bob", group: family), .channel, false),
        ] as [(ShownNotification, ShownNotification.Chat, Bool)] {
            XCTAssertEqual(shown.names(chat), isNamed, "\(shown) \(chat)")
        }
    }

    /// A push can say what it likes, but it is JSON.
    func testAServerCannotClaimThatAGroupWasShown() throws {
        for claim in [#""Family""#, #""RmFtaWx5""#, #"["Family"]"#, #"{"data": "RmFtaWx5"}"#, "7", "true", "null"] {
            let push = #"{"\#(ShownNotification.groupKey)": \#(claim)}"#
            let info = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(push.utf8)) as? [AnyHashable: Any])
            XCTAssertNil(ShownNotification(title: "Bob", body: "hello", userInfo: info).place, claim)
        }
    }
}
