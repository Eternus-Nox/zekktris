import XCTest
import Foundation

// Host-less logic test: `Zekktris/ShareOutbox.swift`, `WidgetShared.swift`
// and `E2EE.swift` are compiled into this bundle directly (project.yml ›
// targets › ZekktrisTests).

/// The share sheet's decisions: when it may send by itself, with which
/// credential and key, what the server's DM list says, and how long a share
/// handed to the app keeps.
final class ShareRulesTests: XCTestCase {

    private func dm(_ id: String = "1", e2ee: Bool = false, verifier: String? = nil,
                    type: String = "dm", peer: String? = "u2") -> ShareConversation {
        ShareConversation(id: id, type: type, name: "Sam", avatarPath: nil,
                          isE2EE: e2ee, e2eeVerifier: verifier, peerUserId: peer)
    }

    // MARK: The decision table

    func testBlockOrder() {
        // Signed out beats everything.
        XCTAssertEqual(ShareRules.block(hasCredential: false, listFetched: true, conversation: dm(),
                                        keyMatches: true, fileCount: 0, uploadAuth: .intent), .signedOut)
        // No list: whether it's encrypted is unknown, and unknown never sends.
        XCTAssertEqual(ShareRules.block(hasCredential: true, listFetched: false, conversation: dm(),
                                        keyMatches: true, fileCount: 0, uploadAuth: .intent), .unreachable)
        // Not in the DM list: a server channel, or gone.
        XCTAssertEqual(ShareRules.block(hasCredential: true, listFetched: true, conversation: nil,
                                        keyMatches: false, fileCount: 0, uploadAuth: .intent), .notADirectMessage)
        // Encrypted without this iPhone's current key.
        XCTAssertEqual(ShareRules.block(hasCredential: true, listFetched: true, conversation: dm(e2ee: true),
                                        keyMatches: false, fileCount: 0, uploadAuth: .intent), .locked)
        // Files with no credential that may upload.
        XCTAssertEqual(ShareRules.block(hasCredential: true, listFetched: true, conversation: dm(),
                                        keyMatches: false, fileCount: 2, uploadAuth: .none), .uploadNeedsApp)
        XCTAssertEqual(ShareRules.block(hasCredential: true, listFetched: true, conversation: dm(),
                                        keyMatches: false, fileCount: 11, uploadAuth: .intent), .tooManyFiles)
    }

    func testSendableShares() {
        // Text to a plain DM needs no upload credential at all.
        XCTAssertNil(ShareRules.block(hasCredential: true, listFetched: true, conversation: dm(),
                                      keyMatches: false, fileCount: 0, uploadAuth: .none))
        // Photos to an encrypted DM whose key matches, with either credential.
        XCTAssertNil(ShareRules.block(hasCredential: true, listFetched: true, conversation: dm(e2ee: true),
                                      keyMatches: true, fileCount: 3, uploadAuth: .intent))
        XCTAssertNil(ShareRules.block(hasCredential: true, listFetched: true, conversation: dm(type: "group_dm", peer: nil),
                                      keyMatches: false, fileCount: 10, uploadAuth: .bearer))
    }

    func testUploadAuth() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertEqual(ShareRules.uploadAuth(intentCanUpload: true, bearerExpiry: nil, now: now), .intent)
        XCTAssertEqual(ShareRules.uploadAuth(intentCanUpload: false, bearerExpiry: now.addingTimeInterval(600), now: now), .bearer)
        // A copy about to expire could die mid-upload, with the bytes sent.
        XCTAssertEqual(ShareRules.uploadAuth(intentCanUpload: false, bearerExpiry: now.addingTimeInterval(90), now: now), .none)
        XCTAssertEqual(ShareRules.uploadAuth(intentCanUpload: false, bearerExpiry: nil, now: now), .none)
    }

    func testSizes() {
        let mb = 1024 * 1024
        XCTAssertNil(ShareRules.sizeBlock(isE2EE: false, preparedBytes: [50 * mb, 40 * mb]))
        XCTAssertEqual(ShareRules.sizeBlock(isE2EE: false, preparedBytes: [50 * mb, 46 * mb]), .tooLarge)
        // Encrypted: each file is sealed in memory, so each one is capped.
        XCTAssertNil(ShareRules.sizeBlock(isE2EE: true, preparedBytes: [40 * mb]))
        XCTAssertEqual(ShareRules.sizeBlock(isE2EE: true, preparedBytes: [40 * mb + 1]), .tooLarge)
        XCTAssertNil(ShareRules.sizeBlock(isE2EE: false, preparedBytes: [41 * mb]))
        XCTAssertEqual(ShareRules.sizeBlock(isE2EE: false, preparedBytes: Array(repeating: 1, count: 11)), .tooManyFiles)
    }

    // MARK: The key

    func testPickKeyPrefersOwnEntryAndNeedsTheCurrentVerifier() throws {
        let current = Data(repeating: 7, count: 32)
        let stale = Data(repeating: 9, count: 32)
        let verifier = E2EE.verifier(forKey: current)
        let entries: [(account: String, value: String)] = [
            ("e2ee.someoneElse.55", stale.base64EncodedString()),
            ("e2ee.me.55", current.base64EncodedString()),
            ("e2ee.me.56", stale.base64EncodedString()),
        ]
        XCTAssertEqual(ShareRules.pickKey(entries: entries, channelId: "55", userId: "me",
                                          verifier: verifier, verifierOf: E2EE.verifier(forKey:)), current)
        // No user id: the channel suffix, skipping a stale key for one that fits.
        XCTAssertEqual(ShareRules.pickKey(entries: entries, channelId: "55", userId: nil,
                                          verifier: verifier, verifierOf: E2EE.verifier(forKey:)), current)
        // Only a key from before a re-key: locked, never encrypted with it.
        XCTAssertNil(ShareRules.pickKey(entries: entries, channelId: "56", userId: "me",
                                        verifier: verifier, verifierOf: E2EE.verifier(forKey:)))
        // No such channel; and a suffix must be a whole channel id.
        XCTAssertNil(ShareRules.pickKey(entries: entries, channelId: "5", userId: "me",
                                        verifier: nil, verifierOf: E2EE.verifier(forKey:)))
        // Garbage is skipped.
        XCTAssertNil(ShareRules.pickKey(entries: [("e2ee.me.9", "not base64")], channelId: "9", userId: "me",
                                        verifier: nil, verifierOf: E2EE.verifier(forKey:)))
    }

    /// What the sheet sends for an encrypted DM decrypts with that DM's key,
    /// and not with another.
    func testEncryptedFileRoundTrip() throws {
        let key = Data(repeating: 3, count: 32)
        let file = Data((0..<10_000).map { UInt8($0 % 256) })
        let sealed = try XCTUnwrap(E2EE.encryptData(file, key: key))
        XCTAssertNotEqual(sealed, file)
        // The wire layout every client reads: nonce(12) ‖ ciphertext ‖ tag(16).
        XCTAssertEqual(sealed.count, file.count + 28)
        XCTAssertEqual(E2EE.decryptData(sealed, key: key), file)
        XCTAssertNil(E2EE.decryptData(sealed, key: Data(repeating: 4, count: 32)))
        // Two seals of the same bytes differ (a fresh nonce each time).
        XCTAssertNotEqual(E2EE.encryptData(file, key: key), sealed)
    }

    // MARK: The DM list

    func testConversationsFromTheDMList() throws {
        let json = """
        {"channels":[
          {"id":"10","type":"dm","name":null,"e2eeEnabled":true,"e2eeVerifier":"v==",
           "recipients":[{"id":"u2","username":"sam","displayName":"Sam R","avatarUrl":"/cdn/1/a.webp"}]},
          {"id":"11","type":"group_dm","name":"","e2eeEnabled":false,"e2eeVerifier":null,
           "recipients":[{"id":"u3","username":"ann"},{"id":"u4","username":"bo","displayName":"Bo"}]},
          {"type":"dm","recipients":[]},
          {"id":"12","type":"text","name":"general"},
          {"id":"13","type":"dm","recipients":[]}
        ]}
        """
        let list = ShareRules.conversations(fromDMList: Data(json.utf8))
        XCTAssertEqual(list.map(\.id), ["10", "11", "13"])
        XCTAssertEqual(list[0].name, "Sam R")
        XCTAssertEqual(list[0].avatarPath, "/cdn/1/a.webp")
        XCTAssertEqual(list[0].peerUserId, "u2")
        XCTAssertTrue(list[0].isE2EE)
        XCTAssertEqual(list[0].e2eeVerifier, "v==")
        XCTAssertEqual(list[1].name, "ann, Bo")
        XCTAssertNil(list[1].peerUserId)
        XCTAssertFalse(list[1].isE2EE)
        XCTAssertNil(list[1].e2eeVerifier)
        XCTAssertEqual(list[2].name, "Direct Message")
        XCTAssertTrue(ShareRules.conversations(fromDMList: Data("nope".utf8)).isEmpty)
    }

    func testTargetFromASuggestion() {
        let list = [dm("10", peer: "u2"), dm("11", type: "group_dm", peer: nil)]
        XCTAssertEqual(ShareRules.target(conversationId: "11", personHandles: [], in: list)?.id, "11")
        XCTAssertEqual(ShareRules.target(conversationId: "10", personHandles: ["zekktris:u2"], in: list)?.id, "10")
        // No conversation id at all: the one person's 1:1 DM.
        XCTAssertEqual(ShareRules.target(conversationId: nil, personHandles: ["zekktris:u2"], in: list)?.id, "10")
        XCTAssertEqual(ShareRules.target(conversationId: "", personHandles: ["zekktris:u2"], in: list)?.id, "10")
        // An id the DM list doesn't have is never re-aimed at a person — a
        // group DM the user left (its first member's handle), a DM that's
        // gone. Staged for the app instead.
        XCTAssertNil(ShareRules.target(conversationId: "99", personHandles: ["zekktris:u2"], in: list))
        XCTAssertNil(ShareRules.target(conversationId: "99", personHandles: ["tel:123"], in: list))
    }

    /// The notification extension's suggestion for a server channel, exactly
    /// as it donates it: the channel's id, the last author as the sender
    /// (`zekktris:<authorId>`) and the channel's name as the group name. It
    /// used to resolve to the user's 1:1 DM with that author, and the photo
    /// meant for #general went into a private conversation with them.
    func testAServerChannelSuggestionNeverBecomesADMWithItsLastAuthor() {
        let list = [dm("10", peer: "sam"), dm("11", type: "group_dm", peer: nil)]
        XCTAssertNil(ShareRules.target(conversationId: "777", personHandles: ["zekktris:sam"],
                                       isGroup: true, selfUserId: "me", in: list))
        // Even without the group name, an id that isn't a DM stays unresolved.
        XCTAssertNil(ShareRules.target(conversationId: "777", personHandles: ["zekktris:sam"],
                                       isGroup: false, selfUserId: "me", in: list))
    }

    /// Without an id, only a suggestion for exactly one other person falls
    /// back to their 1:1 DM.
    func testHandleFallbackOnlyForOnePerson() {
        let list = [dm("10", peer: "sam"), dm("12", peer: "ann")]
        // A group's suggestion names no one person.
        XCTAssertNil(ShareRules.target(conversationId: nil, personHandles: ["zekktris:sam"],
                                       isGroup: true, selfUserId: "me", in: list))
        // Two people: whose DM would it be?
        XCTAssertNil(ShareRules.target(conversationId: nil, personHandles: ["zekktris:sam", "zekktris:ann"],
                                       selfUserId: "me", in: list))
        // The user's own handle beside the other person's doesn't count.
        XCTAssertEqual(ShareRules.target(conversationId: nil, personHandles: ["zekktris:me", "zekktris:ann"],
                                         selfUserId: "me", in: list)?.id, "12")
        // The same person twice is still one person.
        XCTAssertEqual(ShareRules.target(conversationId: nil, personHandles: ["zekktris:sam", "zekktris:sam"],
                                         selfUserId: "me", in: list)?.id, "10")
        // Nobody we have a DM with, or no Zekktris handle at all.
        XCTAssertNil(ShareRules.target(conversationId: nil, personHandles: ["zekktris:bo"], selfUserId: "me", in: list))
        XCTAssertNil(ShareRules.target(conversationId: nil, personHandles: ["mailto:sam@example.com"], in: list))
    }

    /// "Try again" only after a 4xx: the server turned the send away, or (a
    /// 409) holds it already under this nonce, so going again can't post it
    /// twice. A 5xx may have posted the message, and a server from before
    /// migration 0139 would post the retry as a second one.
    func testRetryOnlyAfterARefusal() {
        for status in [400, 403, 404, 409, 413, 422, 429] {
            XCTAssertTrue(ShareRules.isSafeToRetry(httpStatus: status), "\(status)")
        }
        for status in [408, 500, 502, 503, 504, 520, 522, 524, 200, 302] {
            XCTAssertFalse(ShareRules.isSafeToRetry(httpStatus: status), "\(status)")
        }
    }

    /// "Sent, then deleted" (409, reason "deleted") was delivered: the share
    /// is done, never handed back or retried. Any other 409 isn't that.
    func testSentThenDeletedIsKnownByItsReason() {
        let deleted = Data(#"{"error":{"code":"CONFLICT","message":"This message was sent, then deleted","details":{"reason":"deleted"}}}"#.utf8)
        XCTAssertTrue(ShareRules.wasSentThenDeleted(httpStatus: 409, body: deleted))
        XCTAssertFalse(ShareRules.wasSentThenDeleted(httpStatus: 500, body: deleted))
        let alreadySent = Data(#"{"error":{"code":"CONFLICT","message":"x","details":{"reason":"already_sent"}}}"#.utf8)
        XCTAssertFalse(ShareRules.wasSentThenDeleted(httpStatus: 409, body: alreadySent))
        XCTAssertFalse(ShareRules.wasSentThenDeleted(httpStatus: 409, body: Data(#"{"error":{"message":"x"}}"#.utf8)))
        XCTAssertFalse(ShareRules.wasSentThenDeleted(httpStatus: 409, body: Data("not json".utf8)))
    }

    // MARK: Staging

    /// Opening the app six minutes after sharing used to find nothing.
    func testAStagedShareKeepsForADay() {
        let now = Date(timeIntervalSince1970: 2_000_000)
        XCTAssertFalse(ShareHandoff.isStale(stagedAt: now.timeIntervalSince1970 - 6 * 60, now: now))
        XCTAssertFalse(ShareHandoff.isStale(stagedAt: now.timeIntervalSince1970 - 23 * 3600, now: now))
        XCTAssertTrue(ShareHandoff.isStale(stagedAt: now.timeIntervalSince1970 - 25 * 3600, now: now))
        XCTAssertFalse(ShareHandoff.isStale(stagedAt: nil, now: now))
    }

    func testInboxNames() {
        let name = "6F9619FF-8B86-D011-B42D-00C04FC964FF-IMG_1.HEIC"
        XCTAssertEqual(ShareHandoff.originalName(name), "IMG_1.HEIC")
        XCTAssertTrue(ShareHandoff.isPlainName(name))
        XCTAssertFalse(ShareHandoff.isPlainName("../x"))
        XCTAssertFalse(ShareHandoff.isPlainName(".."))
        XCTAssertFalse(ShareHandoff.isPlainName(""))
    }

    func testOutboxRecordRoundTrips() throws {
        for nonce in ["6F9619FF-8B86-D011-B42D-00C04FC964FF", nil] {
            let record = ShareOutboxRecord(
                sessionId: ShareHandoff.sessionPrefix + "abc", channelId: "10", channelName: "Sam",
                keptFiles: ["a", "b"], text: nil, bodyFile: "abc.body", workDir: "work-abc",
                createdAt: Date(timeIntervalSince1970: 1_700_000_000), nonce: nonce)
            let decoded = try JSONDecoder().decode(ShareOutboxRecord.self, from: JSONEncoder().encode(record))
            XCTAssertEqual(decoded, record)
            XCTAssertEqual(decoded.nonce, nonce)
            XCTAssertTrue(record.sessionId.hasPrefix("com.zekktris.native.share."))
        }
    }

    /// A record an older share sheet wrote has no nonce: it still reads, and
    /// its re-stage simply has none (the app sends with a fresh one).
    func testOutboxRecordFromAnOlderSheetStillDecodes() throws {
        let original = ShareOutboxRecord(
            sessionId: ShareHandoff.sessionPrefix + "old", channelId: "10", channelName: "Sam",
            keptFiles: ["a"], text: "hi", bodyFile: "old.body", workDir: "work-old",
            createdAt: Date(timeIntervalSince1970: 1_700_000_000), nonce: "N")
        var json = try XCTUnwrap(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(original)) as? [String: Any])
        json["nonce"] = nil
        let decoded = try JSONDecoder().decode(
            ShareOutboxRecord.self, from: JSONSerialization.data(withJSONObject: json))
        XCTAssertNil(decoded.nonce)
        XCTAssertEqual(decoded.sessionId, original.sessionId)
        XCTAssertEqual(decoded.keptFiles, ["a"])
        XCTAssertEqual(decoded.text, "hi")
        XCTAssertNil(decoded.stagedPayload()?["nonce"])
    }

    /// A failed upload goes back to the app with its nonce, so the app's Send
    /// repeats it: if the upload did land, the server answers with that
    /// message instead of storing a second.
    func testRestageKeepsTheNonce() throws {
        let at = Date(timeIntervalSince1970: 1_700_000_000)
        let record = ShareOutboxRecord(
            sessionId: ShareHandoff.sessionPrefix + "abc", channelId: "10", channelName: "Sam",
            keptFiles: ["a", "b"], text: "look", bodyFile: "abc.body", workDir: "work-abc",
            createdAt: at, nonce: "6F9619FF-8B86-D011-B42D-00C04FC964FF")
        let payload = try XCTUnwrap(record.stagedPayload(at: at))
        XCTAssertEqual(payload["nonce"] as? String, "6F9619FF-8B86-D011-B42D-00C04FC964FF")
        XCTAssertEqual(payload["channelId"] as? String, "10")
        XCTAssertEqual(payload["text"] as? String, "look")
        XCTAssertEqual(payload["files"] as? [String], ["a", "b"])
        XCTAssertEqual(payload["at"] as? TimeInterval, at.timeIntervalSince1970)
        // What the app reads back (consumeStagedShare).
        XCTAssertEqual(ShareHandoff.validNonce(payload["nonce"] as? String), record.nonce)
        // Property-list values only, or UserDefaults refuses the whole thing.
        XCTAssertTrue(PropertyListSerialization.propertyList(payload, isValidFor: .binary))
    }

    func testStagedPayload() {
        XCTAssertNil(ShareHandoff.stagedPayload(channelId: "10", text: nil, files: [], nonce: "N"),
                     "nothing to stage")
        XCTAssertNil(ShareHandoff.stagedPayload(channelId: "10", text: "", files: [], nonce: nil))
        let saved = ShareHandoff.stagedPayload(channelId: nil, text: "hi", files: [], nonce: nil)
        XCTAssertEqual(saved?["text"] as? String, "hi")
        XCTAssertNil(saved?["channelId"])
        XCTAssertNil(saved?["nonce"])
        let withNonce = ShareHandoff.stagedPayload(channelId: "", text: nil, files: ["a"], nonce: "N-1")
        XCTAssertNil(withNonce?["channelId"], "an empty id is no conversation")
        XCTAssertEqual(withNonce?["nonce"] as? String, "N-1")
    }

    /// The server keeps 1–64 printable ASCII characters; anything else isn't
    /// staged (or read back), and the app's send gets a fresh nonce.
    func testValidNonce() {
        XCTAssertEqual(ShareHandoff.validNonce("6F9619FF-8B86-D011-B42D-00C04FC964FF"),
                       "6F9619FF-8B86-D011-B42D-00C04FC964FF")
        XCTAssertEqual(ShareHandoff.validNonce("a b"), "a b")
        XCTAssertEqual(ShareHandoff.validNonce(String(repeating: "x", count: 64)), String(repeating: "x", count: 64))
        XCTAssertNil(ShareHandoff.validNonce(nil))
        XCTAssertNil(ShareHandoff.validNonce(""))
        XCTAssertNil(ShareHandoff.validNonce(String(repeating: "x", count: 65)))
        XCTAssertNil(ShareHandoff.validNonce("tab\there"))
        XCTAssertNil(ShareHandoff.validNonce("é"))
        XCTAssertNil(ShareHandoff.validNonce("line\n"))
    }

    // MARK: Tokens

    private func jwt(_ claims: [String: Any]) throws -> String {
        let payload = try JSONSerialization.data(withJSONObject: claims)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "eyJhbGciOiJIUzI1NiJ9.\(payload).sig"
    }

    func testJWTClaims() throws {
        let token = try jwt(["sub": "123456789012345678", "sid": "9", "exp": 1_900_000_000, "upl": true])
        XCTAssertEqual(JWTClaims.subject(token), "123456789012345678")
        XCTAssertEqual(JWTClaims.expiry(token), Date(timeIntervalSince1970: 1_900_000_000))
        XCTAssertNil(JWTClaims.subject("not.a.jwt.at.all"))
        XCTAssertNil(JWTClaims.expiry("abc"))
        XCTAssertNil(JWTClaims.subject(try jwt(["exp": 1])))
    }
}
