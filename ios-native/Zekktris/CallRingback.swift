import Foundation

/// Caller-side RINGBACK: what the person placing a 1:1 call hears while the
/// other phone rings ("ring… ring…"), the counterpart of the incoming
/// Ringtone.
///
/// Before this, the caller heard nothing at all: OutgoingCallView was
/// visual-only, outgoing calls bypass CallKit (which never generates ringback
/// for a VoIP app anyway), and the incoming Ringtone is a system alert sound
/// that follows the silent switch. So the caller sat on a mute "Calling…"
/// screen with no sign the call was actually going out.
///
/// This file is the LiveKit-free half — the shared spec, the synthesis and the
/// one predicate deciding WHEN to ring — so the unit tests can compile it
/// alone (project.yml › ZekktrisTests). Playback lives in Voice.swift
/// (RingbackPlayer), which has to talk to LiveKit's AudioManager.
enum CallRingback {
    // MARK: Spec (cross-platform)

    /// The SHARED ringback spec. Web synthesizes the same tone live
    /// (apps/web/src/lib/sounds.ts startRingback) and Android renders the
    /// same loop; keep all three in step.
    ///   440 Hz + 480 Hz summed (the North American ringback pair),
    ///   a 1.2 s burst with a ~50 ms attack and ~100 ms release,
    ///   then 2.8 s of silence: a 4.0 s period, looping until stopped.
    static let frequencies: [Double] = [440, 480]
    static let burstSeconds = 1.2
    static let attackSeconds = 0.05
    static let releaseSeconds = 0.1
    static let periodSeconds = 4.0
    /// Peak of EACH partial. Web plays 0.06; this is the ~0.08 the plan asks
    /// for on a phone, where LiveKit's voice processing ducks "other audio"
    /// (this player) under the call. The summed peak, 0.16, is the CONNECT /
    /// HANGUP cue's peak (VoiceSounds), so the ringback never comes in louder
    /// than the chime just before it. Tune on a device, then move web +
    /// Android with it.
    static let peakPerPartial = 0.08

    /// Rendered at 16 kHz: the content is under 500 Hz, and one 4 s mono
    /// 16-bit loop is then ~128 KB instead of ~353 KB at 44.1 kHz.
    static let sampleRate = 16_000

    /// The first burst waits this long after start() — the CONNECT chime
    /// (2 × 90 ms) plays as the room connects, and the ring should follow it,
    /// not sit on top of it.
    static let startDelaySeconds = 0.25

    /// Caller-side ring cap: an unanswered call hangs up after this long with
    /// "No answer". Longer than the iOS callee's 45 s CallKit ring (which
    /// declines server-side), so it only ever ends calls to web and Android
    /// callees, which never time out on their own and would otherwise let a
    /// caller ring forever. The hang-up is an ordinary leave, so the server
    /// still records the missed call ("No answer" for the caller).
    static let noAnswerSeconds = 60.0

    // MARK: When to ring

    /// THE ringback predicate. Ring only:
    ///  - for a 1:1 DM (`type == "dm"`; never a group DM — the server never
    ///    rings those — and never guild voice);
    ///  - once our LiveKit room is connected (the server accepted the join,
    ///    and the ring push went out from inside that join);
    ///  - while the peer has no voice state in the channel AND has never had
    ///    one during this call. The latch matters at the END of an answered
    ///    call: when the peer hangs up, "peer absent" is briefly true again
    ///    until our own auto-end runs, and without the latch every answered
    ///    call would end on a ringback blip;
    ///  - while our own voice state hasn't just been dropped by the server (a
    ///    decline or a kick — the eviction re-check takes a round trip, and
    ///    the ring must stop now, not after it);
    ///  - not deafened (deafened means no audio at all);
    ///  - and not past the no-answer cap.
    /// Silent mode does NOT silence it: this is call-progress audio at call
    /// volume, as in the Phone app.
    static func shouldRing(
        isOneToOneDM: Bool,
        roomConnected: Bool,
        peerPresent: Bool,
        peerEverPresent: Bool,
        selfRemoved: Bool,
        deafened: Bool,
        capExpired: Bool
    ) -> Bool {
        isOneToOneDM && roomConnected && !peerPresent && !peerEverPresent
            && !selfRemoved && !deafened && !capExpired
    }

    // MARK: Synthesis

    /// One 4.0 s period: the dual-tone burst with linear ramps, then silence.
    /// Begins and ends on exactly zero, so the loop seam is silent.
    static func renderLoopSamples() -> [Int16] {
        let rate = Double(sampleRate)
        let total = Int((periodSeconds * rate).rounded())
        let burst = Int((burstSeconds * rate).rounded())
        let attack = max(1, Int((attackSeconds * rate).rounded()))
        let release = max(1, Int((releaseSeconds * rate).rounded()))
        var samples = [Int16](repeating: 0, count: total)
        for i in 0..<min(burst, total) {
            let env: Double
            if i < attack {
                env = Double(i) / Double(attack)
            } else if i >= burst - release {
                // Lands on 0 at the burst's last sample + 1, i.e. the first
                // silent one.
                env = Double(burst - i) / Double(release)
            } else {
                env = 1
            }
            let t = Double(i) / rate
            var value = 0.0
            for f in frequencies { value += sin(2.0 * .pi * f * t) }
            value *= peakPerPartial * env
            samples[i] = Int16((max(-1.0, min(1.0, value)) * 32_767.0).rounded())
        }
        return samples
    }

    /// The loop as an in-memory WAV for AVAudioPlayer (numberOfLoops = -1).
    static func renderLoopWAV() -> Data {
        WAVEncoder.mono16(samples: renderLoopSamples(), sampleRate: sampleRate)
    }
}

/// Wraps raw mono 16-bit samples in a canonical 44-byte RIFF/WAVE header.
/// Shared by the call cues (VoiceSounds) and the ringback above.
enum WAVEncoder {
    static func mono16(samples: [Int16], sampleRate: Int) -> Data {
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let rate = UInt32(sampleRate)
        let byteRate = rate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)
        let dataBytes = UInt32(samples.count * MemoryLayout<Int16>.size)

        var data = Data(capacity: Int(dataBytes) + 44)
        func append(_ s: String) { data.append(contentsOf: Array(s.utf8)) }
        func append32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
        func append16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }

        append("RIFF")
        append32(36 + dataBytes)
        append("WAVE")
        append("fmt ")
        append32(16)                // PCM fmt chunk size
        append16(1)                 // format = PCM
        append16(channels)
        append32(rate)
        append32(byteRate)
        append16(blockAlign)
        append16(bitsPerSample)
        append("data")
        append32(dataBytes)
        for sample in samples {
            withUnsafeBytes(of: sample.littleEndian) { data.append(contentsOf: $0) }
        }
        return data
    }
}
