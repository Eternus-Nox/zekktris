import Foundation

/// Confirming the account's email address from the app.
///
/// The app can't confirm an address by itself: the server mails a link
/// (POST /auth/resend-verification), the link opens the web app, and signing
/// in there confirms it (the server only takes the account's own session for
/// that). What the app decides is when to offer the link: when accepting a
/// child's guardian request was refused because the address isn't confirmed
/// (Parental Controls), and under an unconfirmed email in Settings.
///
/// Foundation only, so the unit tests compile it in (project.yml).
enum EmailVerification {
    /// The error code a server gives when an action needs a confirmed email
    /// address: accepting a child's request, which was addressed to that email.
    static let notVerifiedCode = "EMAIL_NOT_VERIFIED"

    /// Whether a failed request was refused because the account's email
    /// address isn't confirmed. A server that predates the code still says so
    /// in its 403 message ("Verify your email address first, then accept the
    /// request."), so that counts too, but only on a 403: other answers can
    /// mention verifying without being this refusal.
    static func isNotVerified(status: Int, code: String?, message: String) -> Bool {
        if code == notVerifiedCode { return true }
        return status == 403 && message.contains("erify your email")
    }

    /// Whether Settings marks the account's email "Not confirmed": only when
    /// this server requires confirmation (it can send mail) and the account is
    /// known not to have done it. Unknown either way (an older server, or one
    /// that couldn't be asked) shows nothing rather than a false alarm.
    static func showsUnconfirmed(required: Bool?, verified: Bool?) -> Bool {
        required == true && verified == false
    }

    /// What to say when asking for a new link failed. The server's own words,
    /// which say why (already confirmed, no mail set up on this server), except
    /// for its bare rate-limit answer ("Too many requests"): too terse to act on.
    static func resendFailureText(status: Int?, message: String) -> String {
        if status == 429 {
            return "You've asked for a few emails already. Try again in a few minutes."
        }
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? "Couldn't send the email. Try again later." : text
    }
}
