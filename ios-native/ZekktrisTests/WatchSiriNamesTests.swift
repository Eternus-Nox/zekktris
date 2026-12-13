import XCTest

// Host-less logic test: WatchSiriNames.swift, SiriMatching.swift and
// WatchSync.swift are compiled into this bundle directly (project.yml ›
// targets › ZekktrisTests), so there is no app module to import.

/// What Siri on the WATCH may call each DM, and what the phone sends it.
///
/// The phone's Siri learns a DM nickname ("wifey") from its donations; the
/// watch's has only the names the phone syncs, so "Send a Zekktris message to
/// wifey" found nobody there. The risks guarded here: a nickname that isn't
/// matched, and one that is published although two people share it (or once
/// did) — on the wrist a phrase matches EXACTLY, and an ambiguous alias would
/// send to whichever person Siri picked.
final class WatchSiriNamesTests: XCTestCase {

    private typealias Source = WatchSiriNames.Source
    private typealias Entry = WatchSiriNames.Entry

    private func src(
        _ id: String, _ name: String, card: String? = nil, nick: String? = nil, user: String? = nil,
    ) -> Source {
        Source(id: id, name: name, contactName: card, nickname: nick, username: user)
    }

    private func id(_ channel: String, _ kind: WatchSiriNames.Kind, _ name: String) -> String {
        WatchSiriNames.entryId(channel: channel, kind: kind, name: name)
    }
    private func nm(_ channel: String, _ name: String) -> String { id(channel, .name, name) }
    private func zk(_ channel: String, _ name: String) -> String { id(channel, .zekktrisName, name) }
    private func fn(_ channel: String, _ name: String) -> String { id(channel, .firstName, name) }
    private func nn(_ channel: String, _ name: String) -> String { id(channel, .nickname, name) }

    private func names(_ groups: [WatchSiriNames.Group], _ index: Int) -> [String] {
        groups[index].entries.map(\.name)
    }

    private func solo(_ dm: Source) -> [Entry] {
        WatchSiriNames.groups(targets: [dm], all: [dm])[0].entries
    }

    // MARK: Matching a spoken name (both watch Siri paths)

    func testTheNicknameFindsThePerson() {
        let wife = src("c1", "Jessica Hale", nick: "wifey", user: "jess_p")
        let other = src("c2", "Sam Rivera", user: "srivera")
        let candidates = [wife, other].map { SiriCandidate(id: $0.id, names: WatchSiriNames.matchNames($0)) }
        XCTAssertEqual(SiriMatching.rank(heard: "wifey", in: candidates).map(\.id), ["c1"])
        XCTAssertEqual(SiriMatching.rank(heard: "Wifey", in: candidates).map(\.id), ["c1"])
        // The other names still work.
        XCTAssertEqual(SiriMatching.rank(heard: "Jessica", in: candidates).map(\.id), ["c1"])
    }

    func testWithoutTheNicknameNobodyIsFound() {
        // What the watch had before the phone sent nicknames.
        let wife = src("c1", "Jessica Hale", user: "jess_p")
        let candidates = [SiriCandidate(id: wife.id, names: WatchSiriNames.matchNames(wife))]
        XCTAssertEqual(SiriMatching.rank(heard: "wifey", in: candidates), [])
    }

    func testMatchNamesSkipsBlanksAndKeepsTheRest() {
        let dm = src("c1", "Jessica", card: "  ", nick: " wifey ", user: "")
        XCTAssertEqual(WatchSiriNames.matchNames(dm), ["wifey", "Jessica"])
    }

    // MARK: Names published for a phrase ("…to <name> on Zekktris")

    func testANicknameIsPublishedAsAnAlias() {
        let wife = src("c1", "Jessica Hale", nick: "wifey")
        let groups = WatchSiriNames.groups(targets: [wife], all: [wife])
        XCTAssertEqual(groups[0].entries, [
            Entry(id: nm("c1", "Jessica Hale"), name: "Jessica Hale"),
            Entry(id: fn("c1", "Jessica"), name: "Jessica"),
            Entry(id: nn("c1", "wifey"), name: "wifey"),
        ])
        XCTAssertTrue(groups[0].recent)
    }

    func testIdsAreStableAndCarryNoName() {
        // The published 64-bit FNV-1a vectors: the same in every process,
        // unlike String.hashValue, so an id indexed in one run resolves in the
        // next.
        XCTAssertEqual(WatchSiriNames.fnv1a(""), "cbf29ce484222325")
        XCTAssertEqual(WatchSiriNames.fnv1a("a"), "af63dc4c8601ec8c")
        XCTAssertEqual(nn("c1", "wifey"), "c1|nn|edcd2e933a29155f")
        XCTAssertEqual(nm("c1", "Jessica Hale"), "c1|nm|" + WatchSiriNames.fnv1a("jessicahale"))
        // By how it sounds: the same name typed differently is one id.
        XCTAssertEqual(nn("c1", " Wifey "), nn("c1", "wifey"))
        XCTAssertFalse(nn("c1", "wifey").contains("wifey"))
        // Each kind of name has its own.
        XCTAssertNotEqual(fn("c1", "Jess"), nn("c1", "Jess"))
    }

    func testEveryIdLeadsBackToItsDM() {
        XCTAssertEqual(WatchSiriNames.channelId(of: nm("c1", "Jessica Hale")), "c1")
        XCTAssertEqual(WatchSiriNames.channelId(of: zk("c1", "jess_p")), "c1")
        XCTAssertEqual(WatchSiriNames.channelId(of: fn("c1", "Jessica")), "c1")
        XCTAssertEqual(WatchSiriNames.channelId(of: nn("c1", "wifey")), "c1")
        // Older builds' ids too.
        XCTAssertEqual(WatchSiriNames.channelId(of: "c1"), "c1")
        XCTAssertEqual(WatchSiriNames.channelId(of: "c1|fn"), "c1")
    }

    func testOlderBuildsIdsAreNeverCurrent() {
        // They name a DM but not which of its names: nothing can tell whether
        // the word under them still means that person.
        let groups = WatchSiriNames.groups(
            targets: [src("c1", "Jessica Hale", nick: "wifey")],
            all: [src("c1", "Jessica Hale", nick: "wifey")],
        )
        for old in ["c1", "c1|zk", "c1|fn", "c1|nn"] {
            XCTAssertFalse(WatchSiriNames.isCurrent(old, in: groups), old)
        }
    }

    func testAMovedNicknameNoLongerNamesTheOldPerson() {
        // Siri's index is rebuilt only after a send through the App Intent, so
        // it can still hold "babe" → Alice after the user moved "babe" to Carol.
        let before = WatchSiriNames.groups(
            targets: [src("a", "Alice Hale", nick: "babe"), src("c", "Carol Lane")],
            all: [src("a", "Alice Hale", nick: "babe"), src("c", "Carol Lane")],
        )
        let indexed = nn("a", "babe")
        XCTAssertTrue(WatchSiriNames.isCurrent(indexed, in: before))

        let after = WatchSiriNames.groups(
            targets: [src("a", "Alice Hale", nick: "ex"), src("c", "Carol Lane", nick: "babe")],
            all: [src("a", "Alice Hale", nick: "ex"), src("c", "Carol Lane", nick: "babe")],
        )
        // The old entry still names Alice's DM, which is why the App Intent
        // checks it before sending, and reads the full name back.
        XCTAssertEqual(WatchSiriNames.channelId(of: indexed), "a")
        XCTAssertFalse(WatchSiriNames.isCurrent(indexed, in: after))
        XCTAssertTrue(WatchSiriNames.needsConfirmation(entityId: indexed, relayed: true, groups: after))
        XCTAssertFalse(WatchSiriNames.needsConfirmation(entityId: nn("c", "babe"), relayed: true, groups: after))
        XCTAssertTrue(WatchSiriNames.isCurrent(nm("a", "Alice Hale"), in: after))
    }

    func testAMovedFirstNameNoLongerNamesTheOldPerson() {
        // Jess Smith renamed herself Alex; "Jess" is now Jessica Wong's
        // nickname. The index may still hold "Jess" for the first one.
        let before = WatchSiriNames.groups(
            targets: [src("a", "Jess Smith"), src("b", "Jessica Wong")],
            all: [src("a", "Jess Smith"), src("b", "Jessica Wong")],
        )
        let indexed = fn("a", "Jess")
        XCTAssertTrue(WatchSiriNames.isCurrent(indexed, in: before))
        let after = WatchSiriNames.groups(
            targets: [src("a", "Alex Smith"), src("b", "Jessica Wong", nick: "Jess")],
            all: [src("a", "Alex Smith"), src("b", "Jessica Wong", nick: "Jess")],
        )
        XCTAssertFalse(WatchSiriNames.isCurrent(indexed, in: after))
        XCTAssertTrue(WatchSiriNames.needsConfirmation(entityId: indexed, relayed: true, groups: after))
        XCTAssertTrue(WatchSiriNames.isCurrent(fn("a", "Alex"), in: after))
    }

    func testOnlyACurrentNameForARecentDMSendsWithoutAsking() {
        let groups = WatchSiriNames.groups(
            targets: [src("c1", "Jessica Hale", nick: "wifey")],
            all: [src("c1", "Jessica Hale", nick: "wifey")],
        )
        XCTAssertFalse(WatchSiriNames.needsConfirmation(entityId: nn("c1", "wifey"), relayed: true, groups: groups))
        // A DM known only from the directory is always read back.
        XCTAssertTrue(WatchSiriNames.needsConfirmation(entityId: nn("c1", "wifey"), relayed: false, groups: groups))
    }

    func testANicknameTwoPeopleShareIsNotPublished() {
        let a = src("a", "Jessica Hale", nick: "babe")
        let b = src("b", "Chris Lane", nick: "Babe")
        let groups = WatchSiriNames.groups(targets: [a, b], all: [a, b])
        XCTAssertEqual(names(groups, 0), ["Jessica Hale", "Jessica"])
        XCTAssertEqual(names(groups, 1), ["Chris Lane", "Chris"])
    }

    func testANicknameThatSoundsLikeSomeoneElsesNameIsNotPublished() {
        // An emoji or an accent can't be heard: "Jess ❤️" is "Jess".
        let a = src("a", "Jessica Hale", nick: "Jess ❤️")
        let b = src("b", "Jess Wong")
        let groups = WatchSiriNames.groups(targets: [a, b], all: [a, b])
        XCTAssertEqual(names(groups, 0), ["Jessica Hale", "Jessica"])
        XCTAssertEqual(names(groups, 1), ["Jess Wong"])

        let c = src("c", "Jessica Hale", nick: "Zoë")
        let d = src("d", "Zoe Park")
        let accents = WatchSiriNames.groups(targets: [c, d], all: [c, d])
        XCTAssertEqual(names(accents, 0), ["Jessica Hale", "Jessica"])
        XCTAssertEqual(names(accents, 1), ["Zoe Park"])
    }

    func testANicknameThatCantBeSpokenIsNotPublished() {
        XCTAssertEqual(solo(src("a", "Jessica Hale", nick: "❤️")), [
            Entry(id: nm("a", "Jessica Hale"), name: "Jessica Hale"),
            Entry(id: fn("a", "Jessica"), name: "Jessica"),
        ])
        // One letter is an initial (the two-sound minimum).
        XCTAssertEqual(solo(src("b", "Jessica Hale", nick: "J")).count, 2)
        XCTAssertEqual(solo(src("c", "Jessica Hale", nick: "J.J.")).last?.name, "J.J.")
    }

    func testStyledAndPunctuatedNamesClash() {
        // "D.J." and "DJ" sound the same; so do styled letters and plain ones,
        // and a letter drawn as an emoji says nothing.
        let pairs: [(String, String)] = [
            ("D.J.", "DJ Khan"), ("Big Mike", "BigMike"),
            ("\u{FF2A}\u{FF25}\u{FF33}\u{FF33}", "Jess Wong"),
            ("\u{1D4D9}\u{1D4EE}\u{1D4FC}\u{1D4FC}", "Jess Wong"),
            ("Jess \u{1F17F}\u{FE0F}", "Jess Wong"),
        ]
        for (nick, other) in pairs {
            let a = src("a", "Priya Kapoor", nick: nick)
            let b = src("b", other)
            let groups = WatchSiriNames.groups(targets: [a, b], all: [a, b])
            XCTAssertEqual(names(groups, 0), ["Priya Kapoor", "Priya"], nick)
        }
    }

    func testALookalikeNameBlocksThePlainOne() {
        // Fancy-text letters and invisible padding read as "Sam": an alias
        // "Sam" next to them would send to whichever one Siri picked.
        let lookalikes = [
            "ⓢⓐⓜ", "Ⓢⓐⓜ", "ⓈⒶⓂ", "⒮⒜⒨", "🅂🄰🄼", "ˢᵃᵐ", "Sᵃm",
            "Sam\u{3164}", "\u{3164}Sam", "Sam\u{FFA0}", "Sa\u{200D}m",
            "Sam\u{FE0F}", "S\u{FE0F}am",
        ]
        for lookalike in lookalikes {
            let b = src("b", lookalike)
            let byNickname = WatchSiriNames.groups(
                targets: [src("a", "Priya Kapoor", nick: "Sam"), b],
                all: [src("a", "Priya Kapoor", nick: "Sam"), b],
            )
            XCTAssertEqual(names(byNickname, 0), ["Priya Kapoor", "Priya"], lookalike)
            let byFirstName = WatchSiriNames.groups(targets: [src("a", "Sam Rivera"), b], all: [src("a", "Sam Rivera"), b])
            XCTAssertEqual(names(byFirstName, 0), ["Sam Rivera"], lookalike)
            // The look-alike itself is still published under its own name.
            XCTAssertEqual(names(byFirstName, 1), [lookalike], lookalike)
        }
    }

    func testACircledCapitalMIsALetter() {
        // The server capitalizes the first letter, so fancy text that starts
        // with m arrives as "Ⓜ…" — the one circled letter that is an emoji.
        let a = src("a", "Priya Kapoor", nick: "Mary")
        let b = src("b", "Ⓜⓐⓡⓨ")
        let groups = WatchSiriNames.groups(targets: [a, b], all: [a, b])
        XCTAssertEqual(names(groups, 0), ["Priya Kapoor", "Priya"])
    }

    func testALookalikeOldChatDoesNotTakeARecentName() {
        let recent = src("r", "Sam Rivera")
        let old = src("o", "ⓢⓐⓜ")
        let groups = WatchSiriNames.groups(targets: [recent], all: [recent, old])
        XCTAssertEqual(WatchSiriNames.suggested(groups, limit: 70).map(\.name), ["Sam Rivera", "Sam"])
    }

    func testANicknameThatIsSomeoneElsesNameIsNotPublished() {
        // "Sam" would send to whichever of the two Siri picked.
        let a = src("a", "Jessica Hale", nick: "Sam")
        let b = src("b", "Sam")
        let groups = WatchSiriNames.groups(targets: [a, b], all: [a, b])
        XCTAssertEqual(names(groups, 0), ["Jessica Hale", "Jessica"])
        XCTAssertEqual(names(groups, 1), ["Sam"])
    }

    func testANicknameThatIsSomeoneElsesFirstNameIsNotPublished() {
        let a = src("a", "Jessica Hale", nick: "Sam")
        let b = src("b", "Sam Rivera")
        let groups = WatchSiriNames.groups(targets: [a, b], all: [a, b])
        XCTAssertEqual(names(groups, 0), ["Jessica Hale", "Jessica"])
        // Nor does Sam Rivera keep "Sam": it is claimed twice now.
        XCTAssertEqual(names(groups, 1), ["Sam Rivera"])
    }

    func testANicknameThatIsSomeoneElsesZekktrisNameIsNotPublished() {
        // B's account is called "Mom", linked to a card with another name.
        let a = src("a", "Jessica Hale", nick: "Mom")
        let b = src("b", "Mom", card: "Dana Hale")
        let groups = WatchSiriNames.groups(targets: [a, b], all: [a, b])
        XCTAssertEqual(names(groups, 0), ["Jessica Hale", "Jessica"])
        XCTAssertEqual(groups[1].entries, [
            Entry(id: nm("b", "Dana Hale"), name: "Dana Hale"),
            Entry(id: zk("b", "Mom"), name: "Mom"),
            Entry(id: fn("b", "Dana"), name: "Dana"),
        ])
    }

    func testANicknameThatIsTheirOwnNameIsNotRepeated() {
        XCTAssertEqual(solo(src("a", "Alex", nick: "alex")), [Entry(id: nm("a", "Alex"), name: "Alex")])
    }

    func testANicknameThatIsTheirFirstNameIsPublishedOnce() {
        // As the card spells it.
        XCTAssertEqual(solo(src("a", "Jessica Hale", nick: "jessica")), [
            Entry(id: nm("a", "Jessica Hale"), name: "Jessica Hale"),
            Entry(id: fn("a", "Jessica"), name: "Jessica"),
        ])
    }

    func testABlankOrPaddedNicknameIsTrimmed() {
        XCTAssertEqual(solo(src("b", "Priya Kapoor", nick: "   ")), [
            Entry(id: nm("b", "Priya Kapoor"), name: "Priya Kapoor"),
            Entry(id: fn("b", "Priya"), name: "Priya"),
        ])
        XCTAssertEqual(solo(src("c", "Priya Kapoor", nick: " pri ")), [
            Entry(id: nm("c", "Priya Kapoor"), name: "Priya Kapoor"),
            Entry(id: fn("c", "Priya"), name: "Priya"),
            Entry(id: nn("c", "pri"), name: "pri"),
        ])
    }

    func testARecentNicknameIsNotTakenByAnOldChat() {
        // Two tiers, as for first names: a poke target's alias only has to be
        // unambiguous among the poke targets, so an old chat with someone
        // called "Wifey" can't take the word from the person messaged daily.
        let wife = src("c1", "Jessica Hale", nick: "wifey")
        let old = src("c9", "Wifey")
        let groups = WatchSiriNames.groups(targets: [wife], all: [wife, old])
        XCTAssertTrue(names(groups, 0).contains("wifey"))
        // And the old chat isn't given "Wifey" in the index either.
        let suggested = WatchSiriNames.suggested(groups, limit: 70)
        XCTAssertEqual(suggested.filter { $0.name.lowercased() == "wifey" }.map(\.id), [nn("c1", "wifey")])
    }

    func testAnOldChatsNicknameMustBeUnambiguousEverywhere() {
        let recent = src("r", "Robert Hill")
        let old = src("o", "Jessica Hale", nick: "Robert")
        let groups = WatchSiriNames.groups(targets: [recent], all: [recent, old])
        XCTAssertEqual(names(groups, 1), ["Jessica Hale", "Jessica"])
    }

    func testAnOldChatsUnambiguousNicknameIsPublished() {
        let recent = src("r", "Robert Hill")
        let old = src("o", "Jessica Hale", nick: "Jess")
        let groups = WatchSiriNames.groups(targets: [recent], all: [recent, old])
        XCTAssertFalse(groups[1].recent)
        XCTAssertEqual(groups[1].entries, [
            Entry(id: nm("o", "Jessica Hale"), name: "Jessica Hale"),
            Entry(id: fn("o", "Jessica"), name: "Jessica"),
            Entry(id: nn("o", "Jess"), name: "Jess"),
        ])
        XCTAssertTrue(WatchSiriNames.suggested(groups, limit: 70).contains(Entry(id: nn("o", "Jess"), name: "Jess")))
    }

    // MARK: First names, card names, the index budget

    func testFirstNamesAreStillPublishedOnlyWhenUnambiguous() {
        let a = src("a", "Sam Rivera")
        let b = src("b", "Sam Smith")
        let c = src("c", "Priya Kapoor")
        let groups = WatchSiriNames.groups(targets: [a, b, c], all: [a, b, c])
        XCTAssertEqual(names(groups, 0), ["Sam Rivera"])
        XCTAssertEqual(names(groups, 1), ["Sam Smith"])
        XCTAssertEqual(names(groups, 2), ["Priya Kapoor", "Priya"])
    }

    func testFirstNamesThatSoundTheSameAreAmbiguous() {
        let a = src("a", "Zoë Smith")
        let b = src("b", "Zoe Park")
        let groups = WatchSiriNames.groups(targets: [a, b], all: [a, b])
        XCTAssertEqual(names(groups, 0), ["Zoë Smith"])
        XCTAssertEqual(names(groups, 1), ["Zoe Park"])
    }

    func testALinkedCardIsPublishedUnderBothNames() {
        XCTAssertEqual(solo(src("a", "SRivera1337", card: "Sam Rivera")), [
            Entry(id: nm("a", "Sam Rivera"), name: "Sam Rivera"),
            Entry(id: zk("a", "SRivera1337"), name: "SRivera1337"),
            Entry(id: fn("a", "Sam"), name: "Sam"),
        ])
        // Not twice when the two sound the same.
        XCTAssertEqual(solo(src("b", "sam_rivera", card: "Sam Rivera")).map(\.name), ["Sam Rivera", "Sam"])
    }

    func testTheIndexTakesWholeGroupsWithinTheLimit() {
        let a = src("a", "Jessica Hale", nick: "wifey")  // 3 names
        let b = src("b", "Priya Kapoor")                 // 2 names
        let groups = WatchSiriNames.groups(targets: [a], all: [a, b])
        XCTAssertEqual(WatchSiriNames.suggested(groups, limit: 4).map(\.id),
                       [nm("a", "Jessica Hale"), fn("a", "Jessica"), nn("a", "wifey")])
        XCTAssertEqual(WatchSiriNames.suggested(groups, limit: 5).count, 5)
    }

    func testANameWithNothingToSayIsIndexedOnce() {
        // Two chats with someone called just "🔥": the newer one keeps it.
        let recent = src("r", "🔥")
        let old = src("o", "🔥")
        let older = src("x", "🌊")
        let groups = WatchSiriNames.groups(targets: [recent], all: [recent, old, older])
        XCTAssertEqual(WatchSiriNames.suggested(groups, limit: 70).map(\.id), [nm("r", "🔥"), nm("x", "🌊")])
        XCTAssertNotEqual(nm("r", "🔥"), nm("r", "🌊"))
    }

    func testSpokenKeys() {
        XCTAssertEqual(WatchSiriNames.spokenKey("Jess ❤️"), "jess")
        XCTAssertEqual(WatchSiriNames.spokenKey("Zoë"), "zoe")
        XCTAssertEqual(WatchSiriNames.spokenKey("Zoe\u{308}"), "zoe")
        XCTAssertEqual(WatchSiriNames.spokenKey("  Mary-Jane  "), "maryjane")
        XCTAssertEqual(WatchSiriNames.spokenKey("O\u{2019}Brien"), "obrien")
        XCTAssertEqual(WatchSiriNames.spokenKey("\u{FF2A}\u{FF25}\u{FF33}\u{FF33}"), "jess")
        XCTAssertEqual(WatchSiriNames.spokenKey("\u{1D4D9}\u{1D4EE}\u{1D4FC}\u{1D4FC}"), "jess")
        XCTAssertEqual(WatchSiriNames.spokenKey("Jess \u{1F17F}\u{FE0F}"), "jess")
        XCTAssertEqual(WatchSiriNames.spokenKey("\u{24C2}\u{FE0F}"), "")
        XCTAssertEqual(WatchSiriNames.spokenKey("1\u{FE0F}\u{20E3} Jess"), "1jess")
        XCTAssertEqual(WatchSiriNames.spokenKey("민지"), "민지")
        XCTAssertEqual(WatchSiriNames.spokenKey("❤️🔥"), "")
        // Invisible padding and joiners are skipped; so are modifier letters.
        XCTAssertEqual(WatchSiriNames.spokenKey("Sam\u{3164}"), "sam")
        XCTAssertEqual(WatchSiriNames.spokenKey("\u{3164}Sam"), "sam")
        XCTAssertEqual(WatchSiriNames.spokenKey("Sam\u{FFA0}"), "sam")
        XCTAssertEqual(WatchSiriNames.spokenKey("Sa\u{200D}m"), "sam")
        XCTAssertEqual(WatchSiriNames.spokenKey("O\u{02BC}Brien"), "obrien")
        // An emoji selector on a letter with no emoji is invisible too; on
        // one that has an emoji (ℹ️), it makes a picture.
        XCTAssertEqual(WatchSiriNames.spokenKey("Sam\u{FE0F}"), "sam")
        XCTAssertEqual(WatchSiriNames.spokenKey("S\u{FE0F}am"), "sam")
        XCTAssertEqual(WatchSiriNames.spokenKey("\u{2139}\u{FE0F}"), "")
        // Fancy-text letters say nothing here: styledKey reads them.
        XCTAssertEqual(WatchSiriNames.spokenKey("ⓢⓐⓜ"), "")
    }

    func testStyledKeys() {
        for styled in ["ⓢⓐⓜ", "ⓈⒶⓂ", "⒮⒜⒨", "🅂🄰🄼", "ˢᵃᵐ", "Sᵃm", "Sam", "Sam\u{FE0F}"] {
            XCTAssertEqual(WatchSiriNames.styledKey(styled), "sam", styled)
        }
        XCTAssertEqual(WatchSiriNames.styledKey("Ⓜⓐⓡⓨ"), "mary")
        // Pictures are not letters — Ⓜ only when drawn as an emoji — a keycap
        // keeps its digit, and a script's vowel signs stay on their letters.
        XCTAssertEqual(WatchSiriNames.styledKey("\u{24C2}\u{FE0F}"), "")
        XCTAssertEqual(WatchSiriNames.styledKey("\u{24C2}"), "m")
        XCTAssertEqual(WatchSiriNames.styledKey("\u{1F17F}"), "")
        XCTAssertEqual(WatchSiriNames.styledKey("\u{2139}\u{FE0F}"), "")
        XCTAssertEqual(WatchSiriNames.styledKey("🔥"), "")
        XCTAssertEqual(WatchSiriNames.styledKey("™"), "")
        XCTAssertEqual(WatchSiriNames.styledKey("1\u{FE0F}\u{20E3}"), "1")
        XCTAssertEqual(WatchSiriNames.styledKey("किम"), "किम")
    }

    // MARK: What the phone sends the watch

    private func decodeList(_ value: Any?) -> [[String: Any]]? {
        guard let data = value as? Data else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]]
    }

    func testThePhoneSendsNicknamesWithBothLists() {
        let snapshot = WatchSnapshot(
            token: "t", intentToken: nil, intentTokenExpiresAt: nil,
            targets: [
                (id: "c1", name: "Jessica Hale", streak: 3, e2ee: false, e2eeKeyBase64: nil,
                 username: "jess_p", contactName: nil, nickname: "wifey"),
                (id: "c2", name: "Sam Rivera", streak: 0, e2ee: false, e2eeKeyBase64: nil,
                 username: "srivera", contactName: nil, nickname: nil),
            ],
            directory: [
                WatchDirectoryEntry(channelId: "c1", userId: "u1", name: "Jessica Hale",
                                    username: "jess_p", e2ee: false, nickname: "wifey"),
            ],
        )
        let ctx = WatchSync.context(for: snapshot, apiBaseURL: "https://example.test/api/v1")
        let targets = decodeList(ctx["targets"])
        XCTAssertEqual(targets?.count, 2)
        XCTAssertEqual(targets?[0]["nickname"] as? String, "wifey")
        // None is left out, not sent as null, so an older watch decodes it.
        XCTAssertNil(targets?[1]["nickname"])
        XCTAssertFalse(targets?[1].keys.contains("nickname") ?? true)
        XCTAssertEqual(decodeList(ctx["siriDirectory"])?.first?["nickname"] as? String, "wifey")
    }

    func testListsWaitForTheFirstDMLoad() {
        // Before the DM list has loaded in this launch an empty list would
        // make the watch delete its friends and their E2EE keys: send nothing,
        // without even building the list.
        var gate = WatchListGate()
        var built = 0
        XCTAssertNil(gate.list { built += 1; return [1] })
        XCTAssertEqual(built, 0)
        XCTAssertTrue(gate.loadFinished(startedIn: gate.epoch))
        XCTAssertEqual(gate.list { [1] }, [1])
        // Someone with no DMs at all: the watch must hear that.
        XCTAssertEqual(gate.list { [Int]() }, [])
    }

    func testAfterASignOutEveryContextSaysEmpty() {
        // From the sign-out until the next account's DMs load, every context
        // must carry the wipe: the watch keeps only the newest one.
        var gate = WatchListGate()
        gate.loadFinished(startedIn: gate.epoch)
        gate.signOut()
        XCTAssertEqual(gate.list { [1] }, [])
        let snapshot = WatchSnapshot(
            token: nil, intentToken: nil, intentTokenExpiresAt: nil,
            targets: gate.list { [WatchTargetTuple]() },
            directory: gate.list { [WatchDirectoryEntry]() },
        )
        let ctx = WatchSync.context(for: snapshot, apiBaseURL: "https://example.test/api/v1")
        XCTAssertEqual(decodeList(ctx["targets"])?.count, 0)
        XCTAssertEqual(decodeList(ctx["siriDirectory"])?.count, 0)
        // The next account's list ends it.
        XCTAssertTrue(gate.loadFinished(startedIn: gate.epoch))
        XCTAssertEqual(gate.list { [2] }, [2])
        XCTAssertFalse(gate.cleared)
    }

    func testAFetchTheSignOutOutlivedChangesNothing() {
        // A DM list asked for before the sign-out arrives after it: it is the
        // old account's, so the lists stay empty, not old, not "unknown".
        var gate = WatchListGate()
        let startedIn = gate.epoch
        gate.signOut()
        XCTAssertFalse(gate.isCurrent(startedIn))
        XCTAssertFalse(gate.loadFinished(startedIn: startedIn))
        XCTAssertEqual(gate.list { [1] }, [])
        // Nor does one from the next session's first minutes count for later.
        let next = gate.epoch
        gate.signOut()
        XCTAssertFalse(gate.loadFinished(startedIn: next))
        XCTAssertTrue(gate.cleared)
    }

    func testASignOutStillSaysEmptyAfterARelaunch() {
        // AppStore saves `cleared`; a relaunch before the next account's DMs
        // load starts from it, and still wipes the watch.
        var before = WatchListGate()
        before.signOut()
        let relaunched = WatchListGate(cleared: before.cleared)
        XCTAssertEqual(relaunched.list { [1] }, [])
        // A plain launch (no sign-out pending) leaves the watch's lists alone.
        XCTAssertNil(WatchListGate(cleared: false).list { [1] })
    }

    func testListsNotLoadedYetAreLeftOutRatherThanSentEmpty() {
        let snapshot = WatchSnapshot(token: "t", intentToken: "i", intentTokenExpiresAt: "2027-01-01T00:00:00Z",
                                     targets: nil, directory: nil)
        let ctx = WatchSync.context(for: snapshot, apiBaseURL: "https://example.test/api/v1")
        XCTAssertNil(ctx["targets"])
        XCTAssertNil(ctx["siriDirectory"])
        // The credentials still go.
        XCTAssertEqual(ctx["token"] as? String, "t")
        XCTAssertEqual(ctx["intentToken"] as? String, "i")
    }

    func testSigningOutEmptiesBothListsOnTheWatch() {
        let ctx = WatchSync.context(for: .signedOut, apiBaseURL: "https://example.test/api/v1")
        XCTAssertEqual(decodeList(ctx["targets"])?.count, 0)
        XCTAssertEqual(decodeList(ctx["siriDirectory"])?.count, 0)
        XCTAssertEqual(ctx["token"] as? String, "")
        XCTAssertEqual(ctx["intentToken"] as? String, "")
    }
}
