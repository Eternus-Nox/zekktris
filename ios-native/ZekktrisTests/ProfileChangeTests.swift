import XCTest

/// PublicUser and SelfUser are in the app; these are as much of them as counts.
private struct Person: PublicProfile {
    var username: String?
    var displayName: String?
    var avatarUrl: String?
    var bannerUrl: String?
    var bio: String?
    var status: String?
    var customStatus: String?
    var customStatusEmoji: String?
    var customStatusExpiresAt: String?
    var tagLabel: String?
}

final class ProfileChangeTests: XCTestCase {
    private func change(_ user: String) throws -> ProfileChange {
        let event = try JSONSerialization.jsonObject(with: Data(#"{"user":\#(user)}"#.utf8)) as? [String: Any]
        return try XCTUnwrap(ProfileChange(event))
    }

    private let ann: Person = {
        var ann = Person()
        ann.username = "ann"
        ann.displayName = "Ann"
        ann.avatarUrl = "/cdn/1/a.webp"
        ann.bannerUrl = "/cdn/1/b.webp"
        ann.bio = "hello"
        ann.status = "online"
        ann.customStatus = "busy"
        ann.customStatusEmoji = "x"
        ann.customStatusExpiresAt = "2030-01-01T00:00:00Z"
        ann.tagLabel = "ZK"
        return ann
    }()

    func testEverythingThatIsSeenOfAProfileIsTakenOver() throws {
        var now = ann
        let new = try change(#"""
        {"id":"1","username":"ann2","display_name":"Ann B","avatar_url":"/cdn/2/a.webp","banner_url":"/cdn/2/b.webp",
         "bio":"hi","custom_status":"free","custom_status_emoji":"y","custom_status_expires_at":null,"status":"idle"}
        """#)
        XCTAssertTrue(new.apply(to: &now))
        var expected = ann
        expected.username = "ann2"
        expected.displayName = "Ann B"
        expected.avatarUrl = "/cdn/2/a.webp"
        expected.bannerUrl = "/cdn/2/b.webp"
        expected.bio = "hi"
        expected.customStatus = "free"
        expected.customStatusEmoji = "y"
        expected.customStatusExpiresAt = nil
        expected.status = "idle"
        XCTAssertEqual(now, expected)
        XCTAssertFalse(new.apply(to: &now), "the same again is no change")
    }

    func testANullClearsAndWhatAnOlderServerLeavesOutStays() throws {
        var now = ann
        let new = try change(#"""
        {"id":"1","username":"ann","display_name":"Ann","avatar_url":null,"bio":null,"custom_status":null,"status":"online"}
        """#)
        XCTAssertTrue(new.apply(to: &now))
        XCTAssertNil(now.avatarUrl)
        XCTAssertNil(now.bio)
        XCTAssertNil(now.customStatus)
        XCTAssertEqual(now.bannerUrl, "/cdn/1/b.webp")
        XCTAssertEqual(now.customStatusEmoji, "x")
        XCTAssertEqual(now.tagLabel, "ZK")
    }

    func testOurOwnPictureFollowsAnotherDeviceButOurStatusDoesNot() throws {
        var me = ann
        me.status = "invisible"
        var expected = me
        expected.avatarUrl = "/cdn/2/a.webp"
        expected.bannerUrl = "/cdn/2/b.webp"
        expected.bio = nil
        let new = try change(#"""
        {"id":"1","username":"ann","display_name":"Ann","avatar_url":"/cdn/2/a.webp","banner_url":"/cdn/2/b.webp",
         "bio":null,"custom_status":null,"custom_status_emoji":null,"status":"offline"}
        """#)
        XCTAssertTrue(new.applyToOurselves(&me))
        XCTAssertEqual(me, expected)
        XCTAssertFalse(new.applyToOurselves(&me))
    }

    func testSomethingElseIsNoProfile() {
        XCTAssertNil(ProfileChange(nil))
        XCTAssertNil(ProfileChange([:]))
        XCTAssertNil(ProfileChange(["user": NSNull()]))
        XCTAssertNil(ProfileChange(["user": ["username": "ann"]]))
    }

    func testAFieldNobodyHasTypedInFollowsAnotherDeviceAndWhatWasTypedStays() {
        XCTAssertEqual(followSaved(typed: "Ann", before: "Ann", saved: "Ann B"), "Ann B")
        XCTAssertEqual(followSaved(typed: "Ann ", before: "Ann", saved: "Ann B"), "Ann B")
        XCTAssertEqual(followSaved(typed: "", before: nil, saved: "hello"), "hello")
        XCTAssertEqual(followSaved(typed: "hello", before: "hello", saved: nil), "")
        XCTAssertEqual(followSaved(typed: "Annie", before: "Ann", saved: "Ann B"), "Annie")
        XCTAssertEqual(followSaved(typed: "Annie!", before: "Ann", saved: "Annie"), "Annie!", "saved here while the typing went on")
    }
}
