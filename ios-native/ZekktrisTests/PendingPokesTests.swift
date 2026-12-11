import XCTest
import Foundation

// Host-less logic test: `Zekktris/PendingPokes.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// Pending pokes: reading the DM list's `pendingPoke` and POKE_STATE's
/// `pending`, and the rules that keep AppStore.pendingPokes in step with the
/// server — a live POKE, POKE_STATE, a DM-list reload — on servers with
/// features.poke_state and without.
final class PendingPokesTests: XCTestCase {

    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func ago(_ seconds: TimeInterval) -> String {
        PendingPokes.iso(now.addingTimeInterval(-seconds))
    }

    private func poke(_ id: String, _ type: String = "poke", secondsAgo: TimeInterval = 60,
                      count: Int = 1, seen: Bool = false) -> PendingPoke {
        PendingPoke(id: id, pokeType: type, emoji: type == "heart" ? "❤️" : "👉", initiatorId: "7",
                    createdAt: ago(secondsAgo), count: count, seen: seen)
    }

    // MARK: Reading it

    func testDecodesTheDMListShape() throws {
        let json = #"{"id":"901","pokeType":"heart","emoji":"❤️","initiatorId":"7","createdAt":"2026-12-08T17:11:00.000Z","count":3,"seen":true}"#
        let p = try JSONDecoder().decode(PendingPoke.self, from: Data(json.utf8))
        XCTAssertEqual(p, PendingPoke(id: "901", pokeType: "heart", emoji: "❤️", initiatorId: "7",
                                      createdAt: "2026-12-08T17:11:00.000Z", count: 3, seen: true))
        XCTAssertTrue(p.isUsable)
    }

    /// Channel is decoded in one piece with the rest of the DM list: a
    /// `pendingPoke` this build can't read must not cost every conversation.
    func testAnUnreadableOneDoesNotFailTheList() throws {
        struct Row: Decodable { let id: String; let pendingPoke: PendingPoke? }
        let rows = try JSONDecoder().decode([Row].self, from: Data(#"""
            [{"id":"1","pendingPoke":"not an object"},
             {"id":"2","pendingPoke":{"pokeType":"wave"}},
             {"id":"3"},
             {"id":"4","pendingPoke":null}]
            """#.utf8))
        XCTAssertEqual(rows.count, 4)
        XCTAssertEqual(rows[0].pendingPoke?.isUsable, false)
        XCTAssertEqual(rows[1].pendingPoke?.isUsable, false)
        XCTAssertNil(rows[2].pendingPoke)
        XCTAssertNil(rows[3].pendingPoke)
    }

    func testAMissingFieldTakesItsDefault() throws {
        let p = try JSONDecoder().decode(PendingPoke.self, from: Data(#"{"id":"5"}"#.utf8))
        XCTAssertEqual(p.pokeType, "poke")
        XCTAssertEqual(p.emoji, "👉")
        XCTAssertEqual(p.count, 1)
        XCTAssertFalse(p.seen)
    }

    func testReadsPokeStateSnakeCase() throws {
        let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(#"""
            {"id":"902","poke_type":"fire","emoji":"🔥","initiator_id":"7",
             "created_at":"2026-12-08T17:11:00.000Z","count":2,"seen":false}
            """#.utf8)) as? [String: Any])
        let p = try XCTUnwrap(PendingPoke(wire: wire))
        XCTAssertEqual(p.id, "902")
        XCTAssertEqual(p.pokeType, "fire")
        XCTAssertEqual(p.emoji, "🔥")
        XCTAssertEqual(p.initiatorId, "7")
        XCTAssertEqual(p.count, 2)
        XCTAssertFalse(p.seen)
        XCTAssertNil(PendingPoke(wire: ["poke_type": "poke"]), "no id, nothing to go on")
    }

    // MARK: A live POKE

    func testAPokeFromAnOlderServerGetsALocalIdAndTheTimeItArrived() {
        let p = PendingPokes.incoming(id: nil, pokeType: "wave", emoji: "👋", initiatorId: "7",
                                      createdAt: nil, now: now)
        XCTAssertTrue(p.id.hasPrefix("local-"))
        XCTAssertEqual(PendingPokes.date(p.createdAt), now)
        XCTAssertEqual(p.count, 1)
        XCTAssertFalse(p.seen)
    }

    func testTheFirstPokeIsPendingAndUnseen() {
        let p = poke("100")
        XCTAssertEqual(PendingPokes.receiving(nil, p, now: now), p)
    }

    /// The DM list (or POKE_STATE) already brought this one.
    func testTheSamePokeTwiceChangesNothing() {
        let held = poke("100", count: 2, seen: true)
        XCTAssertEqual(PendingPokes.receiving(held, poke("100"), now: now), held)
    }

    func testANewerPokeCountsTheOnesWaitingAndIsUnseen() {
        let next = PendingPokes.receiving(poke("100", count: 2, seen: true), poke("101", "heart"), now: now)
        XCTAssertEqual(next.id, "101")
        XCTAssertEqual(next.pokeType, "heart")
        XCTAssertEqual(next.count, 3)
        XCTAssertFalse(next.seen)
    }

    func testTheCountStopsAtTheServersSix() {
        let next = PendingPokes.receiving(poke("100", count: 6), poke("101"), now: now)
        XCTAssertEqual(next.count, PendingPokes.maxCount)
    }

    func testAnOlderPokeDeliveredLateKeepsTheNewer() {
        let held = poke("105")
        XCTAssertEqual(PendingPokes.receiving(held, poke("104"), now: now), held)
    }

    func testAnExpiredOneNoLongerCounts() {
        let stale = poke("100", secondsAgo: 73 * 3600, count: 4)
        XCTAssertEqual(PendingPokes.receiving(stale, poke("101"), now: now).count, 1)
    }

    /// An older server's pokes have local ids: each one that reaches us is
    /// the latest there.
    func testOlderServerPokesAlwaysReplace() {
        let first = PendingPokes.incoming(id: nil, pokeType: "poke", emoji: "👉", initiatorId: "7",
                                          createdAt: nil, now: now)
        let second = PendingPokes.incoming(id: nil, pokeType: "fire", emoji: "🔥", initiatorId: "7",
                                           createdAt: nil, now: now)
        let next = PendingPokes.receiving(first, second, now: now)
        XCTAssertEqual(next.id, second.id)
        XCTAssertEqual(next.count, 2)
    }

    // MARK: POKE_STATE

    func testStateNullClears() {
        XCTAssertNil(PendingPokes.applyingState(poke("100"), nil))
    }

    func testStateReplacesWhatWeHad() {
        let seen = poke("100", count: 2, seen: true)
        XCTAssertEqual(PendingPokes.applyingState(poke("100", count: 2), seen), seen)
        XCTAssertEqual(PendingPokes.applyingState(nil, seen), seen)
    }

    /// A state read a moment before a newer poke was stored.
    func testAnOlderStateKeepsTheNewerPoke() {
        let held = poke("110")
        XCTAssertEqual(PendingPokes.applyingState(held, poke("100", seen: true)), held)
    }

    // MARK: A DM-list reload

    func testAServerThatKeepsThemIsTheWholeTruth() {
        let current = ["a": poke("100"), "b": poke("200"), "c": poke("300")]
        let fetched = ["a": poke("100", seen: true), "d": poke("400")]
        let next = PendingPokes.hydrated(current, fetched: fetched, authoritative: true, changedSince: [])
        XCTAssertEqual(next, ["a": poke("100", seen: true), "d": poke("400")])
    }

    /// Without features.poke_state the list never carries pending pokes, and
    /// the ones made from live pokes would vanish on every reload.
    func testAnOlderServersListRemovesNothing() {
        let live = PendingPokes.incoming(id: nil, pokeType: "poke", emoji: "👉", initiatorId: "7",
                                         createdAt: nil, now: now)
        let next = PendingPokes.hydrated(["a": live], fetched: [:], authoritative: false, changedSince: [])
        XCTAssertEqual(next, ["a": live])
    }

    /// A cold start reads the list before READY says the server keeps them:
    /// what it carries still goes in.
    func testBeforeREADYTheListStillAdds() {
        let next = PendingPokes.hydrated([:], fetched: ["a": poke("100")], authoritative: false, changedSince: [])
        XCTAssertEqual(next, ["a": poke("100")])
    }

    /// A poke, an answer or a POKE_STATE that landed while the list was being
    /// fetched is newer than the list.
    func testWhatChangedDuringTheFetchStays() {
        let current = ["a": poke("101"), "b": poke("200", seen: true)]
        let fetched = ["a": poke("100"), "c": poke("300")]
        // "c" was dismissed here during the fetch (so it's absent locally).
        let next = PendingPokes.hydrated(current, fetched: fetched, authoritative: true,
                                         changedSince: ["a", "c"])
        XCTAssertEqual(next, ["a": poke("101")])
    }

    func testAnOlderListEntryNeverReplacesANewerOne() {
        let next = PendingPokes.hydrated(["a": poke("105")], fetched: ["a": poke("100")],
                                         authoritative: true, changedSince: [])
        XCTAssertEqual(next, ["a": poke("105")])
    }

    func testAnUnusableListEntryCountsAsNone() throws {
        let unusable = try JSONDecoder().decode(PendingPoke.self, from: Data("{}".utf8))
        let next = PendingPokes.hydrated(["a": poke("100")], fetched: ["a": unusable],
                                         authoritative: true, changedSince: [])
        XCTAssertEqual(next, [:])
    }

    /// A poke the list took away (answered or dismissed on another device
    /// while this one couldn't hear POKE_STATE) takes its delivered
    /// notification with it — not one only just sent, which a list read
    /// before the server stored it drops wrongly.
    func testWhatAReloadTookAwayLosesItsNotification() {
        let current = ["a": poke("100", secondsAgo: 600), "b": poke("200", secondsAgo: 5),
                       "c": poke("300", secondsAgo: 600), "d": poke("400", secondsAgo: 3600)]
        let next = ["c": poke("300", secondsAgo: 600, seen: true), "e": poke("500")]
        XCTAssertEqual(PendingPokes.droppedByFetch(current, next, now: now), ["a", "d"])
        XCTAssertEqual(PendingPokes.droppedByFetch(current, current, now: now), [])
        // A time it can't read counts as long ago.
        var unreadable = poke("600")
        unreadable.createdAt = "yesterday"
        XCTAssertEqual(PendingPokes.droppedByFetch(["f": unreadable], [:], now: now), ["f"])
    }

    /// A poke sent a moment ago may not be stored on the server yet, so
    /// nothing marks it seen until a little later (a device clock behind the
    /// server's reads it as sent in the future: just sent too).
    func testJustSent() {
        XCTAssertTrue(PendingPokes.isJustSent(poke("1", secondsAgo: 0.5), now: now))
        XCTAssertTrue(PendingPokes.isJustSent(poke("1", secondsAgo: -3), now: now))
        XCTAssertFalse(PendingPokes.isJustSent(poke("1", secondsAgo: 2.5), now: now))
        XCTAssertFalse(PendingPokes.isJustSent(poke("1", secondsAgo: 3600), now: now))
        var unreadable = poke("1")
        unreadable.createdAt = ""
        XCTAssertFalse(PendingPokes.isJustSent(unreadable, now: now))
    }

    // MARK: Time and order

    func testItExpiresAfterSeventyTwoHours() {
        XCTAssertFalse(poke("1", secondsAgo: 71 * 3600).isExpired(at: now))
        XCTAssertTrue(poke("1", secondsAgo: 73 * 3600).isExpired(at: now))
        var unreadable = poke("1")
        unreadable.createdAt = "yesterday"
        XCTAssertFalse(unreadable.isExpired(at: now), "a time it can't read never expires it")
    }

    func testNewestFirst() {
        XCTAssertTrue(PendingPokes.newestFirst(poke("1000"), poke("999")))
        XCTAssertFalse(PendingPokes.newestFirst(poke("999"), poke("1000")))
        let localNewer = PendingPoke(id: "local-x", pokeType: "poke", emoji: "👉", initiatorId: "7",
                                     createdAt: ago(10))
        XCTAssertTrue(PendingPokes.newestFirst(localNewer, poke("5", secondsAgo: 600)))
    }

    func testSnowflakesCompareAsNumbers() {
        XCTAssertTrue(PendingPokes.isNewer("100", than: "99"))
        XCTAssertFalse(PendingPokes.isNewer("99", than: "100"))
        XCTAssertFalse(PendingPokes.isNewer("local-a", than: "1"))
        XCTAssertFalse(PendingPokes.isNewer("1", than: "local-a"))
    }

    func testAgo() {
        XCTAssertEqual(PendingPokes.ago(ago(10), now: now), "just now")
        XCTAssertEqual(PendingPokes.ago(ago(50), now: now), "1m")
        XCTAssertEqual(PendingPokes.ago(ago(5 * 60), now: now), "5m")
        XCTAssertEqual(PendingPokes.ago(ago(2 * 3600 + 5), now: now), "2h")
        XCTAssertEqual(PendingPokes.ago(ago(3 * 86400), now: now), "3d")
        XCTAssertEqual(PendingPokes.ago("", now: now), "")
    }

    func testReadsTheServersTimesWithOrWithoutMilliseconds() {
        let withMillis = PendingPokes.date("2026-12-08T17:11:00.250Z")
        let without = PendingPokes.date("2026-12-08T17:11:00Z")
        XCTAssertNotNil(withMillis)
        XCTAssertNotNil(without)
        XCTAssertEqual(withMillis!.timeIntervalSince(without!), 0.25, accuracy: 0.001)
        XCTAssertEqual(PendingPokes.date(PendingPokes.iso(now)), now)
    }
}
