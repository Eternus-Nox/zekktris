import Foundation

/// A named group of servers on the server bar. The list lives on the server
/// (web: lib/guildFolders.ts, Android: data/GuildFolders.kt).
struct GuildFolder: Codable, Identifiable, Hashable {
    let id: String
    var name: String
    var color: String?
    var guildIds: [String]

    /// With `color` written out even when there is none. Swift leaves a nil
    /// out, and servers from before 2027 refuse a folder without the field:
    /// no folder made on an iPhone was ever saved.
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(color, forKey: .color)
        try c.encode(guildIds, forKey: .guildIds)
    }
}
struct GuildFoldersWrap: Codable { let folders: [GuildFolder] }

/// What can be done with the folders. Each gives the whole new list, because
/// that is what the server takes. A server is in one folder at most, and a
/// folder goes when its last server does.
extension Array where Element == GuildFolder {
    /// The server takes 40 characters, counted the way JavaScript does.
    static let longestName = 40

    static func newId() -> String {
        "fldr_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))"
    }

    /// The name as it can be saved, nil if nothing is left of it.
    static func usableName(_ typed: String) -> String? {
        var name = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        while name.utf16.count > longestName { name.removeLast() }
        name = name.trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? nil : name
    }

    func creating(_ id: String = newId(), name: String = "New Folder", with guildId: String) -> [GuildFolder] {
        removing(guildId) + [GuildFolder(id: id, name: name, color: nil, guildIds: [guildId])]
    }

    func adding(_ guildId: String, to folderId: String) -> [GuildFolder] {
        // Gone meanwhile (deleted on another device): leave the server where it is.
        guard let target = first(where: { $0.id == folderId }), !target.guildIds.contains(guildId) else { return self }
        return compactMap { folder in
            var f = folder
            f.guildIds.removeAll { $0 == guildId }
            if f.id == folderId { f.guildIds.append(guildId) }
            return f.guildIds.isEmpty ? nil : f
        }
    }

    func removing(_ guildId: String) -> [GuildFolder] {
        compactMap { folder in
            var f = folder
            f.guildIds.removeAll { $0 == guildId }
            return f.guildIds.isEmpty ? nil : f
        }
    }

    func renaming(_ folderId: String, to name: String) -> [GuildFolder] {
        map { folder in
            var f = folder
            if f.id == folderId { f.name = name }
            return f
        }
    }

    func deleting(_ folderId: String) -> [GuildFolder] {
        filter { $0.id != folderId }
    }

    /// `guildFolders` of a gateway message. nil when it says nothing about them.
    static func read(_ message: [String: Any]?) -> [GuildFolder]? {
        guard let list = message?["guildFolders"] as? [[String: Any]] else { return nil }
        return list.compactMap { f in
            guard let id = f["id"] as? String, let name = f["name"] as? String,
                  let guildIds = f["guildIds"] as? [String] else { return nil }
            return GuildFolder(id: id, name: name, color: f["color"] as? String, guildIds: guildIds)
        }
    }
}
