import XCTest
import Foundation

// Host-less logic test: `Zekktris/MultipartBody.swift` is compiled into this
// bundle directly (project.yml › targets › ZekktrisTests).

/// The share extension streams the multipart body to a file for its
/// background upload (MultipartFileWriter); the app builds it in memory
/// (MultipartMessageBody.build). They must be the same bytes — the server
/// parses one layout — and payload_json must say what the app's always did.
final class MultipartBodyTests: XCTestCase {

    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("zk-multipart-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    private func file(_ name: String, _ data: Data) throws -> URL {
        let url = dir.appendingPathComponent(name)
        try data.write(to: url)
        return url
    }

    // MARK: Streamed == in memory

    /// Every part kind, with awkward names: an E2EE image with its thumbnail,
    /// a quoted name, a CR LF name, a file streamed from disk bigger than one
    /// 1 MB slice, and an empty file.
    func testStreamedBodyIsByteIdenticalToTheInMemoryOne() throws {
        let payload = try MultipartMessageBody.payloadJSON(
            content: "zkE2EE/3:abc", nonce: "n-1", replyToId: nil,
            attachments: [
                AttachmentMeta(width: 1920, height: 1080, hasThumbnail: true),
                AttachmentMeta(width: nil, height: nil, hasThumbnail: false),
                AttachmentMeta(width: nil, height: nil, hasThumbnail: false),
                AttachmentMeta(width: nil, height: nil, hasThumbnail: false),
            ])
        let sealed = Data((0..<700).map { UInt8($0 % 251) })
        let thumb = Data(repeating: 0xEE, count: 64)
        let big = Data((0..<(1_300_000)).map { UInt8(($0 * 7) % 256) })
        let quoted = Data("pdf".utf8)
        let empty = Data()

        let inMemory = MultipartMessageBody.build(boundary: "zkB", payloadJSON: payload, files: [
            UploadFile(data: sealed, filename: "IMG_1.webp.zke", contentType: "application/octet-stream",
                       width: 1920, height: 1080, thumbData: thumb),
            UploadFile(data: quoted, filename: #"My "draft".pdf"#, contentType: "application/pdf"),
            UploadFile(data: big, filename: "a\r\nb.mov", contentType: "video/quicktime"),
            UploadFile(data: empty, filename: "empty.txt", contentType: "text/plain"),
        ])

        let out = dir.appendingPathComponent("body")
        let writer = try MultipartFileWriter(url: out, boundary: "zkB")
        try writer.writePayload(payload)
        try writer.writeFile(index: 0, filename: "IMG_1.webp.zke", contentType: "application/octet-stream", data: sealed)
        try writer.writeThumb(index: 0, data: thumb)
        try writer.writeFile(index: 1, filename: #"My "draft".pdf"#, contentType: "application/pdf",
                             contentsOf: try file("q.pdf", quoted))
        try writer.writeFile(index: 2, filename: "a\r\nb.mov", contentType: "video/quicktime",
                             contentsOf: try file("big.mov", big))
        try writer.writeFile(index: 3, filename: "empty.txt", contentType: "text/plain",
                             contentsOf: try file("empty.txt", empty))
        let size = try writer.finish()

        let streamed = try Data(contentsOf: out)
        XCTAssertEqual(streamed, inMemory.data)
        XCTAssertEqual(size, Int64(inMemory.data.count))
    }

    // MARK: payload_json

    private func object(_ data: Data) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    /// No file has anything to say: no `attachments` key at all (what every
    /// send looked like before dims), no `notARead`, and a null replyToId.
    func testPayloadWithoutMetadataLeavesTheKeysOut() throws {
        let json = try object(MultipartMessageBody.payloadJSON(
            content: "hi", nonce: "n", replyToId: nil,
            attachments: [AttachmentMeta(width: nil, height: nil, hasThumbnail: false)]))
        XCTAssertEqual(json["content"] as? String, "hi")
        XCTAssertEqual(json["nonce"] as? String, "n")
        XCTAssertTrue(json["replyToId"] is NSNull)
        XCTAssertNil(json["attachments"])
        XCTAssertNil(json["notARead"])
        XCTAssertNil(json["voiceMessage"])
        XCTAssertNil(json["attemptId"])
    }

    /// Positional: null for a file with nothing to say, sparse keys otherwise.
    func testPayloadAttachmentsArePositional() throws {
        let json = try object(MultipartMessageBody.payloadJSON(
            content: "", nonce: "n", replyToId: "42",
            attachments: [
                AttachmentMeta(width: nil, height: nil, hasThumbnail: false),
                AttachmentMeta(width: 640, height: 480, hasThumbnail: true),
                AttachmentMeta(width: 10, height: nil, hasThumbnail: false),
            ]))
        XCTAssertEqual(json["replyToId"] as? String, "42")
        let list = try XCTUnwrap(json["attachments"] as? [Any])
        XCTAssertEqual(list.count, 3)
        XCTAssertTrue(list[0] is NSNull)
        let second = try XCTUnwrap(list[1] as? [String: Any])
        XCTAssertEqual(second["width"] as? Int, 640)
        XCTAssertEqual(second["height"] as? Int, 480)
        XCTAssertEqual(second["hasThumbnail"] as? Bool, true)
        let third = try XCTUnwrap(list[2] as? [String: Any])
        XCTAssertEqual(third["width"] as? Int, 10)
        XCTAssertNil(third["height"])
        XCTAssertNil(third["hasThumbnail"])
    }

    /// The share sheet's sends aren't reads (a disappearing message's
    /// countdown must not start for something nobody saw).
    func testNotAReadOnlyWhenAsked() throws {
        let json = try object(MultipartMessageBody.payloadJSON(
            content: "x", nonce: "n", replyToId: nil, attachments: [], notARead: true))
        XCTAssertEqual(json["notARead"] as? Bool, true)
    }

    /// Each try of a send says which it is (AppStore.cancelUpload), beside
    /// the nonce it may share with an earlier try.
    func testAttemptIdOnlyWhenGiven() throws {
        let json = try object(MultipartMessageBody.payloadJSON(
            content: "x", nonce: "n", replyToId: nil, attachments: [], attemptId: "try-2"))
        XCTAssertEqual(json["attemptId"] as? String, "try-2")
        XCTAssertEqual(json["nonce"] as? String, "n")
    }

    /// UploadFile.meta is what APIClient sends for each file.
    func testUploadFileMeta() {
        XCTAssertTrue(UploadFile(data: Data(), filename: "a", contentType: "x").meta.isEmpty)
        let meta = UploadFile(data: Data(), filename: "a", contentType: "x", width: 3, height: 4, thumbData: Data([1])).meta
        XCTAssertEqual(meta, AttachmentMeta(width: 3, height: 4, hasThumbnail: true))
    }
}
