import Foundation

/// Whether the person is there, on this device.
enum DeviceUse: Equatable {
    /// On the screen and touched lately, or in a call.
    case inUse
    /// On the screen, but nobody has touched it for a while.
    case away
    /// Closed, in the background, locked, or lying there forgotten.
    case notThere

    /// `presence` in IDENTIFY and RESUME, and the body of PRESENCE_UPDATE
    /// (op 3). A server that doesn't know `away` ignores it.
    var wire: [String: Bool] {
        switch self {
        case .inUse: return ["active": true]
        case .away: return ["active": false, "away": true]
        case .notThere: return ["active": false]
        }
    }
}

/// Multi-device presence: the user's status follows the device in use.
///
/// A server whose READY carries `features.presence_activity` derives the
/// EFFECTIVE status everyone sees from the status the user picked
/// (`SelfUser.chosenStatus`) and what each connected device says of itself
/// (DeviceUse): with one in use it is as picked, with one on the screen but
/// untouched Online reads Away, and with none there everybody reads offline.
/// This device says it in IDENTIFY/RESUME and with PRESENCE_UPDATE (op 3) on
/// each change, and never PATCHes /users/@me {status} on its own. Older
/// servers keep the legacy auto-away PATCHes (AppStore.desiredAutoStatus).
///
/// Pure logic, compiled into the test bundle too (DevicePresenceTests).
enum DevicePresence {
    /// Seconds without a touch before a device on the screen is away: the
    /// same 5 minutes as on the website and in the legacy auto-away.
    static let awayAfter: TimeInterval = 300
    /// Seconds without a touch before it counts as forgotten.
    static let goneAfter: TimeInterval = 1_800

    /// `inCall`: this device is in a call, a voice channel or a stage. That
    /// is using it, with the phone locked and in a pocket as well. Otherwise
    /// an app that isn't in front isn't there, at once: the server waits a
    /// moment before others see it, so this never does.
    static func use(foreground: Bool, secondsSinceTouch: TimeInterval, inCall: Bool) -> DeviceUse {
        if inCall { return .inUse }
        guard foreground else { return .notThere }
        if secondsSinceTouch < awayAfter { return .inUse }
        return secondsSinceTouch < goneAfter ? .away : .notThere
    }

    /// One that couldn't connect, or was lost, is none: its page can stay open
    /// with nobody there.
    static func isInCall(voice: String?, stage: String?, hasFailed: Bool) -> Bool {
        (voice != nil || stage != nil) && !hasFailed
    }

    /// Seconds until `use` changes by the clock alone; nil while it doesn't.
    static func nextChange(foreground: Bool, secondsSinceTouch: TimeInterval, inCall: Bool) -> TimeInterval? {
        guard foreground, !inCall else { return nil }
        return [awayAfter, goneAfter].first { $0 > secondsSinceTouch }.map { $0 - secondsSinceTouch }
    }

    /// The status the picker shows as selected: what the user CHOSE. An older
    /// server sends no `chosenStatus`, and there `status` is the choice.
    /// "offline" or nothing (a stale pre-connect snapshot, a fresh account) is
    /// never a choice, so Online is selected then.
    static func pickerStatus(chosen: String?, status: String?) -> String {
        let s = chosen ?? status ?? ""
        return (s.isEmpty || s == "offline") ? "online" : s
    }

    /// The user's own avatar dot.
    ///
    /// - `chosen`: what the picker shows (`pickerStatus`).
    /// - `live`: the latest PRESENCE_UPDATE for our own id — the server's
    ///   effective status, masked like everyone else's ("invisible" arrives as
    ///   "offline"). nil before the first one.
    /// - `effective`: the self user's `effectiveStatus ?? status` — the
    ///   effective status from REST/READY (unmasked), shown until the first
    ///   live frame. (`status` is the pick on current servers; it only stands
    ///   in for a server that sends no `effectiveStatus`.)
    /// - `serverDerives`: the server derives presence from device activity.
    ///
    /// Older server: the chosen status IS the presence (auto-away PATCHes it).
    /// New server: chosen Invisible shows Invisible (the frames say offline);
    /// otherwise the live effective status, else the REST one, so a phone in
    /// use shows Online even while the idle Mac would say Away, and the Mac
    /// shows Away once nobody is using any device. "offline" for ourselves is
    /// only ever a stale value while we are connected, so it falls back to the
    /// choice.
    static func selfStatus(chosen: String, live: String?, effective: String?, serverDerives: Bool) -> String {
        guard serverDerives else { return chosen }
        if chosen == "invisible" { return "invisible" }
        for s in [live, effective] {
            if let s, s != "offline", s != "invisible" { return s }
        }
        return chosen
    }

    /// The PATCH /users/@me body that sets the chosen status. `manual`: the
    /// user picked it in the status picker, sent as `statusSource: "manual"`.
    /// Without the marker a server with multi-device presence reads an "idle"
    /// as an older client's AUTOMATIC away — it only marks older apps'
    /// devices as not in use, and goes back to online once the user's last
    /// device disconnects — so a deliberate Away would not stick. The legacy
    /// auto-away push (older servers only) is automatic and
    /// sends no marker. Servers that predate the field drop it.
    static func statusPatch(_ status: String, manual: Bool) -> [String: Any] {
        manual ? ["status": status, "statusSource": "manual"] : ["status": status]
    }

    /// The own-status fields carried by a PRESENCE_UPDATE about ourselves: the
    /// guild_id=null frame to our own connections adds `chosen_status`
    /// (unmasked). nil for any other frame. The effective status (for
    /// SelfUser.effectiveStatus) is unmasked: "offline" there means Invisible.
    static func selfFields(fromPresenceUpdate d: [String: Any], selfId: String) -> (chosen: String, effective: String)? {
        guard d["user_id"] as? String == selfId,
              let chosen = d["chosen_status"] as? String,
              let status = d["status"] as? String
        else { return nil }
        return (chosen, chosen == "invisible" ? "invisible" : status)
    }
}

/// What this device has told the gateway about its use, so a change is sent
/// once and never repeated. Owned by `Gateway`.
struct PresenceReport: Equatable {
    /// What the app last reported. nil until it reports: IDENTIFY then omits
    /// `presence`, which the server reads as in use.
    private(set) var reported: DeviceUse?
    /// The value the server's session holds for this connection (sent in
    /// IDENTIFY/RESUME or as op 3). nil = nothing sent on this session.
    private(set) var sent: DeviceUse?

    mutating func report(_ use: DeviceUse) { reported = use }

    /// `presence` for an IDENTIFY/RESUME. Records it as what the server holds.
    mutating func handshakeValue() -> DeviceUse? {
        sent = reported
        return reported
    }

    /// The value to send as PRESENCE_UPDATE (op 3), or nil when nothing is
    /// due: not live yet, an older server, nothing reported, or no change
    /// since the server last heard from us. Records a returned value as sent.
    mutating func takeUpdate(live: Bool, supported: Bool) -> DeviceUse? {
        guard live, supported, let reported, reported != sent else { return nil }
        sent = reported
        return reported
    }

    /// The logical session ended (sign-out / fresh connect): the next
    /// handshake starts over. What was reported is kept.
    mutating func sessionEnded() { sent = nil }
}
