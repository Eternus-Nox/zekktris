import SwiftUI
import UIKit

/// Receives a share from another app and sends it to a Zekktris
/// conversation — or, when it can't, hands it to the app.
///
/// A host for the SwiftUI sheet (ShareComposeView) and its model
/// (ShareComposer), which is where the decisions are: who it goes to, whether
/// it can be sent from here, encryption, and the background upload. What it
/// can't send (a conversation locked on this iPhone or outside the DMs, a
/// share too large for an extension, no credential that may upload) it
/// stages in the App Group for the app, which picks it up the next time it
/// becomes active (AppStore.consumeStagedShare) — the user presses Send
/// there.
///
/// It does not try to open the app. A share extension has no supported way to:
/// `NSExtensionContext.open(_:)` only works for Today and iMessage extensions,
/// and calling `UIApplication.open` through the responder chain is a private
/// workaround (its 3-argument selector can't even be called correctly through
/// `perform(_:with:with:)`). So a staged share says where it went and lets the
/// user switch to Zekktris.
///
/// The conversation comes from the donated `INSendMessageIntent`: when the user
/// taps a suggested conversation in the share sheet, iOS puts that intent on the
/// extension context, and its `conversationIdentifier` is the Zekktris channel
/// id we donated — a DM in `ShareSuggestions`, or any conversation that
/// notified (DM, group DM or guild channel) in the Notification Service
/// extension. Tapping the plain Zekktris icon gives no intent, and the sheet
/// asks who it's for.
final class ShareViewController: UIViewController {
    private var composer: ShareComposer?

    override func viewDidLoad() {
        super.viewDidLoad()
        let composer = ShareComposer(context: extensionContext)
        view.backgroundColor = UIColor(composer.palette.bg0)
        composer.onClose = { [weak self] completed in
            guard let context = self?.extensionContext else { return }
            if completed {
                context.completeRequest(returningItems: nil)
            } else {
                context.cancelRequest(withError: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError))
            }
        }
        // No swiping the sheet away while a send is being prepared or
        // encrypted: Cancel is the way out then (ShareComposer.holdsSheet).
        composer.onHoldChange = { [weak self] holds in
            self?.isModalInPresentation = holds
        }
        self.composer = composer

        let host = UIHostingController(rootView: ShareComposeView(composer: composer))
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        host.view.backgroundColor = .clear
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)

        Task { await composer.load() }
    }

    /// Swiped down: the host took the sheet away without the close button.
    /// Do what the button does — delete the copies, stop a send that hasn't
    /// been handed over, tell the context — or all of it was left behind.
    /// Nothing for a sheet that closed itself (ShareComposer.finish).
    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        composer?.sheetWentAway()
    }
}
