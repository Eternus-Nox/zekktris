import XCTest
import Foundation

// Host-less logic test: `Zekktris/VoiceClipFormat.swift` and
// `Zekktris/E2EE.swift` are compiled into this bundle directly (project.yml ›
// targets › ZekktrisTests).

/// Voice notes, encrypted ones especially: which extension a decrypted
/// clip's temp file gets, spotting a WebM clip AVPlayer can't play, the
/// 5-minute cap, and a web-encrypted clip opening here.
final class VoiceClipFormatTests: XCTestCase {

    // MARK: Temp-file extension

    /// The extension is the container hint AVPlayer goes by, so a decrypted
    /// clip keeps its OWN — it used to be named .m4a whatever it was.
    func testTempFileTakesTheInnerExtension() {
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "voice-message.m4a.zke"), "m4a")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "voice-1717171717171.webm.zke"), "webm")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "voice.ogg.zke"), "ogg")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "VOICE.M4A.ZKE"), "m4a")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "voice-message.m4a"), "m4a")
    }

    /// The inner name is whatever the sender's client wrote: only a known
    /// audio extension is taken, anything else falls back to m4a.
    func testUnknownOrMissingExtensionFallsBackToM4A() {
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: nil), "m4a")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: ""), "m4a")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "voice.zke"), "m4a")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "voice"), "m4a")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "clip.exe.zke"), "m4a")
        XCTAssertEqual(VoiceClipFormat.playbackExtension(forAttachmentName: "a.m4a/../b.zke"), "m4a")
    }

    func testInnerExtensionDropsOnlyTheWireSuffix() {
        XCTAssertEqual(VoiceClipFormat.innerExtension(of: "x.webm.zke"), "webm")
        XCTAssertEqual(VoiceClipFormat.innerExtension(of: "x.WEBM"), "webm")
        XCTAssertNil(VoiceClipFormat.innerExtension(of: "x.zke"))
        XCTAssertNil(VoiceClipFormat.innerExtension(of: nil))
    }

    // MARK: WebM

    func testWebMSignature() {
        XCTAssertTrue(VoiceClipFormat.isWebM(Data([0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81])))
        // An MP4/M4A ("....ftyp") is not.
        XCTAssertFalse(VoiceClipFormat.isWebM(Data([0x00, 0x00, 0x00, 0x1C, 0x66, 0x74, 0x79, 0x70])))
        XCTAssertFalse(VoiceClipFormat.isWebM(Data([0x1A, 0x45, 0xDF])))
        XCTAssertFalse(VoiceClipFormat.isWebM(Data()))
    }

    /// Decrypted bytes can arrive as a slice whose indices don't start at 0.
    func testWebMSignatureOnASlice() {
        let bytes = Data([0xFF, 0x1A, 0x45, 0xDF, 0xA3, 0x00])
        XCTAssertTrue(VoiceClipFormat.isWebM(bytes.dropFirst()))
    }

    /// A plain clip is WebM by what the server says about it: a Chrome note
    /// declared audio/webm;codecs=opus is stored as audio/webm (video/webm
    /// on servers before 2026-12), named voice-<ts>.webm.
    func testPlainClipIsWebMByTypeOrName() {
        XCTAssertTrue(VoiceClipFormat.looksLikeWebM(contentType: "audio/webm", filename: "voice-1.webm"))
        XCTAssertTrue(VoiceClipFormat.looksLikeWebM(contentType: "video/webm", filename: "voice-1.webm"))
        XCTAssertTrue(VoiceClipFormat.looksLikeWebM(contentType: "audio/webm;codecs=opus", filename: nil))
        XCTAssertTrue(VoiceClipFormat.looksLikeWebM(contentType: nil, filename: "voice-1.webm"))
        XCTAssertTrue(VoiceClipFormat.looksLikeWebM(contentType: "application/octet-stream", filename: "voice-1.webm.zke"))
        XCTAssertFalse(VoiceClipFormat.looksLikeWebM(contentType: "audio/mp4", filename: "voice-message.m4a"))
        XCTAssertFalse(VoiceClipFormat.looksLikeWebM(contentType: nil, filename: nil))
    }

    // MARK: The 5-minute cap

    func testCapIsTheServersFiveMinutes() {
        XCTAssertEqual(VoiceClipFormat.maxDurationSeconds, 300)
    }

    /// Whole seconds within the server's 1…300, whatever the recorder's clock
    /// says (it can tick a few ms past the cap before stopping).
    func testSendableDuration() {
        XCTAssertEqual(VoiceClipFormat.sendableDuration(0), 1)
        XCTAssertEqual(VoiceClipFormat.sendableDuration(0.4), 1)
        XCTAssertEqual(VoiceClipFormat.sendableDuration(1.5), 2)
        XCTAssertEqual(VoiceClipFormat.sendableDuration(299.6), 300)
        XCTAssertEqual(VoiceClipFormat.sendableDuration(300.04), 300)
        XCTAssertEqual(VoiceClipFormat.sendableDuration(412), 300)
    }

    // MARK: A web-encrypted note opens here

    /// Produced the way the web client seals an attachment (WebCrypto
    /// AES-GCM, laid out iv ‖ ciphertext ‖ tag — lib/e2ee.ts
    /// encryptBytesForDm), with key 00…1f and iv a0…ab, over a WebM-headed
    /// clip. iOS must open it, and then know it for WebM.
    func testOpensAWebEncryptedClip() throws {
        let key = try XCTUnwrap(Data(base64Encoded: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="))
        let blob = try XCTUnwrap(Data(base64Encoded:
            "oKGio6Slpqeoqaqr/F2jjj+uadQWF+6gJw2lvFDaNnnx0mIC83pDb8t4aH0gUMlwLlYjC3SZxg=="))
        let plain = try XCTUnwrap(E2EE.decryptData(blob, key: key))
        XCTAssertEqual(plain.base64EncodedString(), "GkXfo3pla2t0cmlzIHdlYiB2b2ljZSBub3Rl")
        XCTAssertTrue(VoiceClipFormat.isWebM(plain))
    }

    /// And what iOS seals, it opens (the iOS → iOS path, any key).
    func testSealThenOpenRoundTrip() throws {
        let key = Data((0..<32).map { UInt8(255 - $0) })
        let clip = Data((0..<4096).map { UInt8($0 % 251) })
        let sealed = try XCTUnwrap(E2EE.encryptData(clip, key: key))
        XCTAssertEqual(sealed.count, 12 + clip.count + 16)
        XCTAssertEqual(E2EE.decryptData(sealed, key: key), clip)
        var tampered = sealed
        tampered[20] ^= 0x01
        XCTAssertNil(E2EE.decryptData(tampered, key: key))
    }
}
