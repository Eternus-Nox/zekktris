import Foundation

/// What a signed-in device is called in the list, and its picture. The website has the same two (deviceInfo.tsx).
enum DeviceInfo {
    /// The phone apps say themselves what they are (AppVersion). Everything else
    /// is told by its User-Agent: the website doesn't say what it runs in.
    private static func phoneApp(_ app: String?) -> String? {
        let parts = (app ?? "").split(separator: "/", maxSplits: 1)
        guard parts.count == 2,
              let name = ["iphone": "iPhone app", "ipad": "iPad app", "android": "Android app"][String(parts[0])] else { return nil }
        let version = parts[1].prefix { $0.isNumber || $0 == "." }.split(separator: ".").prefix(2).joined(separator: ".")
        return version.isEmpty ? name : "\(name) \(version)"
    }

    static func label(_ ua: String?, app: String? = nil) -> String {
        if let phone = phoneApp(app) { return phone }
        guard let ua = ua, !ua.isEmpty else { return "Unknown device" }
        let desktop = ua.contains("zekktris-desktop")
        if ua.contains("Zekktris") && !desktop { return "Zekktris (iOS app)" }
        // Ordered most-specific-first: Chrome UAs also contain "Safari", Edge
        // contains "Chrome", etc., so a dictionary's arbitrary order would
        // mislabel. Check the distinctive token first.
        let browser = [("Edg", "Edge"), ("OPR", "Opera"), ("Firefox", "Firefox"),
                       ("Chrome", "Chrome"), ("Safari", "Safari")]
            .first { ua.contains($0.0) }?.1
        let os = [("iPhone", "iPhone"), ("iPad", "iPad"), ("Mac OS X", "macOS"),
                  ("Macintosh", "macOS"), ("Windows", "Windows"),
                  ("Android", "Android"), ("Linux", "Linux")]
            .first { ua.contains($0.0) }?.1
        // Our own desktop app calls itself Chrome or Safari, after its engine.
        if desktop { return os.map { "Zekktris on \($0)" } ?? "Zekktris (desktop app)" }
        switch (browser, os) {
        case let (b?, o?): return "\(b) on \(o)"
        case let (b?, nil): return b
        case let (nil, o?): return o
        default: return String(ua.prefix(40))
        }
    }

    static func icon(_ ua: String?, app: String? = nil) -> String {
        if let phone = phoneApp(app) {
            return phone.hasPrefix("iPhone") ? "iphone" : phone.hasPrefix("iPad") ? "ipad" : "candybarphone"
        }
        guard let ua = ua else { return "globe" }
        let desktop = ua.contains("zekktris-desktop")
        if !desktop && (ua.contains("Zekktris") || ua.contains("iPhone")) { return "iphone" }
        if ua.contains("iPad") { return "ipad" }
        if ua.contains("Macintosh") || ua.contains("Mac OS X") || ua.contains("Windows") || ua.contains("Linux") {
            return "laptopcomputer"
        }
        if ua.contains("Android") { return "candybarphone" }
        return "globe"
    }
}
