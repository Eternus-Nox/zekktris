import XCTest

final class CopyIdsTests: XCTestCase {
    private func may(_ userId: String?, owner: String? = "1", admin: Bool = false, rights: String? = nil) -> Bool {
        CopyIds.may(ownerId: owner, userId: userId, isInstanceAdmin: admin, rights: rights)
    }

    func testTheOwnerItsAdministratorsAndAdminsOfTheInstance() {
        XCTAssertTrue(may("1"))
        XCTAssertTrue(may("2", rights: "1"))
        XCTAssertTrue(may("2", rights: "17179869183"))
        XCTAssertTrue(may("2", admin: true))
    }

    func testNobodyElse() {
        XCTAssertFalse(may("2", rights: "1367378414"), "all but the administrator's right")
        XCTAssertFalse(may("2"), "an older server doesn't say")
        XCTAssertFalse(may("2", rights: "what"))
        XCTAssertFalse(may("2", owner: nil))
        XCTAssertFalse(may(nil, owner: nil))
    }
}
