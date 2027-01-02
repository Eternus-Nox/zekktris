import XCTest

/// "/" in a chat's text box. The website's are in
/// apps/web/test/botCommands.test.ts.
final class SlashCommandsTests: XCTestCase {
    private func command(_ name: String, _ botId: String = "1") -> GuildCommand {
        GuildCommand(id: "\(botId)-\(name)", botId: botId, botName: "Bot \(botId)", name: name, description: name)
    }

    func testAShrugKeepsBothArms() throws {
        let read = { (text: String) in
            (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))!
        }
        func seen(_ text: String) -> String { String(Shrug.kept(in: text, read).characters) }
        XCTAssertEqual(seen(Shrug.text), Shrug.text)
        XCTAssertEqual(seen("no **idea \(Shrug.text)** and `\(Shrug.text)`"), "no idea \(Shrug.text) and \(Shrug.text)")
        XCTAssertEqual(seen("a\\_b"), "a_b")
        let bold = Shrug.kept(in: "**\(Shrug.text)**", read)
        XCTAssertEqual(bold.runs.map(\.inlinePresentationIntent), [.stronglyEmphasized])
    }

    func testTheNameIsLookedForOnlyAtTheVeryStart() {
        XCTAssertEqual(SlashCommands.typedName("/"), "")
        XCTAssertEqual(SlashCommands.typedName("/Pi"), "pi")
        XCTAssertEqual(SlashCommands.typedName("/remind-me_2"), "remind-me_2")
        for text in ["", "a /pi", " /pi", "//", "/pi ", "/pi x", "/usr/bin", "/é", "/" + String(repeating: "a", count: 33)] {
            XCTAssertNil(SlashCommands.typedName(text), text)
        }
    }

    func testEachNameOnceAndNoBotIfTwoHaveIt() {
        let all = [command("roll"), command("ping"), command("pin", "2"), command("ping", "2"), command("ping", "3")]
        XCTAssertEqual(SlashCommands.matching(all, "pi").map { [$0.name, $0.botName] }, [["pin", "Bot 2"], ["ping", ""]])
        XCTAssertEqual(SlashCommands.matching(all, "").count, 3)
        XCTAssertEqual(SlashCommands.matching(all, "x"), [])
        XCTAssertEqual(SlashCommands.matching([command("ping"), command("ping")], "").first?.botName, "Bot 1")
        XCTAssertEqual(SlashCommands.matching((0..<20).map { command("c\($0)") }, "c").count, 8)
    }

    func testTheAppsOwnWin() {
        let all = SlashCommands.own.map { command($0.name) }
        XCTAssertEqual(SlashCommands.matching(all, ""), [])
        for one in SlashCommands.own {
            XCTAssertNil(SlashCommands.call("/\(one.name) something"))
            XCTAssertNotEqual(SlashCommands.transform("/\(one.name) something", speaker: "Sam"), "/\(one.name) something")
        }
        XCTAssertEqual(SlashCommands.own(beginningWith: "s").map(\.name), ["shrug", "spoiler"])
    }

    func testWhatIsACallAndWhatStaysAMessage() {
        XCTAssertEqual(SlashCommands.call("/ping"), .init(name: "ping", argText: ""))
        XCTAssertEqual(SlashCommands.call("  /ROLL  2d6\nplease "), .init(name: "roll", argText: "2d6\nplease"))
        for text in ["/shrug", "ping", "!ping", "/", "/ ping", "/usr/bin", "say /ping", "/é"] {
            XCTAssertNil(SlashCommands.call(text), text)
        }
    }

    func testTheOwnCommandsChangeTheText() {
        func said(_ text: String) -> String { SlashCommands.transform(text, speaker: "Sam") }
        XCTAssertEqual(said("/me waves"), "*Sam waves*")
        XCTAssertEqual(said("/SPOILER it ends"), "||it ends||")
        XCTAssertEqual(said("/shrug"), "¯\\_(ツ)_/¯")
        XCTAssertEqual(said("/unflip calm down"), "calm down ┬─┬ ノ( ゜-゜ノ)")
        for text in ["/me", "/roll 2d6", "hello /me", "/usr/bin"] { XCTAssertEqual(said(text), text) }
    }

    // MARK: The list

    @MainActor
    func testItIsAskedForAgainOnlyWhenItIsOld() async {
        var clock = Date(timeIntervalSince1970: 0), times = 0
        let list = BotCommands { clock }
        let load: () async throws -> [GuildCommand] = { times += 1; return [self.command("c\(times)")] }
        _ = await list.list("1", load).value
        clock += 9
        let still = await list.list("1", load).value
        XCTAssertEqual(still.map(\.name), ["c1"])
        XCTAssertEqual(times, 1)
        clock += 2
        _ = await list.list("1", load).value
        XCTAssertEqual(times, 2)
        XCTAssertEqual(list.known.map(\.name), ["c2"])
    }

    @MainActor
    func testWithoutAnAnswerThoseFromBeforeCountAndTheNextOneAsksAgain() async {
        var clock = Date(timeIntervalSince1970: 0), times = 0
        let list = BotCommands { clock }
        _ = await list.list("1") { [self.command("roll")] }.value
        clock += 11
        let failing: () async throws -> [GuildCommand] = { times += 1; throw URLError(.timedOut) }
        let kept = await list.list("1", failing).value
        XCTAssertEqual(kept.map(\.name), ["roll"])
        _ = await list.list("1", failing).value
        XCTAssertEqual(times, 2)
    }

    @MainActor
    func testAnotherServersCommandsNeverShow() async {
        let list = BotCommands()
        let first = list.list("1") { try await Task.sleep(for: .milliseconds(50)); return [self.command("roll")] }
        let second = list.list("2") { [self.command("ping")] }
        _ = await (first.value, second.value)
        XCTAssertEqual(list.known.map(\.name), ["ping"])
    }
}
