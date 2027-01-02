import Foundation

/// What this app says it is, with each request to the server: its name, version
/// and build, "iphone/6.0.18". The list of signed-in devices shows it.
enum AppVersion {
    static let header = "X-Zekktris-App"

    static let said: String = {
        var info = utsname()
        uname(&info)
        let machine = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        let bundle = Bundle.main.infoDictionary
        return said(
            // The simulator's own word is the Mac's.
            machine: ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? machine,
            version: bundle?["CFBundleShortVersionString"] as? String,
            build: bundle?["CFBundleVersion"] as? String
        )
    }()

    static func said(machine: String, version: String?, build: String?) -> String {
        "\(machine.hasPrefix("iPad") ? "ipad" : "iphone")/\(version ?? "0").\(build ?? "0")"
    }
}

/// The server says that this version of the app is too old for it (the code
/// UPDATE_REQUIRED): in a sentence of its own, and where the next one is, if it
/// knows.
struct UpdateNeeded: Equatable {
    let message: String
    let page: URL?

    init?(refusal data: Data) {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = object["error"] as? [String: Any],
              error["code"] as? String == "UPDATE_REQUIRED" else { return nil }
        message = error["message"] as? String ?? "This version of the app is too old for your server."
        let page = ((error["details"] as? [String: Any])?["url"] as? String).flatMap { URL(string: $0) }
        self.page = page?.scheme?.lowercased() == "https" ? page : nil
    }
}
