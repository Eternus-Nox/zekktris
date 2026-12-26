import XCTest

// Host-less logic test: SendMessageIntentHandler.swift, SiriMatching.swift and
// WidgetShared.swift are compiled into this bundle directly (project.yml ›
// targets › ZekktrisTests), so there is no app module to import.

/// Who Siri sends to when you don't say the whole username.
///
/// The risk this guards is a message going to the WRONG PERSON: matching is
/// deliberately loose so "Alex" finds "alexjmorgan94", and the price of loose
/// matching is that a near-miss must still ask rather than guess.
final class SiriRecipientTests: XCTestCase {

    private func dm(
        _ id: String, _ name: String, username: String? = nil, contact: String? = nil,
    ) -> WidgetDM {
        WidgetDM(id: id, name: name, streak: 0, avatarURL: nil,
                 isE2EE: false, peerUserId: "u-\(id)", peerUsername: username,
                 contactName: contact)
    }

    private lazy var people: [WidgetDM] = [
        dm("1", "Alex Morgan", username: "alexjmorgan94"),
        dm("2", "Priya", username: "priya_k"),
        dm("3", "Tom Nook", username: "tomnook"),
    ]

    func testFirstNameAloneFindsTheFullUsername() {
        let hit = SiriDirectory.rank(heard: "Alex", in: people)
        XCTAssertEqual(hit.map(\.id), ["1"])
    }

    func testSpokenNameWithSpacesMatchesARunTogetherUsername() {
        // Siri writes what it hears as words; the username has no space, and an
        // extra initial in the middle. Edit distance is what carries this one.
        let hit = SiriDirectory.rank(heard: "alex morgan", in: [people[0], people[1]])
        XCTAssertEqual(hit.map(\.id), ["1"])
    }

    func testUsernameSpokenDirectly() {
        XCTAssertEqual(SiriDirectory.rank(heard: "tomnook", in: people).map(\.id), ["3"])
    }

    func testAccentsAndCaseAreIgnored() {
        let jose = dm("4", "José", username: "jose")
        XCTAssertEqual(SiriDirectory.rank(heard: "JOSE", in: [jose]).map(\.id), ["4"])
    }

    func testAStrangerMatchesNobody() {
        XCTAssertTrue(SiriDirectory.rank(heard: "Wilhelmina", in: people).isEmpty)
    }

    func testTwoEquallyGoodMatchesAskRatherThanGuess() {
        let sams = [dm("a", "Sam Carter"), dm("b", "Sam Rivera")]
        let hits = SiriDirectory.rank(heard: "Sam", in: sams)
        XCTAssertEqual(hits.count, 2, "a tie must be handed back for disambiguation")
    }

    func testAClearLeaderIsPickedOverAWeakerNeighbour() {
        // "Priya" is exact; "Pria" is only close. The exact match should win
        // outright rather than producing a "which one?" prompt.
        let candidates = [people[1], dm("9", "Pria")]
        XCTAssertEqual(SiriDirectory.rank(heard: "Priya", in: candidates).map(\.id), ["2"])
    }

    func testExactBeatsPrefixBeatsSimilar() {
        XCTAssertEqual(SiriMatching.score(spoken: "alex", candidate: "alex"), 1.0)
        XCTAssertGreaterThan(
            SiriMatching.score(spoken: "alex", candidate: "alexjmorgan94"),
            SiriMatching.score(spoken: "alex", candidate: "alix"),
        )
    }

    /// A contact card's "Zekktris" instant-message entry: iOS passes the
    /// USERNAME as the handle and the card's real name as the display name.
    func testAContactCardHandleFindsTheAccount() {
        XCTAssertEqual(SiriDirectory.rank(heard: "alexjmorgan94", in: people).map(\.id), ["1"])
    }

    /// …and the real name on its own must not match somebody else. "Mom" is one
    /// edit from "Tom", which is how a message goes to the wrong person.
    func testAShortRealNameDoesNotFuzzyMatchAStranger() {
        XCTAssertTrue(SiriDirectory.rank(heard: "Mom", in: people).isEmpty)
    }

    /// The whole point of linking a card: Zekktris knows him as SRivera1337,
    /// the user says "Sam Rivera", and only the linked name bridges the two.
    func testALinkedContactNameResolvesTheConversation() {
        let linked = dm("9", "SRivera1337", username: "SRivera1337", contact: "Sam Rivera")
        XCTAssertEqual(SiriDirectory.rank(heard: "Sam Rivera", in: [linked]).map(\.id), ["9"])
        XCTAssertEqual(SiriDirectory.rank(heard: "Sam", in: [linked]).map(\.id), ["9"])
        // …and the handle keeps working.
        XCTAssertEqual(SiriDirectory.rank(heard: "SRivera1337", in: [linked]).map(\.id), ["9"])
    }

    func testTheUsernameIsMatchedEvenWhenTheDisplayNameIsNothingLike() {
        let alias = dm("7", "🌙 moonlight", username: "danielle")
        XCTAssertEqual(SiriDirectory.rank(heard: "Danielle", in: [alias]).map(\.id), ["7"])
    }

    /// Siri resolves a recipient again after the user picks one. Someone found
    /// on the server comes back with our handle and their display name, and
    /// neither may land on a similar name in the snapshot of recent DMs.
    func testOurHandleIsFinalAndNeverFallsBackToTheName() {
        let dan = dm("1", "Dan Rivera")
        let sam = dm("2", "Sam Rivera")
        // Not in the snapshot: nobody, so the server is asked next.
        XCTAssertTrue(SiriDirectory.matches(candidates: ["zekktris:u-2", "Sam Rivera"], in: [dan]).isEmpty)
        // In it: exactly them, by id.
        XCTAssertEqual(
            SiriDirectory.matches(candidates: ["zekktris:u-2", "Sam Rivera"], in: [dan, sam]).map(\.id), ["2"],
        )
        // Without our handle, the spoken name is ranked as before.
        XCTAssertEqual(SiriDirectory.matches(candidates: ["Dan Rivera"], in: [dan, sam]).map(\.id), ["1"])
    }

    /// Whichever way the conversation is found, whether it is encrypted, and
    /// with which key, is the server's word: what the app has written down can
    /// be from before the other side turned encryption on.
    func testWhatTheServerSaysOfAConversationCounts() {
        func onServer(_ id: String, _ name: String, verifier: String? = nil) -> SiriRemote.Conversation {
            SiriRemote.Conversation(id: id, isE2EE: verifier != nil, e2eeVerifier: verifier,
                                    displayName: name, username: nil, peerUserId: "u-\(id)")
        }
        let all = [onServer("1", "Dan Rivera"), onServer("2", "Sam Rivera", verifier: "v")]
        // The user calls them something else, and the app thinks it is readable.
        let snapshot = [dm("2", "Captain"), dm("3", "Gone Since")]
        func target(_ id: String? = nil, _ heard: String...) -> SiriRemote.Conversation? {
            SiriDirectory.target(conversationId: id, candidates: heard, snapshot: snapshot, in: all)
        }
        XCTAssertEqual(target("2", "Dan Rivera"), all[1])
        XCTAssertEqual(target(nil, "zekktris:u-2", "Dan Rivera"), all[1])
        XCTAssertEqual(target(nil, "Captain"), all[1])
        XCTAssertEqual(target(nil, "Sam Rivera"), all[1])
        XCTAssertEqual(target(nil, "Dan"), all[0])
        // One that isn't there any more isn't sent to.
        XCTAssertNil(target("3", "Gone Since"))
        // The answer to a group's message isn't for its writer alone.
        XCTAssertNil(SiriDirectory.target(
            conversationId: "9", isForGroup: true, candidates: ["zekktris:u-2", "Sam Rivera"], snapshot: snapshot, in: all))
        XCTAssertNil(target())
    }
}
