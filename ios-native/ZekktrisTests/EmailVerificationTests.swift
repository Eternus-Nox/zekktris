import XCTest
import Foundation

// Host-less logic test: `Zekktris/EmailVerification.swift` is compiled into
// this bundle directly (project.yml › targets › ZekktrisTests).

/// A parent who signed up on the phone and never confirmed their email used to
/// hit a dead end: accepting their child's request was refused ("Verify your
/// email address first") and nothing in the app could confirm it. The app now
/// recognises that refusal and offers the confirmation link, and Settings marks
/// an unconfirmed email on a server that requires confirmation.
final class EmailVerificationTests: XCTestCase {

    // MARK: Recognising the refusal

    func testTheErrorCodeIsTheRefusal() {
        XCTAssertTrue(EmailVerification.isNotVerified(
            status: 403, code: "EMAIL_NOT_VERIFIED",
            message: "Verify your email address first, then accept the request."))
    }

    func testTheCodeCountsWhateverTheWording() {
        XCTAssertTrue(EmailVerification.isNotVerified(
            status: 403, code: "EMAIL_NOT_VERIFIED", message: "Confirm your address."))
    }

    /// A server from before the code still refuses with this 403 message.
    func testTheMessageOfAServerWithoutTheCodeIsTheRefusal() {
        XCTAssertTrue(EmailVerification.isNotVerified(
            status: 403, code: "FORBIDDEN",
            message: "Verify your email address first, then accept the request."))
        XCTAssertTrue(EmailVerification.isNotVerified(
            status: 403, code: nil, message: "Please verify your email address."))
    }

    func testOtherRefusalsAreNot() {
        XCTAssertFalse(EmailVerification.isNotVerified(
            status: 403, code: "FORBIDDEN", message: "Minors cannot supervise other accounts"))
        XCTAssertFalse(EmailVerification.isNotVerified(
            status: 400, code: "BAD_REQUEST",
            message: "That account already has the maximum of 2 guardians"))
        XCTAssertFalse(EmailVerification.isNotVerified(
            status: 400, code: "BAD_REQUEST",
            message: "This server can't send email, so a request made by email can't be accepted. Send them a request from Supervise a child account instead."))
    }

    /// The wording alone only counts on a 403: other answers may mention
    /// verifying without being this refusal.
    func testTheWordingAloneNeedsA403() {
        XCTAssertFalse(EmailVerification.isNotVerified(
            status: 400, code: nil, message: "Verify your email address first, then accept the request."))
        XCTAssertFalse(EmailVerification.isNotVerified(
            status: 500, code: "INTERNAL", message: "Could not verify your email"))
    }

    // MARK: "Not confirmed" in Settings

    func testUnconfirmedShowsWhenRequiredAndNotConfirmed() {
        XCTAssertTrue(EmailVerification.showsUnconfirmed(required: true, verified: false))
    }

    func testAConfirmedEmailShowsNothing() {
        XCTAssertFalse(EmailVerification.showsUnconfirmed(required: true, verified: true))
    }

    /// A server that can't send mail doesn't require confirmation, and the
    /// app couldn't do anything about it there anyway.
    func testAServerThatDoesntRequireItShowsNothing() {
        XCTAssertFalse(EmailVerification.showsUnconfirmed(required: false, verified: false))
    }

    /// Not known (an older server without the field, a cached user, or the
    /// server couldn't be asked): no false alarm.
    func testUnknownShowsNothing() {
        XCTAssertFalse(EmailVerification.showsUnconfirmed(required: nil, verified: false))
        XCTAssertFalse(EmailVerification.showsUnconfirmed(required: true, verified: nil))
        XCTAssertFalse(EmailVerification.showsUnconfirmed(required: nil, verified: nil))
    }

    // MARK: When the resend fails

    func testRateLimitedGetsWordsToActOn() {
        XCTAssertEqual(
            EmailVerification.resendFailureText(status: 429, message: "Too many requests"),
            "You've asked for a few emails already. Try again in a few minutes.")
    }

    /// The server says why: already confirmed, or no mail on this server.
    func testOtherFailuresKeepTheServersWords() {
        XCTAssertEqual(
            EmailVerification.resendFailureText(
                status: 400, message: "This account's email address is already confirmed."),
            "This account's email address is already confirmed.")
        XCTAssertEqual(
            EmailVerification.resendFailureText(status: nil, message: "The Internet connection appears to be offline."),
            "The Internet connection appears to be offline.")
    }

    func testAnEmptyAnswerStillSaysSomething() {
        XCTAssertEqual(
            EmailVerification.resendFailureText(status: 500, message: "  "),
            "Couldn't send the email. Try again later.")
    }
}
