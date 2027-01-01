import Foundation
import UIKit
import Intents
import UserNotifications
import PushKit

/// Cross-component notification routing (Push → AppStore). The store
/// subscribes; the notification delegate posts.
extension Notification.Name {
    /// object: [String: Any] with "channelId" (String) and "autojoin" (Bool).
    static let zkOpenChannel = Notification.Name("zk.push.openChannel")
    /// object: the chat's id (String).
    static let zkAnswerCall = Notification.Name("zk.push.answerCall")
}

/// Coordinates APNs registration. The device token arrives asynchronously via
/// the app delegate; we register it with the server once both the token and a
/// logged-in session are available (whichever comes last).
@MainActor
final class PushManager: ObservableObject {
    static let shared = PushManager()

    private(set) var apnsTokenHex: String?

    /// System notification permission, surfaced for the Settings panel.
    @Published private(set) var authStatus: UNAuthorizationStatus = .notDetermined
    /// What the server said to the token, deciding whether it's sent again
    /// (see PushRegistrationLatch).
    @Published private var registration = PushRegistrationLatch()
    /// Whether the device token was accepted by the server this session.
    var registeredWithServer: Bool { registration.registered }
    /// Server said 503 — APNs keys missing there. Latched for the session so
    /// we stop re-POSTing a token the server can't use, and Settings can say
    /// why pushes are off.
    var serverPushUnavailable: Bool { registration.serverUnconfigured }

    /// Re-read the system permission (call on appear/foreground).
    func refreshStatus() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            Task { @MainActor in self.authStatus = settings.authorizationStatus }
        }
    }

    /// Jump to this app's page in the system Settings (for re-enabling a
    /// denied permission — apps can't re-prompt once denied).
    func openSystemSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) {
            UIApplication.shared.open(url)
        }
    }

    /// Ask for notification permission and, if granted, register for remote
    /// notifications. Safe to call repeatedly (the system prompt shows once).
    func requestAuthorizationAndRegister() {
        registerCategories()
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            Task { @MainActor in
                self.refreshStatus()
                guard granted, APIClient.shared.token != nil else { return }
                UIApplication.shared.registerForRemoteNotifications()
                // Siri is NOT asked for here any more: it used to be, only
                // once notifications were granted, so anyone who declined
                // notifications was never asked and Siri didn't offer Zekktris
                // for messages. It is asked on sign-in on its own (see
                // requestSiriAuthorizationIfNeeded).
            }
        }
    }

    /// Ask for Siri access so "send a message to <name> on Zekktris" reaches the
    /// ZekktrisIntents extension. Harmless when the SiriKit capability is not
    /// enabled on the App ID — the request simply isn't granted. Called on
    /// sign-in, beside the notification request but not gated on its answer;
    /// iOS queues the two prompts rather than stacking them. Asked once; a
    /// denied or already-answered state returns immediately.
    static func requestSiriAuthorizationIfNeeded() {
        guard INPreferences.siriAuthorizationStatus() == .notDetermined else { return }
        INPreferences.requestSiriAuthorization { _ in }
    }

    /// Notification categories (matched against the server's `category`):
    ///  • "call"    — inline Answer/Decline buttons.
    ///  • "message" — an inline **Reply** text field. On iPhone this opens the
    ///    keyboard right on the notification; on a paired Apple Watch the same
    ///    action automatically offers dictation / scribble / canned replies —
    ///    no watchOS app needed. The typed reply is handled in `didReceive`.
    ///  • "poke"    — **Poke back**, run in the background (no app launch; the
    ///    watch's mirrored notification offers it too): sends the same
    ///    variant back, which answers the poke on every device. Handled in
    ///    `didReceive`. Servers before pending pokes send no category; the
    ///    Notification Service Extension sets it on any push carrying a
    ///    `pokeEmoji` (NotificationCategory), and the variant from the emoji.
    ///
    /// Registered at app LAUNCH (AppDelegate.didFinishLaunchingWithOptions), not
    /// just at sign-in: a push can be delivered/presented on a cold launch
    /// before the sign-in flow runs, and if the category isn't registered yet
    /// iOS shows the notification with no actions (only "Dismiss"). Idempotent.
    func registerCategories() {
        let answer = UNNotificationAction(
            identifier: "accept-call", title: "Answer", options: [.foreground])
        let decline = UNNotificationAction(
            identifier: "decline-call", title: "Decline", options: [.destructive])
        let call = UNNotificationCategory(
            identifier: "call", actions: [answer, decline],
            intentIdentifiers: [], options: [])
        let reply = UNTextInputNotificationAction(
            identifier: "reply", title: "Reply", options: [],
            textInputButtonTitle: "Send", textInputPlaceholder: "Message")
        let message = UNNotificationCategory(
            identifier: "message", actions: [reply],
            // Tells Siri this category is a message conversation, which is what
            // lets a spoken "reply" after an AirPods announcement land on the
            // Reply action above. Pairs with the communication styling the
            // Notification Service Extension applies (see
            // NotificationService.swift); without both, Siri reads the message
            // out but can't take an answer.
            intentIdentifiers: ["INSendMessageIntent"], options: [])
        // No `.foreground`: poking back is the whole job, so the app stays
        // closed (iOS runs didReceive in the background).
        let pokeBack = UNNotificationAction(
            identifier: "poke-back", title: "Poke back", options: [],
            icon: UNNotificationActionIcon(systemImageName: "hand.point.right.fill"))
        let poke = UNNotificationCategory(
            identifier: "poke", actions: [pokeBack], intentIdentifiers: [], options: [])
        UNUserNotificationCenter.current().setNotificationCategories([call, message, poke])
    }

    /// Called by the app delegate when APNs hands us a token. Forces the
    /// server POST even if a 503 was latched earlier — a fresh token is
    /// exactly when the server may have gained its APNs config.
    func didRegister(tokenData: Data) {
        apnsTokenHex = tokenData.map { String(format: "%02x", $0) }.joined()
        registerWithServerIfPossible(force: true)
    }

    /// POST the token to the server if we have one and we're signed in.
    /// No-op after the server has said "APNs not configured" (503) — that
    /// can't change without a server restart, so retrying just spams logs.
    func registerWithServerIfPossible(force: Bool = false) {
        guard let token = apnsTokenHex, APIClient.shared.token != nil else { return }
        guard registration.shouldSend(force: force) else { return }
        Task {
            let result = await APIClient.shared.registerDeviceToken(token: token)
            await MainActor.run {
                switch result {
                case .ok: self.registration.record(.accepted)
                case .serverUnconfigured: self.registration.record(.serverUnconfigured)
                case .failed: self.registration.record(.failed)
                }
            }
        }
    }

    /// The server dropped this device's registration while it stayed signed
    /// in (a password change does, see Session.changePassword): send the token
    /// again now. Without this the latch above still says "registered", so
    /// nothing would re-send it before the next launch, and no notification
    /// reaches this phone until then.
    func registrationDroppedByServer() {
        registration.serverDroppedRegistration()
        registerWithServerIfPossible()
    }

    /// Nobody is signed in any more. iOS shows a push without asking the app,
    /// and the server may not know yet: none is to come to this phone at all,
    /// until the next one signs in (requestAuthorizationAndRegister).
    func signedOut() {
        UIApplication.shared.unregisterForRemoteNotifications()
        apnsTokenHex = nil
        registration = PushRegistrationLatch()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        UNUserNotificationCenter.current().setBadgeCount(0) { _ in }
    }
}

/// PushKit VoIP handler — receives call pushes even when the app is closed
/// or force-quit (iOS relaunches us in the background). Apple REQUIRES
/// reporting a CallKit incoming call before the completion handler runs;
/// failing to do so gets the app killed and future voip pushes dropped.
/// The CallKit answer/decline then flow through CallManager's existing
/// onAnswer/onEnd wiring, which the booting AppStore installs.
final class VoipPushHandler: NSObject, PKPushRegistryDelegate {
    static let shared = VoipPushHandler()
    private var registry: PKPushRegistry?
    private(set) var voipTokenHex: String?

    /// Nobody is signed in, so no call is to ring here. (Not known before the
    /// phone is unlocked for the first time: then they ring.)
    private var isClosed: Bool {
        get { UserDefaults.standard.bool(forKey: "zk.push.closed") }
        set {
            UserDefaults.standard.set(newValue, forKey: "zk.push.closed")
            registry?.desiredPushTypes = newValue ? [] : [.voIP]
        }
    }

    /// Call once at launch (idempotent).
    func start() {
        guard registry == nil else { return }
        let r = PKPushRegistry(queue: .main)
        r.delegate = self
        r.desiredPushTypes = isClosed ? [] : [.voIP]
        registry = r
    }

    /// Re-POST the voip token after sign-in (token may have arrived first).
    /// The POST result is now CHECKED: a silent failure here is how the
    /// account ends up with zero voip rows server-side (= incoming calls
    /// stop ringing CallKit until a luckier foreground). One delayed retry
    /// covers the cold-launch races (radio waking, token refresh in flight);
    /// beyond that the next foreground re-asserts anyway.
    func registerWithServerIfPossible() {
        guard APIClient.shared.token != nil else { return }
        // And back here with the token (which may still be the same one: then
        // nothing says that we get to hear it again).
        if isClosed { isClosed = false }
        if voipTokenHex == nil { voipTokenHex = registry?.pushToken(for: .voIP).map(Self.hex) }
        guard let token = voipTokenHex else { return }
        Task {
            let first = await APIClient.shared.registerDeviceToken(token: token, platform: "ios_voip")
            // .serverUnconfigured = the server SAID push isn't set up — a
            // retry can't change that; the next foreground re-asserts anyway.
            guard first == .failed else { return }
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            // Re-read the CURRENT token — PushKit may have rotated it while
            // we slept, and the session may have signed out.
            guard let fresh = self.voipTokenHex, APIClient.shared.token != nil else { return }
            let second = await APIClient.shared.registerDeviceToken(token: fresh, platform: "ios_voip")
            if second == .failed {
                print("[zk] voip token registration failed twice — CallKit may not ring until next foreground")
            }
        }
    }

    /// Nobody is signed in any more (see PushManager.signedOut).
    func signedOut() {
        isClosed = true
        voipTokenHex = nil
    }

    func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
        guard type == .voIP else { return }
        voipTokenHex = Self.hex(pushCredentials.token)
        registerWithServerIfPossible()
    }

    private static func hex(_ token: Data) -> String { token.map { String(format: "%02x", $0) }.joined() }

    func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        voipTokenHex = nil
    }

    func pushRegistry(
        _ registry: PKPushRegistry,
        didReceiveIncomingPushWith payload: PKPushPayload,
        for type: PKPushType,
        completion: @escaping () -> Void
    ) {
        guard type == .voIP else { completion(); return }
        let dict = payload.dictionaryPayload
        // One that was on its way when they signed out is nobody's.
        let channelId = isClosed ? "" : (dict["channelId"] as? String) ?? ""
        let callerName = isClosed ? "Zekktris" : (dict["callerName"] as? String) ?? "Incoming call"
        // Apple REQUIRES the incoming call be reported to CallKit BEFORE this
        // method returns. Deferring it (the old `Task { @MainActor in … }`)
        // runs reportNewIncomingCall a run-loop turn too late, so iOS kills
        // the app and stops delivering future VoIP pushes. PKPushRegistry was
        // created with `queue: .main` (see start()), so this delegate callback
        // already runs on the main thread / main actor — assumeIsolated lets us
        // call the @MainActor CallManager synchronously, with no Task hop.
        // (reportIncoming is idempotent per channel, so a duplicate in-app
        // ring from the booting store can't double-ring.)
        MainActor.assumeIsolated {
            if channelId.isEmpty {
                // Nobody's, or malformed (our server always includes channelId). Apple
                // still requires we report a call before returning, but a
                // call with no channel is unanswerable and the server can't
                // cancel it (its cancel events are keyed by channelId) — so
                // report a placeholder and immediately end it rather than
                // leave an uncancellable ghost ringing on the lock screen.
                let placeholder = UUID().uuidString
                CallManager.shared.reportIncoming(channelId: placeholder, callerName: callerName)
                CallManager.shared.callEnded(channelId: placeholder, remoteEnded: true)
            } else {
                // ALWAYS report the real incoming call. (We previously tried to
                // suppress a duplicate CallKit ring when an in-app overlay was
                // already showing or we were already in the channel, by
                // reporting a throwaway placeholder instead — but stale
                // voiceChannelId/incomingCall state could make that suppress a
                // REAL call, so the phone never rang. A possible double-ring in
                // the foreground is the lesser evil than a missed call; CallKit's
                // reportIncoming is idempotent per channel, so a true duplicate
                // for the same channel no-ops anyway.)
                CallManager.shared.reportIncoming(
                    channelId: channelId, callerName: callerName, declineToken: dict["declineToken"] as? String)
                // Connect the gateway so the caller's HANGUP arrives as a normal
                // event while the CallKit ring is active (iOS grants background
                // runtime for an active call). This dismisses the ring when the
                // caller cancels — the gateway WS is otherwise iOS-suspended in
                // the background, so the server's cancel event never reaches us.
                // Best-effort and AFTER the synchronous reportIncoming above, so
                // Apple's reportNewIncomingCall-before-return rule is honored.
                // The token is keychain-readable while locked (AfterFirstUnlock).
                if let token = KeychainStore().get("accessToken"), !token.isEmpty {
                    APIClient.shared.token = token
                    AppStore.shared?.ensureGatewayConnected(token: token, user: nil)
                }
            }
        }
        completion()
    }
}

/// Handles delivered notifications: foreground presentation policy, taps
/// (deep-link to the channel), and the call category's Answer/Decline
/// actions. Talks to the store via NotificationCenter so it stays free of
/// app-state dependencies.
final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationDelegate()

    /// The channel the user is currently reading — set by the store so we
    /// can suppress banners for the conversation already on screen.
    var visibleChannelId: (() -> String?)?

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let info = notification.request.content.userInfo
        let kind = info["kind"] as? String
        let defaults = UserDefaults.standard
        if kind == "call" {
            // The gateway + CallKit handle ringing while the app runs; a
            // banner on top would double-ring. (The toggle below governs
            // the banner path used when CallKit declined to ring.)
            completionHandler([])
            return
        }
        // A share upload's "Couldn't send" (ShareOutboxRecord.notifyFailure)
        // is no message: neither the message-banner toggle nor having that
        // conversation selected hides it — a thread or a page over it, or
        // the app lock, and the user never learnt the share didn't go. Not
        // needed only once the app has put the share back in the composer on
        // screen, which says so itself (AppStore's .zkShareRestaged): nothing
        // is staged any more then.
        if kind == "share-failed" {
            let waiting = UserDefaults(suiteName: AppGroupConfig.identifier)?
                .dictionary(forKey: ShareHandoff.stagedKey) != nil
            completionHandler(waiting ? [.banner, .list, .sound] : [])
            return
        }
        // Settings → Notifications: in-app banner toggle for messages.
        if defaults.object(forKey: "zk.notifyMessages") != nil,
           !defaults.bool(forKey: "zk.notifyMessages") {
            completionHandler([])
            return
        }
        // Suppress the banner for the channel that's already open.
        if let cid = Self.channelId(from: info), cid == visibleChannelId?() {
            completionHandler([])
            return
        }
        // A poke or an achievement unlock whose themed in-app banner
        // (PokeBannerView / AchievementBannerView, with its own haptic) is in
        // view: the system banner and sound would land on top of it, so keep
        // the Notification Center entry only. Otherwise these present as
        // before. A push naming several unlocks (thread 'achv-unlocks', from
        // the server's achievement sync) always presents: the gateway sends
        // one ACHIEVEMENT_UNLOCK per family, and each in-app banner replaces
        // the one before, so only the push names them all.
        if kind == "achievement" || info["pokeEmoji"] is String,
           notification.request.content.threadIdentifier != "achv-unlocks",
           Self.inAppBannerWillShow() {
            completionHandler([.list])
            return
        }
        completionHandler([.banner, .list, .sound])
    }

    /// Whether the app's own banner for a poke or an achievement unlock is in
    /// view right now:
    /// - the app is active (not merely inactive under Notification Center or
    ///   the app switcher, where it would go unseen);
    /// - the gateway is READY, so the live event arrives;
    /// - nothing is presented over the root view. The banners are an overlay
    ///   on RootView, so every sheet, full-screen cover and alert is drawn
    ///   above them, and many unlocks fire from inside one (a profile edit,
    ///   2FA or a passkey in Settings, creating a server).
    /// Reads that @MainActor state synchronously, as VoipPushHandler does: the
    /// notification center calls this delegate on the main thread. Were it
    /// ever called on another thread, this answers false and the system
    /// banner shows as before.
    private static func inAppBannerWillShow() -> Bool {
        guard Thread.isMainThread else { return false }
        return MainActor.assumeIsolated { () -> Bool in
            guard UIApplication.shared.applicationState == .active,
                  AppStore.shared?.gatewayStatus == .ready else { return false }
            let scene = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive }
            guard let root = (scene?.keyWindow ?? scene?.windows.first)?.rootViewController else {
                return false
            }
            return root.presentedViewController == nil
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let kind = info["kind"] as? String
        let channelId = Self.channelId(from: info)

        // Achievement-unlock notifications have no channel to open — tapping
        // just brings the app forward.
        if kind == "achievement" {
            completionHandler()
            return
        }

        // Inline reply (notification "Reply" field — iPhone keyboard or Apple
        // Watch). Sending is async, so we hold the completion handler until the
        // post finishes. Done in a self-contained sender (QuickReply) because
        // iOS may launch the app into the background just for this, before the
        // normal UI/session bootstrap has run.
        if response.actionIdentifier == "reply",
           let channelId,
           let textResponse = response as? UNTextInputNotificationResponse {
            let text = textResponse.userText
            let isE2EE = (info["isE2EE"] as? Bool)
                ?? (info["isE2EE"] as? NSNumber)?.boolValue ?? false
            let content = response.notification.request.content
            let shown = ShownNotification(title: content.title, body: content.body, userInfo: info)
            // `@MainActor` is REQUIRED, not cosmetic: UNUserNotificationCenter's
            // completionHandler must be invoked on the main thread — UIKit runs
            // snapshot/state-restoration work inside it
            // (_updateSnapshotAndStateRestorationWithAction: →
            // _performBlockAfterCATransactionCommitSynchronizes:) which asserts
            // main-thread. NotificationDelegate is NOT actor-isolated, so a plain
            // `Task {}` resumed on the cooperative pool after the `await` and
            // called the handler off-main → NSAssertionHandler → abort(). That was
            // the "crashes when I reopen it from suspended" crash (SIGABRT).
            Task { @MainActor in
                await QuickReply.send(channelId: channelId, text: text, isE2EE: isE2EE, shown: shown)
                completionHandler()
            }
            return
        }

        // Poke back (the poke category's background action, from the iPhone
        // or the watch's mirrored notification): the variant they sent goes
        // straight back. Held until it's sent and finished on the MAIN actor,
        // exactly like the reply above, and self-contained for the same
        // reason (QuickReply restores the session itself).
        if response.actionIdentifier == "poke-back", let channelId {
            let pokeType = (info["pokeType"] as? String) ?? "poke"
            Task { @MainActor in
                await QuickReply.pokeBack(channelId: channelId, pokeType: pokeType)
                completionHandler()
            }
            return
        }

        switch response.actionIdentifier {
        case "accept-call":
            if let channelId {
                NotificationCenter.default.post(name: .zkAnswerCall, object: channelId)
            }
        case "decline-call":
            if let channelId {
                let token = info["declineToken"] as? String
                // Waited for, like a reply: iOS may have started the app for
                // this alone, and whoever calls would go on waiting.
                Task { @MainActor in
                    await QuickReply.decline(channelId: channelId, token: token)
                    completionHandler()
                }
                return
            }
        default:
            // Body tap: open the conversation AND deep-link to the specific
            // message this notification is for (scroll to it; in a guild the
            // composer prefills a reply to its author). Calls auto-join, matching
            // the web's ?autojoin=1 deeplink.
            if let channelId {
                var payload: [String: Any] = ["channelId": channelId, "autojoin": kind == "call"]
                if let messageId = info["messageId"] as? String { payload["messageId"] = messageId }
                // "Couldn't send to Sam — your share is waiting": the waiting
                // share goes into that composer (AppStore.consumeStagedShare),
                // not just the conversation. Opening it alone left the composer
                // empty whenever the app was already active, the only time the
                // activation's own pick-up doesn't run.
                if kind == "share-failed" { payload["consumeShare"] = true }
                NotificationCenter.default.post(name: .zkOpenChannel, object: payload)
            }
        }
        completionHandler()
    }

    /// Routing data: prefer the explicit channelId; fall back to the last
    /// path component of the deeplink url (`/channels/@me/123?autojoin=1`).
    static func channelId(from info: [AnyHashable: Any]) -> String? {
        if let cid = info["channelId"] as? String { return cid }
        guard let url = info["url"] as? String else { return nil }
        let path = url.split(separator: "?").first.map(String.init) ?? url
        let last = path.split(separator: "/").last.map(String.init)
        return (last?.allSatisfy { $0.isNumber } == true) ? last : nil
    }
}

/// Minimal app delegate, bridged into the SwiftUI App via
/// `@UIApplicationDelegateAdaptor`, to receive the APNs token and do
/// one-time process setup.
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = NotificationDelegate.shared
        // Register notification categories NOW, before any push can be
        // presented — otherwise a cold-launch notification renders with no
        // inline actions (the Reply field for messages, Answer/Decline for
        // calls). Re-registered at sign-in too; idempotent.
        PushManager.shared.registerCategories()
        // VoIP (PushKit) — full CallKit ringing with the app closed.
        VoipPushHandler.shared.start()
        // AsyncImage + RetryingImage (avatars, banners, attachments, emoji) all
        // load through URLSession.shared / URLCache.shared. The server marks CDN
        // images `Cache-Control: public, max-age=1yr, immutable`, so this disk
        // cache persists them across launches (no re-fetch). A bigger DISK tier
        // means banners + attachments don't evict avatars and recent images
        // survive longer; memory is volatile (resets each cold launch) so only
        // the disk tier provides cross-launch persistence.
        // NOTE: this only helps if whatever serves /cdn in production (e.g. Caddy
        // serving the files directly, bypassing the API's /cdn route) ALSO sends
        // those cache headers — otherwise responses aren't stored and images
        // reload every launch regardless of this cache size.
        URLCache.shared = URLCache(
            memoryCapacity: 32 * 1024 * 1024,    // 32 MB
            diskCapacity: 512 * 1024 * 1024      // 512 MB (cross-launch persistence)
        )
        return true
    }

    func application(_ application: UIApplication,
                     didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in PushManager.shared.didRegister(tokenData: deviceToken) }
    }

    func application(_ application: UIApplication,
                     didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // No-op: push simply won't be available (e.g. no entitlement / simulator).
    }

    /// A background upload the share extension started has ended while the
    /// extension was gone, and iOS launched (or woke) the app to take the
    /// news: ShareUploads clears it away on success, or stages the share
    /// for the composer and says so on failure. Any other session is not
    /// ours to keep the system waiting on.
    func application(_ application: UIApplication,
                     handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        guard identifier.hasPrefix(ShareHandoff.sessionPrefix) else {
            completionHandler()
            return
        }
        ShareUploads.shared.handleEvents(forSession: identifier, completionHandler: completionHandler)
    }
}
