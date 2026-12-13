import Foundation
import os.log

private let shareUploadLog = Logger(subsystem: "com.zekktris.native", category: "share-upload")

extension Notification.Name {
    /// A share upload failed and its share was staged again, with the app
    /// running; `object` is the conversation's id (String). AppStore puts it
    /// back in that composer at once when that conversation is on screen,
    /// rather than at the next activation, and says so — the "Couldn't send"
    /// banner then stays away (NotificationDelegate: nothing staged).
    static let zkShareRestaged = Notification.Name("zk.share.restaged")
}

/// Finishes the share extension's background uploads when the extension is
/// gone.
///
/// The share sheet hands a photo or video send to a background URLSession
/// (one per share, named ShareHandoff.sessionPrefix + UUID) so it keeps going
/// after the sheet closes. If the extension is still running when the upload
/// ends it handles the end itself; otherwise iOS launches THIS app in the
/// background and calls AppDelegate's handleEventsForBackgroundURLSession,
/// which lands here. Without it a failed upload would be invisible: the
/// extension is gone, and nothing else knows the share existed.
///
///  • Success: the message is on the server. The body, the working folder,
///    the record and the kept originals go (ShareOutboxRecord.clear).
///  • Failure (a network error, or any non-2xx — a credential refused, a
///    blocked DM, too large): nothing is retried from here, because the
///    request may have got through and a server before migration 0139
///    would post it again. The originals are staged for the app again,
///    aimed at the same conversation, and a notification says so; tapping
///    it opens Zekktris, which puts the share in that composer
///    (consumeStagedShare). With the app already in use it goes back at
///    once into the conversation on screen, if it is that one
///    (.zkShareRestaged). The re-stage carries the upload's nonce, and Send
///    there repeats it while the share is unchanged (ComposerResend): if the
///    upload got through after all, the server answers with the message it
///    stored (migration 0139), so the share arrives once. Changed first, it
///    is a new message with a new nonce.
///
/// Main-actor bound: its sessions deliver to the main queue, and the system's
/// completion handler has to be called on the main thread anyway.
@MainActor
final class ShareUploads: NSObject {
    static let shared = ShareUploads()

    private var sessions: [String: URLSession] = [:]
    private var completions: [String: () -> Void] = [:]
    /// Response bodies by session, for the log's error line.
    private var bodies: [String: Data] = [:]

    /// AppDelegate: events are waiting for `identifier`. Reconnect to the
    /// session (same identifier, same shared container) so they are
    /// delivered, and call `completionHandler` once they all have been.
    func handleEvents(forSession identifier: String, completionHandler: @escaping () -> Void) {
        completions[identifier] = completionHandler
        guard sessions[identifier] == nil else { return }
        let config = URLSessionConfiguration.background(withIdentifier: identifier)
        config.sharedContainerIdentifier = AppGroupConfig.identifier
        sessions[identifier] = URLSession(configuration: config, delegate: self, delegateQueue: .main)
    }

    private func finished(session identifier: String, succeeded: Bool, status: Int?) {
        let body = bodies.removeValue(forKey: identifier)
        guard let record = ShareOutboxRecord.load(sessionId: identifier) else {
            // Already handled (the extension saw the end before it went), or
            // a record that was never written — nothing to clear or re-stage.
            return
        }
        if succeeded {
            record.clear(keepingOriginals: false)
            return
        }
        // Delivered, then deleted (or disappeared) before the answer came:
        // done, not something to send again (ShareRules.wasSentThenDeleted).
        if let status, let body, ShareRules.wasSentThenDeleted(httpStatus: status, body: body) {
            shareUploadLog.notice("share upload answered: sent, then deleted")
            record.clear(keepingOriginals: false)
            return
        }
        let detail = body.flatMap { String(data: $0.prefix(300), encoding: .utf8) } ?? ""
        shareUploadLog.error("share upload failed, HTTP \(status ?? 0, privacy: .public) \(detail, privacy: .private)")
        // Staged for that conversation's composer, with a "Couldn't send to
        // Sam" notification (ShareOutboxRecord.handOverFailure).
        let staged = record.handOverFailure()
        // The app is running (often: the user switched here from the sheet).
        // The staged share is otherwise only picked up at the next
        // activation; in the conversation on screen it goes back in the
        // composer now.
        if staged {
            NotificationCenter.default.post(name: .zkShareRestaged, object: record.channelId)
        }
    }
}

extension ShareUploads: URLSessionDataDelegate {
    // Every callback comes in on the main queue (delegateQueue: .main above),
    // which is what makes assumeIsolated true rather than hopeful.

    nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let id = session.configuration.identifier ?? ""
        MainActor.assumeIsolated {
            self.bodies[id, default: Data()].append(data)
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let id = session.configuration.identifier ?? ""
        let status = (task.response as? HTTPURLResponse)?.statusCode
        let ok = error == nil && status.map { (200..<300).contains($0) } == true
        MainActor.assumeIsolated {
            self.finished(session: id, succeeded: ok, status: status)
        }
    }

    nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let id = session.configuration.identifier ?? ""
        MainActor.assumeIsolated {
            self.sessions.removeValue(forKey: id)?.finishTasksAndInvalidate()
            self.completions.removeValue(forKey: id)?()
        }
    }
}
