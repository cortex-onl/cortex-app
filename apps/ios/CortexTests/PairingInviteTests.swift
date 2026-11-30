import Foundation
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

    func testClaimRequiresReadScope() throws {
        let url = try XCTUnwrap(URL(string: "https://office.example"))
        let reply = try JSONDecoder().decode(HostClient.PairingClaim.self,
                                             from: Data(#"{"token":"fixture","scopes":["admin"]}"#.utf8))
        XCTAssertThrowsError(try reply.pairing(at: url)) { error in
            XCTAssertEqual((error as? ApiFailure)?.code, "scope_missing")
        }
        let readable = HostClient.PairingClaim(token: "fixture", scopes: ["read"])
        XCTAssertEqual(try readable.pairing(at: url), Pairing(url: url, token: "fixture"))
    }

    @MainActor
    func testPairingStorageFailureKeepsCurrentConnection() throws {
        let model = AppModel()
        let url = try XCTUnwrap(URL(string: "https://office.example"))
        let current = Pairing(url: url, token: "previous")
        model.pairing = current
        model.online = true
        let fresh = Pairing(url: url, token: "new")
        let storageFailure = ApiFailure(code: "keychain_write_failed", message: "Test write failure", fix: nil, field: nil)
        XCTAssertThrowsError(try model.acceptPairing(fresh, info: nil) { _ in throw storageFailure }) { error in
            XCTAssertEqual(error as? ApiFailure, storageFailure)
        }
        XCTAssertEqual(model.pairing, current)
        XCTAssertTrue(model.online)
    }
}
