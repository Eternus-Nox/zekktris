import SwiftUI
import UIKit

// The observable side of upload / download progress — the per-send job, the
// per-download meter — and the small views that draw them. The numbers and
// words come from TransferProgress.swift.

// MARK: - Upload job

/// One attachment send in flight: its phase and byte counts for the bubble,
/// the local previews the bubble draws, and the handle that cancels it.
///
/// An ObservableObject of its OWN rather than AppStore state on purpose:
/// progress ticks up to ten times a second, and every @Published change on
/// AppStore re-renders everything observing the store — the whole chat. Only
/// the bubble's progress views observe a job, so a tick redraws a ring and a
/// percentage and nothing else. AppStore publishes just the list of job ids,
/// which changes when a send starts and when it ends.
@MainActor
final class UploadJob: ObservableObject, Identifiable {
    /// The send's nonce — also the optimistic bubble's message id.
    let id: String
    let channelId: String
    /// The bubble as it was inserted, so reopening the chat mid-upload can
    /// put it back (leaving a chat drops its rows; this send isn't one yet).
    let placeholder: Message
    /// The bubble's local thumbnails by file index — what its
    /// `zk-upload://<nonce>/<i>` attachment urls stand for. nil for videos
    /// and documents, which show a bar row instead, and for a photo that is
    /// still being loaded (`awaited`).
    @Published private(set) var previews: [UIImage?]
    @Published private(set) var awaited: Set<Int>
    /// This try of the send: fresh each time, even when `id` (the nonce)
    /// repeats an earlier try's. The server echoes it on the MESSAGE_CREATE
    /// of a message this try stored (AppStore.cancelUpload).
    let attemptId: String
    /// The nonce repeats an earlier try's (ComposerResend), whose message may
    /// be on the server already.
    let isResend: Bool

    @Published private(set) var phase: UploadPhase = .preparing(nil)
    @Published private(set) var sent: Int64 = 0
    @Published private(set) var total: Int64 = 0
    /// Each file's own fraction, 0…1 (see MultipartMessageBody).
    @Published private(set) var perFile: [Double]
    /// Each file's size as uploaded (after compression, and encryption in an
    /// E2EE DM); empty until the body is built.
    private(set) var fileSizes: [Int64] = []

    /// The send's work. cancel() cancels it, which stops a video export, an
    /// encryption or the request itself, wherever it is.
    var task: Task<Bool, Never>?
    private(set) var cancelRequested = false
    /// The request attempt the readings belong to (see UploadProgress).
    private var attempt = 0

    init(id: String, channelId: String, placeholder: Message, attachments: [PendingAttachment],
         attemptId: String, isResend: Bool) {
        self.id = id
        self.channelId = channelId
        self.placeholder = placeholder
        self.previews = attachments.map { $0.here?.preview }
        self.awaited = Set(attachments.indices.filter { attachments[$0].isArriving })
        self.attemptId = attemptId
        self.isResend = isResend
        self.perFile = Array(repeating: 0, count: attachments.count)
        if !awaited.isEmpty { phase = .loading(attachments.count - awaited.count, attachments.count) }
    }

    /// One more of what was chosen is here.
    func arrived(_ index: Int, _ file: PendingAttachment.File) {
        guard awaited.remove(index) != nil else { return }
        previews[index] = file.preview
        phase = awaited.isEmpty ? .preparing(nil) : .loading(previews.count - awaited.count, previews.count)
    }

    /// Whole-send fraction, 0…1.
    var fraction: Double { TransferMath.fraction(sent, of: total) ?? 0 }

    func setPhase(_ next: UploadPhase) {
        if phase != next { phase = next }
    }

    /// A video export's progress; ignored once the send has moved on.
    func preparing(_ fraction: Double) {
        guard case .preparing = phase else { return }
        phase = .preparing(max(0, min(1, fraction)))
    }

    func setFileSizes(_ sizes: [Int64]) {
        fileSizes = sizes
        if perFile.count != sizes.count { perFile = Array(repeating: 0, count: sizes.count) }
    }

    /// A reading from the request. Readings hop here through separate main-
    /// actor Tasks, so one can land after a newer one: within an attempt the
    /// count only moves forward, and only a NEW attempt (a replay, sending
    /// from byte 0 again) may move it back.
    func apply(_ p: UploadProgress) {
        guard p.attempt >= attempt else { return }
        if p.attempt == attempt, p.sent < sent { return }
        attempt = p.attempt
        sent = p.sent
        total = p.total
        perFile = p.perFile
        setPhase(p.total > 0 && p.sent >= p.total ? .processing : .uploading)
    }

    /// This file's bytes uploaded so far, when the body's been built.
    func fileBytes(_ index: Int) -> (done: Int64, of: Int64)? {
        guard fileSizes.indices.contains(index) else { return nil }
        let f = perFile.indices.contains(index) ? perFile[index] : 0
        return (Int64(Double(fileSizes[index]) * f), fileSizes[index])
    }

    func fileFraction(_ index: Int) -> Double {
        perFile.indices.contains(index) ? perFile[index] : 0
    }

    /// Stop the send. Refused once the body is up (see UploadPhase.canCancel)
    /// or when already asked; returns whether this call cancelled it.
    @discardableResult
    func cancel() -> Bool {
        guard phase.canCancel, !cancelRequested else { return false }
        cancelRequested = true
        task?.cancel()
        return true
    }
}

// MARK: - Download meter

/// Bytes-received readout for one download at a time (or one item after
/// another, for Save all), owned by the view showing it as a @StateObject.
/// The download's progress callback comes from `sink()`, thread-safe; the
/// readings land here on the main actor.
@MainActor
final class TransferMeter: ObservableObject {
    @Published private(set) var received: Int64 = 0
    @Published private(set) var expected: Int64?
    @Published private(set) var active = false
    /// For a multi-item job: which item (1-based) of how many; 0 when single.
    @Published private(set) var item = 0
    @Published private(set) var itemCount = 0
    /// Bumped by begin()/end(), so a late reading from a finished download
    /// can't write over the next one.
    private var generation = 0

    var fraction: Double? { TransferMath.fraction(received, of: expected) }

    func begin(item: Int = 0, of count: Int = 0) {
        generation &+= 1
        received = 0
        expected = nil
        active = true
        self.item = item
        itemCount = count
    }

    func end() {
        generation &+= 1
        active = false
    }

    /// The progress callback for the download just begun.
    func sink() -> @Sendable (Int64, Int64?) -> Void {
        let gen = generation
        return { [weak self] got, of in
            Task { @MainActor in self?.update(got, of, generation: gen) }
        }
    }

    private func update(_ got: Int64, _ of: Int64?, generation gen: Int) {
        guard gen == generation, active, got >= received else { return }
        received = got
        expected = of
    }
}

// MARK: - Background time

/// Keeps a send going for a while when the app is backgrounded mid-upload.
/// Without it, switching apps froze the upload at once and it failed on the
/// way back. iOS grants roughly half a minute — enough to finish most sends;
/// a longer one stalls when the time runs out and fails, and the composer
/// puts the picks back. (Carrying on in the background for real would need a
/// background URLSession uploading from a file.)
@MainActor
final class BackgroundHold {
    private var id: UIBackgroundTaskIdentifier = .invalid

    init(_ name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            // Time's up: end the hold, or iOS kills the app for overrunning.
            self?.end()
        }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

// MARK: - Progress views

/// A determinate ring — a trimmed Circle, because the circular ProgressView
/// ignores `value` on iOS and always spins. nil draws the indeterminate
/// spinner instead (Preparing / Processing). Explicit colours throughout:
/// the app's global tint is the accent, which would otherwise colour it.
struct TransferRing: View {
    let fraction: Double?
    var size: CGFloat = 40
    var lineWidth: CGFloat = 3
    var color: Color = .white
    var track: Color = .white.opacity(0.28)

    var body: some View {
        ZStack {
            if let fraction {
                Circle().stroke(track, lineWidth: lineWidth)
                Circle()
                    .trim(from: 0, to: max(0.02, min(1, fraction)))
                    .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .animation(.linear(duration: 0.15), value: fraction)
            } else {
                ProgressView().tint(color)
            }
        }
        .frame(width: size, height: size)
    }
}

/// A thin determinate bar for the file / video rows.
struct TransferBar: View {
    let fraction: Double
    var color: Color = Theme.accent

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.ink4.opacity(0.5))
                Capsule().fill(color)
                    .frame(width: max(3, geo.size.width * max(0, min(1, fraction))))
                    .animation(.linear(duration: 0.15), value: fraction)
            }
        }
        .frame(height: 3)
    }
}

/// The × that cancels a send: a 44pt target around a small glyph.
private struct UploadCancelButton: View {
    let onCancel: () -> Void
    var onMedia = true

    var body: some View {
        Button(action: onCancel) {
            Image(systemName: "xmark.circle.fill")
                .font(.system(size: 20))
                .symbolRenderingMode(.palette)
                .foregroundStyle(onMedia ? Color.white : Theme.ink2,
                                 onMedia ? Color.black.opacity(0.55) : Theme.bg1)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Cancel upload")
    }
}

/// The attachments of an outgoing message that is still uploading: its own
/// photos from the device, each under a progress ring with the percentage
/// and a ×, and its videos and documents as rows with a bar. Laid out like
/// the message will be — one photo fitted into 240pt, two or more in the
/// two-column grid — so the real message lands without a jump.
///
/// Observes the job itself, so a progress tick redraws only this view;
/// the message row around it is Equatable and stays put.
struct PendingUploadAttachmentsView: View {
    @ObservedObject var job: UploadJob
    let attachments: [Attachment]
    let onCancel: () -> Void

    private struct Item: Identifiable {
        let index: Int
        let attachment: Attachment
        let preview: UIImage?
        let isAwaited: Bool
        var id: Int { index }
        /// Drawn as a photo: it has a preview, or will have one.
        var isPhoto: Bool { preview != nil || isAwaited && (attachment.contentType ?? "").hasPrefix("image/") }
    }

    private var items: [Item] {
        attachments.enumerated().map { i, att in
            Item(index: i, attachment: att, preview: job.previews.indices.contains(i) ? job.previews[i] : nil,
                 isAwaited: job.awaited.contains(i))
        }
    }

    var body: some View {
        let all = items
        let photos = all.filter(\.isPhoto)
        let others = all.filter { !$0.isPhoto }
        VStack(alignment: .leading, spacing: 6) {
            if photos.count == 1, let only = photos.first {
                photoTile(only)
                    .frame(width: fittedSize(only.preview).width, height: fittedSize(only.preview).height)
            } else if photos.count >= 2 {
                let pairs = stride(from: 0, to: photos.count, by: 2).map {
                    Array(photos[$0..<min($0 + 2, photos.count)])
                }
                VStack(spacing: 4) {
                    ForEach(pairs, id: \.first?.id) { pair in
                        HStack(spacing: 4) {
                            ForEach(pair) { item in
                                photoTile(item)
                                    .aspectRatio(1, contentMode: .fit)
                                    .frame(maxWidth: .infinity)
                            }
                            if pair.count == 1 { Color.clear.frame(maxWidth: .infinity) }
                        }
                    }
                }
                .frame(maxWidth: 260)
            }
            ForEach(others) { item in fileRow(item) }
        }
    }

    /// The photo's own aspect, fitted into the 240pt box the sent image will
    /// occupy (imageDisplaySize in MessageRow). A square until it is known.
    private func fittedSize(_ image: UIImage?) -> CGSize {
        let w = max(1, image?.size.width ?? 1), h = max(1, image?.size.height ?? 1)
        let scale = min(240 / w, 240 / h)
        return CGSize(width: w * scale, height: h * scale)
    }

    private func ringFraction(_ index: Int) -> Double? {
        switch job.phase {
        case .uploading: return job.fileFraction(index)
        case .loading, .waiting, .preparing, .encrypting, .processing: return nil
        }
    }

    private func photoTile(_ item: Item) -> some View {
        Rectangle()
            .fill(Theme.bg3)
            .overlay {
                if let image = item.preview { Image(uiImage: image).resizable().scaledToFill() }
            }
            .overlay(Color.black.opacity(0.35))
            .overlay {
                VStack(spacing: 4) {
                    TransferRing(fraction: ringFraction(item.index))
                    if case .uploading = job.phase {
                        Text("\(Int((job.fileFraction(item.index) * 100).rounded(.down)))%")
                            .font(.zkSans(11, weight: .semibold))
                            .foregroundColor(.white)
                            .monospacedDigit()
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(alignment: .topTrailing) {
                if job.phase.canCancel {
                    UploadCancelButton(onCancel: onCancel).offset(x: 6, y: -6)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(item.attachment.filename ?? "Photo")
            .accessibilityValue(statusLine(for: item.index))
    }

    private func fileRow(_ item: Item) -> some View {
        let isVideo = (item.attachment.contentType ?? "").hasPrefix("video/")
        return HStack(spacing: 8) {
            ZStack {
                RoundedRectangle(cornerRadius: 6).fill(Theme.bg1)
                    .frame(width: 40, height: 40)
                Image(systemName: isVideo ? "video.fill" : "doc.fill")
                    .font(.system(size: 15))
                    .foregroundColor(Theme.ink3)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(item.attachment.filename ?? (isVideo ? "video" : "file"))
                    .font(.zkSans(13, weight: .medium))
                    .foregroundColor(Theme.ink1)
                    .lineLimit(1)
                Text(statusLine(for: item.index))
                    .font(.zkSans(11))
                    .foregroundColor(Theme.ink3)
                    .monospacedDigit()
                    .lineLimit(1)
                switch job.phase {
                case .uploading:
                    TransferBar(fraction: job.fileFraction(item.index))
                case .processing:
                    TransferBar(fraction: 1)
                case .preparing(let f?):
                    TransferBar(fraction: f, color: Theme.ink3)
                default:
                    EmptyView()
                }
            }
            Spacer(minLength: 0)
            if job.phase.canCancel {
                UploadCancelButton(onCancel: onCancel, onMedia: false)
            }
        }
        .padding(.leading, 8)
        .padding(.vertical, 6)
        .frame(maxWidth: 260, alignment: .leading)
        .background(Theme.bg3)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .contain)
    }

    /// One file's line: its own percentage and bytes while uploading,
    /// otherwise the send's phase.
    private func statusLine(for index: Int) -> String {
        if case .uploading = job.phase {
            let pct = Int((job.fileFraction(index) * 100).rounded(.down))
            if let bytes = job.fileBytes(index) {
                return "Uploading \(pct)% · \(TransferText.bytesPair(bytes.done, of: bytes.of))"
            }
            return "Uploading \(pct)%"
        }
        return TransferText.uploadStatus(job.phase, sent: job.sent, total: job.total)
    }
}

/// The footer under an uploading message: "Encrypting 2/3…",
/// "Uploading 42% · 12.3 of 29.1 MB", "Processing…".
struct UploadStatusLine: View {
    @ObservedObject var job: UploadJob

    var body: some View {
        HStack(spacing: 5) {
            if case .uploading = job.phase {
                TransferRing(fraction: job.fraction, size: 11, lineWidth: 1.6,
                             color: Theme.ink3, track: Theme.ink4.opacity(0.6))
            } else {
                ProgressView().scaleEffect(0.6).tint(Theme.ink3)
                    .frame(width: 11, height: 11)
            }
            Text(TransferText.uploadStatus(job.phase, sent: job.sent, total: job.total))
                .font(.zkSans(11))
                .foregroundColor(Theme.ink3)
                .monospacedDigit()
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }
}
