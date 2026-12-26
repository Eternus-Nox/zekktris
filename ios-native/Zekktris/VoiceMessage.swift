import SwiftUI
import AVFoundation

// MARK: - Recording

/// A finished recording, to be sent.
struct VoiceTake: Equatable {
    let file: URL
    let duration: Int
    let waveform: String
    /// What it is sent with, each time it is.
    fileprivate(set) var nonce = UUID().uuidString
    /// Of its last try, which may have got there.
    fileprivate(set) var wasSent = false
    fileprivate(set) var replyToId: String?

    func drop() { try? FileManager.default.removeItem(at: file) }
}

/// Records a voice message to a temporary `.m4a` (AAC) file, sampling the
/// mic level for a live waveform. On stop, returns the file URL, rounded
/// duration, and a 48-sample base64 waveform matching the web format.
@MainActor
final class VoiceRecorder: ObservableObject {
    @Published var recording = false
    /// The recording after the user taps STOP but before it is sent or
    /// discarded: finalized and waiting in the composer for review. Lets the
    /// bar swap its STOP button for a SEND button without leaving the recorder.
    @Published private(set) var take: VoiceTake?
    var recordingComplete: Bool { take != nil }
    var isIdle: Bool { !recording && take == nil }
    @Published var elapsed: TimeInterval = 0
    @Published var levels: [CGFloat] = []   // recent live levels, 0…1
    /// True from the SEND tap until the store says how the send went. The bar
    /// keeps the recording (with a spinner for its Send button) the whole
    /// time: a send that fails leaves it there to try again. It used to be
    /// handed off and deleted up front, so a failed send lost the recording.
    @Published private(set) var sending = false
    /// Its page has gone: whoever is sending decides about the recording.
    private(set) var isLeft = false

    /// (Of the files in tmp. OpenedFileCopies takes away what was left there.)
    nonisolated static let filePrefix = "vm-"

    private var recorder: AVAudioRecorder?
    private var timer: Timer?
    private var fileURL: URL?
    private var powerSamples: [Float] = []

    func start() {
        // Never seize the shared audio session from a live call — recording
        // a voice message mid-call would kill the call's mic/audio. (The
        // composer also hides the recorder during a call; this is defense
        // in depth.)
        guard !VoiceManager.callAudioActive, !sending else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playAndRecord, mode: .default)
            try session.setActive(true)
        } catch { return }
        // A finished take nobody sent or binned (the Settings mic test can
        // stop at the cap and start again) would otherwise stay in tmp.
        take?.drop()
        take = nil
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(Self.filePrefix)\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 44100,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
        ]
        do {
            let rec = try AVAudioRecorder(url: url, settings: settings)
            rec.isMeteringEnabled = true
            rec.record()
            recorder = rec
            fileURL = url
            isLeft = false
            recording = true
            elapsed = 0
            powerSamples = []
            levels = []
            timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.tick() }
            }
        } catch {
            recording = false
        }
    }

    private func tick() {
        guard let rec = recorder, rec.isRecording else { return }
        rec.updateMeters()
        let power = rec.averagePower(forChannel: 0)
        powerSamples.append(power)
        levels.append(CGFloat(Self.normalize(power)))
        if levels.count > 56 { levels.removeFirst(levels.count - 56) }
        elapsed = rec.currentTime
        // The server takes a voice message of at most 5 minutes
        // (durationSeconds 1…300) and web stops its recorder there. This one
        // used to run on, so a long take recorded fine and then failed to
        // send: stop at the cap and hold it for review, as the STOP button does.
        if rec.currentTime >= TimeInterval(VoiceClipFormat.maxDurationSeconds) {
            stopRecording()
        }
    }

    /// Stop recording; returns (fileURL, durationSeconds, waveformBase64).
    func stop() -> (URL, Int, String)? {
        timer?.invalidate(); timer = nil
        guard let rec = recorder, let url = fileURL else { return nil }
        let dur = VoiceClipFormat.sendableDuration(rec.currentTime)
        rec.stop()
        recording = false
        // Don't deactivate the shared session while a call holds it — that
        // would drop the call's audio. If a call is active the recorder
        // never activated the session (start() bailed), so skipping is safe.
        if !VoiceManager.callAudioActive { try? AVAudioSession.sharedInstance().setActive(false) }
        let waveform = Self.waveformBase64(from: powerSamples, buckets: 48)
        recorder = nil
        return (url, dur, waveform)
    }

    /// Stop recording WITHOUT sending: finalize the duration + waveform and
    /// hold the file so the composer can show a SEND button for review. Idempotent.
    func stopRecording() {
        guard recording, let rec = recorder, let url = fileURL else { return }
        timer?.invalidate(); timer = nil
        // Whole seconds, 1…300: what the server takes (the timer can tick a
        // few ms past the cap before it stops the take). Asked for before the
        // stop, which resets it.
        let duration = VoiceClipFormat.sendableDuration(rec.currentTime)
        rec.stop()
        take = VoiceTake(
            file: url, duration: duration, waveform: Self.waveformBase64(from: powerSamples, buckets: 48))
        fileURL = nil
        recorder = nil
        recording = false
        // Recording is done — release the session unless a call holds it (see stop()).
        if !VoiceManager.callAudioActive { try? AVAudioSession.sharedInstance().setActive(false) }
    }

    /// Hand a stopped-but-unsent recording over for sending. The recording
    /// stays HERE, in review, until `sendFinished` reports back — sent, it is
    /// deleted; failed, it is kept for another try. nil while a send is
    /// already running.
    func beginSend(replyToId: String?) -> VoiceTake? {
        guard !sending, var next = take else { return nil }
        // (Answering something else, it is another message.)
        if next.wasSent, next.replyToId != replyToId { next.nonce = UUID().uuidString }
        next.wasSent = true
        next.replyToId = replyToId
        take = next
        sending = true
        return next
    }

    /// The send started by `beginSend` is over. (Or its message came in
    /// although it seemed to have failed.) `mayRepeat`: whether it can be
    /// sent again as the same message.
    func sendFinished(_ sent: Bool, mayRepeat: Bool = true) {
        sending = false
        if !mayRepeat { take?.nonce = UUID().uuidString }
        guard sent else { return }
        take?.drop()
        take = nil
    }

    /// The page goes. The answer is what waits for the chat's next one: a
    /// finished recording, and (`all`) one that still goes on. One that is being
    /// sent stays until that ends.
    func leave(keepingAll all: Bool) -> VoiceTake? {
        isLeft = true
        guard !sending, !isIdle else { return nil }
        if all { stopRecording() }
        guard let kept = take else { cancel(); return nil }
        take = nil
        return kept
    }

    /// … and here it is.
    func putBack(_ kept: VoiceTake) {
        isLeft = false
        take = kept
        elapsed = TimeInterval(kept.duration)
        levels = Data(base64Encoded: kept.waveform).map { $0.map { CGFloat($0) / 255 } } ?? []
    }

    func cancel() {
        // The file is being uploaded: the trash button is disabled meanwhile,
        // and this keeps any other caller from deleting it under the send.
        guard !sending else { return }
        timer?.invalidate(); timer = nil
        recorder?.stop()
        recorder = nil
        recording = false
        take?.drop()
        take = nil
        if let url = fileURL { try? FileManager.default.removeItem(at: url) }
        fileURL = nil
        // See stop(): never deactivate the shared session out from under a call.
        if !VoiceManager.callAudioActive { try? AVAudioSession.sharedInstance().setActive(false) }
    }

    /// Map an averagePower dB reading (~ -50…0) to 0…1.
    static func normalize(_ db: Float) -> Float {
        let minDb: Float = -50
        if db <= minDb { return 0 }
        if db >= 0 { return 1 }
        return (db - minDb) / -minDb
    }

    static func waveformBase64(from powers: [Float], buckets: Int) -> String {
        guard !powers.isEmpty else {
            return Data(repeating: 8, count: buckets).base64EncodedString()
        }
        var out = [UInt8]()
        for i in 0..<buckets {
            let start = i * powers.count / buckets
            let end = max(start + 1, (i + 1) * powers.count / buckets)
            let slice = powers[start..<min(end, powers.count)]
            let avg = slice.isEmpty ? -50 : slice.reduce(0, +) / Float(slice.count)
            let norm = normalize(avg)
            out.append(UInt8(max(4, min(255, norm * 255))))
        }
        return Data(out).base64EncodedString()
    }
}

// MARK: - Playback

/// Streams a single voice-message clip with play/pause and progress.
@MainActor
final class VoiceClipPlayer: ObservableObject {
    /// How many clips are playing right now, app-wide. The message list reads
    /// it before moving rows between its eager and lazy stacks: a moved row is
    /// rebuilt, and rebuilding a VoiceMessageView stops its clip.
    private(set) static var playingCount = 0

    @Published var playing = false {
        didSet {
            guard playing != oldValue else { return }
            Self.playingCount += playing ? 1 : -1
            countedAsPlaying = playing
        }
    }
    /// Mirror of `playing` for deinit, which is nonisolated and so can't read
    /// the main-actor `playing`. Written only on the main actor; deinit reads
    /// it once no other reference to the player exists.
    nonisolated(unsafe) private var countedAsPlaying = false
    @Published var progress: Double = 0   // 0…1
    /// AVPlayer couldn't open the clip. The view swaps its play button for a
    /// line saying so — the player used to flip to "playing" regardless and
    /// sit on a pause icon over silence. In practice it is nearly always a
    /// WebM/Opus note (what Chromium, Firefox, the desktop app and the Android
    /// web wrapper record), which AVFoundation can't decode.
    @Published private(set) var failed = false
    /// The clip is WebM — by its decrypted bytes, or by what the server says
    /// about a plain one — so a failure can say exactly why.
    private(set) var isWebM: Bool

    private var player: AVPlayer?
    private var observer: Any?
    /// Token for the play-to-end NotificationCenter observer, so cleanup() can
    /// unregister it — otherwise it leaks (and can fire after teardown) when a
    /// clip is replayed or the row recycles.
    private var endObserver: NSObjectProtocol?
    /// The item's status, watched for `.failed`.
    private var statusObservation: NSKeyValueObservation?
    // Optional so an encrypted clip can be created before its decrypted
    // temp-file URL is ready; set via setSource(_:isWebM:) once decryption
    // finishes.
    private var url: URL?
    private let duration: Double

    init(url: URL?, duration: Double, isWebM: Bool = false) {
        self.url = url
        self.duration = max(0.1, duration)
        self.isWebM = isWebM
    }

    /// Supply the playable URL after construction (e.g. a decrypted E2EE
    /// voice note written to a temp file). No-op once the player exists.
    func setSource(_ newURL: URL, isWebM: Bool) {
        guard player == nil else { return }
        url = newURL
        self.isWebM = isWebM
        failed = false
    }

    /// Let go of the source (the chat was relocked and its temp file is about
    /// to be deleted): stop, and wait for a new one.
    func clearSource() {
        cleanup()
        url = nil
        failed = false
        progress = 0
    }

    func toggle() { playing ? pause() : play() }

    func play() {
        guard let url, !failed else { return } // encrypted clip not yet decrypted
        if player == nil {
            let item = AVPlayerItem(url: url)
            let p = AVPlayer(playerItem: item)
            // Only the status crosses over: the item stays on this side, and
            // the player is told on the main actor.
            statusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
                guard item.status == .failed else { return }
                Task { @MainActor in self?.markFailed() }
            }
            observer = p.addPeriodicTimeObserver(
                forInterval: CMTime(seconds: 0.05, preferredTimescale: 600), queue: .main
            ) { [weak self] t in
                let secs = t.seconds
                Task { @MainActor in
                    guard let self else { return }
                    self.progress = min(1, secs / self.duration)
                    if secs >= self.duration { self.finish() }
                }
            }
            endObserver = NotificationCenter.default.addObserver(
                forName: .AVPlayerItemDidPlayToEndTime, object: p.currentItem, queue: .main
            ) { [weak self] _ in
                Task { @MainActor in self?.finish() }
            }
            player = p
        }
        // Opening a file AVFoundation can't read fails at once (a local temp
        // file) — don't show "playing" over it.
        if player?.currentItem?.status == .failed {
            markFailed()
            return
        }
        // Don't re-categorize/activate the shared session while a call owns it
        // (that would switch the call's route / interrupt it). The clip still
        // plays on the call's already-active session.
        if !VoiceManager.callAudioActive {
            try? AVAudioSession.sharedInstance().setCategory(.playback)
            try? AVAudioSession.sharedInstance().setActive(true)
        }
        player?.play()
        playing = true
    }

    private func markFailed() {
        guard !failed else { return }
        failed = true
        progress = 0
        cleanup()
    }

    func pause() { player?.pause(); playing = false }

    func finish() {
        player?.pause()
        player?.seek(to: .zero)
        progress = 0
        playing = false
    }

    /// Remove the time observer before the player deallocates (avoids the
    /// "observers still registered" crash) and release it.
    func cleanup() {
        if let observer { player?.removeTimeObserver(observer); self.observer = nil }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver); self.endObserver = nil }
        statusObservation?.invalidate()
        statusObservation = nil
        player?.pause()
        player = nil
        playing = false
    }

    /// Normally cleanup() has already stopped it; if the player goes away
    /// still marked playing, keep the app-wide count honest. The count is
    /// main-actor state, so the decrement hops there.
    deinit {
        if countedAsPlaying { Task { @MainActor in VoiceClipPlayer.playingCount -= 1 } }
    }
}

// MARK: - Waveform

/// A row of amplitude bars. `progress` fills bars up to that fraction.
struct WaveformBars: View {
    let levels: [CGFloat]      // 0…1
    var progress: Double = 0   // 0…1
    var activeColor: Color = Theme.accent
    var inactiveColor: Color = Theme.ink4

    var body: some View {
        GeometryReader { geo in
            HStack(alignment: .center, spacing: 2) {
                ForEach(Array(levels.enumerated()), id: \.offset) { i, lvl in
                    let frac = levels.isEmpty ? 0 : Double(i) / Double(max(1, levels.count - 1))
                    RoundedRectangle(cornerRadius: 1)
                        .fill(frac <= progress ? activeColor : inactiveColor)
                        .frame(height: max(3, lvl * geo.size.height))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
        }
    }
}

// MARK: - Playback view (in messages)

struct VoiceMessageView: View {
    let store: AppStore
    let attachment: Attachment
    let channel: Channel
    /// Fed from the row's MessageRowData (as EncryptedAttachmentView's is), so
    /// an unlock re-runs the decrypt and a relock lets the plaintext go
    /// without this view observing the store. The decrypt used to be keyed on
    /// the row's nearness alone: a note that came near while the chat was
    /// locked stayed unplayable after the unlock until its row was rebuilt.
    let e2eeUnlockVersion: Int
    @StateObject private var player: VoiceClipPlayer
    // Encrypted clips aren't playable until their audio is fetched +
    // decrypted to a temp file; plaintext clips are ready immediately.
    @State private var ready: Bool
    // The decrypted-audio temp file (encrypted clips only) — deleted on
    // disappear so it doesn't linger in tmp.
    @State private var tempAudioURL: URL?
    /// Fetching + decrypting an encrypted clip: a spinner in the play button.
    @State private var decrypting = false
    // False while its message row is far from the screen (see chatMediaNear);
    // true everywhere outside the message list.
    @Environment(\.chatMediaNear) private var mediaNear

    init(store: AppStore, attachment: Attachment, channel: Channel, e2eeUnlockVersion: Int) {
        self.store = store
        self.attachment = attachment
        self.channel = channel
        self.e2eeUnlockVersion = e2eeUnlockVersion
        let encrypted = attachment.filename?.hasSuffix(".zke") == true
        let duration = Double(attachment.durationSeconds ?? 1)
        if encrypted {
            _player = StateObject(wrappedValue: VoiceClipPlayer(url: nil, duration: duration))
            _ready = State(initialValue: false)
        } else {
            let url = assetURL(attachment.url) ?? URL(string: Config.assetOrigin)!
            _player = StateObject(wrappedValue: VoiceClipPlayer(
                url: url, duration: duration,
                isWebM: VoiceClipFormat.looksLikeWebM(contentType: attachment.contentType,
                                                      filename: attachment.filename)))
            _ready = State(initialValue: true)
        }
    }

    private var isEncrypted: Bool { attachment.filename?.hasSuffix(".zke") == true }

    private var bars: [CGFloat] {
        guard let wf = attachment.waveform, let data = Data(base64Encoded: wf), !data.isEmpty else {
            return Array(repeating: 0.3, count: 32)
        }
        return data.map { CGFloat($0) / 255.0 }
    }

    private var durationText: String {
        let s = attachment.durationSeconds ?? 0
        return String(format: "%d:%02d", s / 60, s % 60)
    }

    var body: some View {
        HStack(spacing: 10) {
            if attachment.blobExpired {
                // Retention aged the clip out: the same chip shape (so the
                // message doesn't reflow), saying so instead of offering a
                // play button that can never work. Web's wording.
                noticeIcon("clock")
                Text("Voice message no longer stored")
                    .font(.zkSans(13))
                    .foregroundColor(Theme.ink3)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else if player.failed {
                noticeIcon("exclamationmark.circle")
                VStack(alignment: .leading, spacing: 1) {
                    Text("Can't play this voice message")
                        .font(.zkSans(13, weight: .medium))
                        .foregroundColor(Theme.ink2)
                    if player.isWebM {
                        Text("It was recorded as WebM, which this device can't play.")
                            .font(.zkSans(11))
                            .foregroundColor(Theme.ink3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Button { player.toggle() } label: {
                    ZStack {
                        if decrypting {
                            ProgressView().tint(Theme.ink3)
                        } else {
                            Image(systemName: player.playing ? "pause.circle.fill" : "play.circle.fill")
                                .font(.system(size: 30)).foregroundColor(ready ? Theme.accent : Theme.ink4)
                        }
                    }
                    .frame(width: 30, height: 30)
                }
                .buttonStyle(.plain)
                .disabled(!ready)
                .accessibilityLabel(ready
                    ? (player.playing ? "Pause voice message" : "Play voice message")
                    : (decrypting ? "Decrypting voice message" : "Voice message"))
                WaveformBars(levels: bars, progress: player.progress)
                    .frame(height: 28)
            }
            Text(durationText)
                .font(.zkMono(12)).foregroundColor(Theme.ink3)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(maxWidth: 260)
        .background(Theme.bg2)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        // Playing, or paused on the way.
        .keepsRow(player.playing || player.progress > 0)
        .task(id: MediaTaskKey(version: e2eeUnlockVersion, near: mediaNear)) {
            // Encrypted voice note: fetch + decrypt the audio, write it to a
            // temp file, and hand that URL to the player. Plaintext clips are
            // already ready (set in init) and skip this. In the message list it
            // waits until its row is near the screen (see chatMediaNear): the
            // newest rows are built eagerly, and this is a full-blob download.
            guard isEncrypted else { return }
            // Relocked (the version moved and the key is gone): the plaintext
            // goes with the key. The next unlock decrypts it again.
            guard store.hasE2EEKey(for: channel) else {
                releaseDecrypted()
                return
            }
            guard mediaNear, !ready, !attachment.blobExpired else { return }
            decrypting = true
            defer { decrypting = false }
            guard let data = await store.decryptedAttachmentData(attachment, in: channel),
                  // Relocked, or the row went, while it downloaded.
                  !Task.isCancelled, store.hasE2EEKey(for: channel) else { return }
            // The temp file takes the clip's OWN extension (its inner name,
            // `.zke` dropped): the extension is the container hint AVPlayer
            // goes by, and a web note is .webm, not the .m4a this was always
            // named.
            let ext = VoiceClipFormat.playbackExtension(forAttachmentName: attachment.filename)
            let tmp = FileManager.default.temporaryDirectory
                .appendingPathComponent(OpenedFileCopies.playbackPrefix + UUID().uuidString + "." + ext)
            guard (try? data.write(to: tmp)) != nil else { return }
            tempAudioURL = tmp
            player.setSource(tmp, isWebM: VoiceClipFormat.isWebM(data))
            ready = true
        }
        .onDisappear {
            player.cleanup()
            // The decrypted temp file is plaintext: it goes now. Coming back
            // decrypts again, from the in-memory cache (no download), rather
            // than handing the player a file that's gone — which is what
            // keeping `ready` set across a disappear used to do.
            if isEncrypted { releaseDecrypted() }
        }
    }

    private func noticeIcon(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 20))
            .foregroundColor(Theme.ink3)
            .frame(width: 30, height: 30)
    }

    /// Drop an encrypted clip's plaintext: the player lets go of the temp
    /// file, which is deleted, and the clip is unplayable until decrypted again.
    private func releaseDecrypted() {
        player.clearSource()
        ready = false
        if let tempAudioURL { try? FileManager.default.removeItem(at: tempAudioURL) }
        tempAudioURL = nil
    }
}

// MARK: - Recording bar (in composer)

struct VoiceRecorderBar: View {
    @ObservedObject var recorder: VoiceRecorder
    var onSend: () -> Void

    private var elapsedText: String {
        let s = Int(recorder.elapsed)
        return String(format: "%d:%02d", s / 60, s % 60)
    }

    var body: some View {
        HStack(spacing: 10) {
            Button { recorder.cancel() } label: {
                Image(systemName: "trash").font(.system(size: 18))
                    .foregroundColor(recorder.sending ? Theme.ink4 : Theme.danger)
            }
            .buttonStyle(.plain)
            // Not while it's uploading: the send owns the file until it ends.
            .disabled(recorder.sending)
            Circle().fill(Theme.danger).frame(width: 8, height: 8)
                .opacity(recorder.recording ? 1 : 0.3)
            Text(elapsedText).font(.zkMono(13)).foregroundColor(Theme.ink2)
            WaveformBars(
                levels: recorder.levels.isEmpty ? [0.2] : recorder.levels,
                progress: 0, activeColor: Theme.accent2, inactiveColor: Theme.accent2
            )
            .frame(height: 24)
            if recorder.recording {
                // STOP: end recording and hold it for review (the bar stays,
                // now showing a SEND button) instead of sending immediately.
                Button { recorder.stopRecording() } label: {
                    Image(systemName: "stop.circle.fill").font(.system(size: 28)).foregroundColor(Theme.danger)
                }
                .buttonStyle(.plain)
            } else if recorder.sending {
                // Uploading. The bar (and the recording) stays until the send
                // lands; a failure leaves both here, with SEND back, to retry.
                ProgressView()
                    .tint(Theme.accent)
                    .frame(width: 28, height: 28)
                    .accessibilityLabel("Sending voice message")
            } else {
                // SEND the stopped recording.
                Button(action: onSend) {
                    Image(systemName: "arrow.up.circle.fill").font(.system(size: 28)).foregroundColor(Theme.accent)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Theme.bg3)
        .clipShape(RoundedRectangle(cornerRadius: 20))
    }
}
