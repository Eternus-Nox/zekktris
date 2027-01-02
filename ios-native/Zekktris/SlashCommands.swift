import Foundation

/// A command that a server's bot has registered.
struct GuildCommand: Codable, Identifiable, Equatable {
    let id: String
    let botId: String
    var botName: String
    let name: String
    var description: String?
}

/// Who got a command, as the server answers.
struct CommandReceipt: Codable {
    let botName: String
    let commandName: String
}

/// What /shrug writes. Its signs mean something in Markdown, where it would lose an arm.
enum Shrug {
    static let text = "¯\\_(ツ)_/¯"
    /// Takes its place while the rest is read. Nobody can type this sign.
    private static let stand = "\u{F8FD}"

    static func kept(in markdown: String, _ read: (String) -> AttributedString) -> AttributedString {
        guard markdown.contains(text) else { return read(markdown) }
        var result = read(markdown.replacingOccurrences(of: text, with: stand))
        while let place = result.range(of: stand) { result.characters.replaceSubrange(place, with: text) }
        return result
    }
}

/// "/" in a chat's text box: the app's own commands, which only change the
/// text, and those of a server's bots, which go to the bot instead of into the
/// channel. The website's are in apps/web/src/lib/botCommands.ts and
/// slashCommands.ts.
enum SlashCommands {
    struct Own: Identifiable {
        let name: String, usage: String, description: String
        var id: String { name }
    }
    static let own: [Own] = [
        .init(name: "me", usage: "/me <action>", description: "Send an action — *you wave*"),
        .init(name: "shrug", usage: "/shrug [text]", description: "Append \(Shrug.text)"),
        .init(name: "tableflip", usage: "/tableflip [text]", description: "Append (╯°□°)╯︵ ┻━┻"),
        .init(name: "unflip", usage: "/unflip [text]", description: "Append ┬─┬ ノ( ゜-゜ノ)"),
        .init(name: "spoiler", usage: "/spoiler <text>", description: "Hide text behind a spoiler"),
    ]
    private static let ownNames = Set(own.map(\.name))

    /// The most of a server's commands that are offered at once.
    static let mostShown = 8

    /// The name being typed, "" right after the slash. nil: this is no
    /// command, or its name is finished.
    static func typedName(_ text: String) -> String? {
        guard text.hasPrefix("/") else { return nil }
        let name = text.dropFirst()
        return name.count <= 32 && name.allSatisfy(mayBeInName) ? name.lowercased() : nil
    }

    static func own(beginningWith typed: String) -> [Own] { own.filter { $0.name.hasPrefix(typed) } }

    /// The bots' commands that begin like this, each name once. If two bots
    /// have the same one, the server decides whose it is, so neither is named.
    static func matching(_ commands: [GuildCommand], _ typed: String) -> [GuildCommand] {
        var byName: [String: GuildCommand] = [:]
        for one in commands where one.name.hasPrefix(typed) && !ownNames.contains(one.name) {
            if let there = byName[one.name] {
                if there.botId != one.botId { byName[one.name]?.botName = "" }
            } else {
                byName[one.name] = one
            }
        }
        return Array(byName.values.sorted { $0.name < $1.name }.prefix(mostShown))
    }

    struct Call: Equatable {
        let name: String
        let argText: String
    }

    /// "/roll 2d6" as a call, whether or not a bot here knows it. nil: an
    /// ordinary message, or one of the app's own.
    static func call(_ text: String) -> Call? {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix("/") else { return nil }
        let words = text.dropFirst()
        let end = words.firstIndex(where: \.isWhitespace) ?? words.endIndex
        guard let name = typedName("/" + words[..<end]), !name.isEmpty, !ownNames.contains(name) else { return nil }
        return Call(name: name, argText: words[end...].trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The app's own commands on the outgoing text. Anything else stays as it
    /// is.
    static func transform(_ input: String, speaker: String) -> String {
        guard input.hasPrefix("/") else { return input }
        let body = input.dropFirst()
        let end = body.firstIndex(where: \.isWhitespace) ?? body.endIndex
        let arg = body[end...].trimmingCharacters(in: .whitespacesAndNewlines)
        func after(_ sign: String) -> String { arg.isEmpty ? sign : "\(arg) \(sign)" }
        switch body[..<end].lowercased() {
        case "me": return arg.isEmpty ? input : "*\(speaker) \(arg)*"
        case "shrug": return after(Shrug.text)
        case "tableflip": return after("(╯°□°)╯︵ ┻━┻")
        case "unflip": return after("┬─┬ ノ( ゜-゜ノ)")
        case "spoiler": return arg.isEmpty ? input : HiddenText.hiding(arg)
        default: return input
        }
    }

    private static func mayBeInName(_ c: Character) -> Bool {
        c.isASCII && (c.isLetter || c.isNumber) || c == "_" || c == "-"
    }
}

/// The commands of a server's bots, asked for at the first "/" and again at
/// one that comes later than `fresh`.
@MainActor
@Observable
final class BotCommands {
    private(set) var known: [GuildCommand] = []

    static let fresh: TimeInterval = 10
    @ObservationIgnored private var server: String?
    @ObservationIgnored private var asked: (at: Date, answer: Task<[GuildCommand], Never>)?
    @ObservationIgnored private let now: () -> Date

    init(now: @escaping () -> Date = Date.init) { self.now = now }

    /// Without an answer, those known from before: a command must not land in
    /// the channel because of one failed request.
    @discardableResult
    func list(_ guildId: String, _ load: @escaping () async throws -> [GuildCommand]) -> Task<[GuildCommand], Never> {
        if server != guildId {
            server = guildId
            known = []
            asked = nil
        }
        if let asked, now().timeIntervalSince(asked.at) < Self.fresh { return asked.answer }
        let at = now()
        let answer = Task { [weak self] () -> [GuildCommand] in
            let found = try? await load()
            guard let self, server == guildId else { return found ?? [] }
            if let found { known = found } else if asked?.at == at { asked = nil }
            return known
        }
        asked = (at, answer)
        return answer
    }
}
