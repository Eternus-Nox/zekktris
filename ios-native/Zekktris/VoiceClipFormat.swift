import Foundation

/// Pure helpers for voice-message clips: the recording cap, which extension a
/// decrypted clip's temp file gets, and spotting a WebM clip this iPhone can't
/// play. Foundation only, so the unit tests compile it alone
/// (project.yml › ZekktrisTests).
enum VoiceClipFormat {
    /// The server refuses a voice message whose durationSeconds is outside
    /// 1…300 (apps/api messages.ts), and web stops its recorder at 5 minutes.
    /// The iOS recorder used to run on, so a long clip recorded fine and then
    /// failed to send.
    static let maxDurationSeconds = 300

    /// A recorded clip's duration as the server will take it: whole seconds,
    /// at least 1, never past the cap (AVAudioRecorder can tick a few ms over).
    static func sendableDuration(_ seconds: TimeInterval) -> Int {
        min(maxDurationSeconds, max(1, Int(seconds.rounded())))
    }

    /// The EBML magic every WebM / Matroska file starts with.
    static let webmSignature: [UInt8] = [0x1A, 0x45, 0xDF, 0xA3]

    /// Whether these (decrypted) bytes are a WebM clip. Chromium, Firefox, the
    /// desktop app and the Android web wrapper record voice notes as
    /// WebM/Opus, which AVPlayer can't open — the failure message says so
    /// instead of just "can't play".
    static func isWebM(_ data: Data) -> Bool {
        data.count >= webmSignature.count && data.prefix(webmSignature.count).elementsEqual(webmSignature)
    }

    /// A PLAINTEXT clip that is WebM by what the server says about it: the
    /// stored type (a Chrome clip declared `audio/webm;codecs=opus` is stored
    /// as audio/webm or video/webm) or its name.
    static func looksLikeWebM(contentType: String?, filename: String?) -> Bool {
        if contentType?.lowercased().contains("webm") == true { return true }
        return innerExtension(of: filename) == "webm"
    }

    /// Extensions AVPlayer is handed as-is for a decrypted clip's temp file.
    /// The extension is the container hint AVFoundation goes by, so a WebM
    /// clip keeps .webm (and fails as one) rather than posing as .m4a.
    private static let audioExtensions: Set<String> = [
        "m4a", "mp4", "aac", "mp3", "wav", "caf", "aif", "aiff",
        "webm", "ogg", "oga", "opus", "3gp", "amr",
    ]

    /// The temp-file extension for a decrypted voice note: its INNER name's
    /// (`voice-message.m4a.zke` → m4a, web's `voice-1717….webm.zke` → webm),
    /// falling back to m4a — what every native recorder makes. The inner name
    /// is whatever the sender's client wrote, so it is only a hint: anything
    /// that isn't a known audio extension falls back too.
    static func playbackExtension(forAttachmentName name: String?) -> String {
        guard let ext = innerExtension(of: name), audioExtensions.contains(ext) else { return "m4a" }
        return ext
    }

    /// The lowercased extension of the name with any `.zke` wire suffix
    /// dropped; nil when there is none.
    static func innerExtension(of name: String?) -> String? {
        guard var n = name, !n.isEmpty else { return nil }
        if n.lowercased().hasSuffix(".zke") { n = String(n.dropLast(4)) }
        let ext = (n as NSString).pathExtension.lowercased()
        return ext.isEmpty ? nil : ext
    }
}
