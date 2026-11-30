import XCTest
@testable import Cortex

final class PairingInviteTests: XCTestCase {
    func testPhoneInviteReadsTheHostAndCode() {
        let invite = PairingInvite("cortex://pair?url=https%3A%2F%2Foffice.example%3A7717&code=0123-ABCD")
        XCTAssertEqual(invite?.url.absoluteString, "https://office.example:7717")
        XCTAssertEqual(invite?.code, "0123-ABCD")
    }

    func testPhoneInviteRequiresACodeAndAnHTTPOrigin() {
        XCTAssertNil(PairingInvite("cortex://pair?url=https%3A%2F%2Foffice.example&token=owner"))
        XCTAssertNil(PairingInvite("cortex://pair?url=file%3A%2F%2Foffice.example&code=0123-ABCD"))
        XCTAssertNil(PairingInvite("cortex://pair?url=https%3A%2F%2Foffice.example%2Fother&code=0123-ABCD"))
        XCTAssertNil(PairingInvite("cortex://pair?url=https%3A%2F%2Fuser%40office.example&code=0123-ABCD"))
    }
}
