import XCTest

final class GuildFoldersTests: XCTestCase {
    private let games = GuildFolder(id: "fldr_games", name: "Games", color: "#5865f2", guildIds: ["1", "2"])
    private let work = GuildFolder(id: "fldr_work", name: "Work", color: nil, guildIds: ["3"])

    /// The server refused every folder made on an iPhone: a new one has no
    /// colour, and Swift leaves a nil out of the JSON.
    func testANewFolderIsSentWithItsColourEvenWithoutOne() throws {
        let new = [GuildFolder]().creating("fldr_abcd", with: "7")
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(["folders": new])) as? [String: Any]
        let folder = try XCTUnwrap((json?["folders"] as? [[String: Any]])?.first)
        XCTAssertEqual(Set(folder.keys), ["id", "name", "color", "guildIds"])
        XCTAssertTrue(folder["color"] is NSNull)
        XCTAssertEqual(folder["name"] as? String, "New Folder")
        XCTAssertEqual(folder["guildIds"] as? [String], ["7"])
        // And read back from the server's answer.
        let data = Data(#"{"folders":[{"id":"fldr_abcd","name":"New Folder","color":null,"guildIds":["7"]}]}"#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(GuildFoldersWrap.self, from: data).folders, new)
    }

    func testNewIdsAreOnesTheServerTakes() throws {
        let id = [GuildFolder].newId()
        XCTAssertNotNil(id.range(of: "^fldr_[A-Za-z0-9_-]{4,40}$", options: .regularExpression), id)
        XCTAssertNotEqual(id, [GuildFolder].newId())
    }

    func testAServerIsInOneFolderAtMostAndAnEmptyFolderGoes() {
        let all = [games, work]
        let new = all.creating("fldr_new1", with: "3")
        XCTAssertEqual(new.map(\.id), ["fldr_games", "fldr_new1"])
        XCTAssertEqual(all.adding("3", to: "fldr_games"), [
            GuildFolder(id: "fldr_games", name: "Games", color: "#5865f2", guildIds: ["1", "2", "3"]),
        ])
        XCTAssertEqual(all.adding("1", to: "fldr_work").map(\.guildIds), [["2"], ["3", "1"]])
        XCTAssertEqual(all.removing("3"), [games])
        XCTAssertEqual(all.removing("9"), all)
    }

    func testAddingToAFolderThatIsGoneOrHasItChangesNothing() {
        XCTAssertEqual([games, work].adding("3", to: "fldr_deleted"), [games, work])
        XCTAssertEqual([games, work].adding("1", to: "fldr_games"), [games, work])
    }

    func testRenamingAndDeleting() {
        XCTAssertEqual([games, work].renaming("fldr_work", to: "Job").map(\.name), ["Games", "Job"])
        XCTAssertEqual([games, work].deleting("fldr_games"), [work])
    }

    func testANameTheServerTakes() {
        XCTAssertEqual([GuildFolder].usableName("  Games \n"), "Games")
        XCTAssertNil([GuildFolder].usableName("   "))
        // Counted like JavaScript, and never half an emoji.
        let long = [GuildFolder].usableName(String(repeating: "👨‍👩‍👧", count: 6))
        XCTAssertEqual(long, String(repeating: "👨‍👩‍👧", count: 5))
    }

    func testReadingAGatewayMessage() {
        XCTAssertEqual([GuildFolder].read(["guildFolders": [
            ["id": "fldr_games", "name": "Games", "color": "#5865f2", "guildIds": ["1", "2"]],
            ["id": "fldr_work", "name": "Work", "color": NSNull(), "guildIds": ["3"]],
        ]]), [games, work])
        XCTAssertEqual([GuildFolder].read(["guildFolders": [[String: Any]]()]), [])
        // The order alone changed, or an older server.
        XCTAssertNil([GuildFolder].read(["guildOrder": ["1"]]))
        XCTAssertNil([GuildFolder].read(nil))
    }
}
