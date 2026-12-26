import Foundation

// Upload / download progress: the send phases and the numbers the progress
// UI shows. Foundation only, so the unit tests compile this file alone
// (project.yml › ZekktrisTests); the multipart body with each file's byte
// range is MultipartBody.swift, the observable job and the views are in
// TransferViews.swift.

/// Where an attachment send is. Cancel is offered in every phase but the
/// last: once the whole body is up the server is already storing it, so a
/// "cancel" there could only race the message into the chat anyway.
enum UploadPhase: Equatable, Sendable {
    /// Send was tapped before everything chosen had been read from the device
    /// or iCloud: `i` of `n` are here.
    case loading(Int, Int)
    /// For the message with attachments before it.
    case waiting
    /// Shrinking photos / exporting video to 720p, with the export's fraction
    /// when a video reports one.
    case preparing(Double?)
    /// E2EE only: sealing attachment `i` of `n` (1-based).
    case encrypting(Int, Int)
    /// Body bytes going up.
    case uploading
    /// Every byte is up; the server is storing the files and making
    /// thumbnails. Indeterminate.
    case processing

    var canCancel: Bool { self != .processing }
}

/// One progress reading for a multipart upload, handed out by APIClient.
struct UploadProgress: Sendable, Equatable {
    /// Body bytes handed to the network so far, of `total`.
    var sent: Int64
    var total: Int64
    /// Each file's own fraction, 0…1, in file order (see MultipartMessageBody).
    var perFile: [Double]
    /// 0 for the first try; bumped by each transparent replay (a stale socket,
    /// or the 401 refresh), whose bytes start again from 0.
    var attempt: Int
}

enum TransferMath {
    /// How far a running byte count has got through each part, 0…1. A part
    /// the count hasn't reached is 0, one it has passed is 1. An empty part
    /// counts as done once the count reaches it.
    static func partFractions(ranges: [Range<Int>], sent: Int64) -> [Double] {
        ranges.map { r in
            let lo = Int64(r.lowerBound), hi = Int64(r.upperBound)
            if sent >= hi { return 1 }
            if sent <= lo { return 0 }
            return Double(sent - lo) / Double(hi - lo)
        }
    }

    /// Whole percent, 0…100, rounded DOWN so "100%" only ever means done.
    static func percent(_ done: Int64, of total: Int64) -> Int {
        guard total > 0 else { return 0 }
        return max(0, min(100, Int((Double(done) / Double(total) * 100).rounded(.down))))
    }

    /// Fraction 0…1, nil when the total is unknown.
    static func fraction(_ done: Int64, of total: Int64?) -> Double? {
        guard let total, total > 0 else { return nil }
        return max(0, min(1, Double(done) / Double(total)))
    }
}

/// The words the progress UI shows. Kept here, apart from the views, so they
/// are tested and every surface says the same thing.
enum TransferText {
    /// "12.3 of 29.1 MB": both numbers in the TOTAL's unit, so the pair reads
    /// at a glance (not "980 KB of 1.2 MB").
    static func bytesPair(_ done: Int64, of total: Int64) -> String {
        let unit = Unit.for(total)
        return "\(unit.format(done)) of \(unit.format(total)) \(unit.label)"
    }

    /// "29.1 MB" on its own, in the same style.
    static func bytes(_ n: Int64) -> String {
        let unit = Unit.for(n)
        return "\(unit.format(n)) \(unit.label)"
    }

    /// The bubble footer for an attachment send.
    static func uploadStatus(_ phase: UploadPhase, sent: Int64, total: Int64) -> String {
        switch phase {
        case .loading(let i, let n):
            return n > 1 ? "Loading \(i)/\(n)…" : "Loading…"
        case .waiting:
            return "Waiting…"
        case .preparing(let f?):
            return "Preparing \(Int((max(0, min(1, f)) * 100).rounded(.down)))%…"
        case .preparing(nil):
            return "Preparing…"
        case .encrypting(let i, let n):
            return n > 1 ? "Encrypting \(i)/\(n)…" : "Encrypting…"
        case .uploading:
            guard total > 0 else { return "Uploading…" }
            return "Uploading \(TransferMath.percent(sent, of: total))% · \(bytesPair(sent, of: total))"
        case .processing:
            return "Processing…"
        }
    }

    /// A download's line: "Downloading 42% · 14.7 of 35.0 MB", or just the
    /// bytes so far when the server sent no length.
    static func downloadStatus(received: Int64, expected: Int64?) -> String {
        guard let expected, expected > 0 else {
            return received > 0 ? "Downloading · \(bytes(received))" : "Downloading…"
        }
        return "Downloading \(TransferMath.percent(received, of: expected))% · \(bytesPair(received, of: expected))"
    }

    private enum Unit {
        case b, kb, mb, gb

        static func `for`(_ n: Int64) -> Unit {
            let v = Double(n)
            if v >= 1024 * 1024 * 1024 { return .gb }
            if v >= 1024 * 1024 { return .mb }
            if v >= 1024 { return .kb }
            return .b
        }

        var divisor: Double {
            switch self {
            case .b: return 1
            case .kb: return 1024
            case .mb: return 1024 * 1024
            case .gb: return 1024 * 1024 * 1024
            }
        }

        var label: String {
            switch self {
            case .b: return "B"
            case .kb: return "KB"
            case .mb: return "MB"
            case .gb: return "GB"
            }
        }

        /// One decimal for MB/GB, none for bytes and KB (byteString's style).
        func format(_ n: Int64) -> String {
            String(format: self == .mb || self == .gb ? "%.1f" : "%.0f", Double(n) / divisor)
        }
    }
}
