import XCTest
@testable import Cortex

final class CortexTests: XCTestCase {
    func testPairingReadsTheLinkTheHostPrints() {
        let p = Pairing.parse("  http://my-mac.local:7717/#token=abc_DEF-123\n")
        XCTAssertEqual(p?.url.absoluteString, "http://my-mac.local:7717")
        XCTAssertEqual(p?.token, "abc_DEF-123")
    }

    func testPairingReadsTheAppLink() {
        let p = Pairing.parse("cortex://pair?url=https%3A%2F%2Fmac.example.ts.net&token=tok")
        XCTAssertEqual(p?.url.absoluteString, "https://mac.example.ts.net")
        XCTAssertEqual(p?.token, "tok")
    }

    func testPairingRefusesALinkWithNoToken() {
        XCTAssertNil(Pairing.parse("http://my-mac.local:7717/"))
        XCTAssertNil(Pairing.parse("not a link"))
        XCTAssertNil(Pairing.parse("ftp://host/#token=abc"))
    }

    func testLinksOpenTheRightScreen() {
        XCTAssertEqual(Route(link: URL(string: "cortex://session/ses_1")!), .session("ses_1"))
        XCTAssertEqual(Route(link: URL(string: "cortex://race/race_9")!), .race("race_9"))
        XCTAssertEqual(Route(link: URL(string: "cortex://new")!), .newSession)
        XCTAssertNil(Route(link: URL(string: "cortex://session")!))
        XCTAssertNil(Route(link: URL(string: "https://example.com/session/ses_1")!))
    }

    func testEventStreamParserKeepsEventNamesAndSkipsComments() {
        var parser = SSEParser()
        var out: [SSEParser.Message] = []
        for line in ["id: 4", "event: turn.started", "data: {\"a\":1}", "", ": keep-alive", "", "data: one", "data: two", ""] {
            if let m = parser.feed(line: line) { out.append(m) }
        }
        XCTAssertEqual(out, [.init(event: "turn.started", data: "{\"a\":1}"), .init(event: "message", data: "one\ntwo")])
    }

    @MainActor
    func testDelegatedGitWarningAndPeerReplayUseSeparateFramesAndCursors() throws {
        let warning = #"{"session_id":"s","seq":1,"type":"git.outcome_unknown","ephemeral":true,"outcome_seq":1,"data":{"action":"action_123","message":"Inspect the remote."}}"#
        let normal = #"{"session_id":"s","seq":2,"type":"turn.started","data":{"text":"peer event"}}"#
        var parser = SSEParser()
        let frames = ["event: git.outcome_unknown", "data: \(warning)", "",
                      "id: 2", "event: turn.started", "data: \(normal)", "", ": ready", ""]
            .compactMap { parser.feed(line: $0) }
        XCTAssertEqual(frames.map(\.event), ["git.outcome_unknown", "turn.started"])
        let timeline = TimelineModel()
        for frame in frames + Array(frames.prefix(1)) {
            timeline.apply(try event(frame.data))
        }
        XCTAssertEqual(timeline.after, 2)
        XCTAssertEqual(timeline.afterOutcome, 1)
        XCTAssertEqual(timeline.items.map(\.entry), [.warning("Inspect the remote."), .user("peer event")])
    }

    private func event(_ json: String) throws -> HostEvent {
        try JSONDecoder().decode(HostEvent.self, from: Data(json.utf8))
    }

    @MainActor
    func testTimelineFollowsATurnWithAnApproval() throws {
        let t = TimelineModel()
        t.apply(try event(#"{"session_id":"s","seq":1,"type":"session.created","data":{}}"#))
        t.apply(try event(#"{"session_id":"s","seq":2,"type":"turn.started","data":{"turn":1,"text":"edit it"}}"#))
        XCTAssertTrue(t.busy)
        t.apply(try event(#"{"session_id":"s","seq":2,"type":"message.delta","ephemeral":true,"data":{"text":"Wor"}}"#))
        t.apply(try event(#"{"session_id":"s","seq":2,"type":"message.delta","ephemeral":true,"data":{"text":"king"}}"#))
        XCTAssertEqual(t.live, "Working")
        t.apply(try event(#"{"session_id":"s","seq":3,"type":"message.completed","data":{"text":"Working"}}"#))
        XCTAssertNil(t.live)
        t.apply(try event(#"{"session_id":"s","seq":4,"type":"permission.requested","data":{"id":"perm_1","session_id":"s","title":"write_file: a.txt","kind":"edit","input":{"file_path":"a.txt","old_string":"x","new_string":"y"}}}"#))
        t.apply(try event(#"{"session_id":"s","seq":5,"type":"permission.resolved","data":{"id":"perm_1","decision":"allow"}}"#))
        t.apply(try event(#"{"session_id":"s","seq":6,"type":"turn.completed","data":{"turn":1}}"#))
        XCTAssertFalse(t.busy)
        XCTAssertEqual(t.after, 6)
        XCTAssertEqual(t.items.count, 3)
        guard case .approval(let permission, let answer) = t.items[2].entry else { return XCTFail("expected an approval") }
        XCTAssertEqual(answer, "Allowed.")
        // tool input keeps the agent's own key names
        XCTAssertEqual(permission.input?["file_path"]?.string, "a.txt")
        // a replayed event is ignored
        t.apply(try event(#"{"session_id":"s","seq":3,"type":"message.completed","data":{"text":"Working"}}"#))
        XCTAssertEqual(t.items.count, 3)
    }

    @MainActor
    func testCodexPatchReplayKeepsFullPreviewAndEffectiveDecline() throws {
        let timeline = TimelineModel()
        timeline.apply(try event(#"{"session_id":"s","seq":1,"type":"permission.requested","data":{"id":"perm_1","session_id":"s","agent":"codex","cwd":"/work/one/project","tool":"apply_patch","title":"edit: a.txt","kind":"edit","decisions":["allow","deny"],"input":{"changes":[{"path":"a.txt","diff":"+preview","kind":{"type":"add"}}]}}}"#))
        timeline.apply(try event(#"{"session_id":"s","seq":2,"type":"permission.resolved","data":{"id":"perm_1","decision":"deny","requested_decision":"allow","note":"The patch path changed."}}"#))
        let item = try XCTUnwrap(timeline.items.first)
        guard case .approval(let permission, let answer) = item.entry else { return XCTFail("expected an approval") }
        XCTAssertEqual(permission.cwd, "/work/one/project")
        XCTAssertEqual(permission.input?["changes"]?.array?.first?["path"]?.string, "a.txt")
        XCTAssertEqual(permission.input?["changes"]?.array?.first?["diff"]?.string, "+preview")
        XCTAssertTrue(permission.offers("allow"))
        XCTAssertTrue(permission.offers("deny"))
        XCTAssertFalse(permission.offers("allow_session"))
        XCTAssertEqual(answer, "Declined by Cortex. The patch path changed.")
    }

    func testSessionDecodesWhatTheHostSends() throws {
        let json = #"{"id":"ses_1","agent":"claude","agent_label":"Claude Code","cwd":"/Users/a/project","model":null,"mode":"ask","title":"Fix the bug","state":"waiting","seq":9,"turns":1,"created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z","usage":{"input_tokens":10,"output_tokens":5,"cost_usd":0},"last_prompt":"x","last_message":null,"last_turn":null,"last_error":null,"race_id":null,"pending_permissions":1}"#
        let s = try JSONDecoder().decode(Session.self, from: Data(json.utf8))
        XCTAssertEqual(s.folder, "project")
        XCTAssertEqual(s.mark, .waiting)
        XCTAssertEqual(s.usage?.total, 15)
    }

    func testARefusalCarriesItsFix() throws {
        let json = #"{"error":{"code":"missing_field","message":"sessions.create needs \"agent\".","fix":"Send agent.","field":"agent"}}"#
        let failure = try JSONDecoder().decode(ApiFailure.Envelope.self, from: Data(json.utf8)).error
        XCTAssertEqual(failure.code, "missing_field")
        XCTAssertEqual(failure.field, "agent")
    }

    func testPatchReadsAsFileNameThenHunks() throws {
        let patch = "diff --git a/src/greet.js b/src/greet.js\nindex b756c16..9465286 100644\n--- a/src/greet.js\n+++ b/src/greet.js\n@@ -1,3 +1,3 @@\n-export function greet(name) {\n+export function greet(name = \"world\") {\n   return name;\n"
        let lines = PatchLine.parse(patch)
        XCTAssertEqual(lines.map(\.kind), [.file, .hunk, .removed, .added, .context])
        XCTAssertEqual(lines.first?.text, "src/greet.js")
        XCTAssertEqual(PatchLine.parse(""), [])
    }

    func testChangesDecodeWithMissingCounts() throws {
        let json = #"{"git":true,"branch":"main","summary":"2 files changed","files":[{"path":"a.txt","change":"modified","added":2,"removed":1},{"path":"logo.png","change":"new","added":null,"removed":null}],"patch":"","truncated":false}"#
        let changes = try JSONDecoder().decode(Changes.self, from: Data(json.utf8))
        XCTAssertEqual(changes.files.map(\.countWord), ["modified · +2 −1", "new"])
    }

    func testAReviewLinkOpensOnTopOfItsSession() throws {
        let route = try XCTUnwrap(Route(link: URL(string: "cortex://session/ses_1/changes")!))
        XCTAssertEqual(route.stack, [.session("ses_1"), .changes("ses_1")])
        XCTAssertEqual(Route(link: URL(string: "cortex://session/ses_1")!)?.stack, [.session("ses_1")])
    }

    func testCheckpointReviewAndRestoreConfirmationKeepTheSelectedTurn() {
        let turn = TurnCheckpoint(session: "ses_example", turn: 7)
        XCTAssertEqual(turn.reviewRoute, .turnChanges("ses_example", 7))
        XCTAssertEqual(turn.reviewPath, "/v1/sessions/ses_example/changes")
        XCTAssertEqual(turn.reviewQuery, ["turn": "7"])

        var confirmation = CheckpointRestoreConfirmation()
        XCTAssertNil(confirmation.accept())
        confirmation.request(turn)
        XCTAssertEqual(confirmation.pending, turn)
        confirmation.cancel()
        XCTAssertNil(confirmation.accept())

        confirmation.request(turn)
        let confirmed = confirmation.accept()
        XCTAssertEqual(confirmed?.restorePath, "/v1/sessions/ses_example/restore")
        XCTAssertEqual(confirmed?.restoreBody["turn"] as? Int, 7)
        XCTAssertEqual(confirmed?.restoreBody["at"] as? String, "start")
        XCTAssertNil(confirmation.accept())
    }

}
