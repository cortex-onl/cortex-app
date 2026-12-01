import Foundation

// The shapes the host sends. Field names are the host's own (snake_case), mapped by hand so that
// free-form tool input keeps its keys exactly as the agent wrote them.

enum JSONValue: Codable, Hashable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }

    subscript(key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }
    var string: String? { if case .string(let s) = self { return s }; return nil }
    var int: Int? { if case .number(let n) = self { return Int(n) }; return nil }
    var array: [JSONValue]? { if case .array(let a) = self { return a }; return nil }

    /// A command may arrive as one string or as a list of words.
    var commandLine: String? {
        if let s = string { return s }
        if let a = array { return a.compactMap { $0.string }.joined(separator: " ") }
        return nil
    }

    var pretty: String {
        if let s = string { return s }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(self) else { return "" }
        return String(decoding: data, as: UTF8.self)
    }

    func decoded<T: Decodable>(as type: T.Type) -> T? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }
}

struct HostInfo: Codable, Equatable {
    let name: String
    let version: String
    let machine: String
    let agentsReady: [String]
    let scopes: [String]?
    let counts: Counts?
    struct Counts: Codable, Equatable {
        let pendingPermissions: Int
        enum CodingKeys: String, CodingKey { case pendingPermissions = "pending_permissions" }
    }
    enum CodingKeys: String, CodingKey { case name, version, machine, counts, scopes; case agentsReady = "agents_ready" }
}

struct Agent: Codable, Identifiable, Hashable {
    let id: String
    let label: String
    let vendor: String?
    let runs: String
    let available: Bool
    let version: String?
    let models: [String]
    let needsModel: Bool
    enum CodingKeys: String, CodingKey { case id, label, vendor, runs, available, version, models; case needsModel = "needs_model" }

    var note: String {
        if !available { return "Unavailable on this host" }
        switch runs {
        case "local": return "Local option"
        case "hosted": return "Configured model server"
        case "test": return "Scripted test agent"
        default: return "Uses the agent’s own login"
        }
    }
}

struct Usage: Codable, Hashable {
    let inputTokens: Int
    let outputTokens: Int
    let costUsd: Double
    enum CodingKeys: String, CodingKey { case inputTokens = "input_tokens"; case outputTokens = "output_tokens"; case costUsd = "cost_usd" }
    var total: Int { inputTokens + outputTokens }
}

struct MemoryProposal: Decodable {
    let candidates: [String]
    let summary: String?
}

struct TurnError: Codable, Hashable {
    let code: String?
    let message: String?
    let fix: String?
}

struct SessionWorktree: Codable, Hashable { let repo: String }

struct Session: Codable, Identifiable, Hashable {
    let id: String
    let agent: String
    let agentLabel: String
    let cwd: String
    let model: String?
    let profile: String?
    let mode: String
    let title: String?
    let state: String
    let seq: Int
    let updatedAt: String
    let usage: Usage?
    let lastMessage: String?
    let lastTurn: String?
    let lastError: TurnError?
    let raceId: String?
    let sourceCwd: String?
    let worktree: SessionWorktree?
    let worktreeRemoved: Bool?
    let peer: String?
    enum CodingKeys: String, CodingKey {
        case id, agent, cwd, model, profile, mode, title, state, seq, usage, worktree, peer
        case agentLabel = "agent_label", updatedAt = "updated_at", lastMessage = "last_message"
        case lastTurn = "last_turn", lastError = "last_error", raceId = "race_id", sourceCwd = "source_cwd"
        case worktreeRemoved = "worktree_removed"
    }

    var folder: String { cwd.split(separator: "/").last.map(String.init) ?? "/" }
    var isBusy: Bool { state == "running" || state == "waiting" }

    enum Mark { case running, waiting, failed, ok, none }
    var mark: Mark {
        if state == "running" { return .running }
        if state == "waiting" { return .waiting }
        if lastTurn == "failed" { return .failed }
        if lastTurn == "completed" { return .ok }
        return .none
    }
    var stateWord: String {
        switch state {
        case "running": return "Working"
        case "waiting": return peer.map { "Needs you on \($0)" } ?? "Needs you"
        case "closed": return "Closed"
        default: return lastTurn == "failed" ? "Stopped with an error" : "Ready"
        }
    }
    var modeWord: String {
        if agent == "codex" || agent == "codex-local" { return "\(mode) mode" }
        switch mode {
        case "full": return "nothing waits for you"
        case "edits": return "commands wait for you"
        default: return "edits and commands wait for you"
        }
    }
    var summaryLine: String {
        var parts = [agentLabel]
        if let model, !model.isEmpty { parts.append(model) }
        parts.append(folder)
        parts.append(Ago.short(updatedAt))
        return parts.joined(separator: " · ")
    }
}

struct Permission: Codable, Identifiable, Hashable {
    let id: String
    let sessionId: String
    let agent: String?
    let cwd: String?
    let tool: String?
    let title: String
    let kind: String?
    let input: JSONValue?
    let decisions: [String]?
    let decisionScopes: [String: String]?
    enum CodingKeys: String, CodingKey {
        case id, agent, cwd, tool, title, kind, input, decisions
        case sessionId = "session_id"
        case decisionScopes = "decision_scopes"
    }
    func offers(_ decision: String) -> Bool { decisions?.contains(decision) ?? true }

    var folder: String { (cwd ?? "").split(separator: "/").last.map(String.init) ?? "/" }
    var ask: String {
        if input?["kind"]?.string == "humanCommand" { return "continue past a checkpoint" }
        if input?["kind"]?.string == "writeStdin" { return "send terminal input" }
        switch kind {
        case "edit": return "change a file"
        case "execute": return "run a command"
        case "fetch": return "reach the network"
        default: return "do this"
        }
    }
}

struct HostEvent: Codable {
    let sessionId: String
    let seq: Int
    let type: String
    let ephemeral: Bool?
    let data: JSONValue?
    let outcomeSeq: Int?
    enum CodingKeys: String, CodingKey {
        case seq, type, ephemeral, data
        case sessionId = "session_id"
        case outcomeSeq = "outcome_seq"
    }
}

struct Race: Codable, Identifiable {
    struct Merge: Codable {
        let appliedSha: String?
        enum CodingKeys: String, CodingKey { case appliedSha = "applied_sha" }
    }

    let id: String
    let prompt: String?
    let sessions: [Session]
    let done: Bool
    let worktrees: [String]?
    let merge: Merge?
}

struct SavedPlan: Decodable, Identifiable {
    struct Step: Decodable, Identifiable {
        enum State: String, Decodable {
            case waiting, running, needsAttention = "needs_attention", done, failed, blocked

            var label: String {
                switch self {
                case .waiting: "Waiting"
                case .running: "Running"
                case .needsAttention: "Needs approval"
                case .done: "Done"
                case .failed: "Failed"
                case .blocked: "Blocked"
                }
            }
        }

        let id: String
        let title: String
        let state: State
        let sessionId: String?

        enum CodingKeys: String, CodingKey {
            case id, title, state
            case sessionId = "session_id"
        }
    }

    let id: String
    let title: String
    let status: String
    let steps: [Step]
}

struct PlanList: Decodable { let plans: [SavedPlan] }

/// What is different in a session's folder since its last commit.
struct Changes: Codable {
    struct File: Codable, Identifiable {
        let path: String
        let change: String
        let added: Int?
        let removed: Int?
        var id: String { path }
        var countWord: String { added.map { "\(change) · +\($0) −\(removed ?? 0)" } ?? change }
    }
    let git: Bool
    let summary: String
    let files: [File]
    let patch: String
    let truncated: Bool
}

/// One line of a patch as a person reads it: the file name once, the hunks, none of git's bookkeeping.
struct PatchLine: Identifiable, Equatable {
    enum Kind { case file, hunk, added, removed, context }
    let id: Int
    let kind: Kind
    let text: String

    static func parse(_ patch: String) -> [PatchLine] {
        let skipped = ["index ", "similarity"]
        var out: [PatchLine] = []
        var inHunk = false
        guard !patch.isEmpty else { return out }
        var body = patch
        if body.hasSuffix("\n") { body.removeLast() }
        for line in body.components(separatedBy: "\n") {
            let kind: Kind
            var text = line
            if line.hasPrefix("diff --git a/"), let split = line.range(of: " b/", options: .backwards) {
                kind = .file
                text = String(line[split.upperBound...])
                inHunk = false
            } else if skipped.contains(where: line.hasPrefix) {
                continue
            } else if !inHunk && (line.hasPrefix("--- ") || line.hasPrefix("+++ ")) {
                continue
            } else if line.hasPrefix("@@") { kind = .hunk }
            else if line.hasPrefix("+") { kind = .added }
            else if line.hasPrefix("-") { kind = .removed }
            else { kind = .context }
            if line.hasPrefix("@@") { inHunk = true }
            out.append(PatchLine(id: out.count, kind: kind, text: text.isEmpty ? " " : text))
        }
        return out
    }
}

struct SessionList: Codable { let sessions: [Session] }
struct PermissionList: Codable { let permissions: [Permission] }
struct AgentList: Codable { let agents: [Agent] }
struct AgentProfile: Decodable, Identifiable {
    let name: String
    let agent: String
    let unavailable: Bool?
    var id: String { name }
}

struct ProfileList: Decodable { let profiles: [AgentProfile] }
struct TurnAccepted: Codable { let turn: Int? }
struct Empty: Codable {}

/// A refusal from the host. It always says what went wrong and how to fix it.
struct ApiFailure: Error, Codable, Equatable, LocalizedError {
    let code: String
    let message: String
    let fix: String?
    let field: String?
    var errorDescription: String? { message }

    struct Envelope: Codable { let error: ApiFailure }

    static func unreachable(_ error: Error) -> ApiFailure {
        ApiFailure(code: "host_unreachable", message: "The host did not answer.",
                   fix: "Check that cortex-host is running and that this phone is on the same network. \(error.localizedDescription)", field: nil)
    }
}

enum Ago {
    private static let withFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let plain = ISO8601DateFormatter()

    static func short(_ iso: String, now: Date = Date()) -> String {
        guard let date = withFraction.date(from: iso) ?? plain.date(from: iso) else { return "" }
        let s = max(0, now.timeIntervalSince(date))
        if s < 60 { return "now" }
        if s < 3600 { return "\(Int(s / 60))m" }
        if s < 86400 { return "\(Int(s / 3600))h" }
        return "\(Int(s / 86400))d"
    }
}

struct FolderInspection: Decodable { let git: Bool }
