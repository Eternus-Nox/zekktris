import Foundation

// The multipart/form-data body of a message send with attachments — the one
// layout the web client, Android and the server agree on: a `payload_json`
// field (the same JSON a text send posts), then `files[i]`, each E2EE image
// followed by its encrypted `thumbs[i]`, then the closing boundary.
//
// Foundation only, so three places compile it (project.yml): the app, whose
// APIClient builds the body in memory; the share extension, which writes the
// same bytes to a file for a background upload (MultipartFileWriter); and the
// unit tests, which hold the two to each other byte for byte.

/// One file part for a multipart message send.
struct UploadFile {
    let data: Data
    let filename: String
    let contentType: String
    /// Plaintext pixel dims (images only) — sent as positional metadata so the
    /// recipient reserves the exact slot for an E2EE image the server can't
    /// measure (it only sees ciphertext). nil for non-images / unknown.
    var width: Int? = nil
    var height: Int? = nil
    /// Already-encrypted (.zke) thumbnail bytes for an E2EE image — uploaded as
    /// a sibling `thumbs[i]` part so the recipient loads a tiny preview inline.
    var thumbData: Data? = nil

    /// What `payload_json` says about this file (see AttachmentMeta).
    var meta: AttachmentMeta {
        AttachmentMeta(width: width, height: height, hasThumbnail: thumbData != nil)
    }
}

/// One entry of `payload_json`'s positional `attachments` array, describing
/// `files[i]`: the plaintext pixel size, and whether a `thumbs[i]` part
/// follows it.
struct AttachmentMeta: Equatable, Sendable {
    var width: Int?
    var height: Int?
    var hasThumbnail: Bool

    /// Nothing to say: the array holds null for this file.
    var isEmpty: Bool { width == nil && height == nil && !hasThumbnail }
}

/// A message's multipart body, built whole in memory exactly as the web
/// client lays it out (a `payload_json` field, then `files[i]`, each E2EE
/// image followed by its `thumbs[i]`), plus WHERE in it each file's bytes sit.
///
/// The ranges are what make the per-attachment progress rings exact: the
/// request reports one running byte count for the whole body, and a file's
/// share of it is how far that count has got through the file's own range.
/// (Web and Android only know part sizes and estimate the offsets; here they
/// are recorded while the body is written.)
struct MultipartMessageBody {
    let data: Data
    /// files[i]'s CONTENT bytes in `data` — its part headers excluded.
    let fileRanges: [Range<Int>]

    /// The `payload_json` part's JSON. Per-file dims, POSITIONAL to files[i],
    /// so an E2EE image reserves its exact slot before decrypt: null for a
    /// file with nothing to say, and the whole key left out when no file has
    /// anything (byte-identical to the sends from before dims existed).
    /// `notARead` is for a send made with the conversation never on screen
    /// (the share sheet): it must not start the countdown of a disappearing
    /// message nobody has seen. Left out when false, as it always was.
    /// `attemptId`: this try of the send, fresh each time even when the nonce
    /// repeats (AppStore.cancelUpload). Left out when nil.
    static func payloadJSON(
        content: String, nonce: String, replyToId: String?,
        voiceMessage: [String: Any]? = nil, attachments: [AttachmentMeta],
        notARead: Bool = false, attemptId: String? = nil
    ) throws -> Data {
        var payload: [String: Any] = ["content": content, "nonce": nonce]
        if let attemptId { payload["attemptId"] = attemptId }
        if let rid = replyToId { payload["replyToId"] = rid } else { payload["replyToId"] = NSNull() }
        if let vm = voiceMessage { payload["voiceMessage"] = vm }
        let attMeta: [Any] = attachments.map { m in
            if m.isEmpty { return NSNull() }
            var d: [String: Any] = [:]
            if let w = m.width { d["width"] = w }
            if let h = m.height { d["height"] = h }
            if m.hasThumbnail { d["hasThumbnail"] = true }
            return d
        }
        if attMeta.contains(where: { !($0 is NSNull) }) { payload["attachments"] = attMeta }
        if notARead { payload["notARead"] = true }
        return try JSONSerialization.data(withJSONObject: payload)
    }

    static func build(boundary: String, payloadJSON: Data, files: [UploadFile]) -> MultipartMessageBody {
        var body = Data()
        var ranges: [Range<Int>] = []
        ranges.reserveCapacity(files.count)
        body.append(Framing.payloadHeader(boundary))
        body.append(payloadJSON)
        body.append(Framing.partEnd)
        for (i, file) in files.enumerated() {
            body.append(Framing.fileHeader(boundary, index: i, filename: file.filename, contentType: file.contentType))
            let start = body.count
            body.append(file.data)
            ranges.append(start..<body.count)
            body.append(Framing.partEnd)
            // Sibling encrypted-thumbnail part for this image (E2EE only).
            if let thumb = file.thumbData {
                body.append(Framing.thumbHeader(boundary, index: i))
                body.append(thumb)
                body.append(Framing.partEnd)
            }
        }
        body.append(Framing.closing(boundary))
        return MultipartMessageBody(data: body, fileRanges: ranges)
    }

    /// A filename as it may appear inside a multipart `filename="…"` header.
    /// A raw `"` ends the quoted string early and a CR or LF ends the header
    /// line; either breaks the framing, and the server's parser then rejects
    /// the whole body (500 "Failed to parse body as FormData.") — reproduced
    /// with `My "draft".pdf`. Percent-encoding exactly those three is what
    /// browsers send (WHATWG multipart/form-data) and what the server's undici
    /// parser decodes back, so the name is stored as the user saw it. Walked
    /// by Unicode scalar rather than with `replacingOccurrences`, because a
    /// CR LF pair is ONE Character in Swift and a per-character search can
    /// step over it.
    static func filename(_ name: String) -> String {
        var out = ""
        for scalar in name.unicodeScalars {
            switch scalar {
            case "\"": out += "%22"
            case "\r": out += "%0D"
            case "\n": out += "%0A"
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out
    }

    /// The bytes between the contents — shared by `build` and
    /// MultipartFileWriter, so the in-memory body and the streamed one can't
    /// drift apart.
    enum Framing {
        static func payloadHeader(_ boundary: String) -> Data {
            Data(("--\(boundary)\r\n"
                + "Content-Disposition: form-data; name=\"payload_json\"\r\n"
                + "Content-Type: application/json\r\n\r\n").utf8)
        }

        static func fileHeader(_ boundary: String, index: Int, filename: String, contentType: String) -> Data {
            Data(("--\(boundary)\r\n"
                + "Content-Disposition: form-data; name=\"files[\(index)]\"; filename=\"\(MultipartMessageBody.filename(filename))\"\r\n"
                + "Content-Type: \(contentType)\r\n\r\n").utf8)
        }

        static func thumbHeader(_ boundary: String, index: Int) -> Data {
            Data(("--\(boundary)\r\n"
                + "Content-Disposition: form-data; name=\"thumbs[\(index)]\"; filename=\"thumb.zke\"\r\n"
                + "Content-Type: application/octet-stream\r\n\r\n").utf8)
        }

        static let partEnd = Data("\r\n".utf8)

        static func closing(_ boundary: String) -> Data {
            Data("--\(boundary)--\r\n".utf8)
        }
    }
}

/// The same body as `MultipartMessageBody.build`, byte for byte, written to a
/// file one part at a time — for the share extension, whose upload is handed
/// to a background URLSession (which can only upload from a file) and whose
/// memory limit is far below what a batch of photos or a video weighs. A
/// file's contents are either bytes already in hand (an encrypted file, at
/// most one at a time) or streamed from disk in 1 MB slices, so the body is
/// never in memory whole.
///
/// Call in body order: `writePayload`, then for each file `writeFile` (and,
/// for an E2EE image, `writeThumb` straight after it), then `finish`.
final class MultipartFileWriter {
    let url: URL
    let boundary: String
    private let handle: FileHandle
    private var closed = false
    private(set) var bytesWritten: Int64 = 0

    init(url: URL, boundary: String) throws {
        self.url = url
        self.boundary = boundary
        guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
            throw CocoaError(.fileWriteUnknown)
        }
        handle = try FileHandle(forWritingTo: url)
    }

    /// A writer abandoned half-way (an error, a cancel) still lets go of
    /// its file; deleting it is the caller's job.
    deinit { if !closed { try? handle.close() } }

    func writePayload(_ json: Data) throws {
        try put(MultipartMessageBody.Framing.payloadHeader(boundary))
        try put(json)
        try put(MultipartMessageBody.Framing.partEnd)
    }

    func writeFile(index: Int, filename: String, contentType: String, data: Data) throws {
        try put(MultipartMessageBody.Framing.fileHeader(boundary, index: index, filename: filename, contentType: contentType))
        try put(data)
        try put(MultipartMessageBody.Framing.partEnd)
    }

    func writeFile(index: Int, filename: String, contentType: String, contentsOf source: URL) throws {
        try put(MultipartMessageBody.Framing.fileHeader(boundary, index: index, filename: filename, contentType: contentType))
        let reader = try FileHandle(forReadingFrom: source)
        defer { try? reader.close() }
        while true {
            let more: Bool = try autoreleasepool {
                guard let chunk = try reader.read(upToCount: 1 << 20), !chunk.isEmpty else { return false }
                try put(chunk)
                return true
            }
            if !more { break }
        }
        try put(MultipartMessageBody.Framing.partEnd)
    }

    func writeThumb(index: Int, data: Data) throws {
        try put(MultipartMessageBody.Framing.thumbHeader(boundary, index: index))
        try put(data)
        try put(MultipartMessageBody.Framing.partEnd)
    }

    /// Write the closing boundary and close the file. Returns the body size.
    @discardableResult
    func finish() throws -> Int64 {
        try put(MultipartMessageBody.Framing.closing(boundary))
        try handle.synchronize()
        closed = true
        try handle.close()
        return bytesWritten
    }

    private func put(_ data: Data) throws {
        try handle.write(contentsOf: data)
        bytesWritten += Int64(data.count)
    }
}
