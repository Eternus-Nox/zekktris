import XCTest

/// The list of signed-in devices: every app under its own name.
final class DeviceInfoTests: XCTestCase {
    private let mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"
    private let windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
    private let linux = "Mozilla/5.0 (X11; Linux x86_64)"
    private let chrome = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36"

    func testTheDesktopAppIsNotTakenForTheBrowserInside() {
        XCTAssertEqual(DeviceInfo.label("\(windows) \(chrome) Edg/150.0.0.0 zekktris-desktop/2.0.0"), "Zekktris on Windows")
        XCTAssertEqual(DeviceInfo.label("\(mac) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Safari/605.1.15 zekktris-desktop/2.0.0"), "Zekktris on macOS")
        XCTAssertEqual(DeviceInfo.label("\(linux) \(chrome) zekktris-desktop/2.0.0"), "Zekktris on Linux")
        XCTAssertEqual(DeviceInfo.label("zekktris-desktop/2.0.0"), "Zekktris (desktop app)")
        XCTAssertEqual(DeviceInfo.icon("\(windows) zekktris-desktop/2.0.0"), "laptopcomputer")
        XCTAssertEqual(DeviceInfo.icon("\(mac) Zekktris zekktris-desktop/2.0.0"), "laptopcomputer")
    }

    func testTheOthersKeepTheirNames() {
        XCTAssertEqual(DeviceInfo.label("Zekktris/17 CFNetwork/1568.100.1 Darwin/24.0.0"), "Zekktris (iOS app)")
        XCTAssertEqual(DeviceInfo.icon("Zekktris/17 CFNetwork/1568.100.1"), "iphone")
        XCTAssertEqual(DeviceInfo.label("\(windows) \(chrome) Edg/150.0.0.0"), "Edge on Windows")
        XCTAssertEqual(DeviceInfo.label("\(linux) \(chrome)"), "Chrome on Linux")
        XCTAssertEqual(DeviceInfo.label(nil), "Unknown device")
        XCTAssertEqual(DeviceInfo.icon(nil), "globe")
    }

    func testAPhoneAppIsCalledWhatItSays() {
        XCTAssertEqual(DeviceInfo.label("Zekktris/18 CFNetwork/1568.100.1", app: "iphone/6.0.18"), "iPhone app 6.0")
        XCTAssertEqual(DeviceInfo.label(nil, app: "ipad/6.1.20; more=1"), "iPad app 6.1")
        XCTAssertEqual(DeviceInfo.label("ktor-client", app: "android/5.0.8"), "Android app 5.0")
        XCTAssertEqual(DeviceInfo.label("ktor-client", app: "android/12"), "Android app 12")
        XCTAssertEqual(DeviceInfo.label("ktor-client", app: "android/beta"), "Android app")
        XCTAssertEqual(DeviceInfo.icon("ktor-client", app: "android/5.0.8"), "candybarphone")
        XCTAssertEqual(DeviceInfo.icon("Zekktris/18 CFNetwork/1568.100.1", app: "ipad/6.0.18"), "ipad")
        // The website says it of every browser, and of the desktop app around it.
        for app in ["web/20270102.0135", "", "iphone", "/"] {
            XCTAssertEqual(DeviceInfo.label("\(windows) \(chrome) Edg/150.0.0.0", app: app), "Edge on Windows")
            XCTAssertEqual(DeviceInfo.icon("\(windows) \(chrome)", app: app), "laptopcomputer")
        }
    }
}
