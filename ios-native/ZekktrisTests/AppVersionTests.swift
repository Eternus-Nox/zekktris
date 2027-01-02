import XCTest

final class AppVersionTests: XCTestCase {
    func testTheAppSaysWhatItIs() {
        XCTAssertEqual(AppVersion.said(machine: "iPhone18,2", version: "6.0", build: "18"), "iphone/6.0.18")
        XCTAssertEqual(AppVersion.said(machine: "iPad16,6", version: "6.0", build: "18"), "ipad/6.0.18")
        XCTAssertEqual(AppVersion.said(machine: "arm64", version: nil, build: nil), "iphone/0.0")
        // What the server takes (apps/api/src/lib/request.ts, getApp).
        XCTAssertNotNil(AppVersion.said.range(of: #"^[a-z]{2,16}/[0-9A-Za-z][ -~]{0,79}$"#, options: .regularExpression))
    }

    func testAServerThatIsTooNew() {
        func said(_ body: String) -> UpdateNeeded? { UpdateNeeded(refusal: Data(body.utf8)) }
        let full = said(#"{"error":{"code":"UPDATE_REQUIRED","message":"Please update.","details":{"url":"https://chat.example/get"}}}"#)
        XCTAssertEqual(full?.message, "Please update.")
        XCTAssertEqual(full?.page?.absoluteString, "https://chat.example/get")
        // A page is opened only if nobody on the way can exchange it.
        for page in ["http://chat.example", "file:///etc", "zekktris://x", "", "7"] {
            let some = said(#"{"error":{"code":"UPDATE_REQUIRED","details":{"url":"\#(page)"}}}"#)
            XCTAssertEqual(some?.message, "This version of the app is too old for your server.")
            XCTAssertNil(some?.page, page)
        }
        for other in ["", "[]", "{}", #"{"error":"UPDATE_REQUIRED"}"#, #"{"error":{"code":"FORBIDDEN","message":"No."}}"#] {
            XCTAssertNil(said(other), other)
        }
    }
}
