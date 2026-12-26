import XCTest
import Foundation

// Host-less logic test: `Zekktris/TransferProgress.swift` and
// `Zekktris/MultipartBody.swift` are compiled into this bundle directly
// (project.yml › targets › ZekktrisTests).

/// Attachment upload / download progress: the multipart body and where each
/// file sits in it, the per-file fractions drawn as rings, and the words the
/// progress UI shows.
final class TransferProgressTests: XCTestCase {

    private let payload = Data(#"{"content":"hi","nonce":"n"}"#.utf8)

    private func build(_ files: [UploadFile]) -> MultipartMessageBody {
        MultipartMessageBody.build(boundary: "zkTEST", payloadJSON: payload, files: files)
    }

    // MARK: The body

    /// Byte for byte what the web client sends and the server parses:
    /// payload_json, then files[i], an E2EE image's thumbs[i] straight after
    /// it, then the closing boundary.
    func testBodyLayout() {
        let body = build([
            UploadFile(data: Data("X".utf8), filename: "x.png.zke", contentType: "application/octet-stream",
                       thumbData: Data("T".utf8)),
            UploadFile(data: Data("Y".utf8), filename: "y.pdf", contentType: "application/pdf"),
        ])
        let expected =
            "--zkTEST\r\n"
            + "Content-Disposition: form-data; name=\"payload_json\"\r\n"
            + "Content-Type: application/json\r\n\r\n"
            + #"{"content":"hi","nonce":"n"}"# + "\r\n"
            + "--zkTEST\r\n"
            + "Content-Disposition: form-data; name=\"files[0]\"; filename=\"x.png.zke\"\r\n"
            + "Content-Type: application/octet-stream\r\n\r\n"
            + "X\r\n"
            + "--zkTEST\r\n"
            + "Content-Disposition: form-data; name=\"thumbs[0]\"; filename=\"thumb.zke\"\r\n"
            + "Content-Type: application/octet-stream\r\n\r\n"
            + "T\r\n"
            + "--zkTEST\r\n"
            + "Content-Disposition: form-data; name=\"files[1]\"; filename=\"y.pdf\"\r\n"
            + "Content-Type: application/pdf\r\n\r\n"
            + "Y\r\n"
            + "--zkTEST--\r\n"
        XCTAssertEqual(String(decoding: body.data, as: UTF8.self), expected)
    }

    /// Each recorded range is exactly where that file's bytes sit in the body
    /// — headers and the thumbnail part excluded — which is what makes the
    /// per-file rings exact here (web and Android estimate them).
    func testRangesAreTheFilesRealOffsets() {
        let a = Data(repeating: 0xAA, count: 1_000)
        let b = Data(repeating: 0xBB, count: 10)
        let thumb = Data(repeating: 0xEE, count: 50)
        let c = Data(repeating: 0xCC, count: 300)
        let body = build([
            UploadFile(data: a, filename: "a.jpg", contentType: "image/jpeg"),
            UploadFile(data: b, filename: "b.jpg.zke", contentType: "application/octet-stream", thumbData: thumb),
            UploadFile(data: c, filename: "c.pdf", contentType: "application/pdf"),
        ])
        XCTAssertEqual(body.fileRanges.count, 3)
        XCTAssertEqual(body.data.subdata(in: body.fileRanges[0]), a)
        XCTAssertEqual(body.data.subdata(in: body.fileRanges[1]), b)
        XCTAssertEqual(body.data.subdata(in: body.fileRanges[2]), c)
        XCTAssertLessThan(body.fileRanges[0].upperBound, body.fileRanges[1].lowerBound)
        XCTAssertLessThan(body.fileRanges[1].upperBound + thumb.count, body.fileRanges[2].lowerBound)
    }

    func testFilenameEscapesOnlyQuoteCRAndLF() {
        XCTAssertEqual(MultipartMessageBody.filename(#"My "draft".pdf"#), "My %22draft%22.pdf")
        XCTAssertEqual(MultipartMessageBody.filename("a\r\nb.txt"), "a%0D%0Ab.txt")
        XCTAssertEqual(MultipartMessageBody.filename("résumé 100%.pdf"), "résumé 100%.pdf")
    }

    // MARK: Per-file fractions

    func testPartFractions() {
        let ranges = [100..<200, 250..<250, 300..<700]
        XCTAssertEqual(TransferMath.partFractions(ranges: ranges, sent: 0), [0, 0, 0])
        XCTAssertEqual(TransferMath.partFractions(ranges: ranges, sent: 150), [0.5, 0, 0])
        XCTAssertEqual(TransferMath.partFractions(ranges: ranges, sent: 220), [1, 0, 0])
        // An empty part is done once the count reaches it.
        XCTAssertEqual(TransferMath.partFractions(ranges: ranges, sent: 250), [1, 1, 0])
        XCTAssertEqual(TransferMath.partFractions(ranges: ranges, sent: 400), [1, 1, 0.25])
        XCTAssertEqual(TransferMath.partFractions(ranges: ranges, sent: 10_000), [1, 1, 1])
    }

    /// On a real body: the first ring fills before the second starts, and
    /// all are full when the last byte is out.
    func testFractionsOverARealBody() {
        let body = build([
            UploadFile(data: Data(repeating: 1, count: 4_000), filename: "a.jpg", contentType: "image/jpeg"),
            UploadFile(data: Data(repeating: 2, count: 2_000), filename: "b.jpg", contentType: "image/jpeg"),
        ])
        let r = body.fileRanges
        let mid = Int64(r[0].lowerBound + 1_000)
        XCTAssertEqual(TransferMath.partFractions(ranges: r, sent: mid), [0.25, 0])
        XCTAssertEqual(TransferMath.partFractions(ranges: r, sent: Int64(r[0].upperBound)), [1, 0])
        XCTAssertEqual(TransferMath.partFractions(ranges: r, sent: Int64(body.data.count)), [1, 1])
    }

    func testPercentRoundsDownSoOnlyDoneIs100() {
        XCTAssertEqual(TransferMath.percent(999, of: 1_000), 99)
        XCTAssertEqual(TransferMath.percent(1_000, of: 1_000), 100)
        XCTAssertEqual(TransferMath.percent(5, of: 0), 0)
        XCTAssertNil(TransferMath.fraction(5, of: nil))
        XCTAssertNil(TransferMath.fraction(5, of: 0))
        XCTAssertEqual(TransferMath.fraction(50, of: 200), 0.25)
        XCTAssertEqual(TransferMath.fraction(300, of: 200), 1)
    }

    // MARK: Phases

    /// Once the whole body is up the server is already storing it: a cancel
    /// then could only race it into the chat.
    func testCancelIsRefusedOnceTheBodyIsUp() {
        XCTAssertTrue(UploadPhase.preparing(nil).canCancel)
        XCTAssertTrue(UploadPhase.preparing(0.5).canCancel)
        XCTAssertTrue(UploadPhase.encrypting(1, 2).canCancel)
        XCTAssertTrue(UploadPhase.uploading.canCancel)
        XCTAssertFalse(UploadPhase.processing.canCancel)
    }

    // MARK: Words

    func testBytesReadInTheTotalsUnit() {
        XCTAssertEqual(TransferText.bytesPair(12_900_000, of: 30_500_000), "12.3 of 29.1 MB")
        XCTAssertEqual(TransferText.bytesPair(3_000, of: 10_240), "3 of 10 KB")
        XCTAssertEqual(TransferText.bytes(500), "500 B")
        XCTAssertEqual(TransferText.bytes(30_500_000), "29.1 MB")
        XCTAssertEqual(TransferText.bytes(1_610_612_736), "1.5 GB")
    }

    func testUploadStatus() {
        XCTAssertEqual(TransferText.uploadStatus(.loading(3, 10), sent: 0, total: 0), "Loading 3/10…")
        XCTAssertEqual(TransferText.uploadStatus(.loading(0, 1), sent: 0, total: 0), "Loading…")
        XCTAssertEqual(TransferText.uploadStatus(.waiting, sent: 0, total: 0), "Waiting…")
        XCTAssertEqual(TransferText.uploadStatus(.preparing(nil), sent: 0, total: 0), "Preparing…")
        XCTAssertEqual(TransferText.uploadStatus(.preparing(0.355), sent: 0, total: 0), "Preparing 35%…")
        XCTAssertEqual(TransferText.uploadStatus(.encrypting(2, 3), sent: 0, total: 0), "Encrypting 2/3…")
        XCTAssertEqual(TransferText.uploadStatus(.encrypting(1, 1), sent: 0, total: 0), "Encrypting…")
        XCTAssertEqual(TransferText.uploadStatus(.uploading, sent: 0, total: 0), "Uploading…")
        XCTAssertEqual(TransferText.uploadStatus(.uploading, sent: 12_900_000, total: 30_500_000),
                       "Uploading 42% · 12.3 of 29.1 MB")
        XCTAssertEqual(TransferText.uploadStatus(.processing, sent: 30_500_000, total: 30_500_000), "Processing…")
    }

    func testDownloadStatus() {
        XCTAssertEqual(TransferText.downloadStatus(received: 0, expected: nil), "Downloading…")
        XCTAssertEqual(TransferText.downloadStatus(received: 2_048, expected: nil), "Downloading · 2 KB")
        XCTAssertEqual(TransferText.downloadStatus(received: 15_413_000, expected: 36_700_000),
                       "Downloading 41% · 14.7 of 35.0 MB")
    }
}
