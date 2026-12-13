import Foundation

/// What Siri on the wrist may call each DM — shared by both watch Siri
/// extensions, and by the tests.
///
/// Foundation only, and free of the watch's own types, so ZekktrisTests can
/// compile it: the SiriKit extension (WatchSendMessageIntentHandler) and the
/// App Intents extension (WatchSendMessageAppIntent) map their DM lists into
/// `Source`s, and the App Intent maps `Entry`s back into its WatchSiriPeer
/// entities.
enum WatchSiriNames {
    /// One DM, reduced to what it can be called.
    struct Source: Equatable {
        /// The DM channel id.
        let id: String
        /// The Zekktris display name (the phone's dmTitle).
        let name: String
        /// The name on the linked Contacts card, when there is one.
        var contactName: String? = nil
        /// The private nickname the user gave this person in Zekktris ("wifey").
        /// The phone's own Siri learns it from its donations; the watch gets it
        /// only through the sync, and nil from an older phone build. No default,
        /// so every hop that builds a Source has to say what it passes.
        let nickname: String?
        /// The @username.
        var username: String? = nil
    }

    /// One spoken name for a DM: its entity id (see `entryId`) and the name
    /// Siri hears.
    struct Entry: Equatable {
        let id: String
        let name: String
    }

    /// One group per DM: every name it is published under, and whether it is
    /// one of the poke targets (messaged lately).
    struct Group: Equatable {
        let entries: [Entry]
        let recent: Bool
    }

    /// Which of a DM's names an entry is.
    enum Kind: String {
        /// The card name, or the display name when no card is linked.
        case name = "nm"
        /// The Zekktris display name, when a linked card's differs.
        case zekktrisName = "zk"
        /// An unambiguous first name.
        case firstName = "fn"
        /// The user's nickname for them, when unambiguous.
        case nickname = "nn"
    }

    /// The entity id for one of a DM's names: the channel id, the kind of
    /// name, and a hash of how the name sounds ("123|nn|edcd2e933a29155f").
    ///
    /// The hash because Siri's index of names is rebuilt only after a send
    /// through the App Intent, and a name can move in the meantime: a nickname
    /// the user gives someone else, a first name that becomes someone else's
    /// when a friend renames, a card linked to another account. An id made of
    /// the channel alone would still resolve to the old person. With the hash,
    /// the old index entry names an id that no longer exists (`isCurrent`):
    /// entities(for:) can't find it, and a send reads the name back first.
    /// The hash, not the text, so no name sits in an id a log might print.
    static func entryId(channel: String, kind: Kind, name: String) -> String {
        "\(channel)|\(kind.rawValue)|\(fnv1a(indexKey(name)))"
    }

    /// The DM an entity id refers to, whichever of its names was spoken: the
    /// part before the first "|". Channel ids are snowflakes (digits only).
    /// Also right for the ids builds before the hash published (a bare
    /// channel id, "|zk", "|fn"), though none of those is current any more.
    static func channelId(of entityId: String) -> String {
        guard let bar = entityId.firstIndex(of: "|") else { return entityId }
        return String(entityId[..<bar])
    }

    /// Whether an entity id is one of the names published now. Each id
    /// carries a hash of its name, so one Siri kept from an older index stops
    /// being current once that name is no longer what the DM is called, and,
    /// for an alias (a first name, a nickname), once someone else shares it.
    /// A card or display name stays current, since primary() always publishes
    /// it: through a stale index, a word a recent DM has since taken (a new
    /// nickname) can still reach an older chat whose own name it is. Only the
    /// read-back for older chats (needsConfirmation) stands in the way.
    static func isCurrent(_ entityId: String, in groups: [Group]) -> Bool {
        groups.contains { group in group.entries.contains { $0.id == entityId } }
    }

    /// Whether the App Intent reads the name back ("Send it to …?") before
    /// sending. Always for a DM that isn't a poke target: it was picked from a
    /// couple of hundred names rather than the dozen messaged lately. And for
    /// a name that isn't current: Siri's index is older than the name.
    static func needsConfirmation(entityId: String, relayed: Bool, groups: [Group]) -> Bool {
        !relayed || !isCurrent(entityId, in: groups)
    }

    /// Everything a spoken name is matched against (SiriMatching), most-said
    /// first: the card name, the nickname, the display name, the username.
    /// Both watch Siri paths use this, so a name resolves to the same person
    /// whichever path Siri took.
    static func matchNames(_ dm: Source) -> [String] {
        [dm.contactName, dm.nickname, dm.name, dm.username]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    /// One group per DM, in `all` order (the poke targets first, then the rest
    /// of the directory, newest first). Each has the card name or the display
    /// name, then the Zekktris name when a linked card's sounds different — so
    /// both "message Sam Rivera on Zekktris" and "message SRivera1337 on
    /// Zekktris" are understood — then a first name and the nickname, each
    /// only when it is unambiguous. (When the first name and the nickname are
    /// the same word, the first name is published, as the card spells it.)
    ///
    /// UNAMBIGUOUS, because Siri on Apple Watch matches a phrase EXACTLY and an
    /// alias two DMs share would send to whichever one Siri picked. Compared
    /// by how the names SOUND (spokenKey), so "Jess ❤️" clashes with "Jess",
    /// "Zoë" with "Zoe", and "D.J." with "DJ"; and by how they READ once
    /// styled letters are made plain (styledKey), so "ⓢⓐⓜ" and "ˢᵃᵐ" clash
    /// with "Sam". In two tiers. A poke target's
    /// alias must be claimed by no other poke target — as a name, a first name
    /// or a nickname: that is someone messaged lately, and an old chat with a
    /// Sam in it must not take "Sam" away from Sam Rivera. A directory DM's
    /// must be claimed by no other DM at all, counted over the whole list (not
    /// what the suggestion limit keeps), so a DM cut from the index can't make
    /// it look unambiguous.
    static func groups(targets: [Source], all: [Source]) -> [Group] {
        let recentIds = Set(targets.map(\.id))
        let recentClaims = claims(targets)
        let allClaims = claims(all)
        return all.map { dm in
            let recent = recentIds.contains(dm.id)
            let claimed = recent ? recentClaims : allClaims
            var entries = primary(dm)
            var said = Set(entries.map { spokenKey($0.name) })
            func addAlias(_ name: String?, _ kind: Kind) {
                guard let name else { return }
                let key = spokenKey(name)
                // Two sounds at least, like a first name: a lone letter is an
                // initial, not something Siri can match on its own.
                guard key.count >= 2, !said.contains(key),
                      [key, styledKey(name)].allSatisfy({ $0.isEmpty || claimed[$0] == [dm.id] })
                else { return }
                entries.append(Entry(id: entryId(channel: dm.id, kind: kind, name: name), name: name))
                said.insert(key)
            }
            addAlias(firstName(of: dm), .firstName)
            addAlias(nickname(of: dm), .nickname)
            return Group(entries: entries, recent: recent)
        }
    }

    /// What Siri's phrase index is given: the poke targets, then the newest
    /// of the directory, as many as fit `limit`, each with all of its names or
    /// not at all. A directory DM never takes a name that is already given
    /// out, so "Sam" stays with the Sam Rivera messaged every day and an old
    /// chat with an account called just "Sam" can't take it over. That chat
    /// is still reachable by its other names, or by answering "who?".
    static func suggested(_ groups: [Group], limit: Int) -> [Entry] {
        var out: [Entry] = []
        var given = Set<String>()
        for group in groups {
            let entries = group.recent
                ? group.entries
                : group.entries.filter { given.isDisjoint(with: givenKeys($0.name)) }
            guard out.count + entries.count <= limit else { break }
            out += entries
            given.formUnion(entries.flatMap { givenKeys($0.name) })
        }
        return out
    }

    /// The card name (or the display name), plus the Zekktris name when a
    /// linked card's sounds different. Always published.
    static func primary(_ dm: Source) -> [Entry] {
        guard let card = nonEmpty(dm.contactName), indexKey(card) != indexKey(dm.name) else {
            let name = nonEmpty(dm.contactName) ?? dm.name
            return [Entry(id: entryId(channel: dm.id, kind: .name, name: name), name: name)]
        }
        return [
            Entry(id: entryId(channel: dm.id, kind: .name, name: card), name: card),
            Entry(id: entryId(channel: dm.id, kind: .zekktrisName, name: dm.name), name: dm.name),
        ]
    }

    /// The nickname, trimmed, when there is one.
    static func nickname(of dm: Source) -> String? { nonEmpty(dm.nickname) }

    /// The first word of the name a DM is published under, when it is a real
    /// first name rather than the whole name.
    static func firstName(of dm: Source) -> String? {
        let full = nonEmpty(dm.contactName) ?? dm.name
        guard let first = full.split(separator: " ").first.map(String.init),
              first.count >= 2,
              first.caseInsensitiveCompare(full) != .orderedSame else { return nil }
        return first
    }

    /// How a name sounds, for telling names apart: its letters and digits
    /// only, run together, with case, accents and letter widths folded and
    /// styled letters (fullwidth, math script) mapped to plain ones. So
    /// "Jess ❤️" and "Jess" are one spoken name, and so are "Zoë" and "Zoe",
    /// "D.J." and "DJ", "Mary-Jane" and "Maryjane". Empty for a name that
    /// can't be said at all (only emoji or punctuation).
    ///
    /// Each character is judged as written, before any mapping. A letter
    /// drawn as an emoji (ℹ️) is a picture, not a sound, and the
    /// compatibility mapping would otherwise turn some symbols into letters
    /// (Ⓜ into M). A keycap (1️⃣) keeps its digit. Invisible characters (the
    /// ㅤ filler that pads look-alike names, a joiner, an emoji selector on a
    /// letter that has no emoji) are skipped, and so are symbols and modifier
    /// letters (the ʼ in OʼBrien) — which also drops letters styled with them
    /// (ⓢⓐⓜ, ˢᵃᵐ). Telling those apart from plain names is styledKey's job;
    /// alias uniqueness checks both.
    static func spokenKey(_ name: String) -> String {
        var kept = String.UnicodeScalarView()
        for character in name {
            let scalars = character.unicodeScalars
            guard let first = scalars.first, !first.properties.isDefaultIgnorableCodePoint else { continue }
            switch first.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .otherLetter:
                guard !(first.properties.isEmoji && scalars.contains("\u{FE0F}")) else { continue }
                kept.append(contentsOf: scalars.filter { !$0.properties.isDefaultIgnorableCodePoint })
            case .decimalNumber:
                kept.append(first)
            default:
                continue
            }
        }
        return folded(String(kept).precomposedStringWithCompatibilityMapping)
    }

    /// A second reading of a name, only for telling names apart: letters a
    /// fancy-text keyboard draws (ⓢⓐⓜ, ⒮⒜⒨, 🅂🄰🄼, ˢᵃᵐ) made plain ("sam"),
    /// where spokenKey drops them. Pictures stay out (Ⓜ️, 🅿️, ™, ℹ️, 🔥), and
    /// so does anything invisible. Never part of an id: it only adds clashes.
    static func styledKey(_ name: String) -> String {
        var kept = String.UnicodeScalarView()
        for character in name {
            let scalars = character.unicodeScalars
            guard let first = scalars.first, !first.properties.isDefaultIgnorableCodePoint else { continue }
            // Digits first: they count as emoji too (for keycaps).
            if first.properties.generalCategory == .decimalNumber {
                kept.append(first)
                continue
            }
            // A picture: anything that is an emoji, except a circled letter
            // drawn as text. Ⓜ is the one emoji among them, and fancy text's
            // capital M (the server capitalizes "ⓜⓐⓡⓨ" to "Ⓜⓐⓡⓨ").
            let circled = (0x2460...0x24FF).contains(first.value)
            guard !(first.properties.isEmoji && (scalars.contains("\u{FE0F}") || !circled)) else { continue }
            var base = false
            for scalar in String(character).precomposedStringWithCompatibilityMapping.unicodeScalars
            where !scalar.properties.isDefaultIgnorableCodePoint {
                switch scalar.properties.generalCategory {
                case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .otherLetter, .decimalNumber:
                    kept.append(scalar)
                    base = true
                case .nonspacingMark, .spacingMark:
                    // A vowel sign or an accent on a letter kept above.
                    if base { kept.append(scalar) }
                default:
                    continue
                }
            }
        }
        return folded(String(kept))
    }

    /// The key a name is indexed and hashed under: how it sounds, or for a
    /// name with nothing to say (only emoji) the name itself, folded, so two
    /// such names are still told apart and two identical ones still clash.
    /// (A spoken key never contains "=".)
    static func indexKey(_ name: String) -> String {
        let key = spokenKey(name)
        guard key.isEmpty else { return key }
        return "=" + folded(name.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The keys a name given out to the index holds: its indexKey, and its
    /// styledKey when it has one.
    private static func givenKeys(_ name: String) -> Set<String> {
        Set([indexKey(name), styledKey(name)].filter { !$0.isEmpty })
    }

    private static func folded(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
    }

    /// 64-bit FNV-1a of the UTF-8, in hex. Deterministic across processes and
    /// launches, unlike String.hashValue, which is seeded per process: an id
    /// Siri indexed in one run of the extension must match in the next.
    static func fnv1a(_ text: String) -> String {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01b3
        }
        return String(hash, radix: 16)
    }

    /// Which DMs claim each name: by a published name, a first name or a
    /// nickname, under both readings (spokenKey, styledKey).
    private static func claims(_ dms: [Source]) -> [String: Set<String>] {
        var out: [String: Set<String>] = [:]
        for dm in dms {
            var names = primary(dm).map(\.name)
            if let first = firstName(of: dm) { names.append(first) }
            if let nick = nickname(of: dm) { names.append(nick) }
            for name in names {
                for key in [spokenKey(name), styledKey(name)] where !key.isEmpty {
                    out[key, default: []].insert(dm.id)
                }
            }
        }
        return out
    }

    private static func nonEmpty(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t
    }
}
